import rmgRuntime from '@railmapgen/rmg-runtime';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { createTestStore, render } from '../../test-utils';
import { apiFetch, AppleStoreError } from '../../util/api';
import { API_ENDPOINT } from '../../util/constants';
import {
    loadAppleProducts,
    purchaseAppleSubscription,
    restoreAppleSubscriptions,
} from '../../util/subscription-redemption';
import RedeemModal from './redeem-modal';

vi.mock('../../util/api', async importOriginal => {
    const actual = await importOriginal<typeof import('../../util/api')>();
    return { ...actual, apiFetch: vi.fn() };
});

vi.mock('../../util/subscription-redemption', async importOriginal => {
    const actual = await importOriginal<typeof import('../../util/subscription-redemption')>();
    return {
        ...actual,
        loadAppleProducts: vi.fn(),
        purchaseAppleSubscription: vi.fn(),
        restoreAppleSubscriptions: vi.fn(),
    };
});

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

describe('RedeemModal AppStore mode', () => {
    beforeEach(() => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore' as ReturnType<typeof rmgRuntime.getInstance>);
        vi.mocked(loadAppleProducts)
            .mockReset()
            .mockResolvedValue({
                cloud: { productId: 'rmp.cloud.1y', displayPrice: '$9.99' },
                export: { productId: 'rmp.export.1y', displayPrice: '$12.99' },
                ultimate: { productId: 'rmp.ultimate.1y', displayPrice: '$19.99' },
            });
        vi.mocked(purchaseAppleSubscription).mockReset();
        vi.mocked(restoreAppleSubscriptions).mockReset();
    });

    afterEach(() => vi.restoreAllMocks());

    it('hides web redemption controls and Desktop badge, displays localized prices, and handles purchase/restore', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({ account: { ...initial.account, isLoggedIn: true, token: 'test-token' } });
        const onClose = vi.fn();
        vi.mocked(purchaseAppleSubscription).mockResolvedValue('purchased');

        render(<RedeemModal opened onClose={onClose} />, { store });

        expect(screen.queryByRole('textbox', { name: 'Redemption code' })).not.toBeInTheDocument();
        expect(screen.queryByText('Desktop')).not.toBeInTheDocument();
        const cloudButton = await screen.findByRole('button', { name: '$9.99/year' });
        expect(cloudButton).not.toHaveAttribute('data-autofocus');

        fireEvent.click(cloudButton);
        await waitFor(() => expect(purchaseAppleSubscription).toHaveBeenCalledWith(store, 'cloud'));
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    });

    it('shows a clean user-facing error toast without raw StoreKit domain or code', async () => {
        const initial = createTestStore().getState();
        const store = createTestStore({ account: { ...initial.account, isLoggedIn: true, token: 'test-token' } });
        const onClose = vi.fn();
        vi.mocked(restoreAppleSubscriptions).mockRejectedValue(
            new AppleStoreError({ domain: 'ASDErrorDomain', code: 509, message: 'Raw internal error' })
        );

        render(<RedeemModal opened onClose={onClose} />, { store });

        fireEvent.click(screen.getByRole('button', { name: 'Restore Purchases' }));
        await waitFor(() => expect(store.getState().notification.notifications).toHaveLength(1));
        const notification = store.getState().notification.notifications[0];
        expect(notification.message).toBe('Unable to connect to the App Store. Please try again.');
        expect(notification.message).not.toContain('ASDErrorDomain');
        expect(notification.message).not.toContain('509');
        expect(onClose).not.toHaveBeenCalled();
    });
});
