import { Button, TextInput, UnstyledButton, useComputedColorScheme } from '@mantine/core';
import { useFocusWithin, useHover } from '@mantine/hooks';
import rmgRuntime from '@railmapgen/rmg-runtime';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { MdArrowOutward, MdGroups, MdKey } from 'react-icons/md';
import { useRootDispatch, useRootSelector } from '../../redux';
import { fetchSubscription, logout } from '../../redux/account/account-slice';
import { addNotification } from '../../redux/notification/notification-slice';
import { apiFetch } from '../../util/api';
import { API_ENDPOINT } from '../../util/constants';
import { SUBSCRIPTION_REDEEMED } from '../../util/subscription-redemption';
import { getGuideColors, getPrimaryButtonVars } from './redeem-modal-styles';

interface WebRedemptionSectionProps {
    isMobile: boolean;
    onClose: () => void;
}

const WebRedemptionSection = (props: WebRedemptionSectionProps) => {
    const { t } = useTranslation();
    const { isMobile, onClose } = props;
    const { isLoggedIn, token } = useRootSelector(state => state.account);
    const dispatch = useRootDispatch();
    const isDark = useComputedColorScheme('light') === 'dark';
    const ld = (light: string, dark: string) => (isDark ? dark : light);
    const guideColors = getGuideColors(isDark);
    const primaryButtonVars = getPrimaryButtonVars(isDark);

    const [CDKey, setCDKey] = React.useState('');
    const [isRedeeming, setIsRedeeming] = React.useState(false);
    const { hovered: supportHovered, ref: supportRef } = useHover<HTMLAnchorElement>();
    const { hovered: communityHovered, ref: communityRef } = useHover<HTMLAnchorElement>();
    const { focused: codeFocused, ref: codeRef } = useFocusWithin<HTMLInputElement>();

    const showErrorToast = (msg: string) =>
        dispatch(
            addNotification({
                title: t('Unable to redeem'),
                message: msg,
                type: 'error',
                duration: 9000,
            })
        );

    const handleRedeem = async (code: string) => {
        if (!isLoggedIn || isRedeeming) return;
        setIsRedeeming(true);
        try {
            const rep = await apiFetch(
                API_ENDPOINT.SUBSCRIPTION_REDEEM,
                { method: 'POST', body: JSON.stringify({ cdkey: code.trim() }) },
                token
            );
            if (rep.status === 401) {
                showErrorToast(t('Login status expired.'));
                dispatch(logout());
                return;
            }
            if (rep.status !== 202) {
                const msg = (await rep.json()).message;
                showErrorToast(t(msg));
                return;
            }
            dispatch(fetchSubscription());
            rmgRuntime.postEvent(SUBSCRIPTION_REDEEMED, undefined);
            onClose();
        } catch (error) {
            showErrorToast(error instanceof Error ? error.message : t('Unable to redeem'));
        } finally {
            setIsRedeeming(false);
        }
    };

    return (
        <>
            <h3 style={{ margin: '23px 0 10px', fontSize: 14, fontWeight: 650 }}>{t('SubscriptionGuide.methods')}</h3>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
                <UnstyledButton
                    component="a"
                    ref={supportRef}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        padding: '17px 16px',
                        border: '1px solid',
                        borderColor: supportHovered ? '#aebbcf' : guideColors.border,
                        borderRadius: 12,
                        textDecoration: 'none',
                        color: guideColors.text,
                        background: supportHovered ? guideColors.soft : guideColors.surface,
                        transition: 'border-color 150ms, background 150ms',
                    }}
                    href="https://ifdian.net/item/9c8b220c614311efab2d52540025c377"
                    target="_blank"
                    rel="noreferrer"
                >
                    <span
                        style={{
                            display: 'flex',
                            flexShrink: 0,
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: 36,
                            height: 36,
                            borderRadius: 11,
                            background: ld('#f2ecfc', '#352d48'),
                            color: ld('#8660bc', '#b59add'),
                        }}
                    >
                        <img
                            src={`${import.meta.env.BASE_URL}images/afdian.png`}
                            width={28}
                            height={28}
                            style={{ objectFit: 'contain' }}
                            alt=""
                        />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                flexWrap: 'wrap',
                                fontSize: 14,
                                fontWeight: 650,
                            }}
                        >
                            爱发电{' '}
                            <span style={{ color: guideColors.muted, fontSize: 10, fontWeight: 400 }}>
                                {t('SubscriptionGuide.support')}
                            </span>
                        </div>
                        <p
                            style={{
                                margin: '5px 0 0',
                                color: guideColors.muted,
                                fontSize: 11,
                                lineHeight: 1.6,
                            }}
                        >
                            {t('SubscriptionGuide.supportDescription')}
                        </p>
                    </div>
                    <MdArrowOutward
                        style={{ flexShrink: 0, width: 17, height: 17, color: guideColors.muted }}
                        aria-hidden
                    />
                </UnstyledButton>
                <UnstyledButton
                    component="a"
                    ref={communityRef}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        padding: '17px 16px',
                        border: '1px solid',
                        borderColor: communityHovered ? '#aebbcf' : guideColors.border,
                        borderRadius: 12,
                        textDecoration: 'none',
                        color: guideColors.text,
                        background: communityHovered ? guideColors.soft : guideColors.surface,
                        transition: 'border-color 150ms, background 150ms',
                    }}
                    href="https://github.com/railmapgen/railmapgen.github.io/wiki/Earn-Subscriptions-Through-Community-Reviews"
                    target="_blank"
                    rel="noreferrer"
                >
                    <span
                        style={{
                            display: 'flex',
                            flexShrink: 0,
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: 36,
                            height: 36,
                            borderRadius: 11,
                            background: ld('#eaf3fc', '#26394d'),
                            color: ld('#4a7eaf', '#98bde2'),
                        }}
                    >
                        <MdGroups size={21} aria-hidden />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                flexWrap: 'wrap',
                                fontSize: 14,
                                fontWeight: 650,
                            }}
                        >
                            {t('Community review')}{' '}
                            <span style={{ color: guideColors.muted, fontSize: 10, fontWeight: 400 }}>
                                {t('SubscriptionGuide.contribute')}
                            </span>
                        </div>
                        <p
                            style={{
                                margin: '5px 0 0',
                                color: guideColors.muted,
                                fontSize: 11,
                                lineHeight: 1.6,
                            }}
                        >
                            {t('SubscriptionGuide.communityDescription')}
                        </p>
                    </div>
                    <MdArrowOutward
                        style={{ flexShrink: 0, width: 17, height: 17, color: guideColors.muted }}
                        aria-hidden
                    />
                </UnstyledButton>
            </div>

            <form
                style={{
                    display: 'flex',
                    flexDirection: isMobile ? 'column' : 'row',
                    alignItems: isMobile ? 'stretch' : 'center',
                    justifyContent: 'space-between',
                    gap: isMobile ? 14 : 20,
                    marginTop: 20,
                    padding: 18,
                    border: `1px solid ${guideColors.border}`,
                    borderRadius: 12,
                    background: guideColors.soft,
                }}
                onSubmit={event => {
                    event.preventDefault();
                    void handleRedeem(CDKey);
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                    <span
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: 32,
                            height: 32,
                            borderRadius: '50%',
                            color: '#68778b',
                            background: guideColors.surface,
                        }}
                    >
                        <MdKey size={20} style={{ transform: 'rotate(-30deg)' }} aria-hidden />
                    </span>
                    <div>
                        <h3 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>{t('SubscriptionGuide.haveCode')}</h3>
                        <p style={{ margin: '5px 0 0', fontSize: 11, color: guideColors.muted }}>
                            {t('SubscriptionGuide.codeDescription')}
                        </p>
                    </div>
                </div>
                <div
                    style={{
                        display: 'flex',
                        flexDirection: isMobile ? 'column' : 'row',
                        alignItems: isMobile ? 'stretch' : 'center',
                        gap: 8,
                        width: isMobile ? '100%' : '44%',
                    }}
                >
                    <TextInput
                        ref={codeRef}
                        data-autofocus={isMobile ? undefined : true}
                        label={t('Redemption code')}
                        placeholder={t('Enter your CDKey here')}
                        value={CDKey}
                        onChange={({ currentTarget: { value } }) => setCDKey(value)}
                        styles={{
                            root: { flex: 1, minWidth: 0 },
                            label: {
                                position: 'absolute',
                                width: 1,
                                height: 1,
                                padding: 0,
                                margin: -1,
                                overflow: 'hidden',
                                clipPath: 'inset(50%)',
                                whiteSpace: 'nowrap',
                            },
                            input: {
                                fontSize: isMobile ? 16 : 12,
                                background: guideColors.surface,
                                borderColor: codeFocused ? '#7597bb' : guideColors.border,
                                color: guideColors.text,
                                boxShadow: codeFocused ? '0 0 0 3px #6991ba14' : undefined,
                            },
                        }}
                        size="md"
                        radius="md"
                    />
                    <Button
                        type="submit"
                        size="md"
                        radius="md"
                        loading={isRedeeming}
                        style={{ fontSize: 13, paddingInline: 24, minHeight: isMobile ? 44 : undefined }}
                        vars={primaryButtonVars}
                    >
                        {t('Redeem')}
                    </Button>
                </div>
            </form>
        </>
    );
};

export default WebRedemptionSection;
