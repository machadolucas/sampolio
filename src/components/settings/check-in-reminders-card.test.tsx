// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { CheckInRemindersCard, useCheckInReminders } from './check-in-reminders-card';

const h = vi.hoisted(() => ({
  reminders: vi.fn(), browser: vi.fn(), ask: vi.fn(), error: vi.fn(), success: vi.fn(),
  notify: vi.fn(), reload: vi.fn(),
}));
vi.mock('@/lib/actions/user-preferences', () => ({
  updateCheckInReminders: h.reminders, updateCheckInNotifications: h.browser,
}));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => h }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: h.notify }));

function Settings() {
  const settings = useCheckInReminders('alex');
  return (
    <>
      <button onClick={() => settings.setSaved({ banner: true, browser: false })}>Off</button>
      <button onClick={() => settings.setSaved({ banner: true, browser: true })}>On</button>
      <CheckInRemindersCard settings={settings} reload={h.reload} />
    </>
  );
}
const browser = () => screen.getByRole('switch', { name: 'Browser check-in notifications' });
const banner = () => screen.getByRole('switch', { name: 'Monthly check-in reminders' });
const load = (name: 'On' | 'Off') => fireEvent.click(screen.getByText(name));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: h.ask });
  h.browser.mockResolvedValue({ success: true });
  h.reminders.mockResolvedValue({ success: true });
});
afterEach(() => vi.unstubAllGlobals());

it('never prompts on load and can grant permission here without changing the saved account choice', async () => {
  renderWithProviders(<Settings />);
  expect(browser()).toBeDisabled();
  load('On');
  expect(browser()).toBeChecked();
  expect(h.ask).not.toHaveBeenCalled();
  h.ask.mockImplementation(async () => { vi.stubGlobal('Notification', { permission: 'granted' }); });
  fireEvent.click(screen.getByRole('button', { name: 'Allow on this browser' }));
  expect(await screen.findByText('Notifications allowed in this browser.')).toBeVisible();
  expect(h.ask).toHaveBeenCalledOnce();
  expect(h.browser).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
});

it('does not save when permission is dismissed or unavailable', async () => {
  renderWithProviders(<Settings />);
  load('Off');
  h.ask.mockRejectedValueOnce(new Error('unsupported'));
  fireEvent.click(browser());
  await waitFor(() => expect(h.error).toHaveBeenCalledOnce());
  expect(browser()).not.toBeChecked();
  expect(h.browser).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
});

it.each(['denied', 'unsupported'])('can still turn off an existing opt-in when %s', async permission => {
  vi.stubGlobal('Notification', permission === 'unsupported' ? undefined : { permission });
  renderWithProviders(<Settings />);
  load('Off');
  expect(browser()).toBeDisabled();
  load('On');
  expect(browser()).toBeEnabled();
  fireEvent.click(browser());
  await waitFor(() => expect(h.notify).toHaveBeenCalledOnce());
  expect(h.browser).toHaveBeenCalledExactlyOnceWith(false, 'alex');
  expect(browser()).not.toBeChecked();
  expect(h.ask).not.toHaveBeenCalled();
});

it('preserves the other choice through a refresh and reloads after an unconfirmed save', async () => {
  const request = Promise.withResolvers<unknown>();
  h.reminders.mockReturnValueOnce(request.promise);
  renderWithProviders(<Settings />);
  load('Off');
  fireEvent.click(banner());
  expect(h.reminders).toHaveBeenCalledExactlyOnceWith(false, 'alex');
  load('On');
  expect(banner()).toBeDisabled();
  expect(banner()).not.toBeChecked();
  expect(browser()).toBeChecked();
  expect(browser()).toBeDisabled();
  await act(async () => request.reject(new Error('offline')));
  expect(h.reload).toHaveBeenCalledOnce();
  expect(h.error).toHaveBeenCalledOnce();
  expect(banner()).toBeChecked();
  expect(browser()).toBeChecked();
  expect(h.notify).not.toHaveBeenCalled();
});

it('pauses delivery and retains opt-in when banner reminders are turned off', async () => {
  renderWithProviders(<Settings />);
  load('On');
  fireEvent.click(banner());
  await waitFor(() => expect(h.notify).toHaveBeenCalledOnce());
  expect(screen.getByText(/paused while reminders are off/)).toBeVisible();
  expect(browser()).toBeChecked();
  expect(h.browser).not.toHaveBeenCalled();
});
