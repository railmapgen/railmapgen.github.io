import rmgRuntime, { logger } from '@railmapgen/rmg-runtime';
import { logout, setExpires, setToken } from '../redux/account/account-slice';
import type { RootStore } from '../redux/index';
import { API_ENDPOINT, API_URL } from './constants';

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

const isDiagnostic = (value: unknown): value is AppleErrorDiagnostic => {
    if (!value || typeof value !== 'object') return false;
    const error = value as AppleErrorDiagnostic;
    return typeof error.domain === 'string' && Number.isInteger(error.code) && typeof error.message === 'string';
};

const unwrapReply = (reply: unknown): unknown => {
    if (reply && typeof reply === 'object' && 'error' in reply) {
        const error = (reply as { error: unknown }).error;
        if (isDiagnostic(error)) throw new AppleStoreError(error);
        throw new Error('Unable to connect to the App Store. Please try again.');
    }
    return reply;
};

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

const pendingTokenRefreshes = new WeakMap<RootStore, Promise<void>>();

/**
 * Check if the token is expired, and refresh it if needed using the refresh token.
 * Logout the user if the refresh token is also expired or the refresh fails.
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
