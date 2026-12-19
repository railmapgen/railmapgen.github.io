#[cfg(target_os = "ios")]
mod apple_browser;
#[cfg(target_os = "ios")]
mod apple_ios;
mod file_export;
mod file_export_files;
mod fonts;
#[cfg(target_os = "ios")]
mod ios_assets;
mod resvg;
mod svg_transform;
#[cfg(desktop)]
mod updater;
#[cfg(desktop)]
mod updater_download;

#[cfg(target_os = "ios")]
unsafe extern "C" {
    fn RMTRegisterSubscriptionsWebView(webview: *mut std::ffi::c_void);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![
            resvg::render_image,
            file_export::begin_file_export,
            file_export::append_file_export,
            file_export::finish_file_export,
            file_export::abort_file_export,
            #[cfg(target_os = "ios")]
            apple_browser::open_url,
        ]);

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    #[cfg(target_os = "ios")]
    let builder = builder.plugin(apple_browser::init());

    #[cfg(target_os = "ios")]
    let builder = {
        use std::{
            sync::Mutex,
            time::{Duration, Instant},
        };

        const RECOVERY_COOLDOWN: Duration = Duration::from_secs(10);
        let last_recovery = Mutex::new(None::<Instant>);
        // Reload the WKWebView if iOS Jetsam terminates the WebContent process while
        // keeping the host app alive; throttle reloads to avoid an OOM crash loop.
        builder.on_web_content_process_terminate(move |webview| {
            let should_reload = {
                let mut guard = last_recovery.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                match *guard {
                    Some(previous) if now.duration_since(previous) < RECOVERY_COOLDOWN => false,
                    _ => {
                        *guard = Some(now);
                        true
                    }
                }
            };
            if should_reload {
                if let Err(error) = webview.reload() {
                    eprintln!("Could not reload terminated WebView: {error}");
                }
            }
        })
    };

    let context = tauri::generate_context!();
    #[cfg(target_os = "ios")]
    let context = {
        let mut context = context;
        context.set_assets(Box::new(ios_assets::BundleAssets::default()));
        context
    };

    let builder = builder.setup(|app| {
        file_export::setup(app)?;
        #[cfg(target_os = "ios")]
        {
            let window =
                tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                    .build()?;
            apple_ios::configure_viewport(&window)?;
            window.with_webview(|webview| {
                unsafe { RMTRegisterSubscriptionsWebView(webview.inner().cast()) };
            })?;
        }
        #[cfg(desktop)]
        updater::spawn_check(app.handle().clone());
        Ok(())
    });

    builder
        .run(context)
        .expect("error while running tauri application");
}
