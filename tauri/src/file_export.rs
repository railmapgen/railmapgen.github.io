//! Native file export commands shared across web sub-apps and Rust PNG rendering.
//!
//! Exports are routed through custom Rust commands instead of built-in Tauri mechanisms because:
//! - WebView `<a download>` in Tauri/wry downloads silently without a Save As dialog and cannot
//!   drive mobile share sheets.
//! - Handling export presentation in Rust avoids adding `tauri-plugin-fs` and granting filesystem
//!   write capabilities to iframe sub-apps.
//! - `tauri-plugin-dialog::save_file` is desktop-only, whereas mobile targets require a staged
//!   temporary file path to hand to the OS share sheet (e.g. iOS `UIActivityViewController`).
//!   Centralizing presentation in [`present_file`] keeps desktop Save As, future mobile sharing,
//!   Rust-rendered PNGs ([`export_bytes`]), and error dialogs on a single code path.

use std::sync::{Arc, Mutex};

use tauri::{
    async_runtime::{channel, spawn_blocking, Mutex as AsyncMutex},
    ipc::{InvokeBody, Request},
    Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

#[cfg(desktop)]
use crate::file_export_files::{move_staged_file, prepare_filename};
#[cfg(not(desktop))]
use crate::file_export_files::MAX_CHUNK_SIZE;
use crate::file_export_files::{ExportFile, ExportFiles};

pub struct ExportState {
    files: Arc<Mutex<ExportFiles>>,
    presentation: AsyncMutex<()>,
}

pub fn setup(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let root = app.path().app_cache_dir()?.join("native-exports");
    let files = ExportFiles::new(root).map_err(std::io::Error::other)?;
    app.manage(ExportState {
        files: Arc::new(Mutex::new(files)),
        presentation: AsyncMutex::new(()),
    });
    Ok(())
}

fn ensure_platform_supported() -> Result<(), String> {
    #[cfg(any(desktop, target_os = "ios"))]
    {
        Ok(())
    }
    #[cfg(not(any(desktop, target_os = "ios")))]
    {
        Err("Native file export is not supported on this platform yet".to_string())
    }
}

/// Opens a staged temporary export session under `app_cache_dir/native-exports`.
///
/// Web sub-apps stream `Blob` data across IPC in chunks into this staged file rather than sending
/// the entire file in a single command invocation.
#[tauri::command]
pub async fn begin_file_export(
    state: State<'_, ExportState>,
    filename: String,
) -> Result<String, String> {
    ensure_platform_supported()?;
    let files = Arc::clone(&state.files);
    spawn_blocking(move || {
        files
            .lock()
            .map_err(|_| "Export storage is unavailable".to_string())?
            .begin(&filename)
    })
    .await
    .map_err(|error| format!("Export task failed: {error}"))?
}

/// Appends a raw binary chunk (`<= 1 MiB` via [`InvokeBody::Raw`]) directly to the staged file.
///
/// Streaming in 1 MiB chunks keeps peak memory bounded (~1-2 MiB) for large exports such as RMP
/// MP4 videos or high-resolution images and respects strict mobile WebView memory limits,
/// avoiding 2-3x full-file copies across JS, WebView IPC, and Rust.
#[tauri::command]
pub async fn append_file_export(
    state: State<'_, ExportState>,
    request: Request<'_>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-rmt-export-id")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing export session")?
        .to_owned();
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Export chunks must contain binary data".to_string()),
    };
    let files = Arc::clone(&state.files);
    spawn_blocking(move || {
        files
            .lock()
            .map_err(|_| "Export storage is unavailable".to_string())?
            .append(&id, &bytes)
    })
    .await
    .map_err(|error| format!("Export task failed: {error}"))?
}

/// Cancels an in-progress upload session and removes its staged temporary directory when the
/// frontend fails or aborts mid-transfer.
#[tauri::command]
pub async fn abort_file_export(
    state: State<'_, ExportState>,
    export_id: String,
) -> Result<(), String> {
    let files = Arc::clone(&state.files);
    spawn_blocking(move || {
        files
            .lock()
            .map_err(|_| "Export storage is unavailable".to_string())?
            .abort(&export_id);
        Ok(())
    })
    .await
    .map_err(|error| format!("Export task failed: {error}"))?
}

/// Closes the staged file handle and hands it to [`present_file`] for platform-specific saving
/// (desktop Save As dialog) or sharing (future mobile share sheet).
#[tauri::command]
pub async fn finish_file_export(
    window: WebviewWindow,
    state: State<'_, ExportState>,
    export_id: String,
) -> Result<(), String> {
    let files = Arc::clone(&state.files);
    let file = spawn_blocking(move || {
        files
            .lock()
            .map_err(|_| "Export storage is unavailable".to_string())?
            .finish(&export_id)
    })
    .await
    .map_err(|error| format!("Export task failed: {error}"))??;
    present_file(&window, &state, file).await
}

/// Shared entry point for Rust-generated exports (such as `resvg::render_image` PNGs) so they
/// reuse the same native presentation and error-dialog flow as web exports.
///
/// On desktop, the bytes are already in Rust memory so this prompts with `tauri-plugin-dialog`
/// and writes directly to the chosen path without chunking or staging a temporary file. On
/// non-desktop targets it stages a temporary file first so mobile share sheets can receive a
/// file path via [`present_file`].
pub async fn export_bytes(
    window: &WebviewWindow,
    filename: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    ensure_platform_supported()?;
    let state = window.state::<ExportState>();

    #[cfg(desktop)]
    {
        let safe_filename = prepare_filename(filename)?;
        let _presentation = state.presentation.lock().await;
        if let Some(destination) = pick_save_destination(window, &safe_filename).await? {
            spawn_blocking(move || std::fs::write(&destination, bytes))
                .await
                .map_err(|error| format!("Export task failed: {error}"))?
                .map_err(|error| format!("Could not save the exported file: {error}"))?;
        }
        Ok(())
    }

    #[cfg(not(desktop))]
    {
        let files = Arc::clone(&state.files);
        let filename = filename.to_owned();
        let file = spawn_blocking(move || {
            let mut files = files
                .lock()
                .map_err(|_| "Export storage is unavailable".to_string())?;
            let id = files.begin(&filename)?;
            for chunk in bytes.chunks(MAX_CHUNK_SIZE) {
                files.append(&id, chunk)?;
            }
            files.finish(&id)
        })
        .await
        .map_err(|error| format!("Export task failed: {error}"))??;
        present_file(window, &state, file).await
    }
}

#[cfg(desktop)]
async fn pick_save_destination(
    window: &WebviewWindow,
    filename: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let (sender, mut receiver) = channel(1);
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_file_name(filename)
        .save_file(move |path| {
            let _ = sender.try_send(path);
        });
    match receiver
        .recv()
        .await
        .ok_or("The file save window closed unexpectedly")?
    {
        Some(destination) => destination
            .into_path()
            .map(Some)
            .map_err(|error| error.to_string()),
        None => Ok(None),
    }
}

/// Unified native presentation boundary, serialized via `state.presentation` so modal dialogs
/// never overlap.
///
/// Desktop moves or copies the staged file to the destination chosen with `tauri-plugin-dialog`;
/// iOS passes the staged file path to `UIActivityViewController` via `apple_ios::present_export`.
/// The staged directory is always removed via `Drop` afterwards.
async fn present_file(
    window: &WebviewWindow,
    state: &ExportState,
    file: ExportFile,
) -> Result<(), String> {
    let _presentation = state.presentation.lock().await;
    let outcome: Result<(), String> = async {
        #[cfg(desktop)]
        {
            if let Some(destination) = pick_save_destination(window, &file.filename).await? {
                let source = file.path.clone();
                spawn_blocking(move || move_staged_file(&source, &destination))
                    .await
                    .map_err(|error| format!("Export task failed: {error}"))??;
            }
            Ok(())
        }
        #[cfg(target_os = "ios")]
        {
            let (sender, mut receiver) = channel(1);
            crate::apple_ios::present_export(window.clone(), file.path.clone(), move |result| {
                let _ = sender.try_send(result);
            })
            .map_err(|error| error.to_string())?;
            let _ = receiver
                .recv()
                .await
                .ok_or("The sharing window closed unexpectedly")??;
            Ok(())
        }
        #[cfg(not(any(desktop, target_os = "ios")))]
        {
            let _ = (window, &file);
            Err("Native file export is not supported on this platform yet".to_string())
        }
    }
    .await;
    let _ = spawn_blocking(move || drop(file)).await;
    if let Err(error) = &outcome {
        let _ = show_error_dialog(window, error.clone()).await;
    }
    outcome
}

pub async fn report_error(window: &WebviewWindow, message: String) -> Result<(), String> {
    let state = window.state::<ExportState>();
    let _presentation = state.presentation.lock().await;
    show_error_dialog(window, message).await
}

async fn show_error_dialog(window: &WebviewWindow, message: String) -> Result<(), String> {
    let (sender, mut receiver) = channel(1);
    window
        .dialog()
        .message(message)
        .title("Export failed")
        .kind(MessageDialogKind::Error)
        .show(move |_| {
            let _ = sender.try_send(());
        });
    receiver
        .recv()
        .await
        .ok_or_else(|| "The error dialog closed unexpectedly".to_string())
}
