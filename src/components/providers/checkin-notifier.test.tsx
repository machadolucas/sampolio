// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissCheckInNotifications, PERMISSION_CHANGED } from '@/lib/checkin-notifications';
import { CheckinNotifier } from './checkin-notifier';

const h = vi.hoisted(() => ({
  session: { user: { id: 'alex' } } as { user: { id: string } } | null,
  status: vi.fn(), subscribe: vi.fn(), show: vi.fn(), get: vi.fn(), list: vi.fn(),
  month: '2026-10',
}));
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: h.session }) }));
vi.mock('@/lib/actions/check-in', () => ({ getCheckInReminderStatus: h.status }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ subscribeDataChanges: h.subscribe }));
vi.mock('@/lib/projection', () => ({ getCurrentYearMonth: () => h.month }));

const tag = 'sampolio-monthly-checkin';
const key = 'sampolio-checkin-notified:alex';
const granted = { permission: 'granted' };
const registration = { active: {}, showNotification: h.show, getNotifications: h.list };
const worker = Object.assign(new EventTarget(), { getRegistration: h.get });
const flush = () => act(async () => { await Promise.resolve(); });
const mount = () => render(<CheckinNotifier enabled />);
const resume = () => document.dispatchEvent(new Event('visibilitychange'));

beforeEach(() => {
  vi.resetAllMocks();
  h.month = '2026-10';
  h.session = { user: { id: 'alex' } };
  h.status.mockResolvedValue({ success: true, data: { due: true } });
  h.get.mockResolvedValue(registration);
  h.list.mockResolvedValue([]);
  h.subscribe.mockReturnValue(vi.fn());
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker });
  vi.stubGlobal('Notification', granted);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  Reflect.deleteProperty(navigator, 'locks');
});

it('does no status work while disabled, signed out, blocked or hidden', async () => {
  const view = render(<CheckinNotifier enabled={false} />);
  h.session = null;
  view.rerender(<CheckinNotifier enabled />);
  vi.stubGlobal('Notification', { permission: 'denied' });
  h.session = { user: { id: 'alex' } };
  view.rerender(<CheckinNotifier enabled />);
  await flush();
  vi.stubGlobal('Notification', granted);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  resume();
  await flush();
  expect(h.status).not.toHaveBeenCalled();
  expect(h.show).not.toHaveBeenCalled();
});

it('notifies once per account/month, with no dates, amounts or user details on the lock screen', async () => {
  const view = mount();
  await flush();
  expect(h.status).toHaveBeenCalledWith('alex', '2026-10');
  expect(h.show).toHaveBeenCalledWith('Monthly check-in', {
    tag, body: 'Open Sampolio to review your opening balances.', icon: '/icons/icon-192.png',
    data: { deliveryId: expect.any(String) },
  });
  expect(localStorage.getItem(key)).toBe('2026-10');
  resume();
  await flush();
  expect(h.status).toHaveBeenCalledOnce();
  h.session = { user: { id: 'sam' } };
  view.rerender(<CheckinNotifier enabled />);
  await flush();
  expect(localStorage.getItem('sampolio-checkin-notified:sam')).toBe('2026-10');
  h.month = '2026-11';
  resume();
  await flush();
  expect(h.status).toHaveBeenLastCalledWith('sam', '2026-11');
  expect(h.show).toHaveBeenCalledTimes(3);
});

it('honours an old browser-wide stamp for only that month', async () => {
  localStorage.setItem('sampolio-checkin-notified-2026-10', '2026-10-04');
  mount();
  await flush();
  expect(h.status).not.toHaveBeenCalled();
  h.month = '2026-11';
  resume();
  await flush();
  expect(h.show).toHaveBeenCalledOnce();
});

it.each(['signout', 'completed', 'disabled', 'revoked', 'account', 'hidden', 'month'])(
  'discards a pending response after %s',
  async cause => {
    const status = Promise.withResolvers<unknown>();
    h.status.mockReturnValueOnce(status.promise).mockResolvedValue({ success: true, data: { due: false } });
    const view = mount();
    await flush();
    expect(h.status).toHaveBeenCalledOnce();
    switch (cause) {
      case 'signout': dismissCheckInNotifications('signout'); resume(); break;
      case 'completed': dismissCheckInNotifications('completed'); break;
      case 'disabled': view.rerender(<CheckinNotifier enabled={false} />); break;
      case 'revoked': vi.stubGlobal('Notification', { permission: 'denied' }); break;
      case 'account': h.session = { user: { id: 'sam' } }; view.rerender(<CheckinNotifier enabled />); break;
      case 'hidden': vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden'); break;
      case 'month': h.month = '2026-11'; break;
    }
    status.resolve({ success: true, data: { due: true } });
    await flush();
    expect(h.show).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
  }
);

it('closes only its own late delivery after sign-out', async () => {
  const pending = Promise.withResolvers<void>();
  h.show.mockReturnValue(pending.promise);
  mount();
  await flush();
  const close = vi.fn();
  const other = vi.fn();
  dismissCheckInNotifications('signout');
  await flush();
  h.list.mockResolvedValue([
    { tag, close, data: h.show.mock.calls[0][1].data },
    { tag, close: other, data: { deliveryId: 'newer' } },
  ]);
  pending.resolve();
  await flush();
  expect(close).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
});

it('keeps one delivery when a foreground event overlaps the notification', async () => {
  const pending = Promise.withResolvers<void>();
  h.show.mockReturnValue(pending.promise);
  mount();
  await flush();
  resume();
  pending.resolve();
  await flush();
  expect(h.show).toHaveBeenCalledOnce();
  expect(localStorage.getItem(key)).toBe(h.month);
});

it('keeps the month retryable after a failed read or delivery', async () => {
  h.status.mockResolvedValueOnce({ success: false });
  h.show.mockRejectedValueOnce(new Error('offline'));
  mount();
  await flush();
  expect(h.show).not.toHaveBeenCalled();
  resume();
  await flush();
  expect(localStorage.getItem(key)).toBeNull();
  resume();
  await flush();
  expect(h.show).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(key)).toBe(h.month);
});

it('closes a displayed reminder after a remote completion and leaves unrelated notices alone', async () => {
  mount();
  await flush();
  const close = vi.fn();
  const other = vi.fn();
  h.list.mockResolvedValue([{ tag, close }, { tag: 'other', close: other }]);
  h.status.mockResolvedValue({ success: true, data: { due: false } });
  h.subscribe.mock.calls[0][0]('remote');
  await flush();
  expect(close).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(h.show).toHaveBeenCalledOnce();
});

it('checks again when a new worker takes control and after permission changes', async () => {
  vi.stubGlobal('Notification', { permission: 'default' });
  mount();
  await flush();
  expect(h.status).not.toHaveBeenCalled();
  vi.stubGlobal('Notification', granted);
  h.get.mockRejectedValueOnce(new Error('not ready'));
  window.dispatchEvent(new Event(PERMISSION_CHANGED));
  await flush();
  expect(h.show).not.toHaveBeenCalled();
  worker.dispatchEvent(new Event('controllerchange'));
  await flush();
  expect(h.show).toHaveBeenCalledOnce();
});

it('rechecks delivery under the browser lock so simultaneous windows show one alert', async () => {
  let queue = Promise.resolve();
  const request = vi.fn((_name: string, run: () => Promise<void>) => {
    queue = queue.then(run);
    return queue;
  });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
  mount();
  mount();
  await queue;
  expect(request).toHaveBeenCalledTimes(2);
  expect(h.show).toHaveBeenCalledOnce();
  expect(h.status).toHaveBeenCalledOnce();
});
