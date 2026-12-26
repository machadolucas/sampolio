import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ userId: 'alex' }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: h.userId } }) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', async (original) => ({ ...(await original<object>()), notifySplitActivity: vi.fn() }));

import { closeDb } from '@/lib/db/sqlite/client';
import { addExpense, createSplitGroup, getAllExpenses, getSplitGroupById, getSplitGroupSummary, getSplitBalanceTimeline, updateSplitGroup as dbUpdate } from '@/lib/db/split-groups';
import { getSplitGroupPage, getSplitListData } from './split-page';
import {
  catchUpGroupRecurrences, createSplitExpense, deleteSplitExpense, deleteSplitGroup,
  recordSettleUp, updateSplitExpense, updateSplitGroup, updateSplitPayment,
} from './split-groups';
import type { SplitExpenseItem, SplitPayment } from '@/types';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-split-lifecycle-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => { h.userId = 'alex'; });

async function groupWithDebt() {
  const group = await createSplitGroup(
    { userId: 'alex', email: 'alex@example.com', name: 'Alex' }, { name: 'Home', currency: 'EUR' },
    [{ userId: 'sam', email: 'sam@example.com', name: 'Sam', role: 'member' }],
  );
  await addExpense(group.id, {
    id: `e-${group.id}`, groupId: group.id, kind: 'expense', title: 'Pizza', category: 'Dining out', date: '2026-11-01', currency: 'EUR', amountCents: 2000,
    splitMode: 'equal', paidBy: [{ userId: 'alex', amountCents: 2000 }], owed: [{ userId: 'alex', amountCents: 1000 }, { userId: 'sam', amountCents: 1000 }],
    netByUserId: { alex: 1000, sam: -1000 }, source: 'manual', createdByUserId: 'alex', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z',
  } satisfies SplitExpenseItem);
  return group;
}
const pay = (groupId: string, amountCents = 1000) => recordSettleUp(groupId, { fromUserId: 'sam', toUserId: 'alex', amountCents, date: '2026-12-01' });
const net = async (groupId: string) => (await getSplitGroupSummary(groupId)).netByUserId;

describe('deleting a group', () => {
  it('waits until everyone is settled', async () => {
    const group = await groupWithDebt();
    expect((await deleteSplitGroup(group.id)).error).toMatch(/Settle up first/);
    expect(await getSplitGroupById(group.id)).not.toBeNull();
    await pay(group.id);
    expect((await deleteSplitGroup(group.id)).success).toBe(true);
    expect(await getSplitGroupById(group.id)).toBeNull();
  });

  it('is only for owners', async () => {
    const group = await groupWithDebt();
    await pay(group.id);
    h.userId = 'sam';
    expect((await deleteSplitGroup(group.id)).error).toBe('Only an owner can do that');
  });
});

describe('archiving a group', () => {
  it('keeps what is owed, takes no new entries, and comes back without a backlog', async () => {
    const group = await groupWithDebt();
    await dbUpdate(group.id, {
      recurrenceRules: [{
        id: 'rule', title: 'Internet', category: 'TV/Phone/Internet', amountCents: 3000, currency: 'EUR', interval: 'monthly', anchorDate: '2026-01-05', isActive: true,
        split: { paidByUserId: 'alex', splitMode: 'equal' }, lastGeneratedThrough: '2026-06-05', createdAt: '', updatedAt: '',
      }],
    } as Parameters<typeof dbUpdate>[1], 'alex');
    const before = getSplitBalanceTimeline(h.userId, '2026-12-01').currentCents.EUR;
    expect((await updateSplitGroup(group.id, { isArchived: true })).success).toBe(true);
    expect(getSplitBalanceTimeline(h.userId, '2026-12-01').currentCents.EUR).toBe(before);
    expect((await pay(group.id)).error).toMatch(/archived/);
    expect((await createSplitExpense(group.id, { title: 'x', category: 'General', amountCents: 100, date: '2026-12-01', split: { paidByUserId: 'alex', splitMode: 'equal' } } as Parameters<typeof createSplitExpense>[1])).error).toMatch(/archived/);
    expect((await catchUpGroupRecurrences(group.id)).data).toEqual({ generated: 0, changed: false });
    expect((await getSplitListData()).data!.views.find((v) => v.group.id === group.id)?.group.isArchived).toBe(true);

    await updateSplitGroup(group.id, { isArchived: false });
    expect((await catchUpGroupRecurrences(group.id)).data?.generated).toBe(0);
    expect(await getAllExpenses(group.id)).toHaveLength(1);
  });
});

describe('correcting a payment', () => {
  it('moves it to its real date and amount', async () => {
    const group = await groupWithDebt();
    const { data } = await pay(group.id, 500);
    const saved = await updateSplitPayment(group.id, data!.id, { fromUserId: 'sam', toUserId: 'alex', amountCents: 1000, date: '2026-10-20' });
    expect(saved.data).toMatchObject({ id: data!.id, createdAt: data!.createdAt, amountCents: 1000, date: '2026-10-20' });
    expect(Object.values(await net(group.id)).every((cents) => cents === 0)).toBe(true);
    expect((await updateSplitPayment(group.id, `e-${group.id}`, { fromUserId: 'sam', toUserId: 'alex', amountCents: 1 })).error).toBe('Payment not found');
  });

  it('keeps what the bank says', async () => {
    const group = await groupWithDebt();
    const linked = {
      id: 'linked', groupId: group.id, kind: 'payment', date: '2026-12-01', currency: 'EUR', amountCents: 1000, fromUserId: 'sam', toUserId: 'alex',
      netByUserId: { sam: 1000, alex: -1000 }, source: 'manual', createdByUserId: 'alex', createdAt: '', updatedAt: '',
      bankLink: { txId: 'tx', linkedAccountId: 'link', ownerUserId: 'alex', bookingDate: '2026-12-01', transactionDate: '2026-12-01', amount: 10, currency: 'EUR', bankName: 'Bank', status: 'booked' },
    } as SplitPayment;
    await addExpense(group.id, linked);
    const edit = (over: object) => updateSplitPayment(group.id, 'linked', { fromUserId: 'sam', toUserId: 'alex', amountCents: 1000, date: '2026-12-02', ...over });
    expect((await edit({ amountCents: 900 })).error).toMatch(/comes from the bank/);
    expect((await edit({})).data).toMatchObject({ date: '2026-12-02', bankLink: linked.bankLink });
  });
});

it('loads a group page with older months on request', async () => {
  const group = await groupWithDebt();
  await pay(group.id);
  const page = await getSplitGroupPage({ groupId: group.id, monthCount: 1 });
  expect(page.data).toMatchObject({ months: ['2026-12'], lastSeenAt: null, caughtUp: false });
  expect(page.data).not.toHaveProperty('linkedEntry');
  expect((await getSplitGroupPage({ groupId: group.id, monthCount: 1, alsoMonths: ['2026-11'] })).data!.expenses).toHaveLength(2);
  h.userId = 'robin';
  expect((await getSplitGroupPage({ groupId: group.id, monthCount: 1 })).success).toBe(false);
});

it('resolves a moved expense and a payment without widening the ledger window', async () => {
  const group = await groupWithDebt();
  const entryId = `e-${group.id}`;
  const moved = await updateSplitExpense(group.id, entryId, {
    title: 'Pizza', category: 'Dining out', date: '2026-09-10', amountCents: 2000,
    split: { paidByUserId: 'alex', splitMode: 'equal' },
  });
  expect(moved.success).toBe(true);
  const payment = (await pay(group.id)).data!;

  const expensePage = await getSplitGroupPage({ groupId: group.id, monthCount: 1, entryId });
  expect(expensePage.data).toMatchObject({
    months: ['2026-12'], expenses: [{ id: payment.id }], linkedEntry: { id: entryId, kind: 'expense', date: '2026-09-10' },
  });
  expect(expensePage.data?.expenses).toHaveLength(1);

  const paymentPage = await getSplitGroupPage({ groupId: group.id, monthCount: 1, entryId: payment.id });
  expect(paymentPage.data?.linkedEntry).toMatchObject({ id: payment.id, kind: 'payment', amountCents: 1000 });
});

it('distinguishes removed and other-group entries from invalid or inaccessible requests', async () => {
  const group = await groupWithDebt();
  const otherGroup = await groupWithDebt();
  const entryId = `e-${group.id}`;
  const input = { groupId: group.id, monthCount: 1, entryId };

  const otherPage = await getSplitGroupPage({ ...input, groupId: otherGroup.id });
  expect(otherPage.data?.linkedEntry).toBeNull();
  expect(await getSplitGroupPage({ ...input, entryId: '../unsafe' })).toEqual({ success: false, error: 'Invalid entry id' });

  expect((await deleteSplitExpense(group.id, entryId)).success).toBe(true);
  expect((await getSplitGroupPage(input)).data?.linkedEntry).toBeNull();

  h.userId = 'robin';
  expect(await getSplitGroupPage(input)).toEqual({ success: false, error: 'You do not have access to this group' });
});
