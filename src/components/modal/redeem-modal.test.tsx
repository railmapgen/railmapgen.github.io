import rmgRuntime from '@railmapgen/rmg-runtime';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createTestStore, render } from '../../test-utils';
import { apiFetch } from '../../util/api';
import { API_ENDPOINT } from '../../util/constants';
import RedeemModal from './redeem-modal';

vi.mock('../../util/api', async importOriginal => ({
    ...(await importOriginal<typeof import('../../util/api')>()),
    apiFetch: vi.fn(),
}));

describe('RedeemModal notifications', () => {
    afterEach(() => vi.restoreAllMocks());

    it('announces once when the redeem button is clicked again during the request', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({ account: { ...initial.account, isLoggedIn: true, token: 'test-token' } });
        let finishRedeeming!: (value: Response) => void;
        const postEvent = vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});
        vi.mocked(apiFetch)
            .mockReset()
            .mockImplementation(async endpoint => {
                if (endpoint === API_ENDPOINT.SUBSCRIPTION_REDEEM) {
                    return new Promise<Response>(resolve => {
                        finishRedeeming = resolve;
                    });
                }
                return { status: 200, json: async () => ({ subscriptions: [] }) } as Response;
            });
        render(<RedeemModal opened onClose={vi.fn()} />, { store });
        const button = screen.getByRole('button', { name: 'Redeem' });
        fireEvent.click(button);
        fireEvent.click(button);
        expect(apiFetch).toHaveBeenCalledTimes(1);
        expect(postEvent).not.toHaveBeenCalled();
        finishRedeeming({ status: 202 } as Response);
        await waitFor(() => expect(postEvent).toHaveBeenCalledExactlyOnceWith('SUBSCRIPTION_REDEEMED', undefined));
    });

    it('keeps the dialog open and sends no success notification on a network failure', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({ account: { ...initial.account, isLoggedIn: true, token: 'test-token' } });
        const onClose = vi.fn();
        const postEvent = vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});
        vi.mocked(apiFetch).mockRejectedValue(new TypeError('Offline'));
        render(<RedeemModal opened onClose={onClose} />, { store });
        fireEvent.click(screen.getByRole('button', { name: 'Redeem' }));
        await waitFor(() => expect(store.getState().notification.notifications).toHaveLength(1));
        expect(postEvent).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Redeem' })).toBeEnabled();
    });

    it.each([202, 400, 401])('only announces successful redemption (HTTP %s)', async status => {
        const initial = createTestStore().getState();
        const store = createTestStore({ account: { ...initial.account, isLoggedIn: true, token: 'test-token' } });
        const onClose = vi.fn();
        const postEvent = vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});
        vi.mocked(apiFetch).mockImplementation(async endpoint => {
            if (endpoint === API_ENDPOINT.SUBSCRIPTION_REDEEM) {
                return { status, json: async () => ({ message: 'Invalid code' }) } as Response;
            }
            return { status: 200, json: async () => ({ subscriptions: [] }) } as Response;
        });
        render(<RedeemModal opened onClose={onClose} />, { store });
        fireEvent.change(screen.getByRole('textbox', { name: 'Redemption code' }), {
            target: { value: ' test-code ' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Redeem' }));

        await waitFor(() =>
            expect(apiFetch).toHaveBeenCalledWith(
                API_ENDPOINT.SUBSCRIPTION_REDEEM,
                { method: 'POST', body: JSON.stringify({ cdkey: 'test-code' }) },
                'test-token'
            )
        );
        if (status === 202) {
            await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
            expect(postEvent).toHaveBeenCalledExactlyOnceWith('SUBSCRIPTION_REDEEMED', undefined);
        } else {
            await waitFor(() => expect(store.getState().notification.notifications).toHaveLength(1));
            expect(postEvent).not.toHaveBeenCalled();
            if (status === 401) expect(store.getState().account.isLoggedIn).toBe(false);
        }
    });
});

describe('RedeemModal App Store subscription entry', () => {
    const postMessage = vi.fn();
    let originalWebkit: PropertyDescriptor | undefined;

    beforeEach(() => {
        originalWebkit = Object.getOwnPropertyDescriptor(window, 'webkit');
        Object.defineProperty(window, 'webkit', {
            configurable: true,
            value: { messageHandlers: { rmtSubscriptions: { postMessage } } },
        });
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore');
        vi.spyOn(rmgRuntime, 'postEvent').mockImplementation(() => {});
        postMessage.mockReset().mockImplementation(async message => {
            if (message.type === 'products') {
                return {
                    products: [
                        { id: 'nr_rmp_ultimate', displayPrice: '$8.99' },
                        { id: 'nr_rmp_cloud', displayPrice: '$4.99' },
                        { id: 'nr_rmp_export', displayPrice: '$5.99' },
                    ],
                };
            }
            if (message.type === 'configuration') return { channel: 'stable', environment: 'PRODUCTION' };
            if (message.type === 'restore') return { status: 'empty', transactions: [] };
            return { status: 'cancelled', transactions: [] };
        });
        vi.mocked(apiFetch)
            .mockReset()
            .mockResolvedValue({
                status: 200,
                ok: true,
                json: async () => ({
                    enabled: true,
                    loginRequired: false,
                    allowedEnvironments: ['PRODUCTION'],
                    products: [
                        { productId: 'nr_rmp_ultimate', subscriptionTypes: ['RMP_CLOUD', 'RMP_EXPORT'] },
                        { productId: 'nr_rmp_cloud', subscriptionTypes: ['RMP_CLOUD'] },
                        { productId: 'nr_rmp_export', subscriptionTypes: ['RMP_EXPORT'] },
                    ],
                }),
            } as Response);
    });

    afterEach(() => {
        if (originalWebkit) Object.defineProperty(window, 'webkit', originalWebkit);
        else Reflect.deleteProperty(window, 'webkit');
        vi.restoreAllMocks();
    });

    it('keeps the latest subscription comparison, shows localized prices per year, and supports direct purchase and restore', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({
            account: { ...initial.account, isLoggedIn: true, id: 7, token: 'account-token' },
        });
        const onClose = vi.fn();
        render(<RedeemModal opened onClose={onClose} />, { store });
        const dialog = screen.getByRole('dialog', { name: /^Find your way to create/ });
        const comparison = within(dialog).getByRole('table', { name: 'Features & benefits' });
        expect(within(comparison).getAllByRole('columnheader')).toHaveLength(5);
        for (const description of [
            'Start creating',
            'Drawing & cloud sync',
            'Sharing & quality exports',
            'The complete experience',
        ]) {
            expect(within(comparison).getByText(description)).toBeInTheDocument();
        }
        expect(within(comparison).getByRole('rowheader', { name: 'Maximum video quality' })).toBeInTheDocument();
        expect(within(comparison).getByRole('rowheader', { name: 'Watermark-free video' })).toBeInTheDocument();
        expect(screen.queryAllByRole('link')).toHaveLength(0);
        expect(screen.queryAllByRole('textbox')).toHaveLength(0);
        expect(screen.queryByText('爱发电')).not.toBeInTheDocument();
        expect(screen.queryByText('Community review')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Redeem' })).not.toBeInTheDocument();
        expect(screen.queryByText('Already have a code?')).not.toBeInTheDocument();

        const ultimateButton = await screen.findByRole('button', { name: /Ultimate.*\$8\.99\/year/ });
        expect(screen.getByRole('button', { name: /Proceed Signal.*\$4\.99\/year/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Stop and Proceed.*\$5\.99\/year/ })).toBeInTheDocument();
        const restoreButton = screen.getByRole('button', { name: 'Restore Purchases' });
        expect(restoreButton).toBeInTheDocument();

        fireEvent.click(ultimateButton);
        fireEvent.click(ultimateButton);
        await waitFor(() =>
            expect(postMessage).toHaveBeenCalledWith({
                type: 'purchase',
                productID: 'nr_rmp_ultimate',
                allowedEnvironments: ['PRODUCTION'],
            })
        );
        await waitFor(() => expect(ultimateButton).toBeEnabled());
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(restoreButton);
        await waitFor(() =>
            expect(postMessage).toHaveBeenCalledWith({
                type: 'restore',
                productIDs: ['nr_rmp_ultimate', 'nr_rmp_cloud', 'nr_rmp_export'],
                allowedEnvironments: ['PRODUCTION'],
            })
        );
        await waitFor(() => expect(store.getState().notification.notifications).toHaveLength(1));
        expect(store.getState().notification.notifications[0]).toMatchObject({
            type: 'info',
            message: 'No purchases to restore.',
        });
    });

    it('retains external links and the redemption input on web builds', () => {
        vi.mocked(rmgRuntime.getInstance).mockReturnValue('GitHub');
        render(<RedeemModal opened onClose={vi.fn()} />);
        expect(screen.getByRole('dialog', { name: /^Find your way to create/ })).toBeInTheDocument();
        expect(screen.getByRole('table', { name: 'Features & benefits' })).toBeInTheDocument();
        expect(screen.getByText('The complete experience')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /爱发电/ })).toHaveAttribute(
            'href',
            'https://ifdian.net/item/9c8b220c614311efab2d52540025c377'
        );
        expect(screen.getByRole('link', { name: /Community review/ })).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: 'Redemption code' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Subscribe with App Store' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Restore Purchases' })).not.toBeInTheDocument();
    });

    it('keeps mobile plan controls with the title while switching the comparison column and App Store price button', async () => {
        vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
            media: query,
            matches: query === '(max-width: 900px)',
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));
        const initial = createTestStore().getState();
        const store = createTestStore({
            account: { ...initial.account, isLoggedIn: true, id: 7, token: 'account-token' },
        });
        render(<RedeemModal opened onClose={vi.fn()} />, { store });

        const dialog = screen.getByRole('dialog', { name: /^Find your way to create/ });
        const title = within(dialog).getByRole('heading', { name: /^Find your way to create/ });
        const header = title.closest('header')!;
        const plans = within(header).getByRole('group', { name: 'Choose a subscription to view' });
        const comparison = within(dialog).getByRole('table', { name: 'Features & benefits' });
        expect(title).not.toContainElement(plans);
        expect(header).not.toContainElement(comparison);
        expect(within(plans).getAllByRole('button')).toHaveLength(4);
        expect(within(comparison).getAllByRole('columnheader')).toHaveLength(2);
        expect(within(plans).getByRole('button', { name: 'Proceed Signal' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(comparison).getByRole('columnheader', { name: /Drawing & cloud sync/ })).toBeVisible();
        expect(await screen.findByRole('button', { name: '$4.99/year' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Restore Purchases' })).toBeInTheDocument();

        fireEvent.click(within(plans).getByRole('button', { name: 'Ultimate' }));

        expect(within(plans).getByRole('button', { name: 'Ultimate' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(plans).getByRole('button', { name: 'Proceed Signal' })).toHaveAttribute('aria-pressed', 'false');
        expect(within(comparison).getAllByRole('columnheader')).toHaveLength(2);
        expect(within(comparison).getByRole('columnheader', { name: /The complete experience/ })).toBeVisible();
        expect(
            within(comparison).queryByRole('columnheader', { name: /Drawing & cloud sync/ })
        ).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: '$8.99/year' }));
        await waitFor(() =>
            expect(postMessage).toHaveBeenCalledWith({
                type: 'purchase',
                productID: 'nr_rmp_ultimate',
                allowedEnvironments: ['PRODUCTION'],
            })
        );

        fireEvent.click(within(plans).getByRole('button', { name: 'Free' }));
        const freeButtons = screen.getAllByRole('button', { name: 'Free' });
        expect(freeButtons).toHaveLength(2);
        expect(freeButtons[1]).toBeDisabled();
    });

    it('keeps the dialog open and reports a native bridge failure', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({
            account: { ...initial.account, isLoggedIn: true, id: 7, token: 'account-token' },
        });
        const onClose = vi.fn();
        postMessage.mockRejectedValue(new Error('Store unavailable'));
        render(<RedeemModal opened onClose={onClose} />, { store });
        fireEvent.click(screen.getByRole('button', { name: /Proceed Signal/ }));
        await waitFor(() => expect(store.getState().notification.notifications).toHaveLength(1));
        expect(store.getState().notification.notifications[0]).toMatchObject({
            type: 'error',
            message: 'Store unavailable',
        });
        expect(onClose).not.toHaveBeenCalled();
        expect(rmgRuntime.postEvent).not.toHaveBeenCalled();
    });
});
