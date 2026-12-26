import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { createMockAccount, createMockInvestment, createMockSnapshot } from '@/test/mocks';
import type { CheckInEntry } from '@/types';
import { getCheckInEntities, getCheckInExpected, getCheckInReminderStatus, saveMonthlyCheckIn } from './check-in';

const h = vi.hoisted(() => ({
  auth: vi.fn(), accounts: vi.fn(), wealth: vi.fn(), snapshots: vi.fn(), project: vi.fn(),
  prefs: vi.fn(), completedSession: vi.fn(),
  save: vi.fn(), tag: vi.fn(), Conflict: class CheckInConflictError extends Error {},
}));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccounts: h.accounts, cachedGetWealthData: h.wealth, cachedGetBalanceSnapshots: h.snapshots,
  cachedGetUserPreferences: h.prefs, cachedGetLatestCompletedSession: h.completedSession,
}));
vi.mock('@/lib/account-projection', () => ({ computeAccountProjection: h.project }));
vi.mock('@/lib/db/reconciliation', () => ({ saveMonthlyCheckIn: h.save, CheckInConflictError: h.Conflict }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));

const month = getCurrentYearMonth();
const account = createMockAccount({ id: 'shared-id', startingDate: addMonths(month, -6) });
const investment = { ...createMockInvestment({ id: account.id, valuationDate: month, startingValuation: 50 }), contributions: [] };
const cash: CheckInEntry = {
  entityType: 'cash-account', entityId: account.id, currency: 'EUR', expectedBalance: 1000, actualBalance: 980,
};

beforeEach(() => {
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
  h.accounts.mockResolvedValue([account, { ...account, id: 'old', isArchived: true }]);
  h.wealth.mockResolvedValue({ investments: [investment], receivables: [], debts: [] });
  h.snapshots.mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

describe('device check-in reminder status', () => {
  it('authenticates and validates the expected user and month before reading data', async () => {
    h.auth.mockResolvedValueOnce(null);
    expect(await getCheckInReminderStatus('', 'invalid')).toEqual({ success: false, error: 'Unauthorized' });
    expect(await getCheckInReminderStatus('sam', month)).toEqual({ success: false, error: 'Unauthorized' });
    expect(await getCheckInReminderStatus('', month)).toEqual({ success: false, error: 'Invalid request' });
    expect(await getCheckInReminderStatus('alex', '2026-13')).toEqual({ success: false, error: 'Invalid request' });
    expect(h.prefs).not.toHaveBeenCalled();
    expect(h.completedSession).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { checkInNotificationsEnabled: false },
    { checkInNotificationsEnabled: true, checkInRemindersEnabled: false },
  ])('skips the session read when device reminders are disabled (%j)', async (prefs) => {
    h.prefs.mockResolvedValue(prefs);
    expect(await getCheckInReminderStatus('alex', month)).toEqual({ success: true, data: { due: false } });
    expect(h.prefs).toHaveBeenCalledExactlyOnceWith('alex');
    expect(h.completedSession).not.toHaveBeenCalled();
  });

  it('skips reads for a device month the server cannot save yet', async () => {
    expect(await getCheckInReminderStatus('alex', addMonths(month, 1))).toEqual({ success: true, data: { due: false } });
    expect(h.prefs).not.toHaveBeenCalled();
    expect(h.completedSession).not.toHaveBeenCalled();
  });

  it.each([
    { completedMonth: null, due: true },
    { completedMonth: addMonths(month, -2), due: true },
    { completedMonth: addMonths(month, -1), due: false },
    { completedMonth: month, due: false },
  ])('returns only due status for the device month with completion $completedMonth', async ({ completedMonth, due }) => {
    h.prefs.mockResolvedValue({ checkInNotificationsEnabled: true });
    h.completedSession.mockResolvedValue(completedMonth ? { id: 'private-session', yearMonth: completedMonth } : null);
    expect(await getCheckInReminderStatus('alex', addMonths(month, -1))).toEqual({ success: true, data: { due } });
    expect(h.completedSession).toHaveBeenCalledExactlyOnceWith('alex');
  });

  it('fails closed without exposing read errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.prefs.mockRejectedValueOnce(new Error('Private preference read failure'));
    expect(await getCheckInReminderStatus('alex', month)).toEqual({ success: false, error: 'Failed to load check-in reminder status' });
    expect(h.completedSession).not.toHaveBeenCalled();

    h.prefs.mockResolvedValue({ checkInNotificationsEnabled: true });
    h.completedSession.mockRejectedValue(new Error('Private session read failure'));
    expect(await getCheckInReminderStatus('alex', month)).toEqual({ success: false, error: 'Failed to load check-in reminder status' });
  });
});

describe('monthly check-in actions', () => {
  it('authenticates before reading or writing', async () => {
    h.auth.mockResolvedValue(null);
    expect((await getCheckInEntities()).success).toBe(false);
    expect((await getCheckInExpected(month)).success).toBe(false);
    expect((await saveMonthlyCheckIn(month, [cash])).success).toBe(false);
    expect(h.accounts).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('asks only for the needed cash horizon and separates equal ids across types', async () => {
    h.project.mockResolvedValue({
      monthly: [{ yearMonth: month, openingBalance: 1000, startingBalance: 1200, isActualized: true }],
    });
    const result = await getCheckInExpected(month);
    expect(result.data).toEqual({ 'cash-account:shared-id': { expected: 1000 }, 'investment:shared-id': { expected: 50 } });
    expect(h.project).toHaveBeenCalledOnce();
    expect(h.project).toHaveBeenCalledWith('alex', account.id, { filters: { endDate: month } });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('uses the recorded historical opening, never the live bank balance or newer valuation', async () => {
    const earlier = addMonths(month, -1);
    const snapshot = createMockSnapshot({ entityId: account.id, yearMonth: month });
    h.snapshots.mockResolvedValue([
      snapshot, { ...snapshot, yearMonth: earlier, source: 'bank-sync', monthStartBalance: 950, actualBalance: 1200 },
    ]);
    const result = await getCheckInExpected(earlier);
    expect(result.data).toEqual({
      'cash-account:shared-id': { expected: 950, historyOnly: true },
      'investment:shared-id': { expected: null, historyOnly: true },
    });
    expect(h.project).not.toHaveBeenCalled();
  });

  it('leaves missing openings empty and fails the read on a forecast error', async () => {
    h.project.mockResolvedValue({ monthly: [] });
    expect((await getCheckInExpected(month)).data?.['cash-account:shared-id'].expected).toBeNull();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.project.mockRejectedValue(new Error('Read failed'));
    expect(await getCheckInExpected(month)).toMatchObject({ success: false });
  });

  it('rejects invalid batches and future months before a transaction', async () => {
    const debt: CheckInEntry = { ...cash, entityType: 'debt' };
    for (const batch of [[], [cash, cash], [{ ...cash, entityId: '' }], [{ ...cash, actualBalance: NaN }],
      [{ ...cash, installmentAmount: 12 }], [{ ...debt, actualBalance: -1 }],
      [{ ...cash, entityType: 'receivable' as const, actualBalance: -1 }], [{ ...debt, remainingInstallments: 1.5 }]]) {
      expect((await saveMonthlyCheckIn(month, batch)).success).toBe(false);
    }
    for (const date of ['2025-13', addMonths(month, 1)]) {
      expect((await getCheckInExpected(date)).success).toBe(false);
      expect((await saveMonthlyCheckIn(date, [cash])).success).toBe(false);
    }
    expect(h.save).not.toHaveBeenCalled();
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('publishes the affected tags only after a successful transaction', async () => {
    h.save.mockRejectedValueOnce(new h.Conflict());
    expect((await saveMonthlyCheckIn(month, [cash])).success).toBe(false);
    expect(h.tag).not.toHaveBeenCalled();
    const entries: CheckInEntry[] = [cash, { ...cash, entityType: 'debt', remainingInstallments: 0 }];
    expect(await saveMonthlyCheckIn(month, entries)).toEqual({ success: true, data: null });
    expect(h.save).toHaveBeenLastCalledWith('alex', month, entries);
    expect(h.tag.mock.calls.flat()).toEqual(['user:alex:reconciliation', 'user:alex:accounts', 'user:alex:debts']);
  });
});
