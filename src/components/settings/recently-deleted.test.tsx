// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyRemoteDataChanged } from '@/lib/hooks/use-data-refresh';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { RecentlyDeleted } from './recently-deleted';

const h = vi.hoisted(() => ({ list: vi.fn(), restore: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/actions/undo', () => ({ getRecentlyDeleted: h.list, undoDelete: h.restore }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => h }));

const entry = (label: string, ms = 60_000) => ({
  label, undoId: label.toLowerCase(), until: new Date(Date.now() + ms).toISOString(),
});
const list = (...data: ReturnType<typeof entry>[]) => ({ success: true, data });

beforeEach(() => {
  vi.resetAllMocks();
  h.list.mockResolvedValue(list(entry('Rent')));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('Recently deleted', () => {
  it('drops each row at its own deadline without another network request', async () => {
    vi.useFakeTimers();
    h.list.mockResolvedValue(list(entry('Gone', -1), entry('Rent', 1000), entry('Car', 2000)));
    await act(async () => { render(<RecentlyDeleted />); });
    expect(screen.queryByText('Gone')).not.toBeInTheDocument();
    expect(screen.getByText('Rent')).toBeVisible();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByText('Rent')).not.toBeInTheDocument();
    expect(screen.getByText('Car')).toBeVisible();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText('No items to restore.')).toBeVisible();
    expect(h.list).toHaveBeenCalledOnce();
  });

  it('ignores a delayed first read after a newer empty list', async () => {
    const first = Promise.withResolvers<ReturnType<typeof list>>();
    h.list.mockReturnValueOnce(first.promise).mockResolvedValueOnce(list());
    render(<RecentlyDeleted />);
    await waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    await act(async () => { notifyRemoteDataChanged(); });
    expect(screen.getByText('No items to restore.')).toBeVisible();
    await act(async () => { first.resolve(list(entry('Rent'))); });
    expect(screen.queryByText('Rent')).not.toBeInTheDocument();
  });

  it('removes a confirmed restore immediately and prevents a duplicate during the request', async () => {
    const restore = Promise.withResolvers<{ success: boolean }>();
    h.restore.mockReturnValueOnce(restore.promise);
    render(<ThemeProvider><RecentlyDeleted /></ThemeProvider>);
    const button = await screen.findByRole('button', { name: 'Restore Rent' });
    h.list.mockRejectedValueOnce(new Error('Offline'));
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(h.restore).toHaveBeenCalledExactlyOnceWith('rent');
    await act(async () => { restore.resolve({ success: true }); });
    expect(screen.queryByText('Rent')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(h.success).toHaveBeenCalledExactlyOnceWith('Rent is back');
  });

  it('reloads after another tab used the entry and never announces a second success', async () => {
    h.restore.mockResolvedValueOnce({ success: false, error: 'It can no longer be brought back' });
    render(<RecentlyDeleted />);
    const button = await screen.findByRole('button', { name: 'Restore Rent' });
    h.list.mockResolvedValueOnce(list());
    fireEvent.click(button);
    expect(await screen.findByText('No items to restore.')).toBeVisible();
    expect(h.error).toHaveBeenCalledExactlyOnceWith("Couldn't bring back Rent", 'It can no longer be brought back');
    expect(h.success).not.toHaveBeenCalled();
  });

  it('distinguishes an unconfirmed response from a refused restore', async () => {
    h.restore.mockRejectedValueOnce(new Error('Disconnected'));
    render(<RecentlyDeleted />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Rent' }));
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
    expect(h.error).toHaveBeenCalledWith('Could not confirm the restore', expect.any(String));
    expect(h.success).not.toHaveBeenCalled();
  });
});
