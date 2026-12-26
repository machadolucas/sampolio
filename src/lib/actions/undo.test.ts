import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ userId: 'alex' as string | null, updateTag: vi.fn(), notify: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.updateTag }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', async (original) => ({ ...(await original<object>()), notifySplitActivity: h.notify }));

import { closeDb, getSqlite } from '@/lib/db/sqlite/client';
import { createAccount } from '@/lib/db/accounts';
import {
  createDebt, createExtraPayment, deleteExtraPayment, deleteReferenceRate, getDebts, getExtraPayments,
  getReferenceRates, setReferenceRate, updateDebt,
} from '@/lib/db/debts';
import { getPlannedItems } from '@/lib/db/planned-items';
import { createRecurringItem, getRecurringItems } from '@/lib/db/recurring-items';
import { addExpense, createSplitGroup, getAllExpenses, getSplitGroupSummary } from '@/lib/db/split-groups';
import { getTrashEntry } from '@/lib/db/trash';
import { getMerchantRules, setMerchantRule } from '@/lib/db/spending';
import { removeMerchantRule } from './spending';
import { withGroupLock } from '@/lib/split-group-lock';
import { deleteAccount } from './accounts';
import { deleteDebt } from './debts';
import { deleteRecurringItem } from './recurring';
import { upsertRecurringItemOccurrenceOverride } from './planned';
import { deleteSalaryConfig, createSalaryConfig, getSalaryConfigs } from './salary';
import { deleteSplitExpense, removeSplitGroupMember } from './split-groups';
import { getRecentlyDeleted, undoDelete } from './undo';
import type { SplitExpenseItem, SplitPayment } from '@/types';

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

  it('keeps rate Undo available until the parent exists and its month is free', async () => {
    const { id } = await createDebt('alex', {
      name: 'Car', currency: 'EUR', debtType: 'amortized', initialPrincipal: 1200, monthlyPayment: 100,
      interestModelType: 'variable', startDate: '2026-01',
    });
    const first = await setReferenceRate('alex', id, '2026-02', 3.706);
    const undoId = (await deleteReferenceRate('alex', id, first.id))!;
    const newer = await setReferenceRate('alex', id, first.yearMonth, 0);
    const parent = await deleteDebt(id);
    h.updateTag.mockClear();
    expect((await undoDelete(undoId)).error).toMatch(/restore the debt first/i);
    expect(h.updateTag).not.toHaveBeenCalled();
    expect((await undoDelete(parent.data!.undoId!)).success).toBe(true);
    h.updateTag.mockClear();
    expect((await undoDelete(undoId)).error).toMatch(/already has a rate/);
    expect(h.updateTag).not.toHaveBeenCalled();
    expect(getTrashEntry('alex', undoId)).not.toBeNull();
    expect(await getReferenceRates('alex', id)).toEqual([newer]);
    await deleteReferenceRate('alex', id, newer.id);
    expect((await undoDelete(undoId)).success).toBe(true);
    expect(await getReferenceRates('alex', id)).toEqual([first]);
  });

  it('keeps an extra payment in the trash if the debt changed currency or moved past it', async () => {
    const { id } = await createDebt('alex', {
      name: 'Loan', currency: 'EUR', debtType: 'amortized', initialPrincipal: 900, monthlyPayment: 90, startDate: '2026-01',
    });
    const payment = await createExtraPayment('alex', id, '2026-03-01', 50);
    const undoId = (await deleteExtraPayment('alex', id, payment.id))!;
    await updateDebt('alex', id, { currency: 'USD' });
    expect((await undoDelete(undoId)).error).toMatch(/currency/);
    await updateDebt('alex', id, { currency: 'EUR', startDate: '2026-04' });
    expect((await undoDelete(undoId)).error).toMatch(/start month/);
    expect(await getExtraPayments('alex', id)).toEqual([]);
    expect(getTrashEntry('alex', undoId)).not.toBeNull();
    await updateDebt('alex', id, { startDate: '2026-03' });
    expect((await undoDelete(undoId)).success).toBe(true);
    expect(await getExtraPayments('alex', id)).toEqual([payment]);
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

  it('only restores and announces the same entry once when two requests overlap', async () => {
    const { group, row } = await setup();
    const { data } = await deleteSplitExpense(group.id, row.id);
    const undoId = data!.undoId!;
    h.notify.mockClear();

    const results = await Promise.all([undoDelete(undoId), undoDelete(undoId)]);
    expect(await getAllExpenses(group.id)).toEqual([row]);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toMatchObject({ alex: 1000, sam: -1000 });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'expense.created' }));
    expect(results.filter((result) => result.success)).toHaveLength(1);
  });

  it('rolls back a Split delete or restore if the Undo record cannot be written or consumed', async () => {
    const { group, row } = await setup();
    const db = getSqlite();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      db.exec("CREATE TEMP TRIGGER fail_delete BEFORE INSERT ON trash BEGIN SELECT RAISE(ABORT, 'test'); END");
      expect((await deleteSplitExpense(group.id, row.id)).success).toBe(false);
      expect(await getAllExpenses(group.id)).toEqual([row]);
      expect((await getSplitGroupSummary(group.id)).netByUserId.alex).toBe(1000);
      expect(h.notify).not.toHaveBeenCalled();
      db.exec('DROP TRIGGER fail_delete');
      const { data } = await deleteSplitExpense(group.id, row.id);
      h.notify.mockClear();
      db.exec("CREATE TEMP TRIGGER fail_restore BEFORE DELETE ON trash BEGIN SELECT RAISE(ABORT, 'test'); END");
      expect((await undoDelete(data!.undoId!)).success).toBe(false);
      expect(await getAllExpenses(group.id)).toEqual([]);
      expect((await getSplitGroupSummary(group.id)).netByUserId.alex ?? 0).toBe(0);
      expect(getTrashEntry('alex', data!.undoId!)).not.toBeNull();
      expect(h.notify).not.toHaveBeenCalled();
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_delete; DROP TRIGGER IF EXISTS fail_restore');
      log.mockRestore();
    }
  });

  it('does not restore a balance for a member removed ahead of a queued Undo', async () => {
    const { group, row } = await setup();
    const { data } = await deleteSplitExpense(group.id, row.id);
    const undoId = data!.undoId!;
    h.notify.mockClear();

    const { promise: waitForRelease, resolve: release } = Promise.withResolvers<void>();
    const blocker = withGroupLock(group.id, () => waitForRelease);
    const removal = removeSplitGroupMember(group.id, 'sam');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const restore = undoDelete(undoId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();

    await blocker;
    const [removed, restored] = await Promise.all([removal, restore]);
    expect(removed.success).toBe(true);
    expect(restored).toMatchObject({ success: false, error: 'Someone in it has left the group since' });
    expect(await getAllExpenses(group.id)).toEqual([]);
    expect(getTrashEntry('alex', undoId)).not.toBeNull();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('keeps a newer entry with the same id and consumes the stale Undo without announcing it', async () => {
    const { group, row } = await setup();
    const { data } = await deleteSplitExpense(group.id, row.id);
    const undoId = data!.undoId!;
    const newer = { ...row, title: 'Apples', date: '2026-12-02' };
    await addExpense(group.id, newer);
    h.notify.mockClear();

    expect(await undoDelete(undoId)).toMatchObject({ success: false, error: 'That Split entry is already present' });
    expect(await getAllExpenses(group.id)).toEqual([newer]);
    expect(getTrashEntry('alex', undoId)).toBeNull();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('checks a departed participant even if their own share netted to zero', async () => {
    const { group, row } = await setup();
    await deleteSplitExpense(group.id, row.id);
    await addExpense(group.id, { ...row, id: 'zero', paidBy: row.owed, netByUserId: {} });
    const { data } = await deleteSplitExpense(group.id, 'zero');
    expect((await removeSplitGroupMember(group.id, 'sam')).success).toBe(true);
    h.notify.mockClear();
    expect((await undoDelete(data!.undoId!)).error).toMatch(/has left/);
    expect(await getAllExpenses(group.id)).toEqual([]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('restores a payment and its balance without sending an expense notice', async () => {
    const { group, row } = await setup();
    const payment: SplitPayment = {
      id: 'repayment', groupId: group.id, kind: 'payment', date: row.date, currency: 'EUR', amountCents: 500,
      fromUserId: 'sam', toUserId: 'alex', netByUserId: { alex: -500, sam: 500 }, source: 'manual',
      createdByUserId: 'alex', createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
    await addExpense(group.id, payment);
    const { data } = await deleteSplitExpense(group.id, payment.id);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toMatchObject({ alex: 1000, sam: -1000 });

    expect((await undoDelete(data!.undoId!)).data?.label).toBe('Payment');
    expect(await getAllExpenses(group.id)).toEqual([row, payment]);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toMatchObject({ alex: 500, sam: -500 });
    expect(h.notify).not.toHaveBeenCalled();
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

describe('shop rule Undo', () => {
  it('brings back an owned shop rule only while the shop has no replacement', async () => {
    const original = await setMerchantRule('alex', { merchantKey: 'bookshop', merchantName: 'Bookshop', category: 'Education' });
    const removed = await removeMerchantRule(original.id, original);
    const undoId = removed.data!.undoId!;
    h.userId = 'sam';
    expect((await undoDelete(undoId)).success).toBe(false);
    h.userId = 'alex';
    const newRule = await setMerchantRule('alex', { merchantKey: 'bookshop', merchantName: 'Bookshop', category: 'Shopping' });
    h.updateTag.mockClear();
    expect((await undoDelete(undoId)).error).toMatch(/already has a rule/);
    expect(h.updateTag).not.toHaveBeenCalled();
    expect(await getMerchantRules('alex')).toEqual([newRule]);
    const second = await removeMerchantRule(newRule.id, newRule);
    h.updateTag.mockClear();
    expect((await undoDelete(undoId)).success).toBe(true);
    expect(h.updateTag).toHaveBeenCalledExactlyOnceWith('user:alex:spending');
    expect(await getMerchantRules('alex')).toEqual([original]);
    expect((await undoDelete(second.data!.undoId!)).success).toBe(false);
  });
});
