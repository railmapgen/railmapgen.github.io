import rmgRuntime from '@railmapgen/rmg-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSubscriptionTier, syncAnalyticsUser } from './analytics';

describe('analytics', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        delete (rmgRuntime as unknown as Record<string, unknown>).setUserId;
        delete (rmgRuntime as unknown as Record<string, unknown>).setUserProperties;
    });

    it('derives subscription tier from activeSubscriptions', () => {
        expect(getSubscriptionTier({})).toBe('none');
        expect(getSubscriptionTier({ RMP_CLOUD: '2027-01-01T00:00:00Z' })).toBe('cloud');
        expect(getSubscriptionTier({ RMP_EXPORT: '2027-01-01T00:00:00Z' })).toBe('export');
        expect(
            getSubscriptionTier({
                RMP_CLOUD: '2027-01-01T00:00:00Z',
                RMP_EXPORT: '2027-01-01T00:00:00Z',
            })
        ).toBe('ultimate');
    });

    it('syncs user_id and user_properties when analytics is allowed', () => {
        const setUserId = vi.fn();
        const setUserProperties = vi.fn();
        vi.spyOn(rmgRuntime, 'isAllowAnalytics').mockReturnValue(true);
        (rmgRuntime as unknown as Record<string, unknown>).setUserId = setUserId;
        (rmgRuntime as unknown as Record<string, unknown>).setUserProperties = setUserProperties;

        syncAnalyticsUser({
            isLoggedIn: true,
            analyticsId: 'hashed-1',
            activeSubscriptions: { RMP_CLOUD: '2027-01-01T00:00:00Z' },
        });
        expect(setUserId).toHaveBeenLastCalledWith('hashed-1');
        expect(setUserProperties).toHaveBeenLastCalledWith({
            account_state: 'subscriber',
            subscription_tier: 'cloud',
        });

        syncAnalyticsUser({
            isLoggedIn: false,
            analyticsId: undefined,
            activeSubscriptions: {},
        });
        expect(setUserId).toHaveBeenLastCalledWith(null);
        expect(setUserProperties).toHaveBeenLastCalledWith({
            account_state: 'logged-out',
            subscription_tier: 'none',
        });
    });

    it('does nothing when analytics is disallowed', () => {
        const setUserId = vi.fn();
        const setUserProperties = vi.fn();
        vi.spyOn(rmgRuntime, 'isAllowAnalytics').mockReturnValue(false);
        (rmgRuntime as unknown as Record<string, unknown>).setUserId = setUserId;
        (rmgRuntime as unknown as Record<string, unknown>).setUserProperties = setUserProperties;

        syncAnalyticsUser({
            isLoggedIn: true,
            analyticsId: 'hashed-1',
            activeSubscriptions: {},
        });
        expect(setUserId).not.toHaveBeenCalled();
        expect(setUserProperties).not.toHaveBeenCalled();
    });
});
