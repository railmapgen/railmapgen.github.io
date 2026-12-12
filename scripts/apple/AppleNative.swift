#if os(iOS)
import CoreText
import Foundation
import SafariServices
import UIKit
import WebKit

private typealias ErrorCallback = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void
private typealias ExportCallback = @convention(c) (UnsafeMutableRawPointer?, Bool, UnsafePointer<CChar>?) -> Void

private func invokeError(
    _ callback: ErrorCallback?,
    _ context: UnsafeMutableRawPointer?,
    _ message: String?
) {
    guard let callback else { return }
    if let message {
        message.withCString { callback(context, $0) }
    } else {
        callback(context, nil)
    }
}

private func invokeExport(
    _ callback: ExportCallback?,
    _ context: UnsafeMutableRawPointer?,
    _ completed: Bool,
    _ message: String?
) {
    guard let callback else { return }
    if let message {
        message.withCString { callback(context, completed, $0) }
    } else {
        callback(context, completed, nil)
    }
}

private struct PresenterError: Error {
    let message: String
}

@MainActor
private func topPresenter(for webView: WKWebView) -> Result<UIViewController, PresenterError> {
    guard let window = webView.window else {
        return .failure(PresenterError(message: "The application window is not attached"))
    }
    guard var presenter = window.rootViewController else {
        return .failure(PresenterError(message: "The application has no presentation controller"))
    }
    while let presented = presenter.presentedViewController {
        presenter = presented
    }
    if presenter.isBeingDismissed || presenter.isBeingPresented || presenter.viewIfLoaded?.window == nil {
        return .failure(PresenterError(message: "The application is not ready to present a controller"))
    }
    return .success(presenter)
}

/// Keep the WebView edge-to-edge and register it with RMTSceneDelegate.
@_cdecl("RMTConfigureViewport")
public func RMTConfigureViewport(_ webViewPtr: UnsafeMutableRawPointer?) {
    guard let webViewPtr, Thread.isMainThread else { return }
    let webView = Unmanaged<WKWebView>.fromOpaque(webViewPtr).takeUnretainedValue()
    MainActor.assumeIsolated {
        let mask: UIView.AutoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.autoresizingMask = mask
        if let parent = webView.superview {
            parent.autoresizingMask = mask
            if let host = parent.superview {
                parent.frame = host.bounds
            }
            webView.frame = parent.bounds
        }
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if let sceneDelegate = NSClassFromString("RMTSceneDelegate") as? NSObject.Type {
            let selector = NSSelectorFromString("registerWebView:")
            if sceneDelegate.responds(to: selector) {
                _ = sceneDelegate.perform(selector, with: webView)
            }
        }
    }
}

/// Present SFSafariViewController on the live WebView's UIKit main thread.
/// Always invokes `callback` exactly once on every exit path.
@_cdecl("RMTPresentBrowser")
public func RMTPresentBrowser(
    _ webViewPtr: UnsafeMutableRawPointer?,
    _ urlCStr: UnsafePointer<CChar>?,
    _ context: UnsafeMutableRawPointer?,
    _ callback: (@convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void)?
) {
    guard Thread.isMainThread else {
        invokeError(callback, context, "The browser must run on the UIKit main thread")
        return
    }
    guard let webViewPtr, let urlCStr else {
        invokeError(callback, context, "Invalid browser request")
        return
    }
    let urlString = String(cString: urlCStr)
    guard let url = URL(string: urlString) else {
        invokeError(callback, context, "The browser URL is invalid")
        return
    }
    let webView = Unmanaged<WKWebView>.fromOpaque(webViewPtr).takeUnretainedValue()
    MainActor.assumeIsolated {
        guard let window = webView.window, var presenter = window.rootViewController else {
            invokeError(callback, context, "The application window is not ready")
            return
        }
        while true {
            if presenter is SFSafariViewController && !presenter.isBeingDismissed {
                invokeError(callback, context, nil)
                return
            }
            guard let next = presenter.presentedViewController else { break }
            presenter = next
        }
        if presenter.isBeingDismissed || presenter.isBeingPresented || presenter.viewIfLoaded?.window == nil {
            invokeError(callback, context, "The application is not ready to open a browser")
            return
        }
        let safari = SFSafariViewController(url: url)
        presenter.present(safari, animated: true, completion: nil)
        invokeError(callback, context, nil)
    }
}

/// Present UIActivityViewController for a staged file on the UIKit main thread.
/// Always invokes `callback` exactly once (on early error or after sheet dismissal).
@_cdecl("RMTPresentExport")
public func RMTPresentExport(
    _ webViewPtr: UnsafeMutableRawPointer?,
    _ pathCStr: UnsafePointer<CChar>?,
    _ context: UnsafeMutableRawPointer?,
    _ callback: (@convention(c) (UnsafeMutableRawPointer?, Bool, UnsafePointer<CChar>?) -> Void)?
) {
    guard Thread.isMainThread else {
        invokeExport(callback, context, false, "The share sheet must run on the UIKit main thread")
        return
    }
    guard let webViewPtr, let pathCStr else {
        invokeExport(callback, context, false, "Invalid export request")
        return
    }
    let path = String(cString: pathCStr)
    guard FileManager.default.fileExists(atPath: path) else {
        invokeExport(callback, context, false, "The exported file is no longer available")
        return
    }
    let webView = Unmanaged<WKWebView>.fromOpaque(webViewPtr).takeUnretainedValue()
    MainActor.assumeIsolated {
        let presenter: UIViewController
        switch topPresenter(for: webView) {
        case .success(let controller):
            presenter = controller
        case .failure(let error):
            invokeExport(callback, context, false, error.message)
            return
        }

        let fileURL = URL(fileURLWithPath: path)
        let controller = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let popover = controller.popoverPresentationController {
            let anchor = presenter.viewIfLoaded ?? webView
            popover.sourceView = anchor
            popover.sourceRect = CGRect(
                x: anchor.bounds.midX,
                y: anchor.bounds.midY,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }

        var completedOnce = false
        controller.completionWithItemsHandler = { _, completed, _, error in
            guard !completedOnce else { return }
            completedOnce = true
            invokeExport(callback, context, completed, error?.localizedDescription)
        }
        presenter.present(controller, animated: true, completion: nil)
    }
}

/// Return newline-separated absolute paths of installed iOS system fonts via CoreText.
/// Caller must release the returned pointer with `RMTFreeCString`.
@_cdecl("RMTCopySystemFontPaths")
public func RMTCopySystemFontPaths() -> UnsafeMutablePointer<CChar>? {
    let collection = CTFontCollectionCreateFromAvailableFonts(nil)
    guard let descriptors = CTFontCollectionCreateMatchingFontDescriptors(collection) as? [CTFontDescriptor] else {
        return nil
    }
    var paths = Set<String>()
    for descriptor in descriptors {
        if let url = CTFontDescriptorCopyAttribute(descriptor, kCTFontURLAttribute) as? URL,
           url.isFileURL {
            paths.insert(url.path)
        }
    }
    guard !paths.isEmpty else { return nil }
    return strdup(paths.sorted().joined(separator: "\n"))
}

@_cdecl("RMTFreeCString")
public func RMTFreeCString(_ pointer: UnsafeMutablePointer<CChar>?) {
    free(pointer)
}
#endif
