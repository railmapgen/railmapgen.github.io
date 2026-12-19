import rmgRuntime from '@railmapgen/rmg-runtime';
import { act, fireEvent, screen } from '@testing-library/react';
import AccountView from '../components/menu/account-view/account-view';
import { login, logout } from '../redux/account/account-slice';
import { setAccountPage, setIsPrimary, setMenuView, terminateSession } from '../redux/app/app-slice';
import { createTestStore, render } from '../test-utils';
import { FRAME_ID_PREFIX } from './constants';
import {
    installAppleSubscriptions,
    loadAppleProducts,
    purchaseAppleSubscription,
    registerSubscriptionRedemption,
    restoreAppleSubscriptions,
    SUBSCRIPTION_REDEEMED,
} from './subscription-redemption';

const loginInfo = {
    id: 42,
    name: 'Tester',
    email: 'tester@example.com',
    token: 'test-token',
    expires: '2099-01-01T00:00:00Z',
    refreshToken: 'test-refresh-token',
    refreshExpires: '2099-01-02T00:00:00Z',
};

describe('subscription redemption entry', () => {
    let request: (data: unknown, frameId?: string) => void;
    let frame: HTMLIFrameElement;

    beforeEach(() => {
        vi.spyOn(rmgRuntime, 'onMessage').mockImplementation((event, callback) => {
            if (event === 'OPEN_SUBSCRIPTION_REDEMPTION') request = callback;
        });
        vi.spyOn(rmgRuntime, 'toggleNavMenu').mockImplementation(() => {});
        frame = document.createElement('iframe');
        frame.id = FRAME_ID_PREFIX + 'painter';
        document.body.append(frame);
    });

    afterEach(() => {
        frame.remove();
        vi.restoreAllMocks();
    });

    const setup = (isLoggedIn = false) => {
        const initial = createTestStore().getState();
        const store = createTestStore({
            app: {
                ...initial.app,
                isShowMenu: false,
                openedTabs: [{ id: 'painter', app: 'rmp' }],
                activeTab: 'painter',
                isPrimary: true,
            },
            account: { ...initial.account, ...(isLoggedIn ? loginInfo : {}), isLoggedIn },
        });
        registerSubscriptionRedemption(store);
        return store;
    };

    it('opens one redemption dialog and keeps the sidebar open on repeated requests', async () => {
        const store = setup(true);
        render(<AccountView />, { store });
        act(() => request(undefined, frame.id));
        expect(store.getState().app).toMatchObject({ isShowMenu: true, menuView: 'account' });
        await screen.findByRole('dialog', { name: /Find your way to create/ });
        expect(screen.getAllByRole('dialog', { name: /Find your way to create/ })).toHaveLength(1);
        fireEvent.change(screen.getByRole('textbox', { name: 'Redemption code' }), {
            target: { value: 'keep-this-code' },
        });
        act(() => request(undefined, frame.id));
        expect(store.getState().app.isShowMenu).toBe(true);
        expect(screen.getAllByRole('dialog', { name: /Find your way to create/ })).toHaveLength(1);
        expect(screen.getByRole('textbox', { name: 'Redemption code' })).toHaveValue('keep-this-code');
        expect(rmgRuntime.toggleNavMenu).toHaveBeenLastCalledWith(true);
    });

    it.each(['register', 'forgot-password'] as const)(
        'shows login from %s and never queues redemption after login',
        page => {
            const store = setup();
            store.dispatch(setAccountPage(page));
            render(<AccountView />, { store });
            act(() => request(undefined, frame.id));
            expect(screen.getByRole('heading', { name: 'Log in' })).toBeInTheDocument();
            expect(store.getState().app).toMatchObject({
                isShowMenu: true,
                menuView: 'account',
                isRedeemModalOpen: false,
            });
            act(() => store.dispatch(login(loginInfo)));
            expect(screen.getByRole('button', { name: 'Redeem' })).toBeInTheDocument();
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        }
    );

    it('clears the dialog when leaving the account view or logging out', () => {
        const store = setup(true);
        request(undefined, frame.id);
        store.dispatch(setMenuView('apps'));
        expect(store.getState().app.isRedeemModalOpen).toBe(false);
        request(undefined, frame.id);
        store.dispatch(logout());
        store.dispatch(login(loginInfo));
        expect(store.getState().app.isRedeemModalOpen).toBe(false);
        expect(store.getState().app.accountPage).toBe('login');
    });

    it('ignores standalone, foreign and removed frames', () => {
        const store = setup(true);
        const before = store.getState();
        request(undefined);
        request(undefined, FRAME_ID_PREFIX + 'another-window');
        frame.remove();
        request(undefined, frame.id);
        expect(store.getState()).toBe(before);
        expect(rmgRuntime.toggleNavMenu).not.toHaveBeenCalled();
    });

    it.each(['secondary', 'terminated'])('ignores a %s RMT instance', state => {
        const store = setup(true);
        if (state === 'secondary') store.dispatch(setIsPrimary(false));
        else store.dispatch(terminateSession());
        const before = store.getState();
        request(undefined, frame.id);
        expect(store.getState()).toBe(before);
        expect(rmgRuntime.toggleNavMenu).not.toHaveBeenCalled();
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
