import { Modal, Table, UnstyledButton, useComputedColorScheme } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import rmgRuntime from '@railmapgen/rmg-runtime';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { LuRoute, LuSparkles } from 'react-icons/lu';
import { MdCheck } from 'react-icons/md';
import type { AppleSubscriptionPlan } from '../../util/subscription-redemption';
import ApplePurchaseSection from './apple-purchase-section';
import WebRedemptionSection from './web-redemption-section';

export interface GuideColors {
    surface: string;
    text: string;
    muted: string;
    border: string;
    soft: string;
    ultimate: string;
}

export interface PaidPlanInfo {
    name: string;
    description: string;
    tone: AppleSubscriptionPlan;
    color: string;
    background: string;
    icon: React.ReactNode;
}

const RedeemModal = (props: { opened: boolean; onClose: () => void }) => {
    const { t } = useTranslation();
    const { opened, onClose } = props;
    const isAppStore = rmgRuntime.getInstance() === 'AppStore';
    const isDark = useComputedColorScheme('light') === 'dark';
    const ld = (light: string, dark: string) => (isDark ? dark : light);
    const guideColors: GuideColors = {
        surface: ld('#ffffff', '#1c212b'),
        text: ld('#263044', '#e3e8ef'),
        muted: ld('#778091', '#97a1b2'),
        border: ld('#e8ebef', '#333b48'),
        soft: ld('#f7f8fa', '#252c37'),
        ultimate: ld('#8d6728', '#dfc083'),
    };

    const [selectedPlan, setSelectedPlan] = React.useState(1);
    const isMobile = useMediaQuery('(max-width: 900px)', false, { getInitialValueInEffect: false });

    const primaryButtonVars = () => ({
        root: {
            '--button-bg': ld('#344c68', '#86a9d1'),
            '--button-hover': ld('#263c56', '#86a9d1'),
            '--button-color': ld('#ffffff', '#15263b'),
            '--button-hover-color': ld('#ffffff', '#15263b'),
        },
    });

    const plans: {
        name: string;
        description: string;
        tone: 'free' | 'cloud' | 'export' | 'ultimate';
        color: string;
        background: string;
        icon: React.ReactNode;
    }[] = [
        {
            name: t('SubscriptionGuide.free'),
            description: t('SubscriptionGuide.freeDescription'),
            tone: 'free',
            color: ld('#697487', '#b5bdca'),
            background: ld('#f5f7f9', '#282f3a'),
            icon: <LuRoute size="100%" />,
        },
        {
            name: t('RMP_CLOUD_SHORT_NAME'),
            description: t('SubscriptionGuide.cloudDescription'),
            tone: 'cloud',
            color: ld('#287451', '#91cfa9'),
            background: `linear-gradient(145deg, ${ld('#f0faf5', '#243b32')}, ${ld('#d9f0e2', '#2b493a')})`,
            icon: (
                <img
                    src={`${import.meta.env.BASE_URL}images/subscriptions/shuppatsu_shinko.svg`}
                    width="100%"
                    height="100%"
                    alt=""
                    style={{ colorScheme: 'inherit' }}
                />
            ),
        },
        {
            name: t('RMP_EXPORT_SHORT_NAME'),
            description: t('SubscriptionGuide.exportDescription'),
            tone: 'export',
            color: ld('#ac455b', '#e9a1b1'),
            background: `linear-gradient(145deg, ${ld('#fff2f4', '#422c35')}, ${ld('#f9dfe4', '#54313c')})`,
            icon: (
                <img
                    src={`${import.meta.env.BASE_URL}images/subscriptions/ichido_teishi.svg`}
                    width="100%"
                    height="100%"
                    alt=""
                    style={{ colorScheme: 'inherit' }}
                />
            ),
        },
        {
            name: t('SubscriptionGuide.ultimate'),
            description: t('SubscriptionGuide.ultimateDescription'),
            tone: 'ultimate',
            color: guideColors.ultimate,
            background: `linear-gradient(145deg, ${ld('#fff9ec', '#3d3526')}, ${ld('#f8e8c5', '#4d402b')})`,
            icon: <LuSparkles size="100%" />,
        },
    ];
    const features = [
        { label: t('SubscriptionGuide.basic'), values: [true, true, true, true] },
        {
            label: t('SubscriptionGuide.saves'),
            values: [
                t('SubscriptionGuide.items', { count: 1 }),
                t('SubscriptionGuide.items', { count: 100 }),
                t('SubscriptionGuide.items', { count: 1 }),
                t('SubscriptionGuide.items', { count: 100 }),
            ],
        },
        {
            label: t('SubscriptionGuide.paths'),
            values: [
                t('SubscriptionGuide.contextPaths'),
                t('SubscriptionGuide.allPaths'),
                t('SubscriptionGuide.contextPaths'),
                t('SubscriptionGuide.allPaths'),
            ],
        },
        {
            label: t('SubscriptionGuide.styleLayers'),
            values: [
                t('SubscriptionGuide.layers', { count: 2 }),
                t('SubscriptionGuide.unlimited'),
                t('SubscriptionGuide.layers', { count: 2 }),
                t('SubscriptionGuide.unlimited'),
            ],
        },
        {
            label: t('SubscriptionGuide.parallelLines'),
            values: [
                t('SubscriptionGuide.lines', { count: 5 }),
                t('SubscriptionGuide.unlimited'),
                t('SubscriptionGuide.lines', { count: 5 }),
                t('SubscriptionGuide.unlimited'),
            ],
        },
        {
            label: t('SubscriptionGuide.master'),
            values: [
                t('SubscriptionGuide.items', { count: 3 }),
                t('SubscriptionGuide.unlimited'),
                t('SubscriptionGuide.items', { count: 3 }),
                t('SubscriptionGuide.unlimited'),
            ],
        },
        {
            label: t('SubscriptionGuide.randomNames'),
            description: t('SubscriptionGuide.randomNamesDescription'),
            values: [false, true, false, true],
        },
        { label: t('SubscriptionGuide.semanticTranslation'), values: [false, true, false, true] },
        { label: t('SubscriptionGuide.batchEditing'), values: [false, true, false, true] },
        {
            label: t('SubscriptionGuide.mapAppearance'),
            description: t('SubscriptionGuide.mapAppearanceDescription'),
            values: [false, true, false, true],
        },
        {
            label: t('SubscriptionGuide.cloudImages'),
            values: [
                false,
                false,
                t('SubscriptionGuide.images', { count: 50 }),
                t('SubscriptionGuide.images', { count: 50 }),
            ],
        },
        {
            label: t('SubscriptionGuide.largeExports'),
            note: isAppStore ? undefined : t('SubscriptionGuide.desktopOnly'),
            values: [false, false, true, true],
        },
        {
            label: t('SubscriptionGuide.videoQuality'),
            values: ['1080p · 30 FPS', '1080p · 30 FPS', '4K · 60 FPS', '4K · 60 FPS'],
        },
        { label: t('SubscriptionGuide.videoClean'), values: [false, false, true, true] },
        { label: t('SubscriptionGuide.overlay'), values: [false, false, true, true] },
    ];

    return (
        <Modal
            opened={opened}
            onClose={onClose}
            size={1080}
            fullScreen={isMobile}
            radius="xl"
            centered
            overlayProps={{ backgroundOpacity: 0.38, blur: 5 }}
            styles={{
                content: {
                    color: guideColors.text,
                    background: guideColors.surface,
                    boxShadow: '0 24px 100px #17212c30',
                    overflow: 'auto',
                },
                header: {
                    padding: isMobile
                        ? 'max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 16px max(16px, env(safe-area-inset-left))'
                        : '24px 28px 20px',
                    background: guideColors.surface,
                    alignItems: 'flex-start',
                },
                title: { flex: 1 },
                body: {
                    padding: isMobile
                        ? '0 max(16px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left))'
                        : '0 28px 24px',
                },
                close: {
                    marginTop: 1,
                    color: guideColors.muted,
                    ...(isMobile && { flexShrink: 0, width: 44, height: 44 }),
                },
            }}
            title={
                <div>
                    <div
                        style={{ fontSize: isMobile ? 21 : 25, lineHeight: 1.45, fontWeight: 750, letterSpacing: -0.6 }}
                    >
                        {t('SubscriptionGuide.title')}
                    </div>
                    <div
                        style={{
                            marginTop: 5,
                            color: guideColors.muted,
                            fontSize: 13,
                            lineHeight: 1.6,
                            fontWeight: 400,
                        }}
                    >
                        {t('SubscriptionGuide.subtitle')}
                    </div>
                </div>
            }
        >
            <div
                style={{
                    display: isMobile ? 'grid' : 'none',
                    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                    gap: 8,
                    marginBottom: 14,
                }}
                role="group"
                aria-label={t('SubscriptionGuide.choosePlan')}
            >
                {plans.map((plan, index) => (
                    <UnstyledButton
                        key={plan.tone}
                        type="button"
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                            minHeight: 48,
                            padding: 8,
                            border: '1px solid',
                            borderColor: index === selectedPlan ? 'currentColor' : guideColors.border,
                            borderRadius: 10,
                            background:
                                index === selectedPlan
                                    ? `color-mix(in srgb, currentColor 9%, ${guideColors.surface})`
                                    : guideColors.surface,
                            boxShadow: index === selectedPlan ? 'inset 0 0 0 1px currentColor' : undefined,
                            font: 'inherit',
                            fontSize: 14,
                            fontWeight: 600,
                            color: plan.color,
                        }}
                        data-plan={plan.tone}
                        aria-pressed={index === selectedPlan}
                        onClick={() => setSelectedPlan(index)}
                    >
                        <span
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                width: 28,
                                height: 28,
                                flexShrink: 0,
                            }}
                            aria-hidden
                        >
                            <span
                                style={{
                                    width: plan.tone === 'free' || plan.tone === 'ultimate' ? 21 : 28,
                                    height: plan.tone === 'free' || plan.tone === 'ultimate' ? 21 : 28,
                                }}
                            >
                                {plan.icon}
                            </span>
                        </span>
                        {plan.name}
                    </UnstyledButton>
                ))}
            </div>
            <div style={{ overflowX: 'auto', border: `1px solid ${guideColors.border}`, borderRadius: 14 }}>
                <Table
                    style={{
                        width: '100%',
                        minWidth: isMobile ? 0 : 760,
                        tableLayout: 'fixed',
                        borderCollapse: 'separate',
                        borderSpacing: 0,
                        fontSize: isMobile ? 13 : 12,
                    }}
                    withRowBorders={false}
                    highlightOnHover
                    highlightOnHoverColor={guideColors.soft}
                    aria-label={t('SubscriptionGuide.features')}
                >
                    <colgroup>
                        <col style={{ width: isMobile ? '57%' : '26%' }} />
                        {plans.map((plan, index) => (
                            <col
                                key={plan.tone}
                                data-selected={index === selectedPlan}
                                style={{
                                    background: plan.tone === 'ultimate' ? ld('#fdfaf3', '#2c2b28') : undefined,
                                    display: isMobile && index !== selectedPlan ? 'none' : undefined,
                                }}
                            />
                        ))}
                    </colgroup>
                    <thead>
                        <tr>
                            <th
                                scope="col"
                                style={{
                                    padding: isMobile ? 12 : 20,
                                    textAlign: 'left',
                                    fontWeight: 400,
                                    verticalAlign: 'middle',
                                }}
                            >
                                <span style={{ display: 'block', fontSize: 14, fontWeight: 650 }}>
                                    {t('SubscriptionGuide.features')}
                                </span>
                                <span
                                    style={{
                                        display: 'block',
                                        color: guideColors.muted,
                                        fontSize: 12,
                                        marginTop: 7,
                                        lineHeight: 1.6,
                                    }}
                                >
                                    {t('SubscriptionGuide.tableHint')}
                                </span>
                            </th>
                            {plans.map((plan, index) => (
                                <th
                                    scope="col"
                                    key={plan.tone}
                                    data-plan={plan.tone}
                                    data-selected={index === selectedPlan}
                                    style={{
                                        padding: isMobile ? '12px 8px' : '15px 8px 16px',
                                        textAlign: 'center',
                                        fontWeight: 400,
                                        verticalAlign: 'middle',
                                        color: plan.color,
                                        background: plan.background,
                                        display: isMobile && index !== selectedPlan ? 'none' : undefined,
                                    }}
                                >
                                    <span
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'center',
                                            alignItems: 'center',
                                            width: 44,
                                            height: 44,
                                            margin: '0 auto 7px',
                                        }}
                                        aria-hidden
                                    >
                                        <span
                                            style={{
                                                width: plan.tone === 'free' || plan.tone === 'ultimate' ? 30 : 44,
                                                height: plan.tone === 'free' || plan.tone === 'ultimate' ? 30 : 44,
                                            }}
                                        >
                                            {plan.icon}
                                        </span>
                                    </span>
                                    <span style={{ display: 'block', fontSize: isMobile ? 16 : 17, fontWeight: 700 }}>
                                        {plan.name}
                                    </span>
                                    <span style={{ display: 'block', fontSize: 11, marginTop: 4, opacity: 0.8 }}>
                                        {plan.description}
                                    </span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <Table.Tbody>
                        {features.map(feature => (
                            <Table.Tr key={feature.label}>
                                <th
                                    scope="row"
                                    style={{
                                        padding: isMobile ? 12 : '9px 20px',
                                        height: 37,
                                        fontWeight: 450,
                                        textAlign: 'left',
                                        borderTop: `1px solid ${guideColors.border}`,
                                        verticalAlign: 'middle',
                                    }}
                                >
                                    {feature.label}
                                    {feature.note && (
                                        <span
                                            style={{
                                                display: 'inline-block',
                                                marginLeft: 7,
                                                padding: '1px 5px',
                                                borderRadius: 4,
                                                background: guideColors.soft,
                                                color: guideColors.muted,
                                                fontSize: 9,
                                            }}
                                        >
                                            {feature.note}
                                        </span>
                                    )}
                                    {feature.description && (
                                        <span
                                            style={{
                                                display: 'block',
                                                marginTop: 5,
                                                color: guideColors.muted,
                                                fontSize: 11,
                                                lineHeight: 1.65,
                                                fontWeight: 400,
                                            }}
                                        >
                                            {feature.description}
                                        </span>
                                    )}
                                </th>
                                {feature.values.map((value, index) => (
                                    <td
                                        key={plans[index].tone}
                                        data-plan={plans[index].tone}
                                        data-selected={index === selectedPlan}
                                        style={{
                                            borderTop: `1px solid ${guideColors.border}`,
                                            padding: '7px 8px',
                                            textAlign: 'center',
                                            verticalAlign: 'middle',
                                            color: plans[index].color,
                                            display: isMobile && index !== selectedPlan ? 'none' : undefined,
                                        }}
                                    >
                                        {value === true ? (
                                            <span
                                                style={{
                                                    display: 'inline-flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                    width: 20,
                                                    height: 20,
                                                    borderRadius: '50%',
                                                    background: 'color-mix(in srgb, currentColor 9%, transparent)',
                                                    verticalAlign: 'middle',
                                                }}
                                                aria-label={t('SubscriptionGuide.included')}
                                            >
                                                <MdCheck
                                                    size={14}
                                                    style={{ stroke: 'currentColor', strokeWidth: 0.4 }}
                                                    aria-hidden
                                                />
                                            </span>
                                        ) : value === false ? (
                                            <span
                                                style={{ color: '#bfc5cd' }}
                                                aria-label={t('SubscriptionGuide.notIncluded')}
                                            >
                                                —
                                            </span>
                                        ) : (
                                            <span
                                                style={{
                                                    fontSize: isMobile ? 12 : 11,
                                                    fontWeight: 600,
                                                    whiteSpace: isMobile ? 'normal' : 'nowrap',
                                                    overflowWrap: isMobile ? 'anywhere' : undefined,
                                                }}
                                            >
                                                {value}
                                            </span>
                                        )}
                                    </td>
                                ))}
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            </div>
            <p
                style={{
                    display: 'flex',
                    justifyContent: isMobile ? 'flex-start' : 'flex-end',
                    alignItems: 'center',
                    gap: 6,
                    margin: '10px 2px 0',
                    color: guideColors.muted,
                    fontSize: 11,
                    lineHeight: 1.5,
                }}
            >
                <LuSparkles style={{ color: guideColors.ultimate, flexShrink: 0 }} aria-hidden />
                {t('SubscriptionGuide.bundleNote', {
                    cloud: t('RMP_CLOUD_SHORT_NAME'),
                    export: t('RMP_EXPORT_SHORT_NAME'),
                })}
            </p>

            {isAppStore ? (
                <ApplePurchaseSection
                    opened={opened}
                    paidPlans={plans.filter((plan): plan is PaidPlanInfo => plan.tone !== 'free')}
                    isMobile={isMobile}
                    guideColors={guideColors}
                    primaryButtonVars={primaryButtonVars}
                    onClose={onClose}
                />
            ) : (
                <WebRedemptionSection
                    isMobile={isMobile}
                    isDark={isDark}
                    guideColors={guideColors}
                    primaryButtonVars={primaryButtonVars}
                    onClose={onClose}
                />
            )}
        </Modal>
    );
};

export default RedeemModal;
