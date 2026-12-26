import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
const recurrence = {
  title: 'Internet', category: 'General', amountCents: 2000, split: expense.split,
  interval: 'monthly', anchorDate: '2026-01-05', endDate: '2026-02-05',
} as const;
const bankLink = {
  txId: 'pizza-transaction', linkedAccountId: 'test-bank-account', ownerUserId: alex.userId,
  bookingDate: expense.date, amount: -20, currency: 'EUR',
} as const;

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

async function expectRefusal<Result extends { success: boolean }>(groupId: string, mutate: () => Promise<Result>) {
  const before = await snapshot(groupId);
  vi.clearAllMocks();
  const result = await mutate();
  expect(result.success).toBe(false);
  expect(await snapshot(groupId)).toEqual(before);
  expect(updateTag).not.toHaveBeenCalled();
  expect(notifySplitActivity).not.toHaveBeenCalled();
  return result;
}

async function getRule(groupId: string) {
  const rule = (await splitDb.getSplitGroupById(groupId))?.recurrenceRules[0];
  if (!rule) throw new Error('Expected saved recurrence');
  return rule;
}

async function createBackdatedRule(groupId: string, input: Parameters<typeof actions.createSplitRecurrenceRule>[1]) {
  const { review } = await expectRefusal(groupId, () => actions.createSplitRecurrenceRule(groupId, input));
  if (!review) throw new Error('Expected a review before creating backdated expenses');
  expect(await actions.createSplitRecurrenceRule(groupId, { ...input, reviewToken: review.token })).toMatchObject({ success: true });
  return getRule(groupId);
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
    const rule = await createBackdatedRule(id, recurrence);
    expect(await splitDb.getAllExpenses(id)).toHaveLength(2);
    expect((await actions.recordSettleUp(id, { ...payment, amountCents: 2000, date: '2026-02-06' })).success).toBe(true);
    state.userId = sam.userId;
    expect(await actions.leaveSplitGroup(id)).toMatchObject({ success: true });
    state.userId = alex.userId;
    const input = { endDate: '2026-01-05', expectedUpdatedAt: rule.updatedAt };
    const { review } = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, input));
    if (!review) throw new Error('Expected a review before pruning generated expenses');
    const refused = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, { ...input, reviewToken: review.token }));
    expect(refused.error).toMatch(/balance of a former group member/i);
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

describe('reviewing and editing recurring Split rules', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 1, 12));
  });
  afterEach(() => vi.useRealTimers());

  it('rejects a partial review when a long daily schedule exceeds the generation limit', async () => {
    const { id } = await createGroup();
    const result = await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, {
      ...recurrence, interval: 'daily', anchorDate: '1990-01-01',
    }));
    expect(result.error).toMatch(/too many missed dates/i);
    expect(result.review).toBeUndefined();
  });

  it('previews creating backdated expenses without writes or notifications', async () => {
    const { id } = await createGroup();
    const { review } = await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, recurrence));
    expect(review).toMatchObject({ addCount: 2, addCents: 4000, removeCount: 0, removeCents: 0, linkedCount: 0 });
    if (!review) throw new Error('Expected a review');

    await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, {
      ...recurrence, anchorDate: '2026-01-06', endDate: '2026-02-06', reviewToken: review.token,
    }));
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, reviewToken: review.token })).toMatchObject({ success: true });
    expect(await splitDb.getAllExpenses(id)).toMatchObject([
      { date: recurrence.endDate, amountCents: recurrence.amountCents },
      { date: recurrence.anchorDate, amountCents: recurrence.amountCents },
    ]);
    expect(notifySplitActivity).toHaveBeenCalledTimes(2);
  });

  it('keeps logged expenses on pause and reviews missed charges before resuming', async () => {
    vi.setSystemTime(new Date(2026, 0, 5, 12));
    const { id } = await createGroup();
    expect(await actions.createSplitRecurrenceRule(id, recurrence)).toMatchObject({ success: true });
    const rule = await getRule(id);
    const originalRows = await splitDb.getAllExpenses(id);
    expect(originalRows).toHaveLength(1);

    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { isActive: false })).toMatchObject({ success: true });
    vi.setSystemTime(new Date(2026, 2, 1, 12));
    expect(await actions.catchUpGroupRecurrences(id)).toMatchObject({ success: true, data: { generated: 0 } });
    expect(await splitDb.getAllExpenses(id)).toEqual(originalRows);

    const input = { isActive: true, expectedUpdatedAt: (await getRule(id)).updatedAt };
    const { review } = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, input));
    expect(review).toMatchObject({ addCount: 1, addCents: recurrence.amountCents, removeCount: 0 });
    if (!review) throw new Error('Expected a review before resuming');
    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { ...input, reviewToken: review.token })).toMatchObject({ success: true });
    const [missed, original] = await splitDb.getAllExpenses(id);
    expect(original).toEqual(originalRows[0]);
    expect(missed).toMatchObject({ date: recurrence.endDate, amountCents: recurrence.amountCents });
  });

  it.each([
    { name: 'dynamic equal', split: expense.split, owed: { alex: 34, sam: 34, robin: 33 } },
    { name: 'fixed equal', split: { ...expense.split, participantUserIds: [sam.userId, alex.userId] }, owed: { alex: 50, sam: 51 } },
    { name: 'fixed full', split: { ...expense.split, splitMode: 'full', participantUserIds: [sam.userId] }, owed: { sam: 101 } },
    { name: 'raw shares', split: { ...expense.split, splitMode: 'shares', splitConfig: { sam: 2, alex: 2 } }, owed: { alex: 50, sam: 51 } },
  ] satisfies { name: string; split: SplitSpec; owed: Record<string, number> }[])('keeps $name and its cent allocation after another member joins', async ({ split, owed }) => {
    const { id } = await createGroup();
    const date = '2026-03-05';
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, split, anchorDate: date, endDate: date })).toMatchObject({ success: true });
    const rule = await getRule(id);
    await splitDb.addSplitGroupMember(id, robin);

    expect(await actions.updateSplitRecurrenceRule(id, rule.id, {
      title: 'Broadband', amountCents: 101, expectedUpdatedAt: rule.updatedAt,
      reviewedMemberIds: [...reviewedMemberIds, robin.userId],
    })).toMatchObject({ success: true });
    expect((await getRule(id)).split).toEqual(split);
    vi.setSystemTime(new Date(2026, 2, 5, 12));
    expect(await actions.catchUpGroupRecurrences(id)).toMatchObject({ success: true, data: { generated: 1 } });
    const [row] = await splitDb.getAllExpenses(id);
    if (row?.kind !== 'expense' || !row.owed) throw new Error('Expected a generated expense with a recorded allocation');
    expect(row).toMatchObject({ title: 'Broadband', date, amountCents: 101 });
    expect(Object.fromEntries(row.owed.map(({ userId, amountCents }) => [userId, amountCents]))).toEqual(owed);
  });

  it('does not assign a larger exact amount to a member missing from the saved split', async () => {
    const { id } = await createGroup();
    const date = '2026-03-05';
    const split = { ...expense.split, splitMode: 'exact', splitConfig: { alex: 1000, sam: 1000 } } satisfies SplitSpec;
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, split, anchorDate: date, endDate: date })).toMatchObject({ success: true });
    const rule = await getRule(id);
    await splitDb.addSplitGroupMember(id, robin);

    await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, {
      amountCents: 2200, expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: [...reviewedMemberIds, robin.userId],
    }));
  });

  it('renames a blocked rule without replacing its departed payer or generating a charge', async () => {
    const { id } = await createGroup();
    const split = { ...expense.split, paidByUserId: sam.userId };
    const date = '2026-03-05';
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, split, anchorDate: date, endDate: date })).toMatchObject({ success: true });
    const rule = await getRule(id);
    expect(await actions.removeSplitGroupMember(id, sam.userId)).toMatchObject({ success: true });
    await splitDb.addSplitGroupMember(id, robin);
    vi.setSystemTime(new Date(2026, 2, 5, 12));

    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { title: 'Broadband', expectedUpdatedAt: rule.updatedAt })).toMatchObject({ success: true });
    expect(await actions.catchUpGroupRecurrences(id)).toMatchObject({ success: true, data: { generated: 0 } });
    expect(await getRule(id)).toMatchObject({ title: 'Broadband', split });
    expect((await getRule(id)).lastGeneratedThrough).toBeUndefined();
    expect(await splitDb.getAllExpenses(id)).toEqual([]);
    expect(notifySplitActivity).not.toHaveBeenCalled();
  });

  it('refuses a stale edit or deletion after another member changes the rule', async () => {
    const { id } = await createGroup();
    const date = '2026-03-05';
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, anchorDate: date, endDate: date })).toMatchObject({ success: true });
    const rule = await getRule(id);
    state.userId = sam.userId;
    vi.setSystemTime(new Date(2026, 2, 2, 12));
    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { amountCents: 3000, expectedUpdatedAt: rule.updatedAt })).toMatchObject({ success: true });
    state.userId = alex.userId;

    await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, { title: 'Broadband', expectedUpdatedAt: rule.updatedAt }));
    await expectRefusal(id, () => actions.deleteSplitRecurrenceRule(id, rule.id, rule.updatedAt));
  });

  it('accepts a draft opened before normal catch-up advances the cursor', async () => {
    const { id } = await createGroup();
    const date = '2026-03-05';
    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, anchorDate: date, endDate: date })).toMatchObject({ success: true });
    const rule = await getRule(id);
    vi.setSystemTime(new Date(2026, 2, 5, 12));
    expect(await actions.catchUpGroupRecurrences(id)).toMatchObject({ success: true, data: { generated: 1 } });
    expect(await getRule(id)).toMatchObject({ lastGeneratedThrough: date, updatedAt: rule.updatedAt });
    const rows = await splitDb.getAllExpenses(id);

    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { title: 'Broadband', expectedUpdatedAt: rule.updatedAt })).toMatchObject({ success: true });
    expect(await splitDb.getAllExpenses(id)).toEqual(rows);
  });

  it('keeps a bank link, note and same-month date edit when an existing occurrence retries', async () => {
    const { id } = await createGroup();
    const rule = await createBackdatedRule(id, { ...recurrence, endDate: recurrence.anchorDate });
    const [row] = await splitDb.getAllExpenses(id);
    if (row?.kind !== 'expense') throw new Error('Expected a generated expense');
    const edited = { ...row, date: '2026-01-08', note: 'Moved to the payment date', bankLink };
    await splitDb.updateExpense(id, row.id, edited);
    // Simulate a catch-up that wrote an expense before it could persist the cursor.
    await splitDb.updateRecurrenceRule(id, rule.id, { lastGeneratedThrough: undefined });
    vi.clearAllMocks();

    expect(await actions.catchUpGroupRecurrences(id)).toMatchObject({ success: true, data: { generated: 0 } });
    expect(await splitDb.getAllExpenses(id)).toEqual([edited]);
    expect((await getRule(id)).lastGeneratedThrough).toBe(recurrence.anchorDate);
    expect(notifySplitActivity).not.toHaveBeenCalled();
  });

  it('requires a new prune review when a targeted row changed but the counts and amounts did not', async () => {
    const { id } = await createGroup();
    const rule = await createBackdatedRule(id, recurrence);
    const [target, retained] = await splitDb.getAllExpenses(id);
    if (target?.kind !== 'expense') throw new Error('Expected a generated expense to prune');
    await splitDb.updateExpense(id, target.id, { ...target, bankLink });
    const input = { endDate: recurrence.anchorDate, expectedUpdatedAt: rule.updatedAt };
    const { review } = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, input));
    expect(review).toMatchObject({ removeCount: 1, removeCents: recurrence.amountCents, linkedCount: 1 });
    if (!review) throw new Error('Expected a prune review');
    await splitDb.updateExpense(id, target.id, { ...target, bankLink, note: 'Attached to February bill' });

    const { review: revised } = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, { ...input, reviewToken: review.token }));
    expect(revised).toMatchObject({ removeCount: 1, removeCents: recurrence.amountCents, linkedCount: 1 });
    if (!revised) throw new Error('Expected a fresh prune review');
    expect(revised.token).not.toBe(review.token);
    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { ...input, reviewToken: revised.token })).toMatchObject({ success: true });
    expect(await splitDb.getAllExpenses(id)).toEqual([retained]);
  });

  it('prunes a row ahead of the cursor and lets its month take the revised occurrence', async () => {
    const { id } = await createGroup();
    const rule = await createBackdatedRule(id, { ...recurrence, anchorDate: '2026-01-15', endDate: '2026-02-15' });
    const [, retained] = await splitDb.getAllExpenses(id);
    // Both rows were written, but only the January cursor advance was saved.
    await splitDb.updateRecurrenceRule(id, rule.id, { lastGeneratedThrough: '2026-01-15' });
    const input = { anchorDate: '2026-02-05', endDate: '2026-02-05', expectedUpdatedAt: rule.updatedAt };

    const { review } = await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, input));
    expect(review).toMatchObject({ addCount: 1, removeCount: 1 });
    if (!review) throw new Error('Expected review for the revised schedule');
    expect(await actions.updateSplitRecurrenceRule(id, rule.id, { ...input, reviewToken: review.token })).toMatchObject({ success: true });
    expect(await splitDb.getAllExpenses(id)).toMatchObject([{ date: '2026-02-05' }, retained]);
  });

  it('refuses impossible dates and an end earlier than the merged start', async () => {
    const { id } = await createGroup();
    await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, { ...recurrence, anchorDate: '2026-02-31' }));
    await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, { ...recurrence, endDate: '2026-02-31' }));
    await expectRefusal(id, () => actions.createSplitRecurrenceRule(id, { ...recurrence, endDate: '2026-01-04' }));

    expect(await actions.createSplitRecurrenceRule(id, { ...recurrence, anchorDate: '2026-03-05', endDate: '2026-04-05' })).toMatchObject({ success: true });
    const rule = await getRule(id);
    await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, { endDate: '2026-02-28' }));
    await expectRefusal(id, () => actions.updateSplitRecurrenceRule(id, rule.id, { anchorDate: '2026-04-06' }));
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
    const rule = await createBackdatedRule(id, {
      ...expense, interval: 'monthly', anchorDate: expense.date, endDate: expense.date,
    });
    const rows = await splitDb.getExpensesForMonth(id, '2026-01');
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row?.kind !== 'expense') throw new Error('Expected a recurring expense');
    expect(row.generatedFromRuleId).toBe(rule.id);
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
