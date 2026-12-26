import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankTransaction } from '@/types';

const h = vi.hoisted(() => ({
  userId: 'alex' as string | null,
  connections: [] as unknown[],
  ledgers: {} as Record<string, unknown[]>,
  items: [] as unknown[],
  saveCategory: vi.fn(), deleteRule: vi.fn(), updateTag: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.updateTag }));
vi.mock('@/lib/db/spending', () => ({
  saveBankTransactionCategory: h.saveCategory, deleteReviewedMerchantRule: h.deleteRule,
}));
vi.mock('@/lib/db/split-groups', () => ({ getBankLinkedSplitRows: async () => [] }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetBankConnections: async () => h.connections,
  cachedGetBankTransactions: async (_: string, id: string) => h.ledgers[id] ?? [],
  cachedGetMerchantRules: async () => [],
  cachedGetTransactionCategories: async () => [],
  cachedGetUserPreferences: async () => null,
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
  h.ledgers = { card: [tx('t1', 'PRISMA MALLILA 123', '2026-12-10', -40), tx('old', 'PRISMA', '2025-01-10', -10)] };
  h.saveCategory.mockReturnValue({ status: 'saved', merchantName: 'PRISMA MALLILA 123' });
  h.deleteRule.mockReturnValue({ undoId: 'undo-1' });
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
  it('passes validated data to the category writer and invalidates spending on success', async () => {
    const request = { linkedAccountId: 'card', txId: 't1', category: 'Pets' };
    expect(await categorizeTransaction(request)).toEqual({ success: true, data: { merchantName: 'PRISMA MALLILA 123' } });
    expect(h.saveCategory).toHaveBeenCalledWith('alex', { ...request, applyToShop: false });
    expect(h.updateTag).toHaveBeenCalledWith('user:alex:spending');
  });

  it.each([
    ['account-missing', /linked account is no longer available/],
    ['transaction-missing', /transaction is no longer available/],
    ['shop-unavailable', /Just this purchase/],
    ['duplicate-rules', /Remove the duplicates/],
  ])('reports %s without invalidating spending', async (status, error) => {
    h.saveCategory.mockReturnValueOnce({ status });
    expect(await categorizeTransaction({ linkedAccountId: 'card', txId: 't1', category: 'Pets', applyToShop: true }))
      .toEqual({ success: false, error: expect.stringMatching(error) });
    expect(h.updateTag).not.toHaveBeenCalled();
  });

  it('keeps invalid or unauthenticated requests out of the category writer', async () => {
    const request = { linkedAccountId: 'card', txId: 't1', category: 'Pets' };
    expect((await categorizeTransaction({ ...request, txId: '../x' })).success).toBe(false);
    h.userId = null;
    expect(await categorizeTransaction(request)).toEqual({ success: false, error: 'Unauthorized' });
    expect(h.saveCategory).not.toHaveBeenCalled();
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
  const expected = { merchantKey: 'zoo', category: 'Pets', updatedAt: '2026-12-24T12:00:00.000Z' };

  it('removes the reviewed rule and invalidates spending', async () => {
    expect(await removeMerchantRule('rule-1', expected)).toEqual({ success: true, data: { undoId: 'undo-1' } });
    expect(h.deleteRule).toHaveBeenCalledWith('alex', 'rule-1', expected);
    expect(h.updateTag).toHaveBeenCalledWith('user:alex:spending');
  });

  it('can remove an older rule with an empty key and timestamp', async () => {
    const old = { ...expected, merchantKey: '', updatedAt: '' };
    expect((await removeMerchantRule('rule-1', old)).success).toBe(true);
    expect(h.deleteRule).toHaveBeenCalledWith('alex', 'rule-1', old);
  });

  it('reports a changed or missing rule without invalidating spending', async () => {
    h.deleteRule.mockReturnValueOnce('changed').mockReturnValueOnce('missing');
    expect((await removeMerchantRule('rule-1', expected)).error).toMatch(/Review the current rule/);
    expect((await removeMerchantRule('rule-1', expected)).error).toMatch(/already removed/);
    expect((await removeMerchantRule('../x', expected)).error).toBe('Invalid rule');
    expect(h.updateTag).not.toHaveBeenCalled();
  });
});
