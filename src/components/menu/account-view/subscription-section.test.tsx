import rmgRuntime from '@railmapgen/rmg-runtime';
import { screen } from '@testing-library/react';
import { createTestStore, render } from '../../../test-utils';
import SubscriptionSection from './subscription-section';

describe('SubscriptionSection', () => {
    afterEach(() => vi.restoreAllMocks());

    it('shows gallery showcase bullet outside AppStore', () => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('Org');
        render(<SubscriptionSection />, { store: createTestStore() });
        expect(screen.getByText('Showcase saves in the gallery')).toBeInTheDocument();
    });

    it('hides gallery showcase bullet on AppStore', () => {
        vi.spyOn(rmgRuntime, 'getInstance').mockReturnValue('AppStore');
        render(<SubscriptionSection />, { store: createTestStore() });
        expect(screen.queryByText('Showcase saves in the gallery')).not.toBeInTheDocument();
    });
});
