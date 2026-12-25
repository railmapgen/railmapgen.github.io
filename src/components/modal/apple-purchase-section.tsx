import { Button, useComputedColorScheme } from '@mantine/core';
import { logger } from '@railmapgen/rmg-runtime';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useRootDispatch, useRootSelector, useRootStore } from '../../redux';
import { addNotification } from '../../redux/notification/notification-slice';
import { AppleStoreError } from '../../util/api';
import {
    ApplePlanProduct,
    AppleSubscriptionPlan,
    loadAppleProducts,
    purchaseAppleSubscription,
    restoreAppleSubscriptions,
} from '../../util/subscription-redemption';
import type { PaidPlanInfo } from './redeem-modal';
import { getGuideColors, getPrimaryButtonVars } from './redeem-modal-styles';

interface ApplePurchaseSectionProps {
    opened: boolean;
    paidPlans: PaidPlanInfo[];
    isMobile: boolean;
    onClose: () => void;
}

const ApplePurchaseSection = (props: ApplePurchaseSectionProps) => {
    const { t } = useTranslation();
    const { opened, paidPlans, isMobile, onClose } = props;
    const isDark = useComputedColorScheme('light') === 'dark';
    const guideColors = getGuideColors(isDark);
    const primaryButtonVars = getPrimaryButtonVars(isDark);
    const { isLoggedIn } = useRootSelector(state => state.account);
    const dispatch = useRootDispatch();
    const store = useRootStore();

    const [appleProducts, setAppleProducts] = React.useState<Partial<Record<AppleSubscriptionPlan, ApplePlanProduct>>>(
        {}
    );
    const [purchasingPlan, setPurchasingPlan] = React.useState<AppleSubscriptionPlan | null>(null);
    const [isRestoring, setIsRestoring] = React.useState(false);

    React.useEffect(() => {
        if (!opened) return;
        let cancelled = false;
        void loadAppleProducts(store)
            .then(products => {
                if (!cancelled) setAppleProducts(products);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [opened, isLoggedIn, store]);

    const showAppleError = (error: unknown, fallback: string) => {
        if (error instanceof AppleStoreError) {
            logger.warn(`Apple StoreKit error (${error.domain} ${error.code}): ${error.nativeMessage}`);
        }
        const message = t(error instanceof Error && error.message ? error.message : fallback);
        dispatch(
            addNotification({
                title: t('App Store subscription'),
                message,
                type: 'error',
                duration: 9000,
            })
        );
    };

    const handlePurchase = async (plan: AppleSubscriptionPlan) => {
        if (!isLoggedIn || purchasingPlan !== null || isRestoring) return;
        setPurchasingPlan(plan);
        try {
            const status = await purchaseAppleSubscription(store, plan);
            if (status === 'pending') {
                dispatch(
                    addNotification({
                        title: t('App Store subscription'),
                        message: t('Your purchase is awaiting approval.'),
                        type: 'info',
                        duration: 9000,
                    })
                );
            } else if (status === 'withheld') {
                dispatch(
                    addNotification({
                        title: t('App Store subscription'),
                        message: t('Your App Store purchase could not be applied to this account.'),
                        type: 'info',
                        duration: 9000,
                    })
                );
            } else if (status === 'purchased') {
                onClose();
            }
        } catch (error) {
            showAppleError(error, 'Unable to open App Store subscriptions.');
        } finally {
            setPurchasingPlan(null);
        }
    };

    const handleRestore = async () => {
        if (!isLoggedIn || purchasingPlan !== null || isRestoring) return;
        setIsRestoring(true);
        try {
            const status = await restoreAppleSubscriptions(store);
            if (status === 'restored') {
                onClose();
            } else if (status === 'empty') {
                dispatch(
                    addNotification({
                        title: t('App Store subscription'),
                        message: t('No purchases to restore.'),
                        type: 'info',
                        duration: 9000,
                    })
                );
            }
        } catch (error) {
            showAppleError(error, 'Unable to restore App Store purchases.');
        } finally {
            setIsRestoring(false);
        }
    };

    const busy = purchasingPlan !== null || isRestoring;
    const getPriceLabel = (plan: AppleSubscriptionPlan) => {
        const displayPrice = appleProducts[plan]?.displayPrice;
        return displayPrice ? t('{{price}}/year', { price: displayPrice }) : t('Subscribe with App Store');
    };

    return (
        <div style={{ marginTop: 20 }}>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(3, 1fr)', gap: 12 }}>
                {paidPlans.map(plan => (
                    <div
                        key={plan.tone}
                        style={{
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            gap: 12,
                            padding: 16,
                            border: `1px solid ${guideColors.border}`,
                            borderRadius: 12,
                            background: guideColors.soft,
                        }}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <span
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    width: 32,
                                    height: 32,
                                    borderRadius: 8,
                                    color: plan.color,
                                    background: plan.background,
                                    flexShrink: 0,
                                }}
                                aria-hidden
                            >
                                <span
                                    style={{
                                        width: plan.tone === 'ultimate' ? 20 : 28,
                                        height: plan.tone === 'ultimate' ? 20 : 28,
                                    }}
                                >
                                    {plan.icon}
                                </span>
                            </span>
                            <div>
                                <div style={{ fontSize: 14, fontWeight: 700, color: plan.color }}>{plan.name}</div>
                                <div style={{ fontSize: 11, color: guideColors.muted }}>{plan.description}</div>
                            </div>
                        </div>
                        <Button
                            size="md"
                            radius="md"
                            fullWidth
                            disabled={!isLoggedIn || (busy && purchasingPlan !== plan.tone)}
                            loading={purchasingPlan === plan.tone}
                            style={{ fontSize: 13, minHeight: isMobile ? 44 : undefined }}
                            vars={primaryButtonVars}
                            onClick={() => void handlePurchase(plan.tone)}
                        >
                            {getPriceLabel(plan.tone)}
                        </Button>
                    </div>
                ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
                <Button
                    variant="subtle"
                    size="sm"
                    disabled={!isLoggedIn || (busy && !isRestoring)}
                    loading={isRestoring}
                    onClick={() => void handleRestore()}
                >
                    {t('Restore Purchases')}
                </Button>
            </div>
        </div>
    );
};

export default ApplePurchaseSection;
