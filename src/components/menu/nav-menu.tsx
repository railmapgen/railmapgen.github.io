import { ActionIcon, Alert, Anchor, Avatar, Divider, Title } from '@mantine/core';
import { RMEnvBadge, RMTooltip, RMWindowHeader } from '@railmapgen/mantine-components';
import rmgRuntime from '@railmapgen/rmg-runtime';
import clsx from 'clsx';
import { ComponentProps, CSSProperties, ReactNode, useEffect } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import {
    MdOutlineApps,
    MdOutlineBuild,
    MdOutlineHelpOutline,
    MdOutlineLink,
    MdOutlinePeopleOutline,
    MdOutlineSettings,
    MdOutlineTranslate,
    MdWarning,
} from 'react-icons/md';
import { useSearchParams } from 'react-router-dom';
import { useRootDispatch, useRootSelector } from '../../redux';
import { fetchSaveList } from '../../redux/account/account-slice';
import { isShowDevtools, MenuView, setMenuView } from '../../redux/app/app-slice';
import useOpenTempApp from '../hook/use-open-temp-app';
import ResolveConflictModal from '../modal/resolve-conflict-modal';
import AccountView from './account-view/account-view';
import LanguageView from './language-view';
import AppsSection from './main-view/apps-section';
import LinksSection from './main-view/links-section';
import classes from './nav-menu.module.css';
import SettingsView from './settings-view';
import FontsSection from './support-view/fonts-section';
import SupportSection from './support-view/support-section';

type AsideButton = {
    key: MenuView;
    label: string;
    Icon: ReactNode;
    ActionIconProps?: ComponentProps<typeof ActionIcon>;
    // Layout belongs on RMTooltip's wrapper: it, not the button, is the
    // aside flex item (margin/display on the button would be inert).
    wrapperStyle?: CSSProperties;
};

export default function NavMenu() {
    const { t } = useTranslation();

    const { isShowMenu, menuView, lastShowDevtools } = useRootSelector(state => state.app);
    const { isLoggedIn, name } = useRootSelector(state => state.account);
    const dispatch = useRootDispatch();

    const openTempApp = useOpenTempApp();
    const [searchParams] = useSearchParams();
    const prdUrl =
        (rmgRuntime.getInstance() === 'GitLab' ? 'https://railmapgen.gitlab.io/' : 'https://railmapgen.github.io/') +
        '?' +
        searchParams.toString();
    const isNonPrdEnv = rmgRuntime.getEnv() !== 'PRD';
    const showGitLabRetirementAlert = rmgRuntime.getInstance() === 'GitLab';

    useEffect(() => {
        if (!isLoggedIn) return;
        dispatch(fetchSaveList());
    }, [isLoggedIn]);

    const asideButtons: AsideButton[] = [
        { key: 'apps', label: t('Apps'), Icon: <MdOutlineApps size={22} /> },
        { key: 'links', label: t('Useful links'), Icon: <MdOutlineLink size={22} /> },
        {
            key: 'devtools',
            label: t('Devtools'),
            Icon: <MdOutlineBuild size={22} />,
            wrapperStyle: { display: isShowDevtools(lastShowDevtools) ? undefined : 'none' },
        },
        {
            key: 'account',
            label: t('Account'),
            Icon: (
                <Avatar
                    variant="light"
                    name={isLoggedIn ? name : undefined}
                    // src="https://github.com/thekingofcity.png?size=100"
                    size="sm"
                    color="initials"
                />
            ),
            wrapperStyle: { marginTop: 'auto' },
        },
        {
            key: 'contributors',
            label: t('Contributors'),
            Icon: <MdOutlinePeopleOutline size={22} />,
            ActionIconProps: {
                onClick: () => openTempApp('contributors'),
            },
        },
        { key: 'support', label: t('Help and support'), Icon: <MdOutlineHelpOutline size={22} /> },
        { key: 'language', label: t('Language'), Icon: <MdOutlineTranslate size={22} /> },
        { key: 'settings', label: t('Settings'), Icon: <MdOutlineSettings size={22} /> },
    ];

    return (
        <nav className={clsx(classes.root, isShowMenu && classes['show-menu'])}>
            <div className={classes.wrapper}>
                <RMWindowHeader className={classes.header}>
                    <Title>{t('Rail Map Toolkit')}</Title>
                    <RMEnvBadge env={rmgRuntime.getEnv()} ver={rmgRuntime.getAppVersion()} />
                </RMWindowHeader>

                <Divider />

                {isNonPrdEnv && (
                    <Alert color="yellow" icon={<MdWarning />} className={classes.alert}>
                        {t("You're currently viewing a testing environment.")}{' '}
                        <Anchor size="sm" href={prdUrl} target="_blank">
                            {t('Back to production environment')}
                        </Anchor>
                    </Alert>
                )}

                {isNonPrdEnv && showGitLabRetirementAlert && <Divider />}

                {showGitLabRetirementAlert && (
                    <Alert
                        color="yellow"
                        icon={<MdWarning />}
                        title={t('GitLabRetirementAlert.title')}
                        className={classes.alert}
                    >
                        <Trans
                            i18nKey="GitLabRetirementAlert.body"
                            components={{
                                official: (
                                    <Anchor
                                        size="sm"
                                        href="https://railmapgen.org"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    />
                                ),
                                github: (
                                    <Anchor
                                        size="sm"
                                        href="https://railmapgen.github.io"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    />
                                ),
                            }}
                        />
                    </Alert>
                )}

                <div className={classes.body}>
                    <div className={classes.aside}>
                        {asideButtons.map(({ key, label, Icon, ActionIconProps, wrapperStyle }) => (
                            <RMTooltip
                                key={key}
                                label={label}
                                position="right"
                                withArrow
                                wrapperProps={{ style: wrapperStyle }}
                            >
                                <ActionIcon
                                    aria-label={label}
                                    variant={menuView === key ? 'light' : 'subtle'}
                                    color={menuView === key ? undefined : 'gray'}
                                    size="lg"
                                    onClick={() => dispatch(setMenuView(key))}
                                    {...ActionIconProps}
                                >
                                    {Icon}
                                </ActionIcon>
                            </RMTooltip>
                        ))}
                    </div>
                    <Divider orientation="vertical" />
                    <div className={classes.main}>
                        {/*{menuView === 'main' && <AccountStatus />}*/}

                        {/* menu-body */}
                        {menuView === 'apps' ? (
                            <AppsSection assetType="app" />
                        ) : menuView === 'links' ? (
                            <LinksSection />
                        ) : menuView === 'devtools' ? (
                            <AppsSection assetType="devtool" />
                        ) : menuView === 'language' ? (
                            <LanguageView />
                        ) : menuView === 'settings' ? (
                            <SettingsView />
                        ) : menuView === 'support' ? (
                            <>
                                <SupportSection />
                                <FontsSection />
                            </>
                        ) : menuView === 'account' ? (
                            <AccountView />
                        ) : (
                            <></>
                        )}

                        <ResolveConflictModal />
                    </div>
                </div>
            </div>
        </nav>
    );
}
