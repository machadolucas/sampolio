// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelConfirmations, ConfirmDialog } from '@/components/ui/confirmation';
import type { ClientSession } from '@/lib/auth-client';
import { RECENT_SIGN_IN_REQUIRED_MESSAGE } from '@/lib/auth/constants';
import { AccountPanel } from './account-panel';

const mocks = vi.hoisted(() => ({
  session: undefined as ClientSession | undefined,
  reset: vi.fn(),
  refreshData: vi.fn(),
  refreshRoute: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  show: vi.fn(),
}));

vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: mocks.session }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refreshRoute }) }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ refreshData: mocks.refreshData }) }));
vi.mock('@/components/providers/toast-provider', () => ({
  useToast: () => ({ success: mocks.success, error: mocks.error, show: mocks.show }),
}));
vi.mock('@/lib/actions/account', () => ({
  resetMyData: mocks.reset,
  changeMyPassword: vi.fn(),
  updateMyAvatar: vi.fn(),
  getAccountDeletionPreflight: vi.fn(),
  deleteMyAccount: vi.fn(),
}));
vi.mock('@/lib/hooks/use-user-profiles', () => ({ useUserProfiles: () => ({}) }));
vi.mock('@/components/ui/avatar-editor-dialog', () => ({ AvatarEditorDialog: () => null }));
vi.mock('./passkeys-panel', () => ({ PasskeysPanel: () => null }));

const alex: ClientSession = { user: { id: 'alex', email: 'alex@example.com', name: 'Alex', role: 'user' } };
const sam: ClientSession = { user: { id: 'sam', email: 'sam@example.com', name: 'Sam', role: 'user' } };
const accountPanel = <><AccountPanel isDark={false} /><ConfirmDialog /></>;

function reviewReset() {
  fireEvent.click(screen.getByRole('button', { name: 'Start fresh…' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Start fresh?' }));
  const review = dialog.getByRole('button', { name: 'Start fresh' });
  expect(review).toBeDisabled();
  fireEvent.click(dialog.getByRole('checkbox', { name: /I understand/ }));
  expect(review).toBeEnabled();
  return review;
}

async function findFinalConfirmation() {
  return within(await screen.findByRole('alertdialog', { name: 'Permanently delete your financial data?' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session = alex;
  mocks.reset.mockResolvedValue({ success: true, data: { revokeUnconfirmed: false } });
});

afterEach(cancelConfirmations);

describe('Start fresh', () => {
  it('sends the reviewed account once and locks the dialog while clearing data', async () => {
    let finish!: (value: { success: true; data: { revokeUnconfirmed: boolean } }) => void;
    mocks.reset.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(accountPanel);
    const review = reviewReset();
    expect(screen.getByText('alex@example.com')).toBeInTheDocument();
    fireEvent.click(review);
    fireEvent.click(review);

    const confirmation = await findFinalConfirmation();
    expect(confirmation.getByText('alex@example.com')).toBeInTheDocument();
    expect(mocks.reset).not.toHaveBeenCalled();
    const accept = confirmation.getByRole('button', { name: 'Delete my data' });
    fireEvent.click(accept);
    fireEvent.click(accept);
    await waitFor(() => expect(mocks.reset).toHaveBeenCalledExactlyOnceWith({ reviewedUserId: 'alex' }));

    const dialog = within(screen.getByRole('dialog', { name: 'Start fresh?' }));
    expect(dialog.getByRole('button', { name: 'Start fresh' })).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(dialog.queryByRole('button', { name: 'Close dialog' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Start fresh?' })).toBeInTheDocument();

    await act(async () => finish({ success: true, data: { revokeUnconfirmed: true } }));
    expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'warn', sticky: true, detail: expect.stringContaining('Check access at your bank.'),
    }));
    expect(mocks.refreshData).toHaveBeenCalledOnce();
    expect(mocks.refreshRoute).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Start fresh?' })).not.toBeInTheDocument());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('requires a new review after the session changes or becomes unavailable', () => {
    const view = render(<><AccountPanel isDark={false} /><ConfirmDialog /></>);
    const review = reviewReset();
    mocks.session = undefined;
    view.rerender(<><AccountPanel isDark={false} /><ConfirmDialog /></>);
    expect(review).toBeDisabled();
    mocks.session = sam;
    view.rerender(<><AccountPanel isDark={false} /><ConfirmDialog /></>);
    expect(review).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Your sign-in changed or is unavailable.');
    expect(screen.getByText('alex@example.com')).toBeInTheDocument();
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it('discards a final confirmation if another account is signed in', async () => {
    const view = render(<><AccountPanel isDark={false} /><ConfirmDialog /></>);
    fireEvent.click(reviewReset());
    const confirmation = await findFinalConfirmation();
    mocks.session = sam;
    view.rerender(<><AccountPanel isDark={false} /><ConfirmDialog /></>);
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my data' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Your sign-in changed or is unavailable.');
    expect(mocks.reset).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeDisabled();
  });

  it('says the outcome is unknown and refreshes after losing the response', async () => {
    mocks.reset.mockRejectedValueOnce(new Error('Connection interrupted'));
    render(accountPanel);
    fireEvent.click(reviewReset());
    const confirmation = await findFinalConfirmation();
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my data' }));

    await waitFor(() => expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'error',
      summary: 'Could not confirm the reset',
      detail: 'Check your financial data and bank access before trying again.',
      sticky: true,
    })));
    expect(mocks.refreshData).toHaveBeenCalledOnce();
    expect(mocks.refreshRoute).toHaveBeenCalledOnce();
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it('surfaces the recent sign-in requirement and clears the acknowledgment', async () => {
    mocks.reset.mockResolvedValueOnce({ success: false, error: RECENT_SIGN_IN_REQUIRED_MESSAGE });
    render(accountPanel);
    const review = reviewReset();
    fireEvent.click(review);
    const confirmation = await findFinalConfirmation();
    fireEvent.click(confirmation.getByRole('button', { name: 'Delete my data' }));

    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(
      'Could not reset your data', RECENT_SIGN_IN_REQUIRED_MESSAGE,
    ));
    expect(review).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /I understand/ })).not.toBeChecked();
    expect(mocks.refreshData).not.toHaveBeenCalled();
  });
});
