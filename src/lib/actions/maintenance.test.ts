import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccount } from '@/lib/db/accounts';
import { createPlannedItem, getPlannedItems, updatePlannedItem } from '@/lib/db/planned-items';
import {
  createAdjustment, createBalanceSnapshot, getAllAdjustments, getBalanceSnapshots,
  getLatestCompletedSession, getReconciliationSessions, saveMonthlyCheckIn,
} from '@/lib/db/reconciliation';
import { closeDb, getSqlite } from '@/lib/db/sqlite/client';
import { listTrash, restoreFromTrash } from '@/lib/db/trash';
import { computeWealthHistory } from '@/lib/wealth-history';
import { useTempDataDir } from '@/test/temp-data-dir';
import { compactHistory, previewHistoryCompaction } from './maintenance';

const h = vi.hoisted(() => ({ auth: vi.fn(), tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => {
  temp = useTempDataDir('sampolio-cleanup-');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15));
});
afterAll(() => {
  vi.useRealTimers();
  closeDb();
  temp.cleanup();
});
beforeEach(() => vi.resetAllMocks());

async function seed(userId: string) {
  h.auth.mockResolvedValue({ user: { id: userId } });
  const account = await createAccount(userId, {
    name: 'Cash', currency: 'EUR', startingBalance: 700, startingDate: '2025-01', planningHorizonMonths: 36,
  });
  const add = (scheduledDate: string) => createPlannedItem(userId, {
    accountId: account.id, name: 'Rent', type: 'expense', amount: 300, kind: 'one-off',
    scheduledDate, isRecurringOverride: true, linkedRecurringItemId: 'rent',
  });
  const old = await add('2026-01');
  await add('2026-03');
  const current = await add('2026-04');
  for (const [month, actualBalance] of [['2026-04', 800], ['2026-05', 950]] as const) {
    await saveMonthlyCheckIn(userId, month, [{
      entityType: 'cash-account', entityId: account.id, currency: 'EUR', expectedBalance: 700, actualBalance,
    }]);
  }
  const first = (await getBalanceSnapshots(userId))[0];
  await createAdjustment(userId, first.id, 'data-correction', 100);
  await createBalanceSnapshot(userId, 'cash-account', account.id, '2026-06', 1100, 1200, 'bank-sync', {
    monthStartBalance: 1000, balanceAsOf: '2026-06-15', balanceType: 'CLBD',
  });
  const history = async () => {
    const snapshots = await getBalanceSnapshots(userId);
    return {
      snapshots,
      sessions: await getReconciliationSessions(userId),
      last: await getLatestCompletedSession(userId),
      adjustments: await getAllAdjustments(userId),
      wealth: computeWealthHistory({
        accounts: [account], debts: [], investments: [], receivables: [], snapshots,
        mortgages: [], retrospectives: {}, splitNetByMonth: {}, userId,
      }, '2026-06'),
    };
  };
  return { account, old, current, history, items: () => getPlannedItems(userId, account.id) };
}

describe('Settings cleanup', () => {
  it('preserves actual wealth history and completion markers, and restores the batch with one Undo', async () => {
    const user = 'alex';
    const { account, current, history, items } = await seed(user);
    const before = await history();
    const original = await items();
    expect(before.wealth.map(row => [row.yearMonth, row.netWorth, row.estimated])).toEqual([
      ['2026-03', 800, false], ['2026-04', 950, false], ['2026-05', 1000, false],
    ]);
    expect(before.last?.yearMonth).toBe('2026-05');
    const preview = (await previewHistoryCompaction()).data!;
    expect(preview).toMatchObject({
      overrides: 2, accounts: [{ accountId: account.id, name: 'Cash', count: 2, firstMonth: '2026-01', lastMonth: '2026-03' }],
    });
    expect(await items()).toEqual(original);
    const result = await compactHistory(preview.previewId);
    expect(result.data?.overrides).toBe(2);
    expect((await items()).map(item => item.id)).toEqual([current.id]);
    expect(await history()).toEqual(before);
    expect(h.tag.mock.calls).toEqual([[`user:${user}:account:${account.id}:planned`]]);
    expect((await previewHistoryCompaction()).data?.overrides).toBe(0);
    expect((await compactHistory(preview.previewId)).success).toBe(false);
    expect(listTrash(user)).toHaveLength(1);
    expect(restoreFromTrash(user, result.data!.undoId)).toEqual(['planned_item']);
    expect(await items()).toEqual(original);
    expect(await history()).toEqual(before);
  });

  it('rejects a stale preview after an edit even with unchanged dates, counts and ids', async () => {
    const { account, old, items } = await seed('sam');
    const preview = (await previewHistoryCompaction()).data!;
    await updatePlannedItem('sam', account.id, old.id, { amount: 333 });
    const updated = (await previewHistoryCompaction()).data!;
    expect(updated.accounts).toEqual(preview.accounts);
    expect(updated.previewId).not.toEqual(preview.previewId);
    expect((await compactHistory(preview.previewId)).success).toBe(false);
    expect(await items()).toHaveLength(3);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('refuses another user’s preview, missing authentication and invalid confirmation data', async () => {
    const alex = await seed('owner-a');
    const preview = (await previewHistoryCompaction()).data!;
    const sam = await seed('owner-b');
    expect((await compactHistory(preview.previewId)).success).toBe(false);
    expect((await compactHistory('')).success).toBe(false);
    h.auth.mockResolvedValue(null);
    expect((await compactHistory(preview.previewId)).success).toBe(false);
    expect((await previewHistoryCompaction()).success).toBe(false);
    expect(await alex.items()).toHaveLength(3);
    expect(await sam.items()).toHaveLength(3);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('rolls back both removals when storing the undo entry fails', async () => {
    const { items } = await seed('rollback');
    const original = await items();
    const preview = (await previewHistoryCompaction()).data!;
    const db = getSqlite();
    db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE INSERT ON trash
      BEGIN SELECT RAISE(ABORT, 'Failed to store cleanup batch'); END;`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await compactHistory(preview.previewId)).success).toBe(false);
    } finally {
      db.exec('DROP TRIGGER fail_cleanup');
      error.mockRestore();
    }
    expect(await items()).toEqual(original);
    expect(listTrash('rollback')).toEqual([]);
    expect(h.tag).not.toHaveBeenCalled();
  });
});
