import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateTag } from '@/lib/cache-tags';
import * as splitDb from '@/lib/db/split-groups';
import { closeDb } from '@/lib/db/sqlite/client';
import { deleteRows, getDoc } from '@/lib/db/sqlite/docs';
import { splitGroupSummary } from '@/lib/db/sqlite/schema';
import { withGroupLock } from '@/lib/split-group-lock';
import { notifySplitActivity } from '@/lib/split-notify';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { SplitSpec } from '@/types';
import * as actions from './split-groups';

const state = vi.hoisted((): { userId: string; onQueued?: () => void } => ({ userId: 'alex' }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: state.userId } }) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', () => ({ notifySplitActivity: vi.fn() }));
vi.mock('@/lib/split-group-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/split-group-lock')>();
  return {
    ...actual,
    withGroupLock<T>(groupId: string, work: () => Promise<T>) {
      const result = actual.withGroupLock(groupId, work);
      state.onQueued?.();
      return result;
    },
  };
});

const alex = { userId: 'alex', email: 'alex@example.com', name: 'Alex' };
const sam = { userId: 'sam', email: 'sam@example.com', name: 'Sam' };
const robin = { userId: 'robin', email: 'robin@example.com', name: 'Robin', role: 'member' } as const;
const expense = {
  title: 'Pizza',
  category: 'Dining out',
  amountCents: 2000,
  date: '2026-01-05',
  split: { paidByUserId: alex.userId, splitMode: 'equal' } satisfies SplitSpec,
};
const payment = { fromUserId: sam.userId, toUserId: alex.userId, amountCents: 1000, date: '2026-01-06' };
const quickExpense = { title: expense.title, amountCents: expense.amountCents };
const reviewedMemberIds = [alex.userId, sam.userId];

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-split-queued-');
});
afterAll(() => {
  closeDb();
  tmp.cleanup();
});
beforeEach(() => {
  state.userId = alex.userId;
  vi.clearAllMocks();
});

const createGroup = (role: 'owner' | 'member' = 'member') =>
  splitDb.createSplitGroup(alex, { name: 'Home', currency: 'EUR' }, [{ ...sam, role }]);

const importCsv = (groupId: string) => actions.importSplitwiseCsv({
  groupId,
  columnUserIds: [alex.userId, sam.userId],
  rows: [{
    date: payment.date, description: 'Repayment', category: 'Payment', currency: 'EUR',
    amountCents: payment.amountCents, netByColumn: [-payment.amountCents, payment.amountCents], isPayment: true,
  }],
  replaceAll: true,
});

async function snapshot(groupId: string) {
  return {
    group: await splitDb.getSplitGroupById(groupId),
    rows: await splitDb.getAllExpenses(groupId),
    summary: getDoc(splitGroupSummary, { groupId }),
    memberships: await Promise.all([alex, sam].map(({ userId }) => splitDb.getSplitGroupIdsForUser(userId))),
  };
}

type Mutation = () => Promise<{ success: boolean }>;

async function expectRefusal(groupId: string, mutate: Mutation) {
  const before = await snapshot(groupId);
  vi.clearAllMocks();
  expect((await mutate()).success).toBe(false);
  expect(await snapshot(groupId)).toEqual(before);
  expect(updateTag).not.toHaveBeenCalled();
  expect(notifySplitActivity).not.toHaveBeenCalled();
}

// Hold the real lock until the action has joined its queue. The earlier change
// commits while holding that lock, so the action's cached preflight sees the old group.
async function expectQueuedRefusal(groupId: string, change: () => Promise<unknown>, mutate: Mutation) {
  const entered = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocker = withGroupLock(groupId, async () => {
    entered.resolve();
    await release.promise;
    await change();
    return snapshot(groupId);
  });
  await entered.promise;
  state.onQueued = queued.resolve;
  vi.clearAllMocks();
  const pending = mutate();
  try {
    await Promise.race([
      queued.promise,
      pending.then(() => { throw new Error('Expected the action to queue on the group lock'); }),
    ]);
  } finally {
    state.onQueued = undefined;
    release.resolve();
    await blocker;
  }
  const [before, result] = await Promise.all([blocker, pending]);
  expect(result.success).toBe(false);
  expect(await snapshot(groupId)).toEqual(before);
  expect(updateTag).not.toHaveBeenCalled();
  expect(notifySplitActivity).not.toHaveBeenCalled();
}

describe('mutations waiting on the group lock', () => {
  it.each([
    ['expense', (id: string) => actions.createSplitExpense(id, expense)],
    ['quick expense', (id: string) => actions.quickAddSplitExpense(id, quickExpense)],
    ['settlement', (id: string) => actions.recordSettleUp(id, payment)],
    ['CSV import', importCsv],
  ])('does not recreate expense or summary rows for a deleted group (%s)', async (_, mutate) => {
    const { id } = await createGroup();
    await expectQueuedRefusal(id, () => splitDb.deleteSplitGroup(id), () => mutate(id));
  });

  it.each([
    ['expense', (id: string) => actions.createSplitExpense(id, expense)],
    ['quick expense', (id: string) => actions.quickAddSplitExpense(id, quickExpense)],
    ['settlement', (id: string) => actions.recordSettleUp(id, payment)],
    ['CSV import', importCsv],
  ])('refuses a new %s when the group was just archived', async (_, mutate) => {
    const { id } = await createGroup();
    await expectQueuedRefusal(id, () => splitDb.updateSplitGroup(id, { isArchived: true }, alex.userId), () => mutate(id));
  });

  it.each([
    ['group update', (id: string) => actions.updateSplitGroup(id, { name: 'New name' })],
    ['group deletion', (id: string) => actions.deleteSplitGroup(id)],
    ['member removal', (id: string) => actions.removeSplitGroupMember(id, sam.userId)],
    ['role change', (id: string) => actions.updateSplitGroupMemberRole(id, alex.userId, 'owner')],
    ['CSV import', importCsv],
  ])('refuses a queued %s after the actor was demoted', async (_, mutate) => {
    const { id } = await createGroup('owner');
    await expectQueuedRefusal(id, () => splitDb.updateSplitGroupMemberRole(id, alex.userId, 'member'), () => mutate(id));
  });

  it.each([
    ['expense', (id: string) => actions.createSplitExpense(id, { ...expense, reviewedMemberIds })],
    ['settlement', (id: string) => actions.recordSettleUp(id, payment)],
    ['CSV import', importCsv],
  ])('refuses a queued %s when one side left the group', async (_, mutate) => {
    const { id } = await createGroup();
    await expectQueuedRefusal(id, () => splitDb.removeSplitGroupMember(id, sam.userId), () => mutate(id));
  });

  it('refuses a queued quick expense from a member who left', async () => {
    const { id } = await createGroup();
    state.userId = sam.userId;
    await expectQueuedRefusal(id, () => splitDb.removeSplitGroupMember(id, sam.userId),
      () => actions.quickAddSplitExpense(id, quickExpense));
  });

  it('refuses a queued expense update from a member who left', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, {
      ...expense, split: { ...expense.split, participantUserIds: [alex.userId] },
    });
    expect(saved.data).toBeDefined();
    state.userId = sam.userId;
    await expectQueuedRefusal(id, () => splitDb.removeSplitGroupMember(id, sam.userId),
      () => actions.updateSplitExpense(id, saved.data!.id, { ...expense, title: 'Updated' }));
  });

  it('refuses a queued payment update from a member who left when both parties still belong', async () => {
    const { id } = await createGroup();
    await splitDb.addSplitGroupMember(id, robin);
    const saved = await actions.recordSettleUp(id, payment);
    expect(saved.data).toBeDefined();
    state.userId = robin.userId;
    await expectQueuedRefusal(id, () => splitDb.removeSplitGroupMember(id, robin.userId),
      () => actions.updateSplitPayment(id, saved.data!.id, { ...payment, amountCents: 1500 }));
  });
});

describe('saving Split forms from before a membership change', () => {
  it.each([
    ['reviewed membership', { ...expense, reviewedMemberIds }],
    ['explicit participants', { ...expense, split: { ...expense.split, participantUserIds: reviewedMemberIds } }],
    ['weighted shares', { ...expense, split: {
      paidByUserId: alex.userId, splitMode: 'percent', splitConfig: { alex: 50, sam: 50 },
    } satisfies SplitSpec }],
  ])('refuses an expense with stale %s', async (_, input) => {
    const { id } = await createGroup();
    await splitDb.removeSplitGroupMember(id, sam.userId);
    await expectRefusal(id, () => actions.createSplitExpense(id, input));
  });

  it('refuses a quick expense if the reviewed group gained a member', async () => {
    const { id } = await createGroup();
    await splitDb.addSplitGroupMember(id, robin);
    const input = { ...quickExpense, reviewedMemberIds };
    await expectRefusal(id, () => actions.quickAddSplitExpense(id, input));
  });

  it('refuses an expense edit with a stale reviewed roster when the existing expense has no departed balance', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, {
      ...expense, split: { ...expense.split, participantUserIds: [alex.userId] },
    });
    expect(saved.data).toBeDefined();
    await splitDb.removeSplitGroupMember(id, sam.userId);
    const input = { ...expense, reviewedMemberIds };
    await expectRefusal(id, () => actions.updateSplitExpense(id, saved.data!.id, input));
  });
});

describe('protecting historical balances', () => {
  async function settledHistory() {
    const { id } = await createGroup();
    const charge = await actions.createSplitExpense(id, expense);
    const repayment = await actions.recordSettleUp(id, payment);
    expect(charge.data).toBeDefined();
    expect(repayment.data).toBeDefined();
    state.userId = sam.userId;
    expect(await actions.leaveSplitGroup(id)).toMatchObject({ success: true });
    state.userId = alex.userId;
    return { id, expenseId: charge.data!.id, paymentId: repayment.data!.id };
  }

  it.each([
    ['expense', 'expenseId'],
    ['repayment', 'paymentId'],
  ] as const)('refuses to delete a historical %s that would reopen a departed balance', async (_, key) => {
    const history = await settledHistory();
    await expectRefusal(history.id, () => actions.deleteSplitExpense(history.id, history[key]));
  });

  it('refuses to redistribute a settled expense to the remaining member', async () => {
    const { id, expenseId } = await settledHistory();
    await expectRefusal(id, () => actions.updateSplitExpense(id, expenseId, {
      ...expense, split: { ...expense.split, participantUserIds: [alex.userId] },
    }));
  });

  it('keeps the rule and its rows when recurrence pruning would reopen a departed balance', async () => {
    const { id } = await createGroup();
    const created = await actions.createSplitRecurrenceRule(id, {
      title: 'Internet', category: 'General', amountCents: 2000, split: expense.split,
      interval: 'monthly', anchorDate: '2026-01-05', endDate: '2026-02-05',
    });
    const rule = created.data?.recurrenceRules[0];
    expect(rule).toBeDefined();
    expect(await splitDb.getAllExpenses(id)).toHaveLength(2);
    expect((await actions.recordSettleUp(id, { ...payment, amountCents: 2000, date: '2026-02-06' })).success).toBe(true);
    state.userId = sam.userId;
    expect(await actions.leaveSplitGroup(id)).toMatchObject({ success: true });
    state.userId = alex.userId;
    await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule!.id, { endDate: '2026-01-05' }));
  });

  it.each([
    ['leave', sam.userId, actions.leaveSplitGroup],
    ['delete the group', alex.userId, actions.deleteSplitGroup],
  ])('does not let a member %s with an open balance and a missing summary', async (_, userId, mutate) => {
    const { id } = await createGroup();
    expect((await actions.createSplitExpense(id, expense)).success).toBe(true);
    deleteRows(splitGroupSummary, { groupId: id });
    state.userId = userId;
    await expectRefusal(id, () => mutate(id));
  });
});

describe('CSV balance checks before replacement', () => {
  const csvPayment = {
    date: payment.date, description: 'Payment', category: 'Payment', currency: 'EUR',
    amountCents: 500, netByColumn: [-500, 500], isPayment: true,
  };
  it('rejects unmapped, repeated, misaligned and unbalanced columns without wiping the ledger', async () => {
    const { id } = await createGroup();
    await actions.createSplitExpense(id, expense);
    const valid = { groupId: id, columnUserIds: ['alex', 'sam'], rows: [csvPayment], replaceAll: true };
    for (const patch of [
      { columnUserIds: ['alex', ''] },
      { columnUserIds: ['sam', 'sam'] },
      { rows: [{ ...csvPayment, netByColumn: [-500, 500, 0] }] },
      { rows: [csvPayment, { ...csvPayment, isPayment: false, netByColumn: [-499, 500] }] },
      { rows: [{ ...csvPayment, netByColumn: [0, 0] }] },
    ]) {
      await expectRefusal(id, () => actions.importSplitwiseCsv({ ...valid, ...patch }));
    }
    expect(await actions.importSplitwiseCsv(valid)).toMatchObject({ success: true, data: { imported: 1 } });
    expect(await splitDb.getAllExpenses(id)).toMatchObject([{
      kind: 'payment', fromUserId: 'sam', toUserId: 'alex', netByUserId: { alex: -500, sam: 500 },
    }]);
  });

  it('rejects a three-way payment even if the total is zero', async () => {
    const { id } = await createGroup();
    await splitDb.addSplitGroupMember(id, { userId: 'sam2', email: 'sam2@example.com', name: 'Sam 2', role: 'member' });
    await expectRefusal(id, () => actions.importSplitwiseCsv({
      groupId: id, columnUserIds: ['alex', 'sam', 'sam2'],
      rows: [{ ...csvPayment, netByColumn: [-200, 500, -300] }],
    }));
  });
});

describe('editing Split expense details independently of the allocation', () => {
  const original = { title: expense.title, category: expense.category, date: expense.date };
  const detailEdit = {
    preserveSplit: true,
    original,
    changes: { title: 'Pizza with friends' },
  } as const;
  const bankLink = {
    txId: 'pizza-transaction', linkedAccountId: 'test-bank-account', ownerUserId: alex.userId,
    bookingDate: expense.date, amount: -20, currency: 'EUR',
  } as const;

  it('renames a settled expense after one member leaves and another joins', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, expense);
    expect(saved.data?.kind).toBe('expense');
    expect((await actions.recordSettleUp(id, payment)).success).toBe(true);
    expect((await actions.removeSplitGroupMember(id, sam.userId)).success).toBe(true);
    await splitDb.addSplitGroupMember(id, robin);
    const summary = await splitDb.getSplitGroupSummary(id);

    const result = await actions.updateSplitExpense(id, saved.data!.id, detailEdit);

    expect(result).toMatchObject({ success: true, data: { title: detailEdit.changes.title } });
    expect(await splitDb.getExpenseById(id, saved.data!.id)).toEqual({
      ...saved.data, title: detailEdit.changes.title, updatedAt: result.data?.updatedAt,
    });
    expect((await splitDb.getSplitGroupSummary(id)).netByUserId).toEqual(summary.netByUserId);
  });

  it('moves a recurring bank-linked expense across months while keeping its recorded allocation and links', async () => {
    const { id } = await createGroup();
    const created = await actions.createSplitRecurrenceRule(id, {
      ...expense, interval: 'monthly', anchorDate: expense.date, endDate: expense.date,
    });
    expect(created.success).toBe(true);
    const rows = await splitDb.getExpensesForMonth(id, '2026-01');
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row?.kind !== 'expense') throw new Error('Expected a recurring expense');
    expect(row.generatedFromRuleId).toBe(created.data?.recurrenceRules[0].id);
    expect(row.occurrenceKey).toBe(`${row.generatedFromRuleId}:${expense.date}`);
    const linked = { ...row, bankLink };
    await splitDb.updateExpense(id, linked.id, linked);
    vi.clearAllMocks();

    const date = '2026-02-02';
    const result = await actions.updateSplitExpense(id, linked.id, {
      ...detailEdit, changes: { date },
    });

    expect(result).toMatchObject({ success: true, data: { date } });
    expect(await splitDb.getExpensesForMonth(id, '2026-01')).toEqual([]);
    expect(await splitDb.getExpensesForMonth(id, '2026-02')).toEqual([
      { ...linked, date, updatedAt: result.data?.updatedAt },
    ]);
    expect(updateTag).toHaveBeenCalledWith(`split-group:${id}:expenses:2026-01`);
    expect(updateTag).toHaveBeenCalledWith(`split-group:${id}:expenses:2026-02`);
    expect(notifySplitActivity).toHaveBeenCalledOnce();
  });

  it('clears a note and keeps the net-only allocation of a zero-cost imported expense', async () => {
    const { id } = await createGroup();
    const imported = {
      ...original, id: 'zero-cost-import', kind: 'expense', groupId: id, currency: 'EUR',
      amountCents: 0, netByUserId: {}, source: 'import', note: 'Old note',
      createdByUserId: alex.userId, createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z',
    } as const;
    await splitDb.bulkImportExpenses(id, [imported], false);

    const result = await actions.updateSplitExpense(id, imported.id, {
      ...detailEdit, original: { ...original, note: imported.note }, changes: { title: 'Updated import', note: null },
    });

    expect(result).toMatchObject({ success: true, data: { title: 'Updated import' } });
    expect(await splitDb.getExpenseById(id, imported.id)).toEqual({
      ...imported, title: 'Updated import', note: undefined, updatedAt: result.data?.updatedAt,
    });
  });

  it('merges independent changes and returns the latest row without writing when the requested title already matches', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, expense);
    const expenseId = saved.data!.id;
    expect(await actions.updateSplitExpense(id, expenseId, {
      ...detailEdit, changes: { category: 'General', note: 'From another editor' },
    })).toMatchObject({ success: true });

    expect(await actions.updateSplitExpense(id, expenseId, detailEdit)).toMatchObject({
      success: true, data: { title: detailEdit.changes.title, category: 'General', note: 'From another editor' },
    });

    const before = await snapshot(id);
    vi.clearAllMocks();
    expect(await actions.updateSplitExpense(id, expenseId, detailEdit)).toEqual({ success: true, data: before.rows[0] });
    expect(await snapshot(id)).toEqual(before);
    expect(updateTag).not.toHaveBeenCalled();
    expect(notifySplitActivity).not.toHaveBeenCalled();
  });

  it('refuses the whole detail edit if any touched field changes to a different value while waiting', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, expense);
    const row = saved.data!;
    if (row.kind !== 'expense') throw new Error('Expected an expense');
    await expectQueuedRefusal(id, () => splitDb.updateExpense(id, row.id, { ...row, note: 'Another note' }),
      () => actions.updateSplitExpense(id, row.id, { ...detailEdit, changes: { title: 'My title', note: 'My note' } }));
  });

  it('refuses forged allocation fields and refuses to edit a payment through the expense action', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, expense);
    const repayment = await actions.recordSettleUp(id, payment);
    const forgedChanges = { ...detailEdit.changes, amountCents: 1, netByUserId: { [alex.userId]: 1 } };
    const forgedPayload = { ...expense, ...detailEdit };

    await expectRefusal(id, () => actions.updateSplitExpense(id, saved.data!.id, { ...detailEdit, changes: forgedChanges }));
    await expectRefusal(id, () => actions.updateSplitExpense(id, saved.data!.id, forgedPayload));
    await expectRefusal(id, () => actions.updateSplitExpense(id, repayment.data!.id, detailEdit));
  });

  it('refuses to rewrite the allocation from an outdated expense revision', async () => {
    const { id } = await createGroup();
    const saved = await actions.createSplitExpense(id, expense);
    const row = saved.data!;
    if (row.kind !== 'expense') throw new Error('Expected an expense');
    await expectQueuedRefusal(id, () => splitDb.updateExpense(id, row.id, {
      ...row, note: 'From another editor', updatedAt: '2026-01-06T00:00:00.000Z',
    }), () => actions.updateSplitExpense(id, row.id, {
      ...expense, amountCents: 3000, expectedUpdatedAt: row.updatedAt,
    }));
  });

  it.each(['paidBy', 'owed', 'both'] as const)('requires confirmation to rewrite an imported allocation missing %s', async (missing) => {
    const { id } = await createGroup();
    const imported = {
      ...original, id: 'historic-import', kind: 'expense', groupId: id, currency: 'EUR',
      amountCents: expense.amountCents, netByUserId: { [alex.userId]: -375, [sam.userId]: 375 },
      source: 'import', createdByUserId: alex.userId,
      createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z',
      ...(missing === 'owed' && { paidBy: [{ userId: sam.userId, amountCents: expense.amountCents }] }),
      ...(missing === 'paidBy' && { owed: [{ userId: alex.userId, amountCents: 375 }, { userId: sam.userId, amountCents: 1625 }] }),
    } as const;
    await splitDb.bulkImportExpenses(id, [imported], false);
    const allocationEdit = { ...expense, expectedUpdatedAt: imported.updatedAt };

    await expectRefusal(id, () => actions.updateSplitExpense(id, imported.id, allocationEdit));
    expect(await actions.updateSplitExpense(id, imported.id, { ...allocationEdit, confirmReplaceImported: true })).toMatchObject({
      success: true, data: { id: imported.id, netByUserId: { [alex.userId]: 1000, [sam.userId]: -1000 } },
    });
  });
});
