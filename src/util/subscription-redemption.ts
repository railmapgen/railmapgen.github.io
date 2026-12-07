import rmgRuntime, { logger } from '@railmapgen/rmg-runtime';
import type { RootStore } from '../redux';
import { fetchSubscription, logout } from '../redux/account/account-slice';
import { setAccountPage, setIsRedeemModalOpen, setMenuOpen, setMenuView } from '../redux/app/app-slice';
import {
    AppleEnvironment,
    AppleSubscriptionBridge,
    apiFetch,
    checkTokenAndRefresh,
    createTimeoutSignal,
    getAppleConfiguration,
    getAppleSubscriptionBridge,
} from './api';
import { API_ENDPOINT, FRAME_ID_PREFIX } from './constants';

// Shared wire names with RMP; both apps use the existing runtime channel.
export const OPEN_SUBSCRIPTION_REDEMPTION = 'OPEN_SUBSCRIPTION_REDEMPTION';
export const SUBSCRIPTION_REDEEMED = 'SUBSCRIPTION_REDEEMED';

export const registerSubscriptionRedemption = (store: RootStore) => {
    rmgRuntime.onMessage(OPEN_SUBSCRIPTION_REDEMPTION, (_data, frameId) => {
        const { app, account } = store.getState();
        if (app.isPrimary !== true || app.isTerminated || !frameId) return;
        if (!app.openedTabs.some(tab => FRAME_ID_PREFIX + tab.id === frameId)) return;
        if (!(document.getElementById(frameId) instanceof HTMLIFrameElement)) return;

        store.dispatch(setMenuOpen(true));
        store.dispatch(setMenuView('account'));
        store.dispatch(setAccountPage('login'));
        store.dispatch(setIsRedeemModalOpen(account.isLoggedIn));
        rmgRuntime.toggleNavMenu(true);

        if (!account.isLoggedIn) {
            requestAnimationFrame(() => document.getElementById('rmt-login-email')?.focus());
        }
    });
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

interface AppleStoreProductReply {
    id: string;
    displayPrice: string;
}

interface TransactionDelivery {
    environment: AppleEnvironment;
    deliveryStatus: 'DELIVERED' | 'WITHHELD';
    finishAllowed: boolean;
}

const matchProductPlan = (product: SubscriptionContextProduct): AppleSubscriptionPlan | undefined => {
    const types = Array.isArray(product.subscriptionTypes) ? product.subscriptionTypes : [];
    const hasCloud = types.includes('RMP_CLOUD');
    const hasExport = types.includes('RMP_EXPORT');
    if (hasCloud && hasExport) return 'ultimate';
    if (hasCloud) return 'cloud';
    if (hasExport) return 'export';
    const id = product.productId.toLowerCase();
    if (id.includes('ultimate')) return 'ultimate';
    if (id.includes('cloud')) return 'cloud';
    if (id.includes('export')) return 'export';
    return undefined;
};

class SubscriptionRateLimitError extends Error {
    constructor() {
        super('Too many App Store verification requests. Please try again later.');
    }
}

class SubscriptionUnavailableError extends Error {
    constructor() {
        super('App Store subscriptions are not available yet. Please try again later.');
    }
}

class SubscriptionRecoverySupersededError extends Error {}

const accountSession = (store: RootStore) => {
    const { isLoggedIn, id, token } = store.getState().account;
    if (!isLoggedIn || id === undefined || !token) throw new Error('Login status expired.');
    return { id, token };
};

const assertAccount = (store: RootStore, userId: number) => {
    const session = accountSession(store);
    if (session.id !== userId) throw new Error('Your account changed. Please try again.');
    return session;
};

const readResponse = async (response: Response, store: RootStore, userId: number) => {
    assertAccount(store, userId);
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

const fetchWithTimeout = async (
    endpoint: API_ENDPOINT,
    init: RequestInit,
    token: string | undefined,
    timeoutMs: number
) => {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
        return await apiFetch(endpoint, { ...init, signal }, token);
    } finally {
        cleanup();
    }
};

const authorizedFetch = async (
    store: RootStore,
    userId: number,
    endpoint: API_ENDPOINT,
    init: RequestInit,
    options: { assertCurrent?: () => void; skipPreCheck?: boolean; timeoutMs?: number } = {}
): Promise<Response> => {
    const { assertCurrent = () => {}, skipPreCheck = false, timeoutMs = 15000 } = options;
    if (!skipPreCheck && store.getState().account.refreshToken) {
        await checkTokenAndRefresh(store);
        assertCurrent();
    }
    const { token } = assertAccount(store, userId);
    const response = await fetchWithTimeout(endpoint, init, token, timeoutMs);
    assertCurrent();
    if (response.status === 401 && store.getState().account.refreshToken) {
        assertAccount(store, userId);
        await checkTokenAndRefresh(store, true);
        assertCurrent();
        const { token: refreshedToken } = assertAccount(store, userId);
        const retry = await fetchWithTimeout(endpoint, init, refreshedToken, timeoutMs);
        assertCurrent();
        return retry;
    }
    return response;
};

const loadContext = async (
    store: RootStore,
    bridge: AppleSubscriptionBridge,
    options: { assertCurrent?: () => void; refreshOnFailure?: boolean; skipPreCheck?: boolean } = {}
) => {
    const { assertCurrent = () => {}, refreshOnFailure = false, skipPreCheck = false } = options;
    const { id } = accountSession(store);
    // An existing account server can operate without IAP routes. Check its
    // capability before authorizing purchases or loading signed transactions.
    const response = await authorizedFetch(
        store,
        id,
        API_ENDPOINT.APPLE_IAP_CONTEXT,
        {},
        { assertCurrent, skipPreCheck, timeoutMs: 15000 }
    );
    if (response.status === 404) throw new SubscriptionUnavailableError();
    const context: SubscriptionContext = await readResponse(response, store, id);
    if (!context.enabled || context.loginRequired !== false || !context.products?.length) {
        throw new SubscriptionUnavailableError();
    }
    const productIDs = context.products.map(product => product.productId);
    if (productIDs.some(productID => typeof productID !== 'string' || !productID.trim())) {
        throw new Error('App Store subscriptions are not available yet. Please try again later.');
    }
    if (
        !Array.isArray(context.allowedEnvironments) ||
        !context.allowedEnvironments.length ||
        context.allowedEnvironments.some(environment => !['PRODUCTION', 'SANDBOX'].includes(environment))
    ) {
        throw new Error('The subscription server environment does not match the App Store environment.');
    }
    const configuration = await getAppleConfiguration(bridge, { refreshOnFailure });
    assertCurrent();
    assertAccount(store, id);
    if (!context.allowedEnvironments.includes(configuration.environment)) {
        throw new Error('The subscription server environment does not match the App Store environment.');
    }
    return {
        userId: id,
        products: context.products,
        productIDs,
        configuration,
        allowedEnvironments: [configuration.environment],
    };
};

export const loadAppleProducts = async (
    store: RootStore
): Promise<Partial<Record<AppleSubscriptionPlan, ApplePlanProduct>>> => {
    const bridge = getAppleSubscriptionBridge();
    if (store.getState().account.isLoggedIn && store.getState().account.refreshToken) {
        await checkTokenAndRefresh(store);
    }
    const { isLoggedIn, token } = store.getState().account;
    const response = await fetchWithTimeout(API_ENDPOINT.APPLE_IAP_CONTEXT, {}, isLoggedIn ? token : undefined, 15000);
    if (!response.ok) return {};
    const context = (await response.json().catch(() => null)) as SubscriptionContext | null;
    if (!context?.enabled || !Array.isArray(context.products) || !context.products.length) return {};

    const productIDs: string[] = [];
    const planProducts: Partial<Record<AppleSubscriptionPlan, ApplePlanProduct>> = {};
    for (const product of context.products) {
        if (typeof product.productId !== 'string' || !product.productId.trim()) continue;
        productIDs.push(product.productId);
        const plan = matchProductPlan(product);
        if (plan && !planProducts[plan]) planProducts[plan] = { productId: product.productId };
    }
    if (!productIDs.length) return {};

    try {
        const reply = (await bridge.postMessage({ type: 'products', productIDs })) as {
            products?: unknown;
        } | null;
        if (Array.isArray(reply?.products)) {
            const prices = new Map<string, string>();
            for (const item of reply.products) {
                if (
                    item &&
                    typeof item === 'object' &&
                    typeof (item as AppleStoreProductReply).id === 'string' &&
                    typeof (item as AppleStoreProductReply).displayPrice === 'string' &&
                    (item as AppleStoreProductReply).displayPrice
                ) {
                    prices.set((item as AppleStoreProductReply).id, (item as AppleStoreProductReply).displayPrice);
                }
            }
            for (const plan of Object.keys(planProducts) as AppleSubscriptionPlan[]) {
                const entry = planProducts[plan];
                const displayPrice = entry ? prices.get(entry.productId) : undefined;
                if (entry && displayPrice) entry.displayPrice = displayPrice;
            }
        }
    } catch (error) {
        logger.warn('Could not load App Store product prices:', error);
    }
    return planProducts;
};

const isTransaction = (value: unknown): value is AppleTransaction => {
    if (!value || typeof value !== 'object') return false;
    const transaction = value as AppleTransaction;
    return (
        typeof transaction.id === 'string' &&
        !!transaction.id &&
        typeof transaction.productID === 'string' &&
        typeof transaction.signedTransaction === 'string' &&
        !!transaction.signedTransaction &&
        ['PRODUCTION', 'SANDBOX'].includes(transaction.environment)
    );
};

const validateTransactions = (transactions: unknown, environment: AppleEnvironment, productIDs: string[]) => {
    if (!Array.isArray(transactions) || !transactions.every(isTransaction)) {
        throw new Error('Unable to verify your App Store purchase. Please try again.');
    }
    if (transactions.some(transaction => transaction.environment !== environment)) {
        throw new Error('The App Store purchase environment does not match this build.');
    }
    if (transactions.some(transaction => !productIDs.includes(transaction.productID))) {
        throw new Error('Unable to verify your App Store purchase. Please try again.');
    }
    return transactions;
};

const deliverTransactions = async (
    store: RootStore,
    userId: number,
    transactions: AppleTransaction[],
    assertCurrent = () => {},
    isDisposed = () => false
) => {
    let delivered = false;
    let refreshNeeded = false;
    let deliveryError: unknown;
    let supersededError: unknown;
    for (const transaction of transactions) {
        try {
            assertCurrent();
            assertAccount(store, userId);
            const response = await authorizedFetch(
                store,
                userId,
                API_ENDPOINT.APPLE_IAP_TRANSACTIONS,
                {
                    method: 'POST',
                    body: JSON.stringify({ signedTransactionInfo: transaction.signedTransaction }),
                },
                // Certificate checks alone can take 30 seconds on the server.
                { assertCurrent, timeoutMs: 90000 }
            );
            const result = (await readResponse(response, store, userId)) as TransactionDelivery | null;
            assertCurrent();
            if (result?.environment !== transaction.environment) {
                throw new Error('The subscription server environment does not match the App Store environment.');
            }
            if (result.finishAllowed !== true || !['DELIVERED', 'WITHHELD'].includes(result.deliveryStatus)) {
                throw new Error('Your purchase is awaiting verification. Please try restoring purchases later.');
            }
            refreshNeeded = true;
            delivered ||= result.deliveryStatus === 'DELIVERED';
            // The server can canonicalize restored IDs. Finish the local proof's ID.
            await getAppleSubscriptionBridge().postMessage({ type: 'finish', transactionIDs: [transaction.id] });
        } catch (error) {
            if (error instanceof SubscriptionRecoverySupersededError) {
                supersededError = error;
                break;
            }
            if (error instanceof SubscriptionRateLimitError) {
                deliveryError = error;
                break;
            }
            // One conflicting subscription chain must not block other restored purchases.
            deliveryError ??= error;
        }
        assertAccount(store, userId);
    }
    if (refreshNeeded && !isDisposed()) {
        // Once a transaction has been delivered and finished for userId, do not let
        // a visibilitychange generation bump drop the local subscription refresh.
        assertAccount(store, userId);
        if (store.getState().account.refreshToken) {
            await checkTokenAndRefresh(store);
            assertAccount(store, userId);
        }
        if (!isDisposed()) {
            await store.dispatch(fetchSubscription());
            assertAccount(store, userId);
            if (delivered && !isDisposed()) rmgRuntime.postEvent(SUBSCRIPTION_REDEEMED, undefined);
        }
    }
    if (deliveryError) throw deliveryError;
    if (supersededError) throw supersededError;
    return delivered;
};

let purchaseInProgress = false;
let activeRecoveryDelivery: Promise<boolean> | null = null;
let resumeRecoveryAfterPurchase: (() => void) | null = null;

const finishInteractiveOperation = () => {
    purchaseInProgress = false;
    const resume = resumeRecoveryAfterPurchase;
    resumeRecoveryAfterPurchase = null;
    resume?.();
};

export const purchaseAppleSubscription = async (
    store: RootStore,
    plan?: AppleSubscriptionPlan
): Promise<'purchased' | 'withheld' | 'cancelled' | 'pending' | 'busy'> => {
    if (purchaseInProgress) return 'busy';
    purchaseInProgress = true;
    try {
        if (activeRecoveryDelivery) await activeRecoveryDelivery.catch(() => {});
        const bridge = getAppleSubscriptionBridge();
        const { userId, configuration, products, productIDs, allowedEnvironments } = await loadContext(store, bridge, {
            refreshOnFailure: true,
        });
        assertAccount(store, userId);
        const productID = plan
            ? products.find(product => matchProductPlan(product) === plan)?.productId
            : productIDs[0];
        if (!productID) throw new SubscriptionUnavailableError();
        const result = (await bridge.postMessage({
            type: 'purchase',
            productID,
            allowedEnvironments,
        })) as PurchaseResult;
        if (!result || !['purchased', 'cancelled', 'pending'].includes(result.status)) {
            throw new Error('Unable to open App Store subscriptions.');
        }
        if (result.status === 'cancelled' || result.status === 'pending') return result.status;
        const transactions = validateTransactions(result.transactions, configuration.environment, [productID]);
        const delivered = await deliverTransactions(store, userId, transactions);
        return delivered ? 'purchased' : 'withheld';
    } finally {
        finishInteractiveOperation();
    }
};

export const restoreAppleSubscriptions = async (store: RootStore): Promise<'restored' | 'empty' | 'busy'> => {
    if (purchaseInProgress) return 'busy';
    purchaseInProgress = true;
    try {
        if (activeRecoveryDelivery) await activeRecoveryDelivery.catch(() => {});
        const bridge = getAppleSubscriptionBridge();
        const { userId, configuration, productIDs, allowedEnvironments } = await loadContext(store, bridge, {
            refreshOnFailure: true,
        });
        assertAccount(store, userId);
        const result = (await bridge.postMessage({
            type: 'restore',
            productIDs,
            allowedEnvironments,
        })) as PurchaseResult;
        if (!result || !['restored', 'empty'].includes(result.status)) {
            throw new Error('Unable to restore App Store purchases.');
        }
        if (result.status === 'empty' || !result.transactions?.length) return 'empty';
        const transactions = validateTransactions(result.transactions, configuration.environment, productIDs);
        const delivered = await deliverTransactions(store, userId, transactions);
        return delivered ? 'restored' : 'empty';
    } finally {
        finishInteractiveOperation();
    }
};

/** Recover unfinished purchases on demand without opening a payment UI. */
export const installAppleSubscriptions = (store: RootStore) => {
    if (rmgRuntime.getInstance() !== 'AppStore') return () => {};
    let recovering = false;
    let recoverAgain = false;
    let refreshBeforeRecovery = false;
    let recoveryGeneration = 0;
    let disposed = false;
    let ownResumeCallback: (() => void) | null = null;
    const scheduleAfterPurchase = () => {
        recoverAgain = true;
        const resume = () => {
            if (!disposed && recoverAgain) {
                recoverAgain = false;
                void recover();
            }
        };
        ownResumeCallback = resume;
        resumeRecoveryAfterPurchase = resume;
    };
    const recover = async () => {
        if (disposed || !store.getState().account.isLoggedIn) return;
        if (purchaseInProgress) {
            scheduleAfterPurchase();
            return;
        }
        if (recovering) {
            recoverAgain = true;
            return;
        }
        recovering = true;
        const generation = recoveryGeneration;
        const assertCurrentRecovery = () => {
            if (disposed || generation !== recoveryGeneration) throw new SubscriptionRecoverySupersededError();
        };
        try {
            const { id: initialUserId } = accountSession(store);
            const forceRefresh = refreshBeforeRecovery;
            refreshBeforeRecovery = false;
            // Most launches have nothing to recover. Check StoreKit's unfinished
            // queue before refreshing credentials or contacting the IAP backend.
            const bridge = getAppleSubscriptionBridge();
            const pending = (await bridge.postMessage({ type: 'hasPendingTransactions' })) as {
                hasPendingTransactions?: unknown;
            } | null;
            assertCurrentRecovery();
            assertAccount(store, initialUserId);
            if (purchaseInProgress) {
                scheduleAfterPurchase();
                return;
            }
            if (typeof pending?.hasPendingTransactions !== 'boolean') {
                throw new Error('Unable to check unfinished App Store purchases.');
            }
            if (!pending.hasPendingTransactions) return;
            // Foreground recovery must wait for fresh credentials before any IAP request.
            await checkTokenAndRefresh(store, forceRefresh);
            if (purchaseInProgress) {
                scheduleAfterPurchase();
                return;
            }
            assertCurrentRecovery();
            assertAccount(store, initialUserId);
            const { userId, productIDs, allowedEnvironments, configuration } = await loadContext(store, bridge, {
                assertCurrent: assertCurrentRecovery,
                skipPreCheck: true,
            });
            assertAccount(store, userId);
            if (purchaseInProgress) {
                scheduleAfterPurchase();
                return;
            }
            const result = (await bridge.postMessage({ type: 'recover', productIDs, allowedEnvironments })) as {
                transactions: AppleTransaction[];
            };
            assertCurrentRecovery();
            if (purchaseInProgress) {
                scheduleAfterPurchase();
                return;
            }
            const transactions = validateTransactions(result?.transactions, configuration.environment, productIDs);
            const delivery = deliverTransactions(store, userId, transactions, assertCurrentRecovery, () => disposed);
            activeRecoveryDelivery = delivery;
            try {
                await delivery;
            } finally {
                if (activeRecoveryDelivery === delivery) activeRecoveryDelivery = null;
            }
        } catch (error) {
            // Leave transactions unfinished so the native store can retry them.
            if (
                !(error instanceof SubscriptionUnavailableError) &&
                !(error instanceof SubscriptionRecoverySupersededError)
            ) {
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
        if (document.visibilityState === 'visible' && store.getState().account.isLoggedIn) {
            recoveryGeneration++;
            refreshBeforeRecovery = true;
            void recover();
        }
    };
    window.addEventListener('rmt-apple-transaction', recover);
    document.addEventListener('visibilitychange', onVisible);
    void recover();
    return () => {
        disposed = true;
        if (ownResumeCallback && resumeRecoveryAfterPurchase === ownResumeCallback) {
            resumeRecoveryAfterPurchase = null;
        }
        unsubscribe();
        window.removeEventListener('rmt-apple-transaction', recover);
        document.removeEventListener('visibilitychange', onVisible);
    };
};
