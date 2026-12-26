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
