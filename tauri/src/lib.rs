mod file_export;
mod file_export_files;
mod resvg;
mod svg_transform;
mod updater;
mod updater_download;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            file_export::setup(app)?;
            updater::spawn_check(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            resvg::render_image,
            file_export::begin_file_export,
            file_export::append_file_export,
            file_export::finish_file_export,
            file_export::abort_file_export,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
