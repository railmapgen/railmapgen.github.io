/**
 * Apple App Store In-App Purchase (IAP) frontend orchestration.
 *
 * ## Quick Primer for Readers New to Apple IAP (StoreKit 2)
 * - **Product ID**: Identifier configured in App Store Connect (mapped by `rmg-server` to our
 *   subscription tiers: `RMP_CLOUD`, `RMP_EXPORT`, or both as `ultimate`).
 * - **Signed Transaction (JWS)**: Cryptographically signed proof of payment issued by StoreKit 2
 *   on the iOS device. Because client devices cannot be trusted alone, we forward this JWS to
 *   `rmg-server`, which verifies Apple's signature and grants entitlements to the logged-in account.
 * - **Verify-before-Finish & Recovery**: StoreKit keeps every paid transaction in an "unfinished"
 *   queue until the app explicitly calls `finish()`. We ONLY call `finish()` AFTER `rmg-server`
 *   confirms delivery (`finishAllowed: true`). If the app crashes, loses network, or a purchase is
 *   approved asynchronously (e.g. Ask to Buy), the transaction stays unfinished in StoreKit so
 *   `installAppleSubscriptions()` automatically retries delivery later without double-charging.
 * - **Environment Matching (`PRODUCTION` vs `SANDBOX`)**: App Store builds produce `PRODUCTION`
 *   transactions; TestFlight and Xcode builds produce `SANDBOX` transactions. We cross-check the
 *   device's native environment against `rmg-server`'s `allowedEnvironments` before starting a
 *   purchase, restore, or recovery so Sandbox receipts never hit a production-only server.
 *
 * ## End-to-End Architecture & Flow
 * ```text
 *                 UI (`ApplePurchaseSection`) / App Startup (`src/index.tsx`)
 *                   |                       |                          |
 *     browse prices |         buy / restore |                          | startup / account switch /
 *     (login opt.)  v                       v                          | foreground / native event
 *         loadAppleProducts()   purchaseAppleSubscription()            v
 *                   |           restoreAppleSubscriptions()    installAppleSubscriptions()
 *                   |                       |                          |
 *                   |             [purchaseInProgress lock]     hasPendingTransactions?
 *                   |                       |                          | (yes)
 *                   |                       +------------+-------------+
 *                   |                                    v
 *                   |                              loadContext()
 *                   |                       1) GET /apple/iap/context
 *                   |                       2) native `configuration` check
 *                   |                       3) match device env vs server allowlist
 *                   v                                    |
 *         native `products`                     native `purchase` / `restore` / `recover`
 *         (localized prices)                             | (returns signed JWS transactions)
 *                                                        v
 *                                               deliverTransactions()
 *                                       +----------------------------------+
 *                                       | for each transaction:            |
 *                                       |   POST /apple/iap/transactions   |
 *                                       |   require `finishAllowed = true` |
 *                                       |   native `finish` transaction    |
 *                                       +----------------+-----------------+
 *                                                        v
 *                                      Update Redux `activeSubscriptions` +
 *                                      broadcast `SUBSCRIPTION_REDEEMED` event
 * ```
 *
 * All native StoreKit calls go through `window.webkit.messageHandlers.rmtSubscriptions`, which is
 * backed by `tauri/gen/apple/Sources/railmapgen/Subscriptions.swift`.
 */
import rmgRuntime, { logger } from '@railmapgen/rmg-runtime';
import type { RootStore } from '../redux';
import {
    ActiveSubscriptions,
    defaultActiveSubscriptions,
    fetchSubscription,
    logout,
    setActiveSubscriptions,
} from '../redux/account/account-slice';
import { apiFetch, checkTokenAndRefresh } from './api';
import { API_ENDPOINT, APISubscription } from './constants';
import { SUBSCRIPTION_REDEEMED } from './subscription-redemption';

export type AppleEnvironment = 'PRODUCTION' | 'SANDBOX';

export interface AppleConfiguration {
    channel: 'stable' | 'testflight';
    environment: AppleEnvironment;
    environmentSource?: 'appTransaction' | 'development';
}

export interface AppleErrorDiagnostic {
    domain: string;
    code: number;
    message: string;
}

const APPLE_STORE_APP_DOMAIN = 'RailMapToolkit.StoreKit';

/**
 * Error raised when the native StoreKit bridge replies with a structured diagnostic payload.
 * Messages from our own `RailMapToolkit.StoreKit` domain are safe to show directly to users;
 * raw Apple/StoreKit framework errors are replaced with a friendly generic message while
 * preserving `domain`, `code`, and `nativeMessage` for debugging.
 */
export class AppleStoreError extends Error {
    readonly domain: string;
    readonly code: number;
    readonly nativeMessage: string;

    constructor(diagnostic: AppleErrorDiagnostic) {
        super(
            diagnostic.domain === APPLE_STORE_APP_DOMAIN && diagnostic.message
                ? diagnostic.message
                : 'Unable to connect to the App Store. Please try again.'
        );
        this.name = 'AppleStoreError';
        this.domain = diagnostic.domain;
        this.code = diagnostic.code;
        this.nativeMessage = diagnostic.message;
    }
}

export interface AppleSubscriptionBridge {
    postMessage(message: Record<string, unknown>): Promise<unknown>;
}

/** Runtime type guard for structured error diagnostics returned by `Subscriptions.swift`. */
const isDiagnostic = (value: unknown): value is AppleErrorDiagnostic => {
    if (!value || typeof value !== 'object') return false;
    const error = value as AppleErrorDiagnostic;
    return typeof error.domain === 'string' && Number.isInteger(error.code) && typeof error.message === 'string';
};

/** Unwraps a native bridge reply, converting `{ error: ... }` payloads into thrown Errors. */
const unwrapReply = (reply: unknown): unknown => {
    if (reply && typeof reply === 'object' && 'error' in reply) {
        const error = (reply as { error: unknown }).error;
        if (isDiagnostic(error)) throw new AppleStoreError(error);
        throw new Error('Unable to connect to the App Store. Please try again.');
    }
    return reply;
};

/**
 * Returns the iOS `WKScriptMessageHandlerWithReply` bridge (`rmtSubscriptions`) wrapped with
 * automatic error unwrapping. Throws outside the `AppStore` runtime instance or when the native
 * handler is unavailable.
 */
export const getAppleSubscriptionBridge = (): AppleSubscriptionBridge => {
    const nativeWindow = window as unknown as {
        webkit?: { messageHandlers?: { rmtSubscriptions?: AppleSubscriptionBridge } };
    };
    const bridge = nativeWindow.webkit?.messageHandlers?.rmtSubscriptions;
    if (rmgRuntime.getInstance() !== 'AppStore' || !bridge) {
        throw new Error('App Store purchases are unavailable in this version.');
    }
    return {
        postMessage: async message => unwrapReply(await bridge.postMessage(message)),
    };
};

/**
 * Queries the native app for its distribution channel (`stable` | `testflight`) and active
 * StoreKit environment (`PRODUCTION` | `SANDBOX`), rejecting TestFlight builds that report
 * a non-Sandbox environment.
 */
export const getAppleConfiguration = async (bridge = getAppleSubscriptionBridge()): Promise<AppleConfiguration> => {
    const configuration = (await bridge.postMessage({ type: 'configuration' })) as AppleConfiguration | null;
    if (
        !configuration ||
        !['stable', 'testflight'].includes(configuration.channel) ||
        !['PRODUCTION', 'SANDBOX'].includes(configuration.environment)
    ) {
        throw new Error('The App Store payment environment could not be verified.');
    }
    if (configuration.channel === 'testflight' && configuration.environment !== 'SANDBOX') {
        throw new Error(
            'This TestFlight build only supports Sandbox purchases. Install it through TestFlight to continue.'
        );
    }
    return configuration;
};

export type AppleSubscriptionPlan = 'cloud' | 'export' | 'ultimate';

export interface ApplePlanProduct {
    productId: string;
    displayPrice?: string;
}

interface AppleTransaction {
    id: string;
    productID: string;
    signedTransaction: string;
    environment: AppleEnvironment;
}

interface PurchaseResult {
    status: 'purchased' | 'restored' | 'cancelled' | 'pending' | 'empty';
    transactions: AppleTransaction[];
}

interface SubscriptionContextProduct {
    productId: string;
    subscriptionTypes?: string[];
}

interface SubscriptionContext {
    enabled: boolean;
    loginRequired: boolean;
    products: SubscriptionContextProduct[];
    allowedEnvironments: AppleEnvironment[];
}

interface TransactionDelivery {
    environment: AppleEnvironment;
    deliveryStatus: 'DELIVERED' | 'WITHHELD';
    finishAllowed: boolean;
    entitlements?: {
        subscriptions?: APISubscription[];
    };
}

/** Maps a server product's `subscriptionTypes` (`RMP_CLOUD` / `RMP_EXPORT`) to a UI plan tier. */
const matchProductPlan = (product: SubscriptionContextProduct): AppleSubscriptionPlan | undefined => {
    const types = product.subscriptionTypes ?? [];
    const hasCloud = types.includes('RMP_CLOUD');
    const hasExport = types.includes('RMP_EXPORT');
    if (hasCloud && hasExport) return 'ultimate';
    if (hasCloud) return 'cloud';
    if (hasExport) return 'export';
    return undefined;
};

/** Thrown when `rmg-server` responds with HTTP 429 during IAP verification. */
class SubscriptionRateLimitError extends Error {
    constructor() {
        super('Too many App Store verification requests. Please try again later.');
    }
}

/** Thrown when App Store IAP is disabled or has no matching product configured on the server. */
class SubscriptionUnavailableError extends Error {
    constructor() {
        super('App Store subscriptions are not available yet. Please try again later.');
    }
}

/**
 * Asserts that a user is logged in and (when `expectedUserId` is given) still on the same account.
 * Called before and after async StoreKit/network steps so a mid-flight logout or account switch
 * cannot deliver a purchase to the wrong account.
 */
const requireAccountSession = (store: RootStore, expectedUserId?: number) => {
    const { isLoggedIn, id, token } = store.getState().account;
    if (!isLoggedIn || id === undefined || !token) throw new Error('Login status expired.');
    if (expectedUserId !== undefined && id !== expectedUserId) {
        throw new Error('Your account changed. Please try again.');
    }
    return { id, token };
};

/**
 * Validates an IAP API response for the expected account session, translating 401 into logout,
 * 429 into `SubscriptionRateLimitError`, and other non-OK statuses into user-facing errors.
 */
const readResponse = async (response: Response, store: RootStore, userId: number) => {
    requireAccountSession(store, userId);
    if (response.status === 401) {
        store.dispatch(logout());
        throw new Error('Login status expired.');
    }
    if (response.status === 429) throw new SubscriptionRateLimitError();
    if (!response.ok) {
        const error = await response.json().catch(() => null);
        const message = typeof error?.message === 'string' && error.message ? error.message : undefined;
        throw new Error(message || 'Unable to verify your App Store purchase. Please try again.');
    }
    return response.json();
};

/**
 * Sends an authenticated API request with timeout: proactively refreshes an expiring access token
 * before the call, and retries once with a forced refresh if the server responds with HTTP 401.
 */
const authorizedFetch = async (
    store: RootStore,
    userId: number,
    endpoint: API_ENDPOINT,
    init: RequestInit,
    timeoutMs = 15000
): Promise<Response> => {
    if (store.getState().account.refreshToken) {
        await checkTokenAndRefresh(store);
    }
    const { token } = requireAccountSession(store, userId);
    const response = await apiFetch(endpoint, { ...init, signal: AbortSignal.timeout(timeoutMs) }, token);
    if (response.status === 401 && store.getState().account.refreshToken) {
        requireAccountSession(store, userId);
        await checkTokenAndRefresh(store, true);
        const { token: refreshedToken } = requireAccountSession(store, userId);
        return apiFetch(endpoint, { ...init, signal: AbortSignal.timeout(timeoutMs) }, refreshedToken);
    }
    return response;
};

/**
 * Shared pre-flight step for purchase, restore, and recovery:
 * 1. Fetches enabled App Store products and allowed environments from `rmg-server`.
 * 2. Queries the native app's StoreKit environment (`PRODUCTION` or `SANDBOX`).
 * 3. Verifies the local environment is permitted by the server before touching StoreKit.
 */
const loadContext = async (store: RootStore, bridge: AppleSubscriptionBridge) => {
    const { id } = requireAccountSession(store);
    const response = await authorizedFetch(store, id, API_ENDPOINT.APPLE_IAP_CONTEXT, {});
    const context = (await readResponse(response, store, id)) as SubscriptionContext;
    if (!context.enabled || context.loginRequired || !context.products.length) {
        throw new SubscriptionUnavailableError();
    }
    const configuration = await getAppleConfiguration(bridge);
    requireAccountSession(store, id);
    if (!context.allowedEnvironments.includes(configuration.environment)) {
        throw new Error('The subscription server environment does not match the App Store environment.');
    }
    return {
        userId: id,
        products: context.products,
        productIDs: context.products.map(product => product.productId),
        allowedEnvironments: [configuration.environment],
    };
};

/**
 * Loads the App Store product catalog for the subscription dialog and enriches each plan tier
 * with StoreKit's localized `displayPrice`. Works both when logged in and logged out so users can
 * inspect prices before signing in; falls back gracefully if StoreKit pricing cannot be fetched.
 */
export const loadAppleProducts = async (
    store: RootStore
): Promise<Partial<Record<AppleSubscriptionPlan, ApplePlanProduct>>> => {
    const bridge = getAppleSubscriptionBridge();
    const { isLoggedIn, id } = store.getState().account;
    const response =
        isLoggedIn && id !== undefined
            ? await authorizedFetch(store, id, API_ENDPOINT.APPLE_IAP_CONTEXT, {})
            : await apiFetch(API_ENDPOINT.APPLE_IAP_CONTEXT, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return {};
    const context = (await response.json().catch(() => null)) as SubscriptionContext | null;
    if (!context?.enabled || !context.products?.length) return {};

    const productIDs: string[] = [];
    const planProducts: Partial<Record<AppleSubscriptionPlan, ApplePlanProduct>> = {};
    for (const product of context.products) {
        productIDs.push(product.productId);
        const plan = matchProductPlan(product);
        if (plan && !planProducts[plan]) planProducts[plan] = { productId: product.productId };
    }
    if (!productIDs.length) return {};

    try {
        const reply = (await bridge.postMessage({ type: 'products', productIDs })) as {
            products?: { id: string; displayPrice: string }[];
        } | null;
        const prices = new Map((reply?.products ?? []).map(item => [item.id, item.displayPrice]));
        for (const plan of Object.keys(planProducts) as AppleSubscriptionPlan[]) {
            const entry = planProducts[plan];
            const displayPrice = entry ? prices.get(entry.productId) : undefined;
            if (entry && displayPrice) entry.displayPrice = displayPrice;
        }
    } catch (error) {
        logger.warn('Could not load App Store product prices:', error);
    }
    return planProducts;
};

/** Writes the server's authoritative active subscription list directly into Redux state. */
const applyEntitlements = (store: RootStore, subscriptions: APISubscription[]) => {
    const active = structuredClone(defaultActiveSubscriptions);
    for (const subscription of subscriptions) {
        if (subscription.type in active) {
            active[subscription.type as keyof ActiveSubscriptions] =
                subscription.expires as ActiveSubscriptions[keyof ActiveSubscriptions];
        }
    }
    store.dispatch(setActiveSubscriptions(active));
};

/**
 * Verifies and delivers one or more signed StoreKit transactions to `rmg-server`, then finishes
 * each verified transaction in StoreKit.
 *
 * Key guarantees:
 * - Uses a 90s timeout per transaction so slow Apple receipt verification does not abort early.
 * - Calls native `finish` ONLY when the server returns `finishAllowed: true`; otherwise the
 *   transaction remains unfinished in StoreKit so background recovery can retry later.
 * - Stops immediately on HTTP 429 rate-limit responses to avoid hammering the verification API.
 * - Updates Redux entitlements (and broadcasts `SUBSCRIPTION_REDEEMED` to child apps when at least
 *   one transaction reached `DELIVERED`) once the loop finishes.
 */
const deliverTransactions = async (
    store: RootStore,
    userId: number,
    transactions: AppleTransaction[],
    bridge: AppleSubscriptionBridge
) => {
    let delivered = false;
    let latestSubscriptions: APISubscription[] | undefined;
    let needsRefresh = false;
    let deliveryError: unknown;

    for (const transaction of transactions) {
        try {
            requireAccountSession(store, userId);
            const response = await authorizedFetch(
                store,
                userId,
                API_ENDPOINT.APPLE_IAP_TRANSACTIONS,
                {
                    method: 'POST',
                    body: JSON.stringify({ signedTransactionInfo: transaction.signedTransaction }),
                },
                90000
            );
            const result = (await readResponse(response, store, userId)) as TransactionDelivery;
            if (!result.finishAllowed) {
                throw new Error('Unable to verify your App Store purchase. Please try again.');
            }
            needsRefresh = true;
            if (result.deliveryStatus === 'DELIVERED') delivered = true;
            if (Array.isArray(result.entitlements?.subscriptions)) {
                latestSubscriptions = result.entitlements.subscriptions;
            }
            await bridge.postMessage({ type: 'finish', transactionIDs: [transaction.id] });
        } catch (error) {
            if (error instanceof SubscriptionRateLimitError) {
                deliveryError = error;
                break;
            }
            deliveryError ??= error;
        }
    }

    if (needsRefresh && store.getState().account.id === userId) {
        if (latestSubscriptions) {
            applyEntitlements(store, latestSubscriptions);
        } else {
            await store.dispatch(fetchSubscription());
        }
        if (delivered) rmgRuntime.postEvent(SUBSCRIPTION_REDEEMED, undefined);
    }
    if (deliveryError) throw deliveryError;
    return delivered;
};

/**
 * Mutual-exclusion state between user-initiated IAP actions (`purchase` / `restore`) and silent
 * background recovery (`installAppleSubscriptions`). If recovery triggers while a purchase/restore
 * is active, it defers via `resumeRecovery` and runs immediately after the interactive flow ends.
 */
let purchaseInProgress = false;
let resumeRecovery: (() => void) | null = null;

/** Releases the interactive IAP lock and triggers any deferred background recovery pass. */
const finishInteractiveOperation = () => {
    purchaseInProgress = false;
    const resume = resumeRecovery;
    resumeRecovery = null;
    resume?.();
};

/**
 * Starts an interactive StoreKit 2 purchase for the selected plan tier (`cloud` | `export` |
 * `ultimate`), then verifies and delivers the resulting transaction to `rmg-server`.
 *
 * @returns
 * - `'purchased'`: payment succeeded and `rmg-server` delivered the subscription
 * - `'withheld'`: StoreKit transaction finished, but server withheld delivery (e.g. duplicate)
 * - `'cancelled'`: user dismissed the Apple payment sheet
 * - `'pending'`: payment requires external approval (e.g. Ask to Buy); recovered later on approval
 * - `'busy'`: another interactive purchase or restore is already in progress
 */
export const purchaseAppleSubscription = async (
    store: RootStore,
    plan?: AppleSubscriptionPlan
): Promise<'purchased' | 'withheld' | 'cancelled' | 'pending' | 'busy'> => {
    if (purchaseInProgress) return 'busy';
    purchaseInProgress = true;
    try {
        const bridge = getAppleSubscriptionBridge();
        const { userId, products, productIDs, allowedEnvironments } = await loadContext(store, bridge);
        const productID = plan
            ? products.find(product => matchProductPlan(product) === plan)?.productId
            : productIDs[0];
        if (!productID) throw new SubscriptionUnavailableError();
        const result = (await bridge.postMessage({
            type: 'purchase',
            productID,
            allowedEnvironments,
        })) as PurchaseResult;
        if (result.status === 'cancelled' || result.status === 'pending') return result.status;
        if (result.status !== 'purchased' || !result.transactions?.length) {
            throw new Error('Unable to open App Store subscriptions.');
        }
        const delivered = await deliverTransactions(store, userId, result.transactions, bridge);
        return delivered ? 'purchased' : 'withheld';
    } finally {
        finishInteractiveOperation();
    }
};

/**
 * Runs an interactive "Restore Purchases" flow via StoreKit 2 (`AppStore.sync()` + unfinished /
 * restorable transactions) and submits any returned transactions to `rmg-server` for delivery.
 *
 * @returns `'restored'` if at least one transaction was delivered, `'empty'` if none were
 * delivered, or `'busy'` if another interactive IAP operation is already running.
 */
export const restoreAppleSubscriptions = async (store: RootStore): Promise<'restored' | 'empty' | 'busy'> => {
    if (purchaseInProgress) return 'busy';
    purchaseInProgress = true;
    try {
        const bridge = getAppleSubscriptionBridge();
        const { userId, productIDs, allowedEnvironments } = await loadContext(store, bridge);
        const result = (await bridge.postMessage({
            type: 'restore',
            productIDs,
            allowedEnvironments,
        })) as PurchaseResult;
        if (result.status === 'empty' || !result.transactions?.length) return 'empty';
        if (result.status !== 'restored') throw new Error('Unable to restore App Store purchases.');
        const delivered = await deliverTransactions(store, userId, result.transactions, bridge);
        return delivered ? 'restored' : 'empty';
    } finally {
        finishInteractiveOperation();
    }
};

/**
 * Installs a silent background recovery listener (called once at app startup in `src/index.tsx`)
 * that delivers any unfinished StoreKit transactions without showing a payment sheet.
 *
 * Triggers a lightweight `hasPendingTransactions` check — and only then loads server context and
 * runs `recover` + `deliverTransactions` — on four events:
 * 1. Initial app startup (if already logged in)
 * 2. Redux account login / user switch
 * 3. Page returning to foreground (`visibilitychange`)
 * 4. Native `Transaction.updates` emitting the `rmt-apple-transaction` window event
 *
 * Concurrent triggers are coalesced (`recovering` / `recoverAgain`) and deferred while an
 * interactive purchase or restore is active. Returns a cleanup function that unregisters listeners.
 */
export const installAppleSubscriptions = (store: RootStore) => {
    if (rmgRuntime.getInstance() !== 'AppStore') return () => {};
    let recovering = false;
    let recoverAgain = false;
    let disposed = false;

    const recover = async () => {
        if (disposed || !store.getState().account.isLoggedIn) return;
        if (purchaseInProgress) {
            recoverAgain = true;
            resumeRecovery = () => {
                if (!disposed && recoverAgain) {
                    recoverAgain = false;
                    void recover();
                }
            };
            return;
        }
        if (recovering) {
            recoverAgain = true;
            return;
        }
        recovering = true;
        try {
            const bridge = getAppleSubscriptionBridge();
            const pending = (await bridge.postMessage({ type: 'hasPendingTransactions' })) as {
                hasPendingTransactions?: boolean;
            } | null;
            if (!pending?.hasPendingTransactions || disposed || purchaseInProgress) return;
            const { userId, productIDs, allowedEnvironments } = await loadContext(store, bridge);
            if (disposed || purchaseInProgress) return;
            const result = (await bridge.postMessage({ type: 'recover', productIDs, allowedEnvironments })) as {
                transactions?: AppleTransaction[];
            } | null;
            if (!result?.transactions?.length || disposed || purchaseInProgress) return;
            await deliverTransactions(store, userId, result.transactions, bridge);
        } catch (error) {
            if (!(error instanceof SubscriptionUnavailableError)) {
                logger.warn('Could not recover App Store subscriptions:', error);
            }
        } finally {
            recovering = false;
            if (recoverAgain && !disposed && !purchaseInProgress) {
                recoverAgain = false;
                void recover();
            }
        }
    };

    let previousUserId = store.getState().account.id;
    const unsubscribe = store.subscribe(() => {
        const userId = store.getState().account.id;
        if (userId !== previousUserId) {
            previousUserId = userId;
            void recover();
        }
    });
    const onVisible = () => {
        if (document.visibilityState === 'visible') void recover();
    };
    window.addEventListener('rmt-apple-transaction', recover);
    document.addEventListener('visibilitychange', onVisible);
    void recover();

    return () => {
        disposed = true;
        resumeRecovery = null;
        unsubscribe();
        window.removeEventListener('rmt-apple-transaction', recover);
        document.removeEventListener('visibilitychange', onVisible);
    };
};
