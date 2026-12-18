//! Native file export commands shared across web sub-apps and Rust PNG rendering.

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
    #[cfg(desktop)]
    {
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        Err("Native file export is not supported on this platform yet".to_string())
    }
}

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
        #[cfg(not(desktop))]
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
