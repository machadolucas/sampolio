import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ userId: 'alex' as string | null, brokenGoals: false }));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/db/cached', () => {
  const tx = (id: string, name: string, date: string) => ({ id, linkedAccountId: 'link', dedupKey: id, bookingDate: date, amount: -12.5, currency: 'EUR', status: 'booked', counterpartyName: name });
  return {
    cachedGetAccounts: async () => [{ id: 'acc', name: 'Everyday', currency: 'EUR', isArchived: false }, { id: 'old', name: 'Everyday old', currency: 'EUR', isArchived: true }],
    cachedGetAccountProjectionData: async () => ({
      recurringItems: [{ id: 'r', name: 'Netflix', type: 'expense', amount: 13 }, { id: 'sal-item', name: 'Salary: Netflix', type: 'income', amount: 1 }],
      plannedItems: [{ id: 'o', name: 'Netflix', type: 'expense', amount: 9, isRecurringOverride: true }],
      salaryConfigs: [{ id: 's', name: 'Main job', netSalary: 3000, linkedRecurringItemId: 'sal-item' }], taxedIncomes: [],
    }),
    cachedGetGoals: async () => { if (h.brokenGoals) throw new Error('netflix'); return [{ id: 'g', name: 'Net zero', targetAmount: 10, currency: 'EUR', isArchived: false }]; },
    cachedGetBudgets: async () => [{ id: 'b', name: 'Kesämökki' }],
    cachedGetTrips: async () => [],
    cachedGetWealthData: async () => ({ investments: [], receivables: [], debts: [{ id: 'd', name: 'Car loan', isArchived: false }] }),
    cachedGetSplitGroupsForUser: async () => [{ id: 'grp', name: 'Home' }],
    cachedGetSplitGroupSummary: async () => ({ monthsWithData: ['2026-11'] }),
    cachedGetSplitExpensesForMonths: async () => [{ id: 'e', kind: 'expense', title: 'Netflix family', date: '2026-11-03', amountCents: 1300, currency: 'EUR' }],
    cachedGetBankConnections: async () => [{ linkedAccounts: [{ id: 'link', name: 'Visa', accountRole: 'credit-card' }] }],
    cachedGetBankTransactions: async () => [tx('t-old', 'NETFLIX.COM', '2026-10-01'), tx('t-new', 'NETFLIX.COM', '2026-11-01')],
    cachedGetMerchantRules: async () => [], cachedGetTransactionCategories: async () => [],
  };
});

import { searchEverything } from './search';

const keys = async (q: string) => (await searchEverything(q)).data!.map((r) => r.key);
beforeEach(() => { h.userId = 'alex'; h.brokenGoals = false; });

it('finds items, shared expenses and bank rows, newest first, and links to each', async () => {
  const { data } = await searchEverything('netflix');
  expect(data!.map((r) => r.key)).toEqual(['item-r', 'split-e', 'tx-t-new', 'tx-t-old']);
  expect(data![0].drawer).toEqual({ entityType: 'expense', entityId: 'r', accountId: 'acc' });
  expect(data![1].href).toBe('/split/grp?expense=e&month=2026-11');
  expect(data![2].href).toBe('/bank?account=link&tx=t-new');
});

it('finds the rest by name, whatever the case or accents typed', async () => {
  expect(await keys('KESÄMÖKKI')).toEqual(['budget-b']);
  expect(await keys('loan car')).toEqual(['debt-d']);
  expect(await keys('everyday')).toEqual(['account-acc']);
  expect(await keys('main job')).toEqual(['item-s']);
});

it('ignores a single letter and needs a session', async () => {
  expect(await keys('n')).toEqual([]);
  h.userId = null;
  expect((await searchEverything('netflix')).success).toBe(false);
});

it('still finds the rest when one part fails, and never logs what was typed', async () => {
  h.brokenGoals = true;
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await keys('netflix')).toHaveLength(4);
  expect(JSON.stringify(log.mock.calls).toLowerCase()).not.toContain('netflix');
  log.mockRestore();
});
