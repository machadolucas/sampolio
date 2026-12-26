// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelConfirmations, ConfirmDialog } from '@/components/ui/confirmation';
import { notifyRemoteDataChanged } from '@/lib/hooks/use-data-refresh';
import type { HistoryCompactionStats } from '@/types';
import { HistoryCleanupCard } from './history-cleanup-card';

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  remove: vi.fn(),
  undo: vi.fn(),
  show: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@/lib/actions/maintenance', () => ({ previewHistoryCompaction: mocks.preview, compactHistory: mocks.remove }));
vi.mock('@/lib/actions/undo', () => ({ undoDelete: mocks.undo }));
vi.mock('@/components/providers/toast-provider', () => ({
  useToast: () => ({ show: mocks.show, error: mocks.error, success: mocks.success }),
}));

const review: HistoryCompactionStats = {
  previewId: 'preview-1',
  overrides: 3,
  accounts: [
    { accountId: 'checking', name: 'Checking', count: 2, firstMonth: '2025-01', lastMonth: '2025-03' },
    { accountId: 'savings', name: 'Savings', count: 1, firstMonth: '2025-02', lastMonth: '2025-02' },
  ],
};

function renderCleanup() {
  render(<><HistoryCleanupCard /><ConfirmDialog /></>);
  return {
    preview: screen.getByRole('button', { name: 'Preview cleanup' }),
    remove: screen.getByRole('button', { name: 'Remove expired changes' }),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.preview.mockResolvedValue({ success: true, data: review });
  mocks.remove.mockResolvedValue({ success: true, data: { ...review, undoId: 'undo-1' } });
  mocks.undo.mockResolvedValue({ success: true });
});

afterEach(cancelConfirmations);

describe('HistoryCleanupCard', () => {
  it('previews each account, asks for confirmation, and offers Undo for the confirmed batch', async () => {
    const buttons = renderCleanup();
    expect(buttons.remove).toBeDisabled();
    fireEvent.click(buttons.preview);
    const accounts = within(await screen.findByRole('list', { name: 'Expired changes by account' }));
    expect(accounts.getByText('Checking')).toBeInTheDocument();
    expect(accounts.getByText('2 changes · January 2025 – March 2025')).toBeInTheDocument();
    expect(accounts.getByText('1 change · February 2025')).toBeInTheDocument();

    fireEvent.click(buttons.remove);
    const confirmation = within(await screen.findByRole('alertdialog', { name: 'Remove expired changes?' }));
    expect(confirmation.getByText(/move the start of a forecast back/)).toBeInTheDocument();
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.click(confirmation.getByRole('button', { name: 'Remove changes' }));

    await waitFor(() => expect(mocks.show).toHaveBeenCalledOnce());
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(review.previewId);
    expect(buttons.remove).toBeDisabled();
    const notice = mocks.show.mock.lastCall?.[0];
    expect(notice).toMatchObject({ summary: 'Cleanup batch deleted', action: { label: 'Undo' } });
    await act(async () => { await notice.action.onClick(); });
    expect(mocks.undo).toHaveBeenCalledWith('undo-1');
  });

  it('shows an empty preview with removal disabled', async () => {
    mocks.preview.mockResolvedValueOnce({ success: true, data: { ...review, overrides: 0, accounts: [] } });
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    expect(await screen.findByText('No expired one-time changes to remove.')).toBeInTheDocument();
    expect(buttons.remove).toBeDisabled();
  });

  it('discards a preview changed by another tab while confirmation is open', async () => {
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    await screen.findByText('Checking');
    fireEvent.click(buttons.remove);
    const confirmation = within(await screen.findByRole('alertdialog'));
    mocks.preview.mockResolvedValueOnce({ success: true, data: { ...review, previewId: 'updated' } });
    await act(async () => { notifyRemoteDataChanged(); });
    fireEvent.click(confirmation.getByRole('button', { name: 'Remove changes' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(await screen.findByText(/Your data changed/)).toBeInTheDocument();
    expect(buttons.remove).toBeDisabled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('keeps the approved items visible when a preference update leaves the batch unchanged', async () => {
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    await screen.findByText('Checking');
    await act(async () => { notifyRemoteDataChanged(); });
    expect(mocks.preview).toHaveBeenCalledTimes(2);
    expect(buttons.remove).toBeEnabled();
    expect(screen.getByText('Checking')).toBeInTheDocument();
  });

  it('rechecks changes received before a delayed preview reaches the screen', async () => {
    let finish!: (value: { success: true; data: HistoryCompactionStats }) => void;
    mocks.preview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ success: true, data: { ...review, previewId: 'updated' } });
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    await act(async () => { notifyRemoteDataChanged(); });
    await act(async () => { finish({ success: true, data: review }); });

    expect(await screen.findByText(/Your data changed/)).toBeInTheDocument();
    expect(buttons.remove).toBeDisabled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each([
    { reject: false, message: 'The items changed. Nothing was removed. Preview again to review the current list.' },
    { reject: true, message: 'Check your connection and preview again.' },
  ])('requires a new preview after a failed removal ($message)', async ({ reject, message }) => {
    if (reject) mocks.remove.mockRejectedValueOnce(new Error('Network failed'));
    else mocks.remove.mockResolvedValueOnce({ success: false, error: message });
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    await screen.findByText('Checking');
    fireEvent.click(buttons.remove);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(mocks.error).toHaveBeenCalledWith('Could not remove expired changes', message);
    expect(buttons.preview).toBeEnabled();
    expect(buttons.remove).toBeDisabled();
  });

  it('clears loading and offers retry after a preview request is rejected', async () => {
    mocks.preview.mockRejectedValueOnce(new Error('Network failed'));
    const buttons = renderCleanup();
    fireEvent.click(buttons.preview);
    expect(await screen.findByRole('alert')).toHaveTextContent('Check your connection and preview again.');
    expect(mocks.error).toHaveBeenCalledWith('Could not preview cleanup', 'Check your connection and preview again.');
    expect(buttons.preview).toBeEnabled();
    expect(buttons.remove).toBeDisabled();
  });
});
