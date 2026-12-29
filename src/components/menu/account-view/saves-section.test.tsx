import rmgRuntime from '@railmapgen/rmg-runtime';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { createTestStore, render } from '../../../test-utils';
import { apiFetch } from '../../../util/api';
import { API_ENDPOINT, APISaveInfo } from '../../../util/constants';
import SavesSection from './saves-section';

vi.mock('../../../util/api', () => ({ apiFetch: vi.fn() }));

const baseSave: APISaveInfo = {
    id: 7,
    index: 'Metro City',
    hash: 'abc123',
    lastUpdateAt: '2026-01-01T00:00:00Z',
    intro: 'Initial intro',
};

const setupStore = (save: APISaveInfo, hasExportSubscription: boolean) => {
    const initial = createTestStore().getState();
    return createTestStore({
        account: {
            ...initial.account,
            isLoggedIn: true,
            id: 42,
            token: 'test-token',
            currentSaveId: save.id,
            saves: [save],
            activeSubscriptions: {
                RMP_CLOUD: undefined,
                RMP_EXPORT: hasExportSubscription ? '2099-01-01T00:00:00Z' : undefined,
            },
        },
    });
};

describe('SavesSection', () => {
    beforeEach(() => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('Org');
        vi.spyOn(rmgRuntime, 'isTauri').mockReturnValue(false);
        vi.mocked(apiFetch).mockReset();
        vi.mocked(apiFetch).mockImplementation(async endpoint => {
            if (endpoint === API_ENDPOINT.SAVES) {
                return {
                    status: 200,
                    json: async () => ({ saves: [baseSave], currentSaveId: baseSave.id }),
                } as Response;
            }
            return { status: 200, text: async () => '' } as Response;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([200, 201])('opens confirmation modal and publishes save via POST /share/:id (HTTP %s)', async status => {
        vi.mocked(apiFetch).mockImplementation(async (endpoint, init) => {
            if (endpoint === `${API_ENDPOINT.SHARE}/${baseSave.id}` && init?.method === 'POST') {
                return { status, text: async () => '' } as Response;
            }
            return { status: 200, json: async () => ({ saves: [baseSave], currentSaveId: baseSave.id }) } as Response;
        });

        render(<SavesSection />, { store: setupStore(baseSave, true) });
        const toggle = screen.getByRole('switch', { name: 'Publish to gallery' });
        expect(toggle).not.toBeChecked();
        fireEvent.click(toggle);

        expect(await screen.findByRole('dialog', { name: 'Publish to gallery' })).toBeInTheDocument();
        expect(screen.getByText('Anyone can load and copy this save.')).toBeInTheDocument();
        expect(screen.getByText('Your author nickname will be shown publicly.')).toBeInTheDocument();
        expect(
            screen.getByText('Content must follow community rules and may be removed if it violates them.')
        ).toBeInTheDocument();
        expect(apiFetch).not.toHaveBeenCalledWith(
            `${API_ENDPOINT.SHARE}/${baseSave.id}`,
            expect.anything(),
            expect.anything()
        );

        fireEvent.click(screen.getByRole('button', { name: 'Publish' }));

        await waitFor(() =>
            expect(apiFetch).toHaveBeenCalledWith(
                `${API_ENDPOINT.SHARE}/${baseSave.id}`,
                { method: 'POST' },
                'test-token'
            )
        );
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('unpublishes a save via DELETE /share/:id', async () => {
        const publishedSave: APISaveInfo = { ...baseSave, share: { s: 'share-token' } };
        vi.mocked(apiFetch).mockImplementation(async (endpoint, init) => {
            if (endpoint === `${API_ENDPOINT.SHARE}/${publishedSave.id}` && init?.method === 'DELETE') {
                return { status: 204, text: async () => '' } as Response;
            }
            return {
                status: 200,
                json: async () => ({ saves: [publishedSave], currentSaveId: publishedSave.id }),
            } as Response;
        });

        render(<SavesSection />, { store: setupStore(publishedSave, true) });
        const toggle = screen.getByRole('switch', { name: 'Publish to gallery' });
        expect(toggle).toBeChecked();
        fireEvent.click(toggle);

        await waitFor(() =>
            expect(apiFetch).toHaveBeenCalledWith(
                `${API_ENDPOINT.SHARE}/${publishedSave.id}`,
                { method: 'DELETE' },
                'test-token'
            )
        );
    });

    it('shows warning, hides copy link, and still allows unpublishing when subscription expired', async () => {
        const publishedSave: APISaveInfo = { ...baseSave, share: { s: 'share-token' } };
        vi.mocked(apiFetch).mockImplementation(async (endpoint, init) => {
            if (endpoint === `${API_ENDPOINT.SHARE}/${publishedSave.id}` && init?.method === 'DELETE') {
                return { status: 200, text: async () => '' } as Response;
            }
            return {
                status: 200,
                json: async () => ({ saves: [publishedSave], currentSaveId: publishedSave.id }),
            } as Response;
        });

        render(<SavesSection />, { store: setupStore(publishedSave, false) });
        const toggle = screen.getByRole('switch', { name: 'Publish to gallery' });
        expect(toggle).toBeEnabled();
        expect(screen.getByText('Subscription expired, hidden from gallery')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Copy gallery link' })).not.toBeInTheDocument();

        fireEvent.click(toggle);
        await waitFor(() =>
            expect(apiFetch).toHaveBeenCalledWith(
                `${API_ENDPOINT.SHARE}/${publishedSave.id}`,
                { method: 'DELETE' },
                'test-token'
            )
        );
    });

    it('disables publishing with tooltip when subscription is expired and save is unpublished', async () => {
        const user = userEvent.setup();
        render(<SavesSection />, { store: setupStore(baseSave, false) });
        const toggle = screen.getByRole('switch', { name: 'Publish to gallery' });
        expect(toggle).toBeDisabled();

        await user.hover(toggle);
        expect(await screen.findByText('Requires RMP_EXPORT subscription')).toBeInTheDocument();
    });

    it.each([
        [false, `${window.location.origin}/?app=rmp-gallery&h=/fantasy/7`],
        [true, 'https://railmapgen.org/?app=rmp-gallery&h=/fantasy/7'],
    ])('copies gallery URL (isTauri=%s)', async (isTauri, expectedUrl) => {
        vi.spyOn(rmgRuntime, 'isTauri').mockReturnValue(isTauri);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        });
        const publishedSave: APISaveInfo = { ...baseSave, share: { s: 'share-token' } };

        render(<SavesSection />, { store: setupStore(publishedSave, true) });
        fireEvent.click(screen.getByRole('button', { name: 'Copy gallery link' }));

        await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(expectedUrl));
    });

    it('hides publish switch, warning, and copy link on AppStore while keeping intro editing visible', async () => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore');
        const publishedSave: APISaveInfo = { ...baseSave, share: { s: 'share-token' } };

        render(<SavesSection />, { store: setupStore(publishedSave, false) });
        expect(screen.queryByRole('switch', { name: 'Publish to gallery' })).not.toBeInTheDocument();
        expect(screen.queryByText('Subscription expired, hidden from gallery')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Copy gallery link' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('Initial intro'));
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: 'Updated intro' } });
        fireEvent.blur(textarea);

        await waitFor(() =>
            expect(apiFetch).toHaveBeenCalledWith(
                `${API_ENDPOINT.SAVES}/${publishedSave.id}/metadata`,
                { method: 'PATCH', body: JSON.stringify({ intro: 'Updated intro' }) },
                'test-token'
            )
        );
    });
});
