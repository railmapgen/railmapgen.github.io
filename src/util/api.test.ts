import rmgRuntime from '@railmapgen/rmg-runtime';
import { login, logout } from '../redux/account/account-slice';
import { createTestStore } from '../test-utils';
import { AppleStoreError, checkTokenAndRefresh, getAppleConfiguration, getAppleSubscriptionBridge } from './api';

const makeLoggedInStore = (overrides: Record<string, unknown> = {}) => {
    const initial = createTestStore().getState();
    return createTestStore({
        account: {
            ...initial.account,
            isLoggedIn: true,
            id: 42,
            name: 'Tester',
            email: 'tester@example.com',
            token: 'old-access',
            expires: '2000-01-01T00:00:00Z',
            refreshToken: 'old-refresh',
            refreshExpires: '2099-01-01T00:00:00Z',
            ...overrides,
        },
    });
};

describe('Apple StoreKit bridge & token refresh', () => {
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

    it('deduplicates concurrent token refreshes for the same store', async () => {
        const store = makeLoggedInStore();
        let resolveFetch!: (value: Response) => void;
        const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockClear()
            .mockImplementation(
                () =>
                    new Promise<Response>(resolve => {
                        resolveFetch = resolve;
                    })
            );

        const p1 = checkTokenAndRefresh(store);
        const p2 = checkTokenAndRefresh(store);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        resolveFetch({
            status: 200,
            json: async () => ({
                access: { token: 'new-access', expires: '2099-01-01T00:00:00Z' },
                refresh: { token: 'new-refresh', expires: '2099-01-02T00:00:00Z' },
            }),
        } as Response);
        await Promise.all([p1, p2]);

        expect(store.getState().account.token).toBe('new-access');
        expect(store.getState().account.refreshToken).toBe('new-refresh');
    });

    it('does not clobber a newer account session if login changed during refresh', async () => {
        const store = makeLoggedInStore();
        let resolveFetch!: (value: Response) => void;
        vi.spyOn(globalThis, 'fetch').mockImplementation(
            () =>
                new Promise<Response>(resolve => {
                    resolveFetch = resolve;
                })
        );

        const refreshPromise = checkTokenAndRefresh(store);
        store.dispatch(logout());
        store.dispatch(
            login({
                id: 99,
                name: 'Other User',
                email: 'other@example.com',
                token: 'other-token',
                expires: '2099-01-01T00:00:00Z',
                refreshToken: 'other-refresh',
                refreshExpires: '2099-01-02T00:00:00Z',
            })
        );

        resolveFetch({
            status: 500,
            text: async () => 'server error',
        } as Response);
        await refreshPromise;

        expect(store.getState().account.isLoggedIn).toBe(true);
        expect(store.getState().account.id).toBe(99);
        expect(store.getState().account.token).toBe('other-token');
    });
});
