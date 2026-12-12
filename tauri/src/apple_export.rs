//! Apple exports share a single presentation queue across iframe downloads and iOS PNG exports.

use std::sync::{Arc, Mutex};

use tauri::{
    async_runtime::{channel, spawn_blocking, Mutex as AsyncMutex},
    ipc::{InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
    Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::apple_export_files::{ExportFile, ExportFiles};
#[cfg(target_os = "ios")]
use crate::apple_export_files::MAX_CHUNK_SIZE;

pub struct ExportState {
    files: Arc<Mutex<ExportFiles>>,
    presentation: AsyncMutex<()>,
}

pub fn init() -> TauriPlugin<tauri::Wry> {
    Builder::new("apple-export")
        .js_init_script_on_all_frames(include_str!("apple-export.js"))
        .setup(|app, _| {
            let root = app.path().app_cache_dir()?.join("native-exports");
            let files = ExportFiles::new(root)
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            app.manage(ExportState {
                files: Arc::new(Mutex::new(files)),
                presentation: AsyncMutex::new(()),
            });
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn begin_file_export(
    state: State<'_, ExportState>,
    filename: String,
) -> Result<String, String> {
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

#[cfg(target_os = "ios")]
pub async fn export_bytes(
    window: &WebviewWindow,
    filename: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let state = window.state::<ExportState>();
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

async fn present_file(
    window: &WebviewWindow,
    state: &ExportState,
    file: ExportFile,
) -> Result<(), String> {
    let _presentation = state.presentation.lock().await;
    let outcome = async {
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
        }
        #[cfg(target_os = "macos")]
        {
            let (sender, mut receiver) = channel(1);
            window
                .dialog()
                .file()
                .set_parent(window)
                .set_file_name(&file.filename)
                .save_file(move |path| {
                    let _ = sender.try_send(path);
                });
            if let Some(destination) = receiver
                .recv()
                .await
                .ok_or("The file save window closed unexpectedly")?
            {
                let path = destination.into_path().map_err(|error| error.to_string())?;
                let source = file.path.clone();
                spawn_blocking(move || std::fs::copy(&source, &path).map(|_| ()))
                    .await
                    .map_err(|error| error.to_string())?
                    .map_err(|error| format!("Could not save the exported file: {error}"))?;
            }
        }
        Ok(())
    }
    .await;
    let _ = spawn_blocking(move || drop(file)).await;
    outcome
}

#[tauri::command]
pub async fn show_file_export_error(window: WebviewWindow, message: String) -> Result<(), String> {
    report_error(&window, message).await
}

pub async fn report_error(window: &WebviewWindow, message: String) -> Result<(), String> {
    let state = window.state::<ExportState>();
    let _presentation = state.presentation.lock().await;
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
