import rmgRuntime, { RmgEnv } from '@railmapgen/rmg-runtime';
import { act, cleanup, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/config';
import { createTestStore, render } from '../../test-utils';
import NavMenu from './nav-menu';

describe('Language navigation', () => {
    afterEach(async () => {
        cleanup();
        window.localStorage.removeItem('rmg-runtime__language');
        await i18n.changeLanguage('en');
    });

    it('Shows all eight languages in a panel alongside Settings', async () => {
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        await user.click(screen.getByRole('button', { name: 'Settings' }));
        expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Language' }));
        expect(screen.getByRole('heading', { name: 'Language' })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Settings' })).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();

        for (const name of ['English', '简体中文', '繁體中文', '日本語', '한국어', 'Français', 'Español', 'Русский']) {
            expect(screen.getByRole('button', { name })).toBeVisible();
        }
        expect(screen.getByRole('button', { name: 'English', pressed: true })).toBeInTheDocument();
    });

    it('Persists the selected language and keeps the selected row synchronized with i18n', async () => {
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        await user.click(screen.getByRole('button', { name: 'Language' }));
        await user.click(screen.getByRole('button', { name: '日本語' }));

        expect(rmgRuntime.getLanguage()).toBe('ja');
        expect(i18n.language).toBe('ja');
        expect(screen.getByRole('heading', { name: '言語' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '日本語', pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'English', pressed: false })).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: i18n.t('Settings') }));
        await user.click(screen.getByRole('button', { name: '言語' }));
        expect(screen.getByRole('button', { name: '日本語', pressed: true })).toBeInTheDocument();

        await act(async () => {
            await i18n.changeLanguage('ko');
        });
        expect(screen.getByRole('heading', { name: '언어' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '한국어', pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '日本語', pressed: false })).toBeInTheDocument();

        await act(async () => {
            await i18n.changeLanguage('fr');
        });
        expect(screen.getByRole('heading', { name: 'Langue' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Français', pressed: true })).toBeInTheDocument();

        await act(async () => {
            await i18n.changeLanguage('es');
        });
        expect(screen.getByRole('heading', { name: 'Idioma' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Español', pressed: true })).toBeInTheDocument();

        await act(async () => {
            await i18n.changeLanguage('ru');
        });
        expect(screen.getByRole('heading', { name: 'Язык' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Русский', pressed: true })).toBeInTheDocument();
    });
});

describe('Temporary page navigation', () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it.each([true, false])('Opens contributors in the workspace (desktop: %s)', async isDesktop => {
        vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
            media: query,
            matches: isDesktop,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));
        const store = createTestStore();
        const user = userEvent.setup();
        const toggleNavMenuSpy = vi.spyOn(rmgRuntime, 'toggleNavMenu');
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store }
        );

        const contributors = screen.getByRole('button', { name: 'Contributors' });
        await user.click(contributors);
        expect(store.getState().app.openedTabs).toEqual([
            { id: 'contributors', app: 'contributors', url: '/contributors/' },
        ]);
        expect(store.getState().app.activeTab).toBe('contributors');
        expect(store.getState().app.isShowMenu).toBe(isDesktop);
        if (isDesktop) {
            await user.click(contributors);
            expect(store.getState().app.openedTabs).toHaveLength(1);
            expect(toggleNavMenuSpy).not.toHaveBeenCalled();
        } else {
            expect(toggleNavMenuSpy).toHaveBeenCalledExactlyOnceWith(false);
        }
    });
});

describe('GitLab retirement alert', () => {
    afterEach(async () => {
        cleanup();
        vi.restoreAllMocks();
        await i18n.changeLanguage('en');
    });

    it('Shows the retirement alert with official and GitHub links on PRD GitLab instance', () => {
        vi.spyOn(rmgRuntime, 'getEnv').mockReturnValue(RmgEnv.PRD);
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('GitLab');
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        expect(screen.getByText('GitLab Pages mirror is retiring soon')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'official website' })).toHaveAttribute(
            'href',
            'https://railmapgen.org'
        );
        expect(screen.getByRole('link', { name: 'GitHub Pages mirror' })).toHaveAttribute(
            'href',
            'https://railmapgen.github.io'
        );
        expect(screen.queryByText("You're currently viewing a testing environment.")).not.toBeInTheDocument();
    });

    it.each(['GitHub', 'Org', 'Tauri'] as const)('Hides the retirement alert on PRD %s instance', instance => {
        vi.spyOn(rmgRuntime, 'getEnv').mockReturnValue(RmgEnv.PRD);
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue(instance);
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        expect(screen.queryByText('GitLab Pages mirror is retiring soon')).not.toBeInTheDocument();
    });

    it('Hides the retirement alert on UAT GitHub instance while showing testing environment alert', () => {
        vi.spyOn(rmgRuntime, 'getEnv').mockReturnValue(RmgEnv.UAT);
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('GitHub');
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        expect(screen.getByText(/You're currently viewing a testing environment\./)).toBeInTheDocument();
        expect(screen.queryByText('GitLab Pages mirror is retiring soon')).not.toBeInTheDocument();
    });

    it('Renders localized zh-Hans copy', async () => {
        vi.spyOn(rmgRuntime, 'getEnv').mockReturnValue(RmgEnv.PRD);
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('GitLab');
        await act(async () => {
            await i18n.changeLanguage('zh-Hans');
        });
        render(
            <MemoryRouter>
                <NavMenu />
            </MemoryRouter>,
            { store: createTestStore() }
        );

        expect(screen.getByText('GitLab Pages 镜像即将停止服务')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '官方网站' })).toHaveAttribute('href', 'https://railmapgen.org');
        expect(screen.getByRole('link', { name: 'GitHub Pages 镜像' })).toHaveAttribute(
            'href',
            'https://railmapgen.github.io'
        );
    });
});
