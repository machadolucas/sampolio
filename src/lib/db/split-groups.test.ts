import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import {
  createSplitGroup,
  deleteSplitGroup,
  removeSplitGroupMember,
  getSplitGroupById,
  addExpense,
  addRecurrenceRule,
  updateRecurrenceRule,
  bulkImportExpenses,
  updateExpense,
  deleteExpense,
  deleteLocatedExpenseToTrash,
  restoreTrashedSplitExpense,
  locateExpense,
  getAllExpenses,
  getExpensesForMonth,
  getMovedSplitOccurrences,
  getRecentExpenses,
  getSplitGroupSummary,
  hasUnsettledSplitBalance,
  rebuildSummary,
  SplitBalanceError,
  upsertExpenseByOccurrence,
} from './split-groups';
import { closeDb } from './sqlite/client';
import { getDoc, putDoc } from './sqlite/docs';
import { getBankTransactions, writeBankTransactions } from './bank-transactions';
import { splitGroupSummary } from './sqlite/schema';
import { getTrashEntry } from './trash';
import type { SplitExpense, SplitExpenseItem, SplitGroupSummary, SplitRecurrenceRule } from '@/types';

/**
 * Real DB round-trips of the month-grouped split storage: the delta-maintained
 * summary must always equal a full rebuild (PERF-03), and occurrence upserts
 * must not double-book a month for a drifted month-end rule (BUG-10).
 */
describe('split-groups db layer', () => {
  let temp: ReturnType<typeof useTempDataDir>;
  let groupId: string;
  const ALEX = 'alex';
  const SAM = 'sam';
  let seq = 0;

  const createGroup = (name = 'Household') => createSplitGroup(
    { userId: ALEX, email: 'alex@example.com', name: 'Alex' },
    { name, currency: 'EUR' },
    [{ userId: SAM, email: 'sam@example.com', name: 'Sam', role: 'member' }],
  );

  beforeAll(async () => {
    closeDb();
    temp = useTempDataDir('sampolio-split-test-');
    groupId = (await createGroup()).id;
  });

  afterAll(() => {
    closeDb();
    temp.cleanup();
  });

  function row(date: string, amountCents: number, extra: Partial<SplitExpenseItem> = {}): SplitExpenseItem {
    seq += 1;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
    return {
      kind: 'expense',
      id: `row-${seq}`,
      groupId,
      date,
      currency: 'EUR',
      netByUserId: { [ALEX]: amountCents / 2, [SAM]: -amountCents / 2 },
      source: 'manual',
      createdByUserId: ALEX,
      createdAt,
      updatedAt: createdAt,
      title: `Row ${seq}`,
      category: 'Groceries',
      amountCents,
      ...extra,
    };
  }

  // Readers use `?? 0`, so a zero net and a missing key are equivalent.
  const normalize = (s: SplitGroupSummary) => ({
    netByUserId: Object.fromEntries(Object.entries(s.netByUserId).filter(([, c]) => c !== 0)),
    expenseCount: s.expenseCount,
    paymentCount: s.paymentCount,
    lastActivityAt: s.lastActivityAt,
    monthsWithData: s.monthsWithData,
  });

  async function expectSummaryMatchesRebuild() {
    const delta = normalize(await getSplitGroupSummary(groupId));
    const rebuilt = normalize(await rebuildSummary(groupId));
    expect(delta).toEqual(rebuilt);
  }

  it('keeps the delta summary equal to a full rebuild across add, edit, move and delete', async () => {
    const a = await addExpense(groupId, row('2026-01-10', 1000));
    const b = await addExpense(groupId, row('2026-02-05', 2000));
    const c = await addExpense(groupId, row('2026-03-01', 3000));
    const payment: SplitExpense = {
      kind: 'payment',
      id: 'pay-1',
      groupId,
      date: '2026-03-02',
      currency: 'EUR',
      netByUserId: { [SAM]: 500, [ALEX]: -500 },
      source: 'manual',
      createdByUserId: SAM,
      createdAt: '2026-01-01T00:10:00.000Z',
      updatedAt: '2026-01-01T00:10:00.000Z',
      fromUserId: SAM,
      toUserId: ALEX,
      amountCents: 500,
    };
    await addExpense(groupId, payment);
    await expectSummaryMatchesRebuild();

    // Edit in place (same month), with a wrong month hint.
    await updateExpense(groupId, b.id, { ...b, amountCents: 2400, netByUserId: { [ALEX]: 1200, [SAM]: -1200 } });
    await expectSummaryMatchesRebuild();

    // Move across months; the old chunk empties and is deleted.
    await updateExpense(groupId, a.id, { ...a, date: '2026-04-15' });
    await expectSummaryMatchesRebuild();
    expect((await getSplitGroupSummary(groupId)).monthsWithData).not.toContain('2026-01');

    // Delete an older row, then the most recently created one (the
    // lastActivityAt holder, which forces the rebuild fallback).
    expect(await deleteExpense(groupId, c.id)).toBe(true);
    await expectSummaryMatchesRebuild();
    expect(await deleteExpense(groupId, payment.id)).toBe(true);
    await expectSummaryMatchesRebuild();
    expect(await deleteExpense(groupId, 'missing')).toBe(false);
  });

  it('removes a linked expense from balances while keeping its bank transaction', async () => {
    const group = await createSplitGroup(
      { userId: ALEX, email: 'alex@example.com', name: 'Alex' },
      { name: 'Linked test', currency: 'EUR' },
      [{ userId: SAM, email: 'sam@example.com', name: 'Sam', role: 'member' }],
    );
    const transaction = {
      id: 'tx-linked', linkedAccountId: 'account-linked', dedupKey: 'tx-linked',
      bookingDate: '2026-03-10', amount: -34.56, currency: 'EUR' as const,
      status: 'booked' as const, firstSeenAt: '2026-03-10', lastSeenAt: '2026-03-10',
    };
    await writeBankTransactions(ALEX, 'account-linked', [transaction]);
    const expense = row('2026-03-10', 3456, {
      groupId: group.id,
      bankLink: { txId: transaction.id, linkedAccountId: transaction.linkedAccountId,
        ownerUserId: ALEX, bookingDate: transaction.bookingDate, amount: transaction.amount, currency: 'EUR' },
    });
    await addExpense(group.id, expense);
    const before = await getSplitGroupSummary(group.id);
    expect(before.expenseCount).toBe(1);
    expect(before.netByUserId).toMatchObject({ [ALEX]: 1728, [SAM]: -1728 });
    expect(await deleteExpense(group.id, expense.id)).toBe(true);
    const after = await getSplitGroupSummary(group.id);
    expect(after.expenseCount).toBe(0);
    expect(after.netByUserId[ALEX] ?? 0).toBe(0);
    expect(after.netByUserId[SAM] ?? 0).toBe(0);
    expect(await getBankTransactions(ALEX, 'account-linked')).toEqual([transaction]);
  });

  it('locates rows via the month hint or a newest-first scan', async () => {
    const old = await addExpense(groupId, row('2025-06-01', 100));
    const recent = await addExpense(groupId, row('2026-06-01', 100));
    expect((await locateExpense(groupId, recent.id))?.ym).toBe('2026-06');
    expect((await locateExpense(groupId, old.id))?.ym).toBe('2025-06');
    expect(await locateExpense(groupId, 'missing')).toBeNull();
  });

  it('returns the newest created rows across all storage months with a DB limit', async () => {
    const backdated = row('2024-02-01', 1200, {
      id: 'recent-created-backdated',
      createdAt: '2026-10-20T12:00:00.000Z',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    const current = row('2026-10-01', 900, {
      id: 'older-created-current',
      createdAt: '2026-09-20T12:00:00.000Z',
      updatedAt: '2026-09-20T12:00:00.000Z',
    });
    await addExpense(groupId, current);
    await addExpense(groupId, backdated);

    const recent = await getRecentExpenses(groupId, 1);
    expect(recent).toHaveLength(1);
    expect(recent[0].id).toBe(backdated.id);
  });

  it('retains a posted occurrence on retry and skips a second row for the same rule in a month', async () => {
    const drifted = row('2026-07-28', 1000, { source: 'recurring', generatedFromRuleId: 'rule-1', occurrenceKey: 'rule-1:2026-07-28' });
    const first = await upsertExpenseByOccurrence(groupId, drifted, { onePerMonth: true });
    expect(first.created).toBe(true);
    await expectSummaryMatchesRebuild();

    // The original posted amounts survive an interrupted catch-up.
    const again = await upsertExpenseByOccurrence(
      groupId,
      { ...drifted, id: 'other-id', amountCents: 1200, netByUserId: { [ALEX]: 600, [SAM]: -600 } },
      { onePerMonth: true },
    );
    expect(again.created).toBe(false);
    expect(again.expense).toEqual(drifted);
    await expectSummaryMatchesRebuild();

    // The corrected month-end date for the same month must not double-book July.
    const corrected = row('2026-07-31', 1000, { source: 'recurring', generatedFromRuleId: 'rule-1', occurrenceKey: 'rule-1:2026-07-31' });
    const skipped = await upsertExpenseByOccurrence(groupId, corrected, { onePerMonth: true });
    expect(skipped.skipped).toBe(true);
    const july = await getExpensesForMonth(groupId, '2026-07');
    expect(july.filter((r) => r.generatedFromRuleId === 'rule-1')).toHaveLength(1);

    // Without the flag (daily/weekly rules) a second row in the month is normal.
    const weekly = await upsertExpenseByOccurrence(groupId, corrected);
    expect(weekly.created).toBe(true);
    await expectSummaryMatchesRebuild();
  });

  it('a generated row moved into another month does not suppress that month\'s occurrence', async () => {
    // January's occurrence was moved by the user to Feb 1; it keeps its Jan key.
    const moved = row('2027-02-01', 1000, { source: 'recurring', generatedFromRuleId: 'rule-2', occurrenceKey: 'rule-2:2027-01-15' });
    await addExpense(groupId, moved);
    const feb = row('2027-02-15', 1000, { source: 'recurring', generatedFromRuleId: 'rule-2', occurrenceKey: 'rule-2:2027-02-15' });
    const res = await upsertExpenseByOccurrence(groupId, feb, { onePerMonth: true });
    expect(res.created).toBe(true);
    expect((await getExpensesForMonth(groupId, '2027-02')).filter((r) => r.generatedFromRuleId === 'rule-2')).toHaveLength(2);
    await expectSummaryMatchesRebuild();
  });

  it('an occurrence re-run repairs a summary left stale by an interrupted write', async () => {
    const occ = row('2027-03-10', 800, { source: 'recurring', generatedFromRuleId: 'rule-3', occurrenceKey: 'rule-3:2027-03-10' });
    // Simulate a summary that drifted from the rows (writes are transactional
    // now, but a restored backup or manual edit can still leave one stale):
    // create the occurrence, then restore the summary row from before it.
    const staleSummary = getDoc<SplitGroupSummary>(splitGroupSummary, { groupId });
    expect(staleSummary).toBeTruthy();
    await upsertExpenseByOccurrence(groupId, { ...occ }, { onePerMonth: true });
    putDoc(splitGroupSummary, { groupId }, staleSummary);
    const res = await upsertExpenseByOccurrence(groupId, { ...occ }, { onePerMonth: true });
    expect(res.created).toBe(false);
    await expectSummaryMatchesRebuild();
  });

  it('uses the ledger as a second check when the balance summary is stale', async () => {
    const { id } = await createGroup();
    const empty = await getSplitGroupSummary(id);
    await addExpense(id, row('2026-01-01', 1000, { groupId: id }));
    const unsettled = await getSplitGroupSummary(id);
    putDoc(splitGroupSummary, { groupId: id }, empty);
    expect(hasUnsettledSplitBalance(id, SAM)).toBe(true);
    expect(hasUnsettledSplitBalance(id)).toBe(true);
    expect(hasUnsettledSplitBalance(id, 'other')).toBe(false);

    await bulkImportExpenses(id, [], true);
    putDoc(splitGroupSummary, { groupId: id }, unsettled);
    expect(hasUnsettledSplitBalance(id, SAM)).toBe(true);
  });

  it('rejects new entries and imports into a deleted group', async () => {
    const { id } = await createGroup();
    await deleteSplitGroup(id);
    const expense = row('2026-01-01', 1000, { groupId: id });
    await expect(addExpense(id, expense)).rejects.toThrow('Group not found');
    await expect(upsertExpenseByOccurrence(id, expense)).rejects.toThrow('Group not found');
    await expect(bulkImportExpenses(id, [expense], false)).rejects.toThrow('Group not found');
    expect(await getAllExpenses(id)).toEqual([]);
  });

  it('allows corrections that preserve a former member’s net and refuses changes that revive it', async () => {
    const { id } = await createGroup();
    const expense = row('2026-01-01', 1000, {
      groupId: id, source: 'recurring', generatedFromRuleId: 'rule', occurrenceKey: 'rule:2026-01-01',
    });
    const repayment: SplitExpense = {
      kind: 'payment', id: 'repayment', groupId: id, date: '2026-01-02', currency: 'EUR',
      amountCents: 500, fromUserId: SAM, toUserId: ALEX, netByUserId: { [ALEX]: -500, [SAM]: 500 },
      source: 'manual', createdByUserId: SAM, createdAt: expense.createdAt, updatedAt: expense.updatedAt,
    };
    await addExpense(id, expense);
    await addExpense(id, repayment);
    const extra = await addExpense(id, row('2026-01-03', 1000, { groupId: id }));
    const { undoId } = deleteLocatedExpenseToTrash(id, (await locateExpense(id, extra.id))!, ALEX);
    await removeSplitGroupMember(id, SAM);

    await expect(updateExpense(id, expense.id, { ...expense, title: 'Updated' })).resolves.toMatchObject({ title: 'Updated' });
    await expect(updateExpense(id, expense.id, { ...expense, netByUserId: {} })).rejects.toThrow(SplitBalanceError);
    await expect(upsertExpenseByOccurrence(id, { ...expense, netByUserId: {} })).resolves.toMatchObject({
      created: false, expense: { title: 'Updated', netByUserId: expense.netByUserId },
    });
    await expect(deleteExpense(id, repayment.id)).rejects.toThrow(SplitBalanceError);
    expect(() => restoreTrashedSplitExpense(id, ALEX, undoId, [])).toThrow(SplitBalanceError);
    expect(getTrashEntry(ALEX, undoId)).not.toBeNull();
    await expect(bulkImportExpenses(id, [expense], true)).rejects.toThrow(SplitBalanceError);
    expect(hasUnsettledSplitBalance(id)).toBe(false);
    await expect(bulkImportExpenses(id, [], true)).resolves.toBe(0);
    expect(await getAllExpenses(id)).toEqual([]);
  });

  it('prunes by original occurrence day and commits the rule and balanced tail together', async () => {
    const { id } = await createGroup();
    const rule: SplitRecurrenceRule = {
      id: 'rule', title: 'Rent', category: 'Housing', currency: 'EUR', amountCents: 1000,
      split: { paidByUserId: ALEX, splitMode: 'equal' }, interval: 'monthly', isActive: true,
      anchorDate: '2026-01-01', lastGeneratedThrough: '2026-03-01', createdAt: '', updatedAt: '',
    };
    await addRecurrenceRule(id, rule);
    const kept = row('2026-04-01', 1000, {
      groupId: id, netByUserId: {}, source: 'recurring', generatedFromRuleId: rule.id, occurrenceKey: 'rule:2026-01-01',
    });
    const movedTail = row('2025-12-01', 1000, {
      groupId: id, source: 'recurring', generatedFromRuleId: rule.id, occurrenceKey: 'rule:2026-02-01',
    });
    const offset = row('2026-03-01', 1000, {
      groupId: id, source: 'recurring', generatedFromRuleId: rule.id, occurrenceKey: 'rule:2026-03-01',
      netByUserId: { [ALEX]: -500, [SAM]: 500 },
    });
    for (const expense of [kept, movedTail, offset]) await addExpense(id, expense);
    await removeSplitGroupMember(id, SAM);

    await expect(updateRecurrenceRule(id, rule.id, { endDate: '2026-02-01' }, '2026-02-01')).rejects.toThrow(SplitBalanceError);
    expect((await getSplitGroupById(id))?.recurrenceRules[0].endDate).toBeUndefined();
    expect(await getAllExpenses(id)).toHaveLength(3);

    await updateRecurrenceRule(id, rule.id, { endDate: '2026-01-01', lastGeneratedThrough: '2026-01-01' }, '2026-01-01');
    expect((await getSplitGroupById(id))?.recurrenceRules[0]).toMatchObject({ endDate: '2026-01-01', lastGeneratedThrough: '2026-01-01' });
    expect(await getAllExpenses(id)).toEqual([kept]);
    expect(hasUnsettledSplitBalance(id)).toBe(false);
  });

  it('keeps moved occurrences unchanged on exact and same-period retries', async () => {
    const { id } = await createGroup();
    const moved = row('2026-03-01', 1000, {
      groupId: id, source: 'recurring', generatedFromRuleId: 'rule', occurrenceKey: 'rule:2026-02-25',
    });
    await addExpense(id, moved);
    const retry = row('2026-02-25', 2000, {
      groupId: id, source: 'recurring', generatedFromRuleId: 'rule', occurrenceKey: moved.occurrenceKey,
    });
    await expect(upsertExpenseByOccurrence(id, retry)).resolves.toEqual({ expense: moved, created: false, skipped: true });
    const correctedDate = { ...retry, date: '2026-02-28', occurrenceKey: 'rule:2026-02-28' };
    await expect(upsertExpenseByOccurrence(id, correctedDate, {
      onePerMonth: true, movedOccurrences: await getMovedSplitOccurrences(id),
    })).resolves.toEqual({ expense: moved, created: false, skipped: true });
    expect(await getAllExpenses(id)).toEqual([moved]);
  });
});
