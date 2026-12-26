// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { PushNotificationsCard, usePushNotifications } from './push-notifications-card';

const h = vi.hoisted(() => ({
  money: vi.fn(), split: vi.fn(), success: vi.fn(), error: vi.fn(), notify: vi.fn(), reload: vi.fn(),
}));
vi.mock('@/lib/actions/user-preferences', () => ({
  updateMoneyAlertPrefs: h.money, updateSplitNotificationPrefs: h.split,
}));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => h }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: h.notify }));

function Settings() {
  const settings = usePushNotifications();
  return (
    <>
      <button onClick={() => settings.setSaved({})}>Load</button>
      <button onClick={() => settings.setSaved({
        splitNotificationPrefs: { 'expense.updated': false },
        moneyAlertPrefs: { 'unusual-charge': true },
      })}>Refresh</button>
      <PushNotificationsCard settings={settings} configured={false} reload={h.reload} />
    </>
  );
}

const toggle = (name: string) => screen.getByRole('switch', { name });

beforeEach(() => {
  vi.resetAllMocks();
  h.reload.mockResolvedValue(undefined);
  renderWithProviders(<Settings />);
});

describe('push notification choices', () => {
  it('waits for saved preferences and identifies the defaults even without delivery', async () => {
    for (const control of screen.getAllByRole('switch')) expect(control).toBeDisabled();
    expect(screen.queryByText('5 of 5 on')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Load'));
    expect(screen.getByText('0 of 3 on')).toBeVisible();
    expect(screen.getByText('5 of 5 on')).toBeVisible();
    expect(screen.getByText(/Phone delivery is off/)).toBeVisible();
    expect(toggle('Unusual payment')).toHaveAccessibleDescription(/unusually large/);
    h.split.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByText('New expenses'));
    expect(h.split).toHaveBeenCalledExactlyOnceWith('expense.created', false);
    await waitFor(() => expect(toggle('New expenses')).toBeEnabled());
    expect(toggle('New expenses')).not.toBeChecked();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.success).toHaveBeenCalledWith('New expenses off');
  });

  it('keeps pending choices over refreshed data and rolls back only the failed save', async () => {
    const first = Promise.withResolvers<{ success: boolean; error: string }>();
    h.split.mockReturnValueOnce(first.promise);
    h.money.mockResolvedValueOnce({ success: true });
    fireEvent.click(screen.getByText('Load'));
    const control = toggle('New expenses');
    fireEvent.click(control);
    expect(control).toBeDisabled();
    fireEvent.click(control);
    expect(h.split).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('Refresh'));
    expect(control).not.toBeChecked();
    expect(toggle('Edited expenses')).not.toBeChecked();
    expect(toggle('Unusual payment')).toBeChecked();
    fireEvent.click(toggle('Bank connection needs you'));
    expect(h.money).toHaveBeenCalledExactlyOnceWith('connection', true);
    await waitFor(() => expect(h.notify).toHaveBeenCalledOnce());
    await act(async () => first.resolve({ success: false, error: 'Could not save' }));
    expect(h.reload).toHaveBeenCalledOnce();
    expect(h.error).toHaveBeenCalledOnce();
    expect(control).toBeEnabled();
    expect(control).toBeChecked();
    expect(toggle('Edited expenses')).not.toBeChecked();
    expect(toggle('Unusual payment')).toBeChecked();
    expect(toggle('Bank connection needs you')).toBeChecked();
    expect(h.notify).toHaveBeenCalledOnce();
  });

  it('applies only the acknowledged switch from an older response', async () => {
    const saving = Promise.withResolvers<{ success: boolean; data: object }>();
    h.money.mockReturnValueOnce(saving.promise);
    fireEvent.click(screen.getByText('Load'));
    fireEvent.click(toggle('Bank connection needs you'));
    fireEvent.click(screen.getByText('Refresh'));
    await act(async () => saving.resolve({ success: true, data: { moneyAlertPrefs: { connection: true } } }));
    expect(toggle('Unusual payment')).toBeChecked();
    expect(toggle('Bank connection needs you')).toBeChecked();
    expect(toggle('Edited expenses')).not.toBeChecked();
    expect(screen.getByText('2 of 3 on')).toBeVisible();
  });

  it('re-reads after a transport failure without claiming success', async () => {
    h.money.mockRejectedValueOnce(new Error('Offline'));
    fireEvent.click(screen.getByText('Load'));
    fireEvent.click(toggle('Unusual payment'));
    await waitFor(() => expect(h.reload).toHaveBeenCalledOnce());
    expect(toggle('Unusual payment')).toBeEnabled();
    expect(toggle('Unusual payment')).not.toBeChecked();
    expect(h.success).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledOnce();
  });
});
