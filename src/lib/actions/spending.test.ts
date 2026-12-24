import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankTransaction } from '@/types';

const h = vi.hoisted(() => ({
  userId: 'alex' as string | null,
  connections: [] as unknown[],
  ledgers: {} as Record<string, unknown[]>,
  items: [] as unknown[],
  setRule: vi.fn(), setCategory: vi.fn(), deleteRule: vi.fn(), updateTag: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.updateTag }));
vi.mock('@/lib/db/spending', () => ({
  setMerchantRule: h.setRule, setTransactionCategory: h.setCategory, deleteMerchantRule: h.deleteRule,
}));
vi.mock('@/lib/db/cached', () => ({
  cachedGetBankConnections: async () => h.connections,
  cachedGetBankTransactions: async (_: string, id: string) => h.ledgers[id] ?? [],
  cachedGetMerchantRules: async () => [],
  cachedGetTransactionCategories: async () => [],
  cachedGetUserPreferences: async () => null,
  cachedGetSplitGroupsForUser: async () => [],
  cachedGetSplitGroupSummary: async () => ({ monthsWithData: [] }),
  cachedGetSplitExpensesForMonths: async () => [],
  cachedGetAccounts: async () => [{ id: 'acc-1', isArchived: false }],
  cachedGetAccountProjectionData: async () => ({ recurringItems: h.items, plannedItems: [], salaryConfigs: [], taxedIncomes: [] }),
}));

import { categorizeTransaction, getSpendingData, getSubscriptions, removeMerchantRule } from './spending';

const tx = (id: string, name: string, bookingDate: string, amount: number): BankTransaction => ({
  id, linkedAccountId: 'card', dedupKey: id, bookingDate, amount, currency: 'EUR', status: 'booked', counterpartyName: name, firstSeenAt: '', lastSeenAt: '',
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: new Date('2026-12-24T12:00:00'), toFake: ['Date'] });
  h.userId = 'alex';
  h.items = [];
  h.connections = [{ id: 'c', linkedAccounts: [{ id: 'card', accountRole: 'credit-card', currency: 'EUR', name: 'Visa' }] }];
  h.ledgers = { card: [tx('t1', 'PRISMA KALEVA 123', '2026-12-10', -40), tx('old', 'PRISMA', '2025-01-10', -10)] };
  h.deleteRule.mockResolvedValue(true);
  return () => vi.useRealTimers();
});

describe('getSpendingData', () => {
  it('returns this account holder\'s purchases in the asked range', async () => {
    const res = await getSpendingData(2);
    expect(res.data?.hasBank).toBe(true);
    expect(res.data?.entries.map((e) => [e.txId, e.amount, e.category])).toEqual([['t1', 40, 'Food & Groceries']]);
    expect(res.data?.categories).toContain('Food & Groceries');
  });

  it('needs a session and a sane range', async () => {
    expect((await getSpendingData(500)).success).toBe(false);
    h.userId = null;
    expect(await getSpendingData()).toEqual({ success: false, error: 'Unauthorized' });
  });
});

describe('categorizeTransaction', () => {
  it('stores a choice for one purchase', async () => {
    expect((await categorizeTransaction({ linkedAccountId: 'card', txId: 't1', category: 'Pets' })).success).toBe(true);
    expect(h.setCategory).toHaveBeenCalledWith('alex', 'card', 't1', 'Pets');
    expect(h.setRule).not.toHaveBeenCalled();
    expect(h.updateTag).toHaveBeenCalledWith('user:alex:spending');
  });

  it('stores a rule for the shop, named from the ledger, and drops the single choice', async () => {
    await categorizeTransaction({ linkedAccountId: 'card', txId: 't1', category: 'Pets', applyToShop: true });
    expect(h.setRule).toHaveBeenCalledWith('alex', expect.objectContaining({ merchantKey: 'prisma kaleva', category: 'Pets' }));
    expect(h.setCategory).toHaveBeenCalledWith('alex', 'card', 't1', null);
  });

  it('refuses accounts and transactions that are not the caller\'s', async () => {
    expect(await categorizeTransaction({ linkedAccountId: 'other', txId: 't1', category: 'Pets' })).toEqual({ success: false, error: 'Account not found' });
    expect(await categorizeTransaction({ linkedAccountId: 'card', txId: 'nope', category: 'Pets' })).toEqual({ success: false, error: 'Transaction not found' });
    expect(h.setCategory).not.toHaveBeenCalled();
  });
});

describe('getSubscriptions', () => {
  const monthly = ['2026-10-15', '2026-11-15', '2026-12-15'].map((d, i) => tx(`s${i}`, 'STREAMFLIX', d, -12));

  it('finds regular charges and the plan item that covers them', async () => {
    h.ledgers = { card: monthly };
    const res = await getSubscriptions();
    expect(res.data?.subscriptions).toMatchObject([{ merchant: 'STREAMFLIX', interval: 'monthly', yearlyCost: 144, planItem: null }]);
    h.items = [{ id: 'item-1', accountId: 'acc-1', type: 'expense', name: 'Streamflix family', amount: 11, isActive: true }];
    expect((await getSubscriptions()).data?.subscriptions[0].planItem).toEqual({ accountId: 'acc-1', itemId: 'item-1' });
  });

  it('ignores ended items and items that merely share a letter', async () => {
    h.ledgers = { card: monthly };
    h.items = [
      { id: 'ended', type: 'expense', name: 'Streamflix', amount: 12, isActive: true, endDate: '2026-01' },
      { id: 'other', type: 'expense', name: 'X', amount: 12, isActive: true },
    ];
    expect((await getSubscriptions()).data?.subscriptions[0].planItem).toBeNull();
  });
});

describe('removeMerchantRule', () => {
  it('removes a rule and reports an unknown one', async () => {
    expect((await removeMerchantRule('rule-1')).success).toBe(true);
    h.deleteRule.mockResolvedValue(false);
    expect((await removeMerchantRule('rule-1')).success).toBe(false);
    expect((await removeMerchantRule('../x')).error).toBe('Invalid rule');
  });
});
