// StoreKit 2 in-app purchase bridge (iOS only).
//
// Design rationale: Unlike file export and external browser routing (where Rust owns
// cross-platform logic or navigation hooks), StoreKit 2 is purely iOS-native with 7
// structured async operations and a background `Transaction.updates` stream. Using
// `WKScriptMessageHandlerWithReply` directly lets WebKit marshal JS objects/Promises
// natively without adding a pass-through Rust JSON FFI layer and `unsafe` callback
// memory management.
#if os(iOS)
import Foundation
import StoreKit
import UIKit
import WebKit

private func isBundledSubscriptionURL(_ url: URL?) -> Bool {
    guard let url, url.port == nil, url.user == nil, url.password == nil else { return false }
    return url.scheme?.lowercased() == "tauri" && url.host?.lowercased() == "localhost"
}

private let subscriptionBuildChannel: String = {
    let raw = Bundle.main.object(forInfoDictionaryKey: "RMTAppleChannel") as? String
    return raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "testflight" ? "testflight" : "stable"
}()

private typealias SubscriptionReply = (Any?, String?) -> Void

private func subscriptionErrorDetails(_ error: Error) -> [String: Any] {
    let native = error as NSError
    return [
        "domain": native.domain,
        "code": native.code,
        "message": native.localizedDescription,
    ]
}

private func replySubscriptionError(_ error: Error, reply: SubscriptionReply) {
    let details = subscriptionErrorDetails(error)
    NSLog("[RMTStoreKit] %@ (%d): %@", details["domain"] as? String ?? "", details["code"] as? Int ?? 0, details["message"] as? String ?? "")
    reply(["error": details], nil)
}

private func replySubscriptionError(_ message: String, code: Int, reply: SubscriptionReply) {
    let error = NSError(
        domain: "RailMapToolkit.StoreKit",
        code: code,
        userInfo: [NSLocalizedDescriptionKey: message]
    )
    replySubscriptionError(error, reply: reply)
}

private func subscriptionEnvironment(_ environment: AppStore.Environment) -> String? {
    switch environment {
    case .production:
        return "PRODUCTION"
    case .sandbox:
        return "SANDBOX"
    #if DEBUG
    case .xcode:
        return "SANDBOX"
    #endif
    default:
        return nil
    }
}

private func verifiedSubscriptionEnvironment() async throws -> String {
    let verification = try await AppTransaction.shared
    guard case .verified(let transaction) = verification else {
        throw SubscriptionError.unverifiedEnvironment
    }
    guard let environment = subscriptionEnvironment(transaction.environment) else {
        throw SubscriptionError.unverifiedEnvironment
    }
    if subscriptionBuildChannel == "testflight" {
        guard environment == "SANDBOX" else { throw SubscriptionError.testflightEnvironment }
    }
    return environment
}

private func resolveEnvironment(allowDevelopmentFallback: Bool = false) async throws -> (environment: String, source: String) {
    do {
        return (try await verifiedSubscriptionEnvironment(), "appTransaction")
    } catch {
        if let failure = error as? SubscriptionError, case .testflightEnvironment = failure {
            throw error
        }
        #if DEBUG
        if allowDevelopmentFallback {
            return ("SANDBOX", "development")
        }
        #endif
        throw error
    }
}

private func parseProductIDs(_ body: [String: Any]) -> [String]? {
    guard let ids = body["productIDs"] as? [String], !ids.isEmpty else { return nil }
    let trimmed = ids.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    guard trimmed.allSatisfy({ !$0.isEmpty }) else { return nil }
    var seen = Set<String>()
    return trimmed.filter { seen.insert($0).inserted }
}

private func transactionPayload(_ transaction: StoreKit.Transaction, _ signed: String) -> [String: String] {
    [
        "id": String(transaction.id),
        "productID": transaction.productID,
        "signedTransaction": signed,
        "environment": subscriptionEnvironment(transaction.environment) ?? "UNKNOWN",
    ]
}

@MainActor
@objc(RMTSubscriptions)
private final class RMTSubscriptions: NSObject, WKScriptMessageHandlerWithReply {
    static let shared = RMTSubscriptions()
    private let webViews = NSHashTable<WKWebView>.weakObjects()
    private var activeOperation = false
    private var updatesTask: Task<Void, Never>?

    func register(_ webView: WKWebView) {
        guard !webViews.contains(webView) else { return }
        webViews.add(webView)
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "rmtSubscriptions", contentWorld: .page)
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "rmtSubscriptions")
        startTransactionUpdates()
    }

    private func startTransactionUpdates() {
        guard updatesTask == nil else { return }
        updatesTask = Task { [weak self] in
            for await result in StoreKit.Transaction.updates {
                guard let self, case .verified(let transaction) = result,
                      transaction.productType == .nonRenewable else { continue }
                self.publishTransactionHint()
            }
        }
    }

    private func publishTransactionHint() {
        let script = "window.dispatchEvent(new Event('rmt-apple-transaction'));"
        for webView in webViews.allObjects where isBundledSubscriptionURL(webView.url) {
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              isBundledSubscriptionURL(message.frameInfo.request.url),
              let webView = message.webView,
              isBundledSubscriptionURL(webView.url),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            replySubscriptionError("App Store purchases are unavailable in this version.", code: 1, reply: replyHandler)
            return
        }

        switch type {
        case "hasPendingTransactions":
            Task {
                let expectedEnv = try? await resolveEnvironment(allowDevelopmentFallback: true).environment
                for await result in StoreKit.Transaction.unfinished {
                    guard case .verified(let transaction) = result,
                          transaction.productType == .nonRenewable,
                          let txEnv = subscriptionEnvironment(transaction.environment) else { continue }
                    if let expectedEnv, txEnv != expectedEnv { continue }
                    replyHandler(["hasPendingTransactions": true], nil)
                    return
                }
                replyHandler(["hasPendingTransactions": false], nil)
            }
        case "configuration":
            Task {
                do {
                    let resolved = try await resolveEnvironment(allowDevelopmentFallback: true)
                    replyHandler([
                        "channel": subscriptionBuildChannel,
                        "environment": resolved.environment,
                        "environmentSource": resolved.source,
                    ], nil)
                } catch {
                    replySubscriptionError(error, reply: replyHandler)
                }
            }
        case "products":
            fetchProducts(body, reply: replyHandler)
        case "purchase":
            purchase(body, webView: webView, reply: replyHandler)
        case "restore":
            restore(body, reply: replyHandler)
        case "recover":
            recover(body, reply: replyHandler)
        case "finish":
            finish(body, reply: replyHandler)
        default:
            replySubscriptionError("Unable to connect to the App Store. Please try again.", code: 5, reply: replyHandler)
        }
    }

    private func authorizeEnvironment(_ body: [String: Any]) async throws -> String {
        let resolved = try await resolveEnvironment(allowDevelopmentFallback: true)
        guard let allowed = body["allowedEnvironments"] as? [String], allowed.contains(resolved.environment) else {
            throw SubscriptionError.environmentNotAllowed
        }
        return resolved.environment
    }

    private func collectTransactions(
        includeEntitlements: Bool,
        requested: Set<String>,
        environment: String
    ) async -> [[String: String]] {
        var collected = [String: (Date, UInt64, [String: String])]()
        func accept(_ result: VerificationResult<StoreKit.Transaction>) {
            guard case .verified(let transaction) = result,
                  transaction.productType == .nonRenewable,
                  requested.contains(transaction.productID),
                  subscriptionEnvironment(transaction.environment) == environment else { return }
            collected[String(transaction.id)] = (
                transaction.purchaseDate,
                transaction.id,
                transactionPayload(transaction, result.jwsRepresentation)
            )
        }
        for await result in StoreKit.Transaction.unfinished {
            accept(result)
        }
        if includeEntitlements {
            for await result in StoreKit.Transaction.currentEntitlements {
                accept(result)
            }
        }
        return collected.values
            .sorted { ($0.0, $0.1) < ($1.0, $1.1) }
            .map(\.2)
    }

    private func fetchProducts(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard let orderedIDs = parseProductIDs(body) else {
            replySubscriptionError("The configured App Store in-app purchases are unavailable.", code: 3, reply: reply)
            return
        }
        Task {
            do {
                let fetched = try await Product.products(for: orderedIDs)
                let byID = Dictionary(fetched.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                let items: [[String: String]] = orderedIDs.compactMap { id in
                    guard let product = byID[id], product.type == .nonRenewable else { return nil }
                    return [
                        "id": product.id,
                        "displayName": product.displayName,
                        "description": product.description,
                        "displayPrice": product.displayPrice,
                    ]
                }
                reply(["products": items], nil)
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }

    private func purchase(_ body: [String: Any], webView: WKWebView, reply: @escaping SubscriptionReply) {
        guard !activeOperation else {
            replySubscriptionError("An App Store purchase operation is already in progress.", code: 6, reply: reply)
            return
        }
        guard let rawProductID = body["productID"] as? String else {
            replySubscriptionError("The configured App Store in-app purchases are unavailable.", code: 3, reply: reply)
            return
        }
        let productID = rawProductID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !productID.isEmpty else {
            replySubscriptionError("The configured App Store in-app purchases are unavailable.", code: 3, reply: reply)
            return
        }
        activeOperation = true
        Task { [self] in
            defer { activeOperation = false }
            do {
                let environment = try await authorizeEnvironment(body)
                let fetched = try await Product.products(for: [productID])
                guard let product = fetched.first(where: { $0.id == productID && $0.type == .nonRenewable }) else {
                    throw SubscriptionError.unavailableProducts
                }
                let result = try await presentPurchaseSheet(for: product, webView: webView)
                switch result {
                case .success(let verification):
                    guard case .verified(let transaction) = verification,
                          transaction.productType == .nonRenewable,
                          subscriptionEnvironment(transaction.environment) == environment,
                          transaction.productID == productID else {
                        throw SubscriptionError.unverifiedTransaction
                    }
                    let payload = transactionPayload(transaction, verification.jwsRepresentation)
                    reply(["status": "purchased", "transactions": [payload]], nil)
                case .userCancelled:
                    reply(["status": "cancelled", "transactions": []], nil)
                case .pending:
                    reply(["status": "pending", "transactions": []], nil)
                @unknown default:
                    throw SubscriptionError.unverifiedTransaction
                }
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }

    private func presentPurchaseSheet(
        for product: Product,
        webView: WKWebView
    ) async throws -> Product.PurchaseResult {
        if #available(iOS 17.0, *), let scene = webView.window?.windowScene {
            return try await product.purchase(confirmIn: scene)
        }
        return try await product.purchase()
    }

    private func restore(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard !activeOperation else {
            replySubscriptionError("An App Store purchase operation is already in progress.", code: 6, reply: reply)
            return
        }
        guard let ids = parseProductIDs(body) else {
            replySubscriptionError("The configured App Store in-app purchases are unavailable.", code: 3, reply: reply)
            return
        }
        activeOperation = true
        Task { [self] in
            defer { activeOperation = false }
            do {
                let environment = try await authorizeEnvironment(body)
                try await AppStore.sync()
                let sorted = await collectTransactions(
                    includeEntitlements: true,
                    requested: Set(ids),
                    environment: environment
                )
                reply(["status": sorted.isEmpty ? "empty" : "restored", "transactions": sorted], nil)
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }

    private func recover(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard let ids = parseProductIDs(body) else {
            replySubscriptionError("The configured App Store in-app purchases are unavailable.", code: 3, reply: reply)
            return
        }
        Task {
            do {
                let environment = try await authorizeEnvironment(body)
                let sorted = await collectTransactions(
                    includeEntitlements: false,
                    requested: Set(ids),
                    environment: environment
                )
                reply(["transactions": sorted], nil)
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }

    private func finish(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard let ids = body["transactionIDs"] as? [String] else {
            reply(["status": "finished"], nil)
            return
        }
        let requested = Set(ids.filter { UInt64($0) != nil })
        guard !requested.isEmpty else {
            reply(["status": "finished"], nil)
            return
        }
        Task {
            for await result in StoreKit.Transaction.unfinished {
                guard case .verified(let transaction) = result,
                      requested.contains(String(transaction.id)) else { continue }
                await transaction.finish()
            }
            reply(["status": "finished"], nil)
        }
    }
}

private enum SubscriptionError: Int, LocalizedError, CustomNSError {
    case unavailableProducts = 10
    case unverifiedEnvironment = 11
    case testflightEnvironment = 12
    case environmentNotAllowed = 13
    case unverifiedTransaction = 14

    static var errorDomain: String { "RailMapToolkit.StoreKit" }
    var errorCode: Int { rawValue }
    var errorUserInfo: [String: Any] {
        [NSLocalizedDescriptionKey: errorDescription ?? "Unable to connect to the App Store. Please try again."]
    }

    var errorDescription: String? {
        switch self {
        case .unavailableProducts:
            return "The configured App Store in-app purchases are unavailable."
        case .unverifiedEnvironment:
            return "The App Store payment environment could not be verified."
        case .testflightEnvironment:
            return "This TestFlight build only supports Sandbox purchases. Install it through TestFlight to continue."
        case .environmentNotAllowed:
            return "The subscription server environment does not match the App Store environment."
        case .unverifiedTransaction:
            return "The App Store transaction could not be verified."
        }
    }
}

/// Rust calls this on the platform UI thread after receiving the live WKWebView.
@_cdecl("RMTRegisterSubscriptionsWebView")
public func RMTRegisterSubscriptionsWebView(_ pointer: UnsafeMutableRawPointer?) {
    guard let pointer else { return }
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    if Thread.isMainThread {
        MainActor.assumeIsolated { RMTSubscriptions.shared.register(webView) }
    } else {
        DispatchQueue.main.async { RMTSubscriptions.shared.register(webView) }
    }
}
#endif
