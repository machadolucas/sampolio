import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

// Action-layer tests: exercise the real auth-guard → Zod → db → updateTag
// pipeline with auth() and Next's cache APIs mocked (there is no request
// scope under vitest), and the db writing to a temp DATA_DIR.
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('next/cache', () => ({
  updateTag: vi.fn(),
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}));
// The cached wrappers use the 'use cache' directive, which needs the Next
// runtime — route them straight to the underlying db functions instead.
vi.mock('@/lib/db/cached', async () => {
  const preferences = await import('@/lib/db/user-preferences');
  const splitGroups = await import('@/lib/db/split-groups');
  return {
    cachedGetUserPreferences: preferences.getUserPreferences,
    cachedGetSplitGroupById: splitGroups.getSplitGroupById,
    cachedGetSplitGroupsForUser: splitGroups.getSplitGroupsForUser,
  };
});

import { auth } from '@/lib/auth';
import { createSplitGroup } from '@/lib/db/split-groups';
import { closeDb } from '@/lib/db/sqlite/client';
import { getUserPreferences as readPreferences, updateUserPreferences } from '@/lib/db/user-preferences';
import { isMoneyAlertEnabled } from '@/lib/money-alerts';
import { isSplitNotifyEnabled } from '@/lib/split-notify';
import { updateTag } from 'next/cache';
import { markSplitGroupSeen } from './split-groups';
import {
  getUserPreferences, updateBottomNavIds, updateCheckInNotifications, updateCheckInReminders,
  updateMoneyAlertPrefs, updateSplitNotificationPrefs,
} from './user-preferences';

const mockAuth = vi.mocked(auth);
const userId = 'prefs-action-test-user';
const signIn = (id: string) => mockAuth.mockResolvedValue({ user: { id } } as never);

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { temp = useTempDataDir('sampolio-prefs-actions-test-'); });
afterAll(() => { closeDb(); temp.cleanup(); });
beforeEach(() => { vi.clearAllMocks(); });

describe('user-preferences actions: updateBottomNavIds', () => {
  beforeEach(() => { signIn(userId); });

  it('rejects without a session', async () => {
    mockAuth.mockResolvedValue(null as never);
    expect((await updateBottomNavIds(['home'])).error).toBe('Unauthorized');
    expect(updateTag).not.toHaveBeenCalled();
  });

  it('rejects unknown ids, an empty list and more than four tabs, writing nothing', async () => {
    expect((await updateBottomNavIds(['nope'])).error).toBe('Invalid navigation tabs');
    expect((await updateBottomNavIds([])).error).toBe('Invalid navigation tabs');
    expect(
      (await updateBottomNavIds(['home', 'split', 'overview', 'cashflow', 'goals'])).error
    ).toBe('Invalid navigation tabs');
    expect(updateTag).not.toHaveBeenCalled();
    expect((await getUserPreferences()).data?.bottomNavIds).toBeUndefined();
  });

  it('persists a valid list in order and invalidates the preferences tag', async () => {
    const result = await updateBottomNavIds(['goals', 'home']);
    expect(result.success).toBe(true);
    expect(result.data?.bottomNavIds).toEqual(['goals', 'home']);
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:preferences`);

    const roundtrip = await getUserPreferences();
    expect(roundtrip.data?.bottomNavIds).toEqual(['goals', 'home']);
  });

  it('dedupes repeated ids, keeping the first occurrence', async () => {
    const result = await updateBottomNavIds(['home', 'home', 'split']);
    expect(result.success).toBe(true);
    expect(result.data?.bottomNavIds).toEqual(['home', 'split']);
  });

  it('clears the preference on null (back to per-mode defaults)', async () => {
    await updateBottomNavIds(['bank', 'mortgage']);
    expect((await getUserPreferences()).data?.bottomNavIds).toEqual(['bank', 'mortgage']);

    const cleared = await updateBottomNavIds(null);
    expect(cleared.success).toBe(true);
    expect((await getUserPreferences()).data?.bottomNavIds).toBeUndefined();
  });
});

describe.each([
  { update: updateCheckInReminders, field: 'checkInRemindersEnabled', sibling: 'checkInNotificationsEnabled', value: false },
  { update: updateCheckInNotifications, field: 'checkInNotificationsEnabled', sibling: 'checkInRemindersEnabled', value: true },
] as const)('check-in preference $field', ({ update, field, sibling, value }) => {
  it('rejects missing sessions, stale account IDs, and malformed inputs', async () => {
    const owner = `alex-${field}-invalid`;
    const other = `sam-${field}-invalid`;

    mockAuth.mockResolvedValue(null as never);
    expect(await update(value, owner)).toEqual({ success: false, error: 'Unauthorized' });
    signIn(other);
    expect(await update(value, owner)).toEqual({ success: false, error: 'Unauthorized' });
    signIn('../alex');
    expect(await update(value, '../alex')).toEqual({ success: false, error: 'Unauthorized' });
    signIn(owner);
    expect(await update(value, undefined as never)).toEqual({ success: false, error: 'Unauthorized' });
    expect(await update('true' as never, owner)).toEqual({ success: false, error: 'Invalid value' });

    expect(updateTag).not.toHaveBeenCalled();
    expect((await readPreferences(owner))[field]).toBeUndefined();
    expect((await readPreferences(other))[field]).toBeUndefined();
  });

  it('writes only that preference, keeps sibling defaults sparse, and invalidates the signed-in user', async () => {
    const owner = `alex-${field}`;
    signIn(owner);
    const moneyAlertPrefs = { 'unusual-charge': true };
    await updateUserPreferences(owner, { moneyAlertPrefs });

    const defaults = await readPreferences(owner);
    expect(defaults.checkInRemindersEnabled ?? true).toBe(true);
    expect(defaults.checkInNotificationsEnabled ?? false).toBe(false);

    expect(await update(value, owner)).toEqual({ success: true });
    const prefs = await readPreferences(owner);
    expect(prefs[field]).toBe(value);
    expect(prefs[sibling]).toBeUndefined();
    expect(prefs.moneyAlertPrefs).toEqual(moneyAlertPrefs);
    expect(updateTag).toHaveBeenCalledExactlyOnceWith(`user:${owner}:preferences`);
  });
});

describe('notification preferences', () => {
  it('keeps both Split opt-outs submitted by clients that loaded the same defaults', async () => {
    signIn('alex-split-alerts');
    const [tabA, tabB] = await Promise.all([getUserPreferences(), getUserPreferences()]);
    const newExpenses = !isSplitNotifyEnabled(tabA.data, 'expense.created');
    const editedExpenses = !isSplitNotifyEnabled(tabB.data, 'expense.updated');

    expect(await updateSplitNotificationPrefs('expense.created', newExpenses)).toMatchObject({ success: true });
    expect(await updateSplitNotificationPrefs('expense.updated', editedExpenses)).toMatchObject({ success: true });

    const prefs = await readPreferences('alex-split-alerts');
    expect(prefs.splitNotificationPrefs).toEqual({ 'expense.created': false, 'expense.updated': false });
    expect(isSplitNotifyEnabled(prefs, 'expense.deleted')).toBe(true);
    expect(isSplitNotifyEnabled(prefs, 'expense.created')).toBe(false);
    expect(await updateSplitNotificationPrefs('expense.created', true)).toMatchObject({ success: true });
    expect((await readPreferences('alex-split-alerts')).splitNotificationPrefs).toEqual({
      'expense.created': true, 'expense.updated': false,
    });
    expect(vi.mocked(updateTag).mock.calls).toEqual(Array(3).fill(['user:alex-split-alerts:preferences']));
  });

  it('merges concurrent money alert edits and retains the other preferences and user isolation', async () => {
    const owner = 'alex-money-alerts';
    signIn(owner);
    const splitNotificationPrefs = { 'payment.recorded': false };
    await updateUserPreferences(owner, { checkInRemindersEnabled: false, splitNotificationPrefs });
    await updateUserPreferences('sam-money-alerts', { moneyAlertPrefs: { 'unusual-charge': true } });
    const [tabA, tabB] = await Promise.all([getUserPreferences(), getUserPreferences()]);

    const results = await Promise.all([
      updateMoneyAlertPrefs('connection', !isMoneyAlertEnabled(tabA.data, 'connection')),
      updateMoneyAlertPrefs('below-zero', !isMoneyAlertEnabled(tabB.data, 'below-zero')),
    ]);
    expect(results.every((result) => result.success)).toBe(true);

    const prefs = await readPreferences(owner);
    expect(prefs.moneyAlertPrefs).toEqual({ connection: true, 'below-zero': true });
    expect(prefs.splitNotificationPrefs).toEqual(splitNotificationPrefs);
    expect(prefs.checkInRemindersEnabled).toBe(false);
    expect(isMoneyAlertEnabled(prefs, 'unusual-charge')).toBe(false);
    expect((await readPreferences('sam-money-alerts')).moneyAlertPrefs).toEqual({ 'unusual-charge': true });

    expect(await updateMoneyAlertPrefs('connection', false)).toMatchObject({ success: true });
    expect((await readPreferences(owner)).moneyAlertPrefs).toEqual({ connection: false, 'below-zero': true });
    expect(vi.mocked(updateTag).mock.calls).toEqual(Array(3).fill([`user:${owner}:preferences`]));
  });

  it('rejects unauthorized writes, unknown keys and non-boolean values', async () => {
    mockAuth.mockResolvedValue(null as never);
    expect((await updateSplitNotificationPrefs('expense.created', false)).error).toBe('Unauthorized');
    expect((await updateMoneyAlertPrefs('connection', true)).error).toBe('Unauthorized');

    const owner = 'alex-invalid-alerts';
    signIn(owner);
    expect((await updateSplitNotificationPrefs('unknown-event' as never, false)).error).toBe('Invalid notification preferences');
    expect((await updateSplitNotificationPrefs('expense.created', 'false' as never)).error).toBe('Invalid notification preferences');
    expect((await updateMoneyAlertPrefs('unknown-kind' as never, true)).error).toBe('Invalid alert settings');
    expect((await updateMoneyAlertPrefs('connection', 1 as never)).error).toBe('Invalid alert settings');
    expect(updateTag).not.toHaveBeenCalled();
    expect((await readPreferences(owner)).splitNotificationPrefs).toBeUndefined();
    expect((await readPreferences(owner)).moneyAlertPrefs).toBeUndefined();
  });
});

describe('markSplitGroupSeen', () => {
  const owner = { userId: 'alex-split-seen', name: 'Alex', email: 'alex@example.com' };
  const makeGroup = (name: string) => createSplitGroup(owner, { name, currency: 'EUR' }, []);

  it('keeps concurrent marks for different groups and ignores a stale or equal flush', async () => {
    signIn(owner.userId);
    const [first, second] = await Promise.all([makeGroup('Home'), makeGroup('Trip')]);
    const earlier = '2026-03-10T10:00:00.000Z';
    const later = '2026-03-10T11:00:00.000Z';

    expect(await Promise.all([
      markSplitGroupSeen(first.id, later),
      markSplitGroupSeen(second.id, earlier),
    ])).toEqual([{ success: true }, { success: true }]);
    expect((await readPreferences(owner.userId)).splitLastSeenAt).toMatchObject({ [first.id]: later, [second.id]: earlier });
    expect(updateTag).toHaveBeenCalledTimes(2);
    expect(updateTag).toHaveBeenLastCalledWith(`user:${owner.userId}:preferences`);

    const committed = await readPreferences(owner.userId);
    expect(await markSplitGroupSeen(first.id, earlier)).toEqual({ success: true });
    expect(await markSplitGroupSeen(first.id, '2026-03-10T11:00:00Z')).toEqual({ success: true });
    expect(await readPreferences(owner.userId)).toEqual(committed);
    expect(updateTag).toHaveBeenCalledTimes(2);
  });

  it('requires membership and a valid timestamp, and clamps future marks to now', async () => {
    const group = await makeGroup('Private');
    const now = '2026-03-10T12:00:00.000Z';
    mockAuth.mockResolvedValue(null as never);
    expect((await markSplitGroupSeen(group.id, now)).error).toBe('Unauthorized');
    signIn('sam-split-seen');
    expect((await markSplitGroupSeen(group.id, now)).error).toBe('You do not have access to this group');
    signIn(owner.userId);
    expect((await markSplitGroupSeen(group.id, 'invalid')).success).toBe(false);
    expect(updateTag).not.toHaveBeenCalled();
    expect((await readPreferences(owner.userId)).splitLastSeenAt?.[group.id]).toBeUndefined();

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(now));
    try {
      expect(await markSplitGroupSeen(group.id, '2026-03-10T13:00:00.000Z')).toEqual({ success: true });
      expect((await readPreferences(owner.userId)).splitLastSeenAt?.[group.id]).toBe(now);
      expect(updateTag).toHaveBeenCalledExactlyOnceWith(`user:${owner.userId}:preferences`);
    } finally {
      clock.mockRestore();
    }
  });
});
