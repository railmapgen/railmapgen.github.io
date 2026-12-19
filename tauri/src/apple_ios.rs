//! Thin FFI wrappers over `tauri/gen/apple/Sources/railmapgen/AppleNative.swift` for iOS UIKit & CoreText.

use std::{
    ffi::{c_char, c_void, CStr, CString},
    path::PathBuf,
};

type ErrorCallback = extern "C" fn(*mut c_void, *const c_char);
type ExportCallback = extern "C" fn(*mut c_void, bool, *const c_char);

unsafe extern "C" {
    fn RMTConfigureViewport(webview: *mut c_void);
    fn RMTPresentBrowser(
        webview: *mut c_void,
        url: *const c_char,
        context: *mut c_void,
        callback: ErrorCallback,
    );
    fn RMTPresentExport(
        webview: *mut c_void,
        path: *const c_char,
        context: *mut c_void,
        callback: ExportCallback,
    );
    fn RMTCopySystemFontPaths() -> *mut c_char;
    fn RMTFreeCString(ptr: *mut c_char);
}

pub fn configure_viewport(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        unsafe { RMTConfigureViewport(webview.inner().cast()) };
    })
}

pub fn present_browser(
    webview: tauri::Webview,
    url: String,
    completion: impl FnOnce(Result<(), String>) + Send + 'static,
) -> tauri::Result<()> {
    let Ok(c_url) = CString::new(url) else {
        completion(Err("The browser URL contains a NUL byte".into()));
        return Ok(());
    };
    let boxed: Box<Box<dyn FnOnce(Result<(), String>) + Send>> = Box::new(Box::new(completion));
    let context = Box::into_raw(boxed).cast::<c_void>();

    extern "C" fn trampoline(context: *mut c_void, error: *const c_char) {
        let callback = unsafe { Box::from_raw(context.cast::<Box<dyn FnOnce(Result<(), String>) + Send>>()) };
        let result = if error.is_null() {
            Ok(())
        } else {
            Err(unsafe { CStr::from_ptr(error) }.to_string_lossy().into_owned())
        };
        callback(result);
    }

    let raw_ctx = context as usize;
    let result = webview.with_webview(move |native| {
        unsafe { RMTPresentBrowser(native.inner().cast(), c_url.as_ptr(), raw_ctx as *mut c_void, trampoline) };
    });
    if result.is_err() {
        drop(unsafe { Box::from_raw(raw_ctx as *mut Box<dyn FnOnce(Result<(), String>) + Send>) });
    }
    result
}

pub fn present_export(
    window: tauri::WebviewWindow,
    path: PathBuf,
    completion: impl FnOnce(Result<bool, String>) + Send + 'static,
) -> tauri::Result<()> {
    let Some(path_str) = path.to_str() else {
        completion(Err("The export path is not valid UTF-8".into()));
        return Ok(());
    };
    let Ok(c_path) = CString::new(path_str) else {
        completion(Err("The export path contains a NUL byte".into()));
        return Ok(());
    };
    let boxed: Box<Box<dyn FnOnce(Result<bool, String>) + Send>> = Box::new(Box::new(completion));
    let context = Box::into_raw(boxed).cast::<c_void>();

    extern "C" fn trampoline(context: *mut c_void, completed: bool, error: *const c_char) {
        let callback =
            unsafe { Box::from_raw(context.cast::<Box<dyn FnOnce(Result<bool, String>) + Send>>()) };
        let result = if error.is_null() {
            Ok(completed)
        } else {
            Err(unsafe { CStr::from_ptr(error) }.to_string_lossy().into_owned())
        };
        callback(result);
    }

    let raw_ctx = context as usize;
    let result = window.with_webview(move |native| {
        unsafe { RMTPresentExport(native.inner().cast(), c_path.as_ptr(), raw_ctx as *mut c_void, trampoline) };
    });
    if result.is_err() {
        drop(unsafe { Box::from_raw(raw_ctx as *mut Box<dyn FnOnce(Result<bool, String>) + Send>) });
    }
    result
}

pub fn system_font_paths() -> Result<Vec<PathBuf>, String> {
    let raw = unsafe { RMTCopySystemFontPaths() };
    if raw.is_null() {
        return Err("CoreText provided no usable iOS system font file URLs".to_string());
    }
    let text = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
    unsafe { RMTFreeCString(raw) };
    let paths: Vec<PathBuf> = text
        .lines()
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .collect();
    if paths.is_empty() {
        return Err("CoreText provided no usable iOS system font file URLs".to_string());
    }
    Ok(paths)
}
