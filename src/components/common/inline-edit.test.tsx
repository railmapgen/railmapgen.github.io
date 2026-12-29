import { fireEvent, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { createTestStore, render } from '../../test-utils';
import InlineEdit from './inline-edit';

describe('InlineEdit', () => {
    it('inserts a newline on plain Enter in multiline mode without saving', async () => {
        const user = userEvent.setup();
        const onSave = vi.fn();
        render(<InlineEdit initialValue="Line 1" onSave={onSave} multiline />, { store: createTestStore() });

        await user.click(screen.getByText('Line 1'));
        const textarea = screen.getByRole('textbox');
        await user.click(textarea);
        await user.keyboard('{End}{Enter}Line 2');

        expect(textarea).toHaveValue('Line 1\nLine 2');
        expect(onSave).not.toHaveBeenCalled();
    });

    it.each([
        ['Ctrl+Enter', { ctrlKey: true }],
        ['Meta+Enter', { metaKey: true }],
    ])('saves multiline content on %s', async (_label, modifier) => {
        const onSave = vi.fn();
        render(<InlineEdit initialValue="Initial" onSave={onSave} multiline maxLength={1000} />, {
            store: createTestStore(),
        });

        fireEvent.click(screen.getByText('Initial'));
        const textarea = screen.getByRole('textbox');
        expect(textarea).toHaveAttribute('maxlength', '1000');
        fireEvent.change(textarea, { target: { value: 'Updated intro' } });
        fireEvent.keyDown(textarea, { key: 'Enter', ...modifier });

        expect(onSave).toHaveBeenCalledExactlyOnceWith('Updated intro');
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.getByText('Initial')).toBeInTheDocument();
    });

    it('saves multiline content on blur and cancels on Escape', () => {
        const onSave = vi.fn();
        render(<InlineEdit initialValue="Original" onSave={onSave} multiline />, { store: createTestStore() });

        fireEvent.click(screen.getByText('Original'));
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: 'Discard me' } });
        fireEvent.keyDown(textarea, { key: 'Escape' });

        expect(onSave).not.toHaveBeenCalled();
        expect(screen.getByText('Original')).toBeInTheDocument();

        fireEvent.click(screen.getByText('Original'));
        const nextTextarea = screen.getByRole('textbox');
        fireEvent.change(nextTextarea, { target: { value: 'Saved on blur' } });
        fireEvent.blur(nextTextarea);

        expect(onSave).toHaveBeenCalledExactlyOnceWith('Saved on blur');
    });

    it('syncs displayed value when initialValue changes while not editing', () => {
        const store = createTestStore();
        const { rerender } = render(<InlineEdit initialValue="First" onSave={vi.fn()} multiline />, { store });
        expect(screen.getByText('First')).toBeInTheDocument();

        rerender(<InlineEdit initialValue="Second" onSave={vi.fn()} multiline />);
        expect(screen.getByText('Second')).toBeInTheDocument();

        fireEvent.click(screen.getByText('Second'));
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: 'Draft' } });

        rerender(<InlineEdit initialValue="Third" onSave={vi.fn()} multiline />);
        expect(textarea).toHaveValue('Draft');
    });
});
