import { login, logout } from '../redux/account/account-slice';
import { createTestStore } from '../test-utils';
import { checkTokenAndRefresh } from './api';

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

describe('token refresh', () => {
    afterEach(() => {
        vi.restoreAllMocks();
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
