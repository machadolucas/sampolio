import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ userId: 'alex' as string | null, updateTag: vi.fn(), notify: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.updateTag }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', async (original) => ({ ...(await original<object>()), notifySplitActivity: h.notify }));

import { closeDb } from '@/lib/db/sqlite/client';
import { createAccount } from '@/lib/db/accounts';
import { createDebt, createExtraPayment, getDebts, getExtraPayments } from '@/lib/db/debts';
import { getPlannedItems } from '@/lib/db/planned-items';
import { createRecurringItem, getRecurringItems } from '@/lib/db/recurring-items';
import { addExpense, createSplitGroup, getAllExpenses, getSplitGroupSummary } from '@/lib/db/split-groups';
import { deleteAccount } from './accounts';
import { deleteDebt } from './debts';
import { deleteRecurringItem } from './recurring';
import { upsertRecurringItemOccurrenceOverride } from './planned';
import { deleteSalaryConfig, createSalaryConfig, getSalaryConfigs } from './salary';
import { deleteSplitExpense } from './split-groups';
import { getRecentlyDeleted, undoDelete } from './undo';
import type { SplitExpenseItem } from '@/types';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-undo-test-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => { h.userId = 'alex'; h.updateTag.mockClear(); h.notify.mockClear(); });

const account = () => createAccount('alex', { name: 'Everyday', currency: 'EUR', startingBalance: 0, startingDate: '2026-01', planningHorizonMonths: 12 });

describe('undoDelete', () => {
  it('brings a repeating item back with its changed months', async () => {
    const { id: accountId } = await account();
    const item = await createRecurringItem('alex', { accountId, type: 'expense', name: 'Rent', amount: 800, frequency: 'monthly', startDate: '2026-01' });
    expect((await upsertRecurringItemOccurrenceOverride(accountId, item.id, '2026-05', { amount: 900 })).success).toBe(true);
    const deleted = await deleteRecurringItem(accountId, item.id);
    expect(await getPlannedItems('alex', accountId)).toEqual([]);

    expect((await getRecentlyDeleted()).data).toMatchObject([{ undoId: deleted.data!.undoId, label: 'Rent' }]);
    expect(await undoDelete(deleted.data!.undoId!)).toEqual({ success: true, data: { label: 'Rent' } });
    expect(await getRecurringItems('alex', accountId)).toEqual([item]);
    expect(await getPlannedItems('alex', accountId)).toMatchObject([{ linkedRecurringItemId: item.id, amount: 900 }]);
    expect(h.updateTag).toHaveBeenCalledWith(`user:alex:account:${accountId}:recurring`);
    expect(h.updateTag).toHaveBeenCalledWith(`user:alex:account:${accountId}:planned`);
    // Once.
    expect((await undoDelete(deleted.data!.undoId!)).success).toBe(false);
    expect((await getRecentlyDeleted()).data).toEqual([]);
  });

  it('brings a salary back with its monthly income', async () => {
    const { id: accountId } = await account();
    const created = await createSalaryConfig(accountId, {
      name: 'Pay', grossSalary: 4000, benefits: [], taxRate: 20, contributionsRate: 8, otherDeductions: 0, isLinkedToRecurring: true, startDate: '2026-01', isActive: true,
    } as Parameters<typeof createSalaryConfig>[1]);
    expect(created.error).toBeUndefined();
    const deleted = await deleteSalaryConfig(accountId, created.data!.id);
    expect(await getRecurringItems('alex', accountId)).toEqual([]);
    expect((await undoDelete(deleted.data!.undoId!)).success).toBe(true);
    expect((await getSalaryConfigs(accountId)).data).toHaveLength(1);
    expect(await getRecurringItems('alex', accountId)).toHaveLength(1);
  });

  it('brings a debt back with its payments, and an account by name', async () => {
    const debt = await createDebt('alex', { name: 'Car', currency: 'EUR', debtType: 'fixed-installment', initialPrincipal: 1000, startDate: '2026-01', installmentAmount: 100, totalInstallments: 10 });
    await createExtraPayment('alex', debt.id, '2026-03-01', 50);
    const deleted = await deleteDebt(debt.id);
    expect(await getDebts('alex')).toEqual([]);
    await undoDelete(deleted.data!.undoId!);
    expect(await getDebts('alex')).toHaveLength(1);
    expect(await getExtraPayments('alex', debt.id)).toHaveLength(1);

    const { id } = await account();
    const gone = await deleteAccount(id);
    expect((await undoDelete(gone.data!.undoId!)).data?.label).toBe('Everyday');
  });

  it('never restores another person\'s things', async () => {
    const { id: accountId } = await account();
    const item = await createRecurringItem('alex', { accountId, type: 'expense', name: 'Gym', amount: 30, frequency: 'monthly', startDate: '2026-01' });
    const { data } = await deleteRecurringItem(accountId, item.id);
    h.userId = 'sam';
    expect((await undoDelete(data!.undoId!)).success).toBe(false);
    expect((await getRecentlyDeleted()).data).toEqual([]);
    h.userId = null;
    expect((await undoDelete(data!.undoId!)).error).toBe('Unauthorized');
    expect((await undoDelete('../x')).success).toBe(false);
  });
});

describe('undoing a deleted Split expense', () => {
  const setup = async () => {
    const group = await createSplitGroup(
      { userId: 'alex', email: 'alex@example.com', name: 'Alex' } as Parameters<typeof createSplitGroup>[0],
      { name: 'Home', currency: 'EUR' },
      [{ userId: 'sam', email: 'sam@example.com', name: 'Sam', role: 'member' }] as Parameters<typeof createSplitGroup>[2],
    );
    const row: SplitExpenseItem = {
      id: `row-${group.id}`, groupId: group.id, kind: 'expense', title: 'Pizza', category: 'Dining out', date: '2026-12-01', currency: 'EUR', amountCents: 2000,
      splitMode: 'equal', paidBy: [{ userId: 'alex', amountCents: 2000 }], owed: [{ userId: 'alex', amountCents: 1000 }, { userId: 'sam', amountCents: 1000 }],
      netByUserId: { alex: 1000, sam: -1000 }, source: 'manual', createdByUserId: 'alex', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
    } as SplitExpenseItem;
    await addExpense(group.id, row);
    return { group, row };
  };

  it('puts the row and the balances back and tells the others', async () => {
    const { group, row } = await setup();
    const { data } = await deleteSplitExpense(group.id, row.id);
    expect((await getSplitGroupSummary(group.id)).netByUserId.alex ?? 0).toBe(0);
    h.notify.mockClear();
    expect((await undoDelete(data!.undoId!)).data?.label).toBe('Pizza');
    expect(await getAllExpenses(group.id)).toEqual([row]);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toMatchObject({ alex: 1000, sam: -1000 });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'expense.created' }));
  });

  it('refuses when its bank transaction was used again meanwhile', async () => {
    const { group, row } = await setup();
    const linked = { ...row, id: 'linked', bankLink: { txId: 'tx', linkedAccountId: 'link', ownerUserId: 'alex', bookingDate: '2026-12-01', amount: -20, currency: 'EUR', bankName: 'Bank' } } as SplitExpenseItem;
    await addExpense(group.id, linked);
    const { data } = await deleteSplitExpense(group.id, 'linked');
    const later = new Date(Date.now() + 1000).toISOString();
    await addExpense(group.id, { ...linked, id: 'again', createdAt: later, updatedAt: later });
    expect((await undoDelete(data!.undoId!)).error).toMatch(/already in another/);
    expect((await getAllExpenses(group.id)).map((r) => r.id).sort()).toEqual(['again', row.id].sort());
  });
});
