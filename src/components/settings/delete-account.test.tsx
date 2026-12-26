// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelConfirmations, ConfirmDialog } from '@/components/ui/confirmation';
import { takeAccountDeletionReceipt } from '@/lib/account-deletion-receipt';
import type { AccountDeletionPreflight, ApiResponse } from '@/types';
import { DeleteAccount } from './delete-account';

const mocks = vi.hoisted(() => ({
  preflight: vi.fn(),
  deleteAccount: vi.fn(),
  goToSignIn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/lib/actions/account', () => ({
  getAccountDeletionPreflight: mocks.preflight,
  deleteMyAccount: mocks.deleteAccount,
}));
vi.mock('@/lib/account-deletion-receipt', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/account-deletion-receipt')>(),
  goToSignIn: mocks.goToSignIn,
}));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: vi.fn() }));
vi.mock('@/components/providers/toast-provider', () => ({
  useToast: () => ({ success: mocks.success, error: mocks.error }),
}));

const alex = { id: 'alex', email: 'alex@example.com' };
const sam = { id: 'sam', email: 'sam@example.com' };
const summary = {
  accounts: 2, goals: 1, budgets: 0, trips: 1, bankConnections: 1,
  splitGroupsToLeave: 1, splitGroupsToDelete: 2, mortgagesToLeave: 1, mortgagesToDelete: 0,
};
const alexReview = { success: true, data: { reviewedUserId: alex.id, reviewId: 'alex-review', summary, blockers: [] } };
const outcome = { revokeUnconfirmed: true, avatarCleanupFailed: false };

function view(user = alex) {
  return <><DeleteAccount user={user} /><ConfirmDialog /></>;
}

function openReview() {
  fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }));
  return within(screen.getByRole('dialog', { name: 'Delete account' }));
}

async function openFinalConfirmation(dialog: ReturnType<typeof within>, email = alex.email) {
  fireEvent.change(await dialog.findByRole('textbox', { name: 'Type your email to confirm' }), { target: { value: email } });
  const next = dialog.getByRole('button', { name: 'Review deletion' });
  fireEvent.click(next);
  fireEvent.click(next);
  return within(await screen.findByRole('alertdialog', { name: 'Permanently delete your account?' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  mocks.preflight.mockResolvedValue(alexReview);
  mocks.deleteAccount.mockResolvedValue({ success: true, data: outcome });
});

afterEach(() => {
  cancelConfirmations();
  vi.restoreAllMocks();
});

describe('Delete account', () => {
  it('requires the reviewed email, defaults to cancel and makes one locked request', async () => {
    let finish!: (value: ApiResponse<typeof outcome>) => void;
    mocks.deleteAccount.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(view());
    const dialog = openReview();
    const email = await dialog.findByRole('textbox', { name: 'Type your email to confirm' });
    expect(dialog.getByText('alex@example.com')).toBeInTheDocument();
    expect(dialog.getByText(/keep the mortgage history and their existing shares/)).toBeInTheDocument();
    expect(dialog.getByText(/Existing backups may still contain/)).toBeInTheDocument();
    fireEvent.change(email, { target: { value: sam.email } });
    expect(dialog.getByRole('button', { name: 'Review deletion' })).toBeDisabled();

    const confirmation = await openFinalConfirmation(dialog);
    expect(confirmation.getByText(alex.email)).toBeInTheDocument();
    const cancel = confirmation.getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(mocks.deleteAccount).not.toHaveBeenCalled();
    const accept = confirmation.getByRole('button', { name: 'Delete my account' });
    fireEvent.click(accept);
    fireEvent.click(accept);
    await waitFor(() => expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith({
      confirmationText: alex.email,
      reviewedUserId: alex.id,
      reviewId: 'alex-review',
    }));
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(dialog.queryByRole('button', { name: 'Close dialog' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(dialog.getByText('Deleting your account…')).toBeInTheDocument();

    await act(async () => finish({ success: true, data: outcome }));
    expect(mocks.goToSignIn).toHaveBeenCalledOnce();
    expect(JSON.stringify(window.sessionStorage)).not.toContain(alex.email);
    expect(takeAccountDeletionReceipt()).toEqual(outcome);
    expect(takeAccountDeletionReceipt()).toBeNull();
  });

  it('discards a delayed preflight after the dialog is closed and opened again', async () => {
    let finish!: (value: ApiResponse<AccountDeletionPreflight>) => void;
    mocks.preflight.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(view());
    const first = openReview();
    fireEvent.click(first.getByRole('button', { name: 'Cancel' }));
    const second = openReview();
    expect(await second.findByRole('textbox')).toBeInTheDocument();
    await act(async () => finish({ success: false, error: 'Old request failed' }));
    expect(second.queryByText('Old request failed')).not.toBeInTheDocument();
    expect(second.getByRole('textbox')).toBeInTheDocument();
  });

  it('cancels the final prompt and hides the old review if the account changes', async () => {
    const ui = render(view());
    const dialog = openReview();
    await openFinalConfirmation(dialog);
    ui.rerender(view(sam));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(dialog.getByRole('alert')).toHaveTextContent('Your sign-in changed');
    expect(dialog.queryByText(alex.email)).not.toBeInTheDocument();
    expect(mocks.deleteAccount).not.toHaveBeenCalled();
  });

  it('recovers from a rejected preflight and shows blockers without accepting email', async () => {
    const blocker = `Settle up in ${'VeryLongGroupName'.repeat(12)} first.`;
    mocks.preflight.mockRejectedValueOnce(new Error('Connection interrupted'))
      .mockResolvedValueOnce({ success: true, data: { ...alexReview.data, blockers: [{ message: blocker }] } });
    render(view());
    const dialog = openReview();
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not check your account');
    fireEvent.click(dialog.getByRole('button', { name: 'Check again' }));
    expect(await dialog.findByText(blocker)).toHaveClass('wrap-anywhere');
    expect(dialog.queryByRole('textbox')).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Review deletion' })).toBeDisabled();
  });

  it('requires a new review after the server reports an impact change', async () => {
    mocks.deleteAccount.mockResolvedValueOnce({ success: false, error: 'Your deletion review changed. Review it again.' });
    mocks.preflight.mockResolvedValueOnce(alexReview)
      .mockResolvedValueOnce({ success: true, data: { ...alexReview.data, reviewId: 'changed-review' } });
    render(view());
    const dialog = openReview();
    const confirmation = await openFinalConfirmation(dialog);
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my account' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Your deletion review changed');
    fireEvent.click(dialog.getByRole('button', { name: 'Check again' }));
    expect(await dialog.findByRole('textbox')).toHaveValue('');
    expect(dialog.getByRole('button', { name: 'Review deletion' })).toBeDisabled();
  });

  it('reports an unknown outcome after losing the mutation response', async () => {
    mocks.deleteAccount.mockRejectedValueOnce(new Error('Connection interrupted'));
    render(view());
    const dialog = openReview();
    const confirmation = await openFinalConfirmation(dialog);
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my account' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not confirm account deletion');
    expect(dialog.getByRole('button', { name: 'Reload page' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: 'Review deletion' })).not.toBeInTheDocument();
    expect(mocks.goToSignIn).not.toHaveBeenCalled();
    expect(takeAccountDeletionReceipt()).toBeNull();
  });

  it('displays the receipt before continuing when browser storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    render(view());
    const dialog = openReview();
    const confirmation = await openFinalConfirmation(dialog);
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my account' }));
    expect(await dialog.findByText('Account deleted')).toBeVisible();
    expect(dialog.getByText(/Check access at your bank/)).toBeVisible();
    expect(mocks.goToSignIn).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Continue to sign in' }));
    expect(mocks.goToSignIn).toHaveBeenCalledOnce();
  });
});
