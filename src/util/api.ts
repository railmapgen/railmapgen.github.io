import { logger } from '@railmapgen/rmg-runtime';
import { logout, setExpires, setToken } from '../redux/account/account-slice';
import type { RootStore } from '../redux/index';
import { API_ENDPOINT, API_URL } from './constants';

/**
 * A helper method to add json headers.
 */
export const apiFetch = async (apiEndpoint: API_ENDPOINT | string, init?: RequestInit, token?: string) => {
    const defaultHeaders = {
        accept: 'application/json',
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
    } as {
        accept: string;
        'Content-Type': string;
        'Cache-Control': string;
        Authorization?: string;
    };
    const headers = structuredClone(defaultHeaders);
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    const rep = await fetch(`${API_URL}${apiEndpoint}`, {
        headers,
        ...init,
    });
    return rep;
};

/**
 * All token refreshes should be handled here instead of mixed in each request.
 */
const refreshToken = async (refreshToken: string) => {
    const defaultHeaders = {
        accept: 'application/json',
        'Content-Type': 'application/json',
    } as {
        accept: string;
        'Content-Type': string;
        Authorization?: string;
    };
    const refreshRep = await fetch(`${API_URL}${API_ENDPOINT.AUTH_REFRESH}`, {
        method: 'POST',
        headers: defaultHeaders,
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(10000),
    });
    if (refreshRep.status !== 200) {
        throw new Error(`Failed to refresh token with status ${refreshRep.status}: ${await refreshRep.text()}`);
    }
    const refresh = (await refreshRep.json()) as {
        access: {
            token: string;
            expires: string;
        };
        refresh: {
            token: string;
            expires: string;
        };
    };
    return refresh;
};

/**
 * Tracks the in-flight refresh request per store so concurrent callers
 * (startup check, 60s timer, and on-demand 401 retries) share a single
 * `/auth/refresh` call instead of racing with rotating refresh tokens.
 */
const pendingTokenRefreshes = new WeakMap<RootStore, Promise<void>>();

/**
 * Check if the access token is expired, and refresh it if needed using the refresh token.
 * Logs out the user if the refresh token is missing, expired, or the refresh request fails.
 *
 * Concurrent calls on the same store share the in-flight refresh promise. Before mutating
 * Redux state on completion or failure, `isSameSession` verifies the account session has
 * not changed (e.g. logout or switching accounts) while the request was in flight.
 *
 * `force = true` is used in two cases:
 * 1. On app load (`src/index.tsx`) to verify connectivity and log out if offline, allowing
 *    the app to render and skipping subsequent `syncAfterLogin` / `fetchSubscription`.
 * 2. On HTTP 401 retry (e.g. `authorizedFetch` in `src/util/apple-subscriptions.ts`) when
 *    the server rejects the access token despite the local clock not reaching `expires`.
 *
 * @param store The Redux store.
 * @param force Whether to force a refresh regardless of the local `expires` timestamp.
 * @returns Promise resolving once the check (and any shared refresh) finishes.
 */
export const checkTokenAndRefresh = async (store: RootStore, force = false) => {
    const account = store.getState().account;
    if (!account.isLoggedIn) return;
    const pending = pendingTokenRefreshes.get(store);
    if (pending) return pending;

    const expires = new Date(account.expires!);
    logger.debug(`Current time: ${new Date()}, access token expires time: ${expires}`);
    if (force || new Date().getTime() > expires.getTime()) {
        logger.debug(`Token expires on ${expires} needs to be refreshed on ${new Date()}`);
        if (!account.refreshToken) {
            logger.debug('Missing refresh token, logout!');
            store.dispatch(logout());
            return;
        }
        const refreshExpires = new Date(account.refreshExpires!);
        if (new Date().getTime() > refreshExpires.getTime()) {
            logger.debug(`Refresh token expires on ${refreshExpires}, logout!`);
            store.dispatch(logout());
            return;
        }
        const snapshot = { id: account.id, token: account.token, refreshToken: account.refreshToken };
        const isSameSession = () => {
            const current = store.getState().account;
            return (
                current.isLoggedIn &&
                current.id === snapshot.id &&
                current.token === snapshot.token &&
                current.refreshToken === snapshot.refreshToken
            );
        };
        const request = (async () => {
            try {
                const refresh = await refreshToken(snapshot.refreshToken);
                if (!isSameSession()) return;
                logger.debug('Token refreshed.');
                store.dispatch(setToken({ access: refresh.access.token, refresh: refresh.refresh.token }));
                store.dispatch(
                    setExpires({ expires: refresh.access.expires, refreshExpires: refresh.refresh.expires })
                );
            } catch (err) {
                if (!isSameSession()) return;
                logger.error(`Failed to refresh token: ${err}, logout!`);
                store.dispatch(logout());
            }
        })().finally(() => {
            if (pendingTokenRefreshes.get(store) === request) pendingTokenRefreshes.delete(store);
        });
        pendingTokenRefreshes.set(store, request);
        return request;
    }
};
