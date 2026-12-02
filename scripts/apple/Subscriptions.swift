import Foundation
import StoreKit
import WebKit

#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

private func isBundledSubscriptionURL(_ url: URL?) -> Bool {
    guard let url, url.port == nil, url.user == nil, url.password == nil else { return false }
    return url.scheme?.lowercased() == "tauri" && url.host?.lowercased() == "localhost"
}

#if RMT_TESTFLIGHT
private let subscriptionBuildChannel = "testflight"
#else
private let subscriptionBuildChannel = "stable"
#endif

private typealias SubscriptionReply = (Any?, String?) -> Void

/// Keep StoreKit's error identity without exposing userInfo, receipts or JWS.
private func subscriptionErrorDetails(_ error: Error) -> [String: Any] {
    let native = error as NSError
    var underlying = [[String: Any]]()
    var current = native.userInfo[NSUnderlyingErrorKey] as? NSError
    var visited = Set([ObjectIdentifier(native)])
    while let nested = current, underlying.count < 4 {
        guard visited.insert(ObjectIdentifier(nested)).inserted else { break }
        underlying.append([
            "domain": nested.domain, "code": nested.code, "message": nested.localizedDescription,
        ])
        current = nested.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return [
        "domain": native.domain, "code": native.code, "message": native.localizedDescription,
        "underlying": underlying,
    ]
}

private func logSubscriptionError(_ error: Error) {
    guard let data = try? JSONSerialization.data(withJSONObject: subscriptionErrorDetails(error), options: [.sortedKeys]),
          let description = String(data: data, encoding: .utf8) else { return }
    NSLog("[RMTStoreKit] %@", description)
}

private func replySubscriptionError(_ error: Error, reply: SubscriptionReply) {
    logSubscriptionError(error)
    reply(["error": subscriptionErrorDetails(error)], nil)
}

private func replySubscriptionError(_ message: String, code: Int, reply: SubscriptionReply) {
    let error = NSError(domain: "RailMapToolkit.StoreKit", code: code,
                        userInfo: [NSLocalizedDescriptionKey: message])
    replySubscriptionError(error, reply: reply)
}

@available(iOS 16.0, macOS 13.0, *)
private func subscriptionEnvironment(_ environment: AppStore.Environment) -> String? {
    switch environment {
    case .production: return "PRODUCTION"
    case .sandbox: return "SANDBOX"
    default: return nil
    }
}

@available(iOS 16.0, macOS 13.0, *)
private func verifiedSubscriptionEnvironment(refresh: Bool = false) async throws -> String {
    let verification = refresh ? try await AppTransaction.refresh() : try await AppTransaction.shared
    guard case .verified(let transaction) = verification else {
        if case .unverified(_, let error) = verification {
            throw NSError(domain: "RailMapToolkit.StoreKit", code: 8, userInfo: [
                NSLocalizedDescriptionKey: SubscriptionError.unverifiedEnvironment.localizedDescription,
                NSUnderlyingErrorKey: error,
            ])
        }
        throw SubscriptionError.unverifiedEnvironment
    }
    guard let environment = subscriptionEnvironment(transaction.environment) else {
        throw SubscriptionError.unverifiedEnvironment
    }
    // Apple's distribution determines the real StoreKit environment. A beta
    // build must never initiate a purchase if it was installed in production.
    #if RMT_TESTFLIGHT
    guard environment == "SANDBOX" else { throw SubscriptionError.testflightEnvironment }
    #endif
    return environment
}

@available(iOS 16.0, macOS 13.0, *)
private func subscriptionConfiguration(refreshOnFailure: Bool = false) async throws -> [String: String] {
    do {
        let environment = try await verifiedSubscriptionEnvironment()
        return ["channel": subscriptionBuildChannel, "environment": environment, "environmentSource": "appTransaction"]
    } catch {
        if let failure = error as? SubscriptionError, case .testflightEnvironment = failure { throw error }
        if refreshOnFailure {
            // Only explicit user actions (purchase/restore) may trigger an App Store refresh prompt.
            logSubscriptionError(error)
            let environment = try await verifiedSubscriptionEnvironment(refresh: true)
            return ["channel": subscriptionBuildChannel, "environment": environment, "environmentSource": "appTransaction"]
        }
        #if RMT_DEVELOPMENT
        // A verified production install remains invalid for a TestFlight build.
        // This Debug hint reports incomplete local StoreKit setup; purchasing
        // still requires a real, verified App Store environment and transaction.
        logSubscriptionError(error)
        return ["channel": subscriptionBuildChannel, "environment": "SANDBOX", "environmentSource": "development"]
        #else
        throw error
        #endif
    }
}

/// The handler is deliberately registered in the page world, but accepts requests
/// only from the bundled top frame. Child applications use the host's existing
/// redemption entry point rather than gaining their own payment bridge.
@available(iOS 14.0, macOS 11.0, *)
@MainActor
@objc(RMTSubscriptions)
private final class RMTSubscriptions: NSObject, WKScriptMessageHandlerWithReply {
    static let shared = RMTSubscriptions()
    private let webViews = NSHashTable<WKWebView>.weakObjects()
    private var deliveredTransactionIDs = Set<String>()
    private var activeOperation = false
    private var updatesTask: Task<Void, Never>?

    func register(_ webView: WKWebView) {
        guard !webViews.contains(webView) else { return }
        webViews.add(webView)
        webView.configuration.userContentController.addScriptMessageHandler(
            self, contentWorld: .page, name: "rmtSubscriptions"
        )
        if #available(iOS 16.0, macOS 13.0, *) {
            startTransactionUpdates()
        }
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func startTransactionUpdates() {
        guard updatesTask == nil else { return }
        // Observe approvals and renewals without querying app configuration or
        // the backend. A hint grants no access to signed transactions or finish.
        updatesTask = Task { [weak self] in
            for await result in StoreKit.Transaction.updates {
                guard let self, case .verified(let transaction) = result,
                      transaction.productType == .nonRenewable else { continue }
                self.publishTransactionHint()
            }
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
            replySubscriptionError("Subscriptions are only available to the bundled application.", code: 1, reply: replyHandler)
            return
        }
        guard #available(iOS 16.0, macOS 13.0, *) else {
            replySubscriptionError("App Store subscriptions require iOS 16 or macOS 13 or later.", code: 2, reply: replyHandler)
            return
        }
        switch type {
        case "hasPendingTransactions":
            Task {
                // Best-effort non-prompting environment filter so stale transactions from another
                // environment (e.g. Sandbox leftover after installing a Production build) do not
                // cause repeated foreground refresh loops.
                let expectedEnvironment = try? await verifiedSubscriptionEnvironment(refresh: false)
                for await result in StoreKit.Transaction.unfinished {
                    guard case .verified(let transaction) = result,
                          transaction.productType == .nonRenewable,
                          let txEnv = subscriptionEnvironment(transaction.environment) else { continue }
                    if let expectedEnvironment, txEnv != expectedEnvironment { continue }
                    replyHandler(["hasPendingTransactions": true], nil)
                    return
                }
                replyHandler(["hasPendingTransactions": false], nil)
            }
        case "configuration":
            let refreshOnFailure = (body["refreshOnFailure"] as? Bool) == true
            Task {
                do {
                    replyHandler(try await subscriptionConfiguration(refreshOnFailure: refreshOnFailure), nil)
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
            guard let ids = body["productIDs"] as? [String], !ids.isEmpty,
                  ids.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
                replySubscriptionError("No App Store subscription products have been configured.", code: 3, reply: replyHandler)
                return
            }
            Task {
                do {
                    let environment = try await authorizeEnvironment(body)
                    startTransactionUpdates()
                    let requested = Set(ids)
                    let expectedToken = (body["appAccountToken"] as? String).flatMap(UUID.init(uuidString:))
                    var transactions = [String: (Date, UInt64, [String: String])]()
                    for await result in StoreKit.Transaction.unfinished {
                        guard case .verified(let transaction) = result,
                              transaction.productType == .nonRenewable,
                              requested.contains(transaction.productID),
                              subscriptionEnvironment(transaction.environment) == environment else { continue }
                        if let expectedToken, let token = transaction.appAccountToken, token != expectedToken {
                            continue
                        }
                        transactions[String(transaction.id)] = (
                            transaction.purchaseDate,
                            transaction.id,
                            transactionPayload(transaction, result.jwsRepresentation)
                        )
                    }
                    deliveredTransactionIDs.formUnion(transactions.keys)
                    let sorted = transactions.values
                        .sorted { ($0.0, $0.1) < ($1.0, $1.1) }
                        .map(\.2)
                    replyHandler(["transactions": sorted], nil)
                } catch {
                    replySubscriptionError(error, reply: replyHandler)
                }
            }
        case "finish":
            guard let ids = body["transactionIDs"] as? [String], !ids.isEmpty,
                  ids.allSatisfy({ UInt64($0) != nil && deliveredTransactionIDs.contains($0) }) else {
                replySubscriptionError("Only transactions submitted for verification can be finished.", code: 4, reply: replyHandler)
                return
            }
            Task {
                let requested = Set(ids)
                for await result in StoreKit.Transaction.unfinished {
                    guard case .verified(let transaction) = result,
                          requested.contains(String(transaction.id)) else { continue }
                    await transaction.finish()
                }
                deliveredTransactionIDs.subtract(requested)
                replyHandler(["status": "finished"], nil)
            }
        default:
            replySubscriptionError("Unknown App Store subscription request.", code: 5, reply: replyHandler)
        }
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func authorizeEnvironment(_ body: [String: Any], refreshOnFailure: Bool = false) async throws -> String {
        let environment: String
        do {
            environment = try await verifiedSubscriptionEnvironment()
        } catch {
            guard refreshOnFailure else { throw error }
            if let failure = error as? SubscriptionError, case .testflightEnvironment = failure { throw error }
            // Called only by explicit user actions (purchase/restore). Authentication
            // prompts must not be triggered by startup or background recovery.
            logSubscriptionError(error)
            environment = try await verifiedSubscriptionEnvironment(refresh: true)
        }
        guard let allowed = body["allowedEnvironments"] as? [String], allowed == [environment] else {
            throw SubscriptionError.environmentNotAllowed
        }
        return environment
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func publishTransactionHint() {
        let script = "window.dispatchEvent(new Event('rmt-apple-transaction'));"
        for webView in webViews.allObjects where isBundledSubscriptionURL(webView.url) {
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func fetchProducts(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard let ids = body["productIDs"] as? [String], !ids.isEmpty,
              ids.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
            replySubscriptionError("No App Store subscription products have been configured.", code: 3, reply: reply)
            return
        }
        var seen = Set<String>()
        let orderedIDs = ids.filter { seen.insert($0).inserted }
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

    @available(iOS 16.0, macOS 13.0, *)
    private func purchase(
        _ body: [String: Any], webView: WKWebView,
        reply: @escaping SubscriptionReply
    ) {
        guard !activeOperation else {
            replySubscriptionError("An App Store purchase operation is already in progress.", code: 6, reply: reply)
            return
        }
        guard let rawProductID = body["productID"] as? String else {
            replySubscriptionError("No App Store subscription products have been configured.", code: 3, reply: reply)
            return
        }
        let productID = rawProductID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !productID.isEmpty else {
            replySubscriptionError("No App Store subscription products have been configured.", code: 3, reply: reply)
            return
        }
        activeOperation = true
        Task { [self] in
            defer { activeOperation = false }
            do {
                let environment = try await authorizeEnvironment(body, refreshOnFailure: true)
                startTransactionUpdates()
                let fetched = try await Product.products(for: [productID])
                guard let product = fetched.first(where: { $0.id == productID && $0.type == .nonRenewable }) else {
                    throw SubscriptionError.unavailableProducts
                }
                let appAccountToken = (body["appAccountToken"] as? String).flatMap(UUID.init(uuidString:))
                let result = try await presentPurchaseSheet(for: product, webView: webView, appAccountToken: appAccountToken)
                switch result {
                case .success(let verification):
                    guard case .verified(let transaction) = verification else {
                        if case .unverified(_, let error) = verification {
                            throw NSError(domain: "RailMapToolkit.StoreKit", code: 9, userInfo: [
                                NSLocalizedDescriptionKey: SubscriptionError.unverifiedTransaction.localizedDescription,
                                NSUnderlyingErrorKey: error,
                            ])
                        }
                        throw SubscriptionError.unverifiedTransaction
                    }
                    guard transaction.productType == .nonRenewable,
                          subscriptionEnvironment(transaction.environment) == environment,
                          transaction.productID == productID else {
                        throw SubscriptionError.unverifiedTransaction
                    }
                    let payload = transactionPayload(transaction, verification.jwsRepresentation)
                    deliveredTransactionIDs.insert(String(transaction.id))
                    reply(["status": "purchased", "transactions": [payload]], nil)
                case .userCancelled:
                    reply(["status": "cancelled", "transactions": []], nil)
                case .pending:
                    reply(["status": "pending", "transactions": []], nil)
                @unknown default:
                    throw SubscriptionError.unknownPurchaseResult
                }
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func presentPurchaseSheet(
        for product: Product,
        webView: WKWebView,
        appAccountToken: UUID? = nil
    ) async throws -> Product.PurchaseResult {
        var options = Set<Product.PurchaseOption>()
        if let appAccountToken {
            options.insert(.appAccountToken(appAccountToken))
        }
        #if os(iOS)
        if #available(iOS 17.0, *), let scene = webView.window?.windowScene {
            return try await product.purchase(confirmIn: scene, options: options)
        }
        return try await product.purchase(options: options)
        #elseif os(macOS)
        if #available(macOS 15.2, *), let window = webView.window {
            return try await product.purchase(confirmIn: window, options: options)
        }
        return try await product.purchase(options: options)
        #endif
    }

    @available(iOS 16.0, macOS 13.0, *)
    private func restore(_ body: [String: Any], reply: @escaping SubscriptionReply) {
        guard !activeOperation else {
            replySubscriptionError("An App Store purchase operation is already in progress.", code: 6, reply: reply)
            return
        }
        guard let ids = body["productIDs"] as? [String], !ids.isEmpty,
              ids.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
            replySubscriptionError("No App Store subscription products have been configured.", code: 3, reply: reply)
            return
        }
        activeOperation = true
        Task { [self] in
            defer { activeOperation = false }
            do {
                let environment = try await authorizeEnvironment(body, refreshOnFailure: true)
                startTransactionUpdates()
                try await AppStore.sync()
                let requested = Set(ids)
                var transactions = [String: (Date, UInt64, [String: String])]()
                for await result in StoreKit.Transaction.unfinished {
                    guard case .verified(let transaction) = result,
                          transaction.productType == .nonRenewable,
                          requested.contains(transaction.productID),
                          subscriptionEnvironment(transaction.environment) == environment else { continue }
                    transactions[String(transaction.id)] = (
                        transaction.purchaseDate,
                        transaction.id,
                        transactionPayload(transaction, result.jwsRepresentation)
                    )
                }
                for await result in StoreKit.Transaction.currentEntitlements {
                    guard case .verified(let transaction) = result,
                          transaction.productType == .nonRenewable,
                          requested.contains(transaction.productID),
                          subscriptionEnvironment(transaction.environment) == environment else { continue }
                    transactions[String(transaction.id)] = (
                        transaction.purchaseDate,
                        transaction.id,
                        transactionPayload(transaction, result.jwsRepresentation)
                    )
                }
                if transactions.isEmpty {
                    reply(["status": "empty", "transactions": []], nil)
                    return
                }
                deliveredTransactionIDs.formUnion(transactions.keys)
                let sorted = transactions.values
                    .sorted { ($0.0, $0.1) < ($1.0, $1.1) }
                    .map(\.2)
                reply(["status": "restored", "transactions": sorted], nil)
            } catch {
                replySubscriptionError(error, reply: reply)
            }
        }
    }
}

@available(iOS 16.0, macOS 13.0, *)
private func transactionPayload(_ transaction: StoreKit.Transaction, _ signed: String) -> [String: String] {
    ["id": String(transaction.id), "productID": transaction.productID, "signedTransaction": signed,
     "environment": subscriptionEnvironment(transaction.environment) ?? "UNKNOWN"]
}

@available(iOS 16.0, macOS 13.0, *)
private enum SubscriptionError: Int, LocalizedError, CustomNSError {
    case unavailableProducts = 10
    case unverifiedEnvironment = 11
    case testflightEnvironment = 12
    case environmentNotAllowed = 13
    case unverifiedTransaction = 14
    case unknownPurchaseResult = 15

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
        case .unknownPurchaseResult:
            return "The App Store returned an unknown purchase result."
        }
    }
}

/// Rust calls this on the platform UI thread after receiving the live WKWebView.
@_cdecl("RMTRegisterSubscriptionsWebView")
public func RMTRegisterSubscriptionsWebView(_ pointer: UnsafeMutableRawPointer?) {
    guard let pointer, #available(iOS 14.0, macOS 11.0, *) else { return }
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    MainActor.assumeIsolated { RMTSubscriptions.shared.register(webView) }
}
