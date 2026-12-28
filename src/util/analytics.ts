import rmgRuntime from '@railmapgen/rmg-runtime';
import type { ActiveSubscriptions } from '../redux/account/account-slice';

export type AccountAnalyticsState = 'logged-out' | 'free' | 'subscriber';
export type SubscriptionTier = 'none' | 'cloud' | 'export' | 'ultimate';

type UserPropertyValue = string | number | boolean | null;
type RuntimeWithUserAnalytics = typeof rmgRuntime & {
    setUserId?: (userId: string | null) => void;
    setUserProperties?: (properties: Record<string, UserPropertyValue>) => void;
};

export const getSubscriptionTier = (activeSubscriptions: ActiveSubscriptions): SubscriptionTier => {
    const hasCloud = Boolean(activeSubscriptions.RMP_CLOUD);
    const hasExport = Boolean(activeSubscriptions.RMP_EXPORT);

    if (hasCloud && hasExport) return 'ultimate';
    if (hasCloud) return 'cloud';
    if (hasExport) return 'export';
    return 'none';
};

export const syncAnalyticsUser = (account: {
    isLoggedIn: boolean;
    analyticsId?: string;
    activeSubscriptions: ActiveSubscriptions;
}) => {
    if (!rmgRuntime.isAllowAnalytics()) return;

    const runtime = rmgRuntime as RuntimeWithUserAnalytics;
    if (!account.isLoggedIn) {
        runtime.setUserId?.(null);
        runtime.setUserProperties?.({
            account_state: 'logged-out',
            subscription_tier: 'none',
        });
        return;
    }

    const tier = getSubscriptionTier(account.activeSubscriptions);
    const accountState: AccountAnalyticsState = tier === 'none' ? 'free' : 'subscriber';
    runtime.setUserId?.(account.analyticsId ?? null);
    runtime.setUserProperties?.({
        account_state: accountState,
        subscription_tier: tier,
    });
};
