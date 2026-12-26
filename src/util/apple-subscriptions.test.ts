import rmgRuntime from '@railmapgen/rmg-runtime';
import { createTestStore } from '../test-utils';
import {
    AppleStoreError,
    getAppleConfiguration,
    getAppleSubscriptionBridge,
    installAppleSubscriptions,
    loadAppleProducts,
    purchaseAppleSubscription,
    restoreAppleSubscriptions,
} from './apple-subscriptions';
import { SUBSCRIPTION_REDEEMED } from './subscription-redemption';

const loginInfo = {
    id: 42,
    name: 'Tester',
    email: 'tester@example.com',
    token: 'test-token',
    expires: '2099-01-01T00:00:00Z',
    refreshToken: 'test-refresh-token',
    refreshExpires: '2099-01-02T00:00:00Z',
};

describe('Apple StoreKit bridge', () => {
    const nativeWindow = window as unknown as {
        webkit?: { messageHandlers?: { rmtSubscriptions?: { postMessage: ReturnType<typeof vi.fn> } } };
    };

    afterEach(() => {
        delete nativeWindow.webkit;
        vi.restoreAllMocks();
    });

    it('masks non-app native StoreKit errors while preserving RailMapToolkit.StoreKit messages', () => {
        const appError = new AppleStoreError({
            domain: 'RailMapToolkit.StoreKit',
            code: 10,
            message: 'The configured App Store in-app purchases are unavailable.',
        });
        expect(appError.message).toBe('The configured App Store in-app purchases are unavailable.');

        const storeKitError = new AppleStoreError({
            domain: 'ASDErrorDomain',
            code: 509,
            message: 'No active account',
        });
        expect(storeKitError.message).toBe('Unable to connect to the App Store. Please try again.');
        expect(storeKitError.domain).toBe('ASDErrorDomain');
        expect(storeKitError.code).toBe(509);
        expect(storeKitError.nativeMessage).toBe('No active account');
    });

    it('throws when outside AppStore or bridge is missing, and unwraps error replies', async () => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('GitHub' as ReturnType<typeof rmgRuntime.getInstance>);
        expect(() => getAppleSubscriptionBridge()).toThrow('App Store purchases are unavailable in this version.');

        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore' as ReturnType<typeof rmgRuntime.getInstance>);
        expect(() => getAppleSubscriptionBridge()).toThrow('App Store purchases are unavailable in this version.');

        const postMessage = vi.fn().mockResolvedValue({
            error: {
                domain: 'RailMapToolkit.StoreKit',
                code: 14,
                message: 'The App Store transaction could not be verified.',
            },
        });
        nativeWindow.webkit = { messageHandlers: { rmtSubscriptions: { postMessage } } };
        const bridge = getAppleSubscriptionBridge();
        await expect(bridge.postMessage({ type: 'configuration' })).rejects.toBeInstanceOf(AppleStoreError);
    });

    it('validates Apple configuration and rejects TestFlight with PRODUCTION environment', async () => {
        const bridge = {
            postMessage: vi
                .fn()
                .mockResolvedValueOnce({ channel: 'stable', environment: 'PRODUCTION' })
                .mockResolvedValueOnce({ channel: 'testflight', environment: 'PRODUCTION' })
                .mockResolvedValueOnce({ channel: 'unknown', environment: 'SANDBOX' }),
        };
        await expect(getAppleConfiguration(bridge)).resolves.toEqual({
            channel: 'stable',
            environment: 'PRODUCTION',
        });
        await expect(getAppleConfiguration(bridge)).rejects.toThrow(
            'This TestFlight build only supports Sandbox purchases. Install it through TestFlight to continue.'
        );
        await expect(getAppleConfiguration(bridge)).rejects.toThrow(
            'The App Store payment environment could not be verified.'
        );
    });
});

describe('Apple App Store subscriptions', () => {
    const nativeWindow = window as unknown as {
        webkit?: { messageHandlers?: { rmtSubscriptions?: { postMessage: ReturnType<typeof vi.fn> } } };
    };
    const contextBody = {
        enabled: true,
        loginRequired: false,
        allowedEnvironments: ['PRODUCTION'],
        products: [
            { productId: 'rmp.cloud.1y', subscriptionTypes: ['RMP_CLOUD'] },
            { productId: 'rmp.export.1y', subscriptionTypes: ['RMP_EXPORT'] },
            { productId: 'rmp.ultimate.1y', subscriptionTypes: ['RMP_CLOUD', 'RMP_EXPORT'] },
        ],
    };

    const jsonResponse = (status: number, body: unknown) =>
        ({
            status,
            ok: status >= 200 && status < 300,
            json: async () => body,
            text: async () => JSON.stringify(body),
        }) as Response;

    const createLoggedInStore = () => {
        const initial = createTestStore().getState();
        return createTestStore({
            account: { ...initial.account, ...loginInfo, isLoggedIn: true },
        });
    };

    beforeEach(() => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore' as ReturnType<typeof rmgRuntime.getInstance>);
    });

    afterEach(() => {
        delete nativeWindow.webkit;
        vi.restoreAllMocks();
    });

    it('loads Apple products with localized prices and refreshes token on 401', async () => {
        const postMessage = vi.fn().mockResolvedValue({
            products: [
                { id: 'rmp.cloud.1y', displayPrice: '$9.99' },
                { id: 'rmp.ultimate.1y', displayPrice: '$19.99' },
            ],
        });
        nativeWindow.webkit = { messageHandlers: { rmtSubscriptions: { postMessage } } };

        let contextCalls = 0;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
            const target = String(url);
            if (target.endsWith('/iap/context')) {
                contextCalls += 1;
                return contextCalls === 1 ? jsonResponse(401, { message: 'Expired' }) : jsonResponse(200, contextBody);
            }
            if (target.endsWith('/auth/refresh-tokens')) {
                return jsonResponse(200, {
                    access: { token: 'refreshed-token', expires: '2099-01-01T00:00:00Z' },
                    refresh: { token: 'refreshed-refresh', expires: '2099-01-02T00:00:00Z' },
                });
            }
            return jsonResponse(404, {});
        });

        const store = createLoggedInStore();
        const products = await loadAppleProducts(store);

        expect(products).toEqual({
            cloud: { productId: 'rmp.cloud.1y', displayPrice: '$9.99' },
            export: { productId: 'rmp.export.1y' },
            ultimate: { productId: 'rmp.ultimate.1y', displayPrice: '$19.99' },
        });
        expect(store.getState().account.token).toBe('refreshed-token');
    });

    it('purchases, delivers, applies server entitlements, finishes transaction, and broadcasts event', async () => {
        const postMessage = vi.fn().mockImplementation(async (msg: { type: string }) => {
            if (msg.type === 'configuration') return { channel: 'stable', environment: 'PRODUCTION' };
            if (msg.type === 'purchase') {
                return {
                    status: 'purchased',
                    transactions: [
                        {
                            id: '1001',
                            productID: 'rmp.ultimate.1y',
                            signedTransaction: 'jws-token',
                            environment: 'PRODUCTION',
                        },
                    ],
                };
            }
            if (msg.type === 'finish') return { status: 'finished' };
            return null;
        });
        nativeWindow.webkit = { messageHandlers: { rmtSubscriptions: { postMessage } } };
        const postEvent = vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});

        vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
            const target = String(url);
            if (target.endsWith('/iap/context')) return jsonResponse(200, contextBody);
            if (target.endsWith('/iap/apple/transactions')) {
                return jsonResponse(200, {
                    environment: 'PRODUCTION',
                    deliveryStatus: 'DELIVERED',
                    finishAllowed: true,
                    entitlements: {
                        subscriptions: [
                            { type: 'RMP_CLOUD', expires: '2027-01-01T00:00:00Z' },
                            { type: 'RMP_EXPORT', expires: '2027-01-01T00:00:00Z' },
                        ],
                    },
                });
            }
            return jsonResponse(404, {});
        });

        const store = createLoggedInStore();
        const status = await purchaseAppleSubscription(store, 'ultimate');

        expect(status).toBe('purchased');
        expect(store.getState().account.activeSubscriptions).toEqual({
            RMP_CLOUD: '2027-01-01T00:00:00Z',
            RMP_EXPORT: '2027-01-01T00:00:00Z',
        });
        expect(postMessage).toHaveBeenCalledWith({ type: 'finish', transactionIDs: ['1001'] });
        expect(postEvent).toHaveBeenCalledExactlyOnceWith(SUBSCRIPTION_REDEEMED, undefined);
    });

    it('restores purchases and returns empty when StoreKit reports no transactions', async () => {
        const postMessage = vi.fn().mockImplementation(async (msg: { type: string }) => {
            if (msg.type === 'configuration') return { channel: 'stable', environment: 'PRODUCTION' };
            if (msg.type === 'restore') return { status: 'empty', transactions: [] };
            return null;
        });
        nativeWindow.webkit = { messageHandlers: { rmtSubscriptions: { postMessage } } };
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, contextBody));

        const store = createLoggedInStore();
        await expect(restoreAppleSubscriptions(store)).resolves.toBe('empty');
    });

    it('recovers unfinished transactions on install and coalesces concurrent triggers', async () => {
        let pendingCalls = 0;
        let resolveFirstPending!: (value: { hasPendingTransactions: boolean }) => void;
        const postMessage = vi.fn().mockImplementation(async (msg: { type: string }) => {
            if (msg.type === 'hasPendingTransactions') {
                pendingCalls += 1;
                if (pendingCalls === 1) {
                    return new Promise<{ hasPendingTransactions: boolean }>(resolve => {
                        resolveFirstPending = resolve;
                    });
                }
                return { hasPendingTransactions: true };
            }
            if (msg.type === 'configuration') return { channel: 'stable', environment: 'PRODUCTION' };
            if (msg.type === 'recover') {
                return {
                    transactions: [
                        {
                            id: '2002',
                            productID: 'rmp.cloud.1y',
                            signedTransaction: 'jws-recover',
                            environment: 'PRODUCTION',
                        },
                    ],
                };
            }
            if (msg.type === 'finish') return { status: 'finished' };
            return null;
        });
        nativeWindow.webkit = { messageHandlers: { rmtSubscriptions: { postMessage } } };
        vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});
        vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
            const target = String(url);
            if (target.endsWith('/iap/context')) return jsonResponse(200, contextBody);
            if (target.endsWith('/iap/apple/transactions')) {
                return jsonResponse(200, {
                    environment: 'PRODUCTION',
                    deliveryStatus: 'DELIVERED',
                    finishAllowed: true,
                    entitlements: { subscriptions: [{ type: 'RMP_CLOUD', expires: '2027-06-01T00:00:00Z' }] },
                });
            }
            return jsonResponse(404, {});
        });

        const store = createLoggedInStore();
        const dispose = installAppleSubscriptions(store);

        // Fire two more triggers while the first recovery check is in-flight; they should coalesce into one rerun.
        window.dispatchEvent(new Event('rmt-apple-transaction'));
        window.dispatchEvent(new Event('rmt-apple-transaction'));
        resolveFirstPending({ hasPendingTransactions: false });

        await vi.waitFor(() => {
            expect(store.getState().account.activeSubscriptions.RMP_CLOUD).toBe('2027-06-01T00:00:00Z');
        });
        expect(pendingCalls).toBe(2);
        dispose();
    });
});
