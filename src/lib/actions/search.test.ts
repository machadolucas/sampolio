import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  userId: 'alex' as string | null,
  accounts: vi.fn(), items: vi.fn(), goals: vi.fn(), budgets: vi.fn(), trips: vi.fn(),
  investments: vi.fn(), receivables: vi.fn(), debts: vi.fn(),
  groups: vi.fn(), summary: vi.fn(), splitMonth: vi.fn(),
  connections: vi.fn(), ledger: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccounts: h.accounts,
  cachedGetAccountProjectionData: h.items,
  cachedGetGoals: h.goals,
  cachedGetBudgets: h.budgets,
  cachedGetTrips: h.trips,
  cachedGetInvestmentAccounts: h.investments,
  cachedGetReceivableIdentities: h.receivables,
  cachedGetDebts: h.debts,
  cachedGetSplitGroupsForUser: h.groups,
  cachedGetSplitGroupSummary: h.summary,
  cachedGetSplitExpensesForMonth: h.splitMonth,
  cachedGetBankConnections: h.connections,
  cachedGetBankTransactions: h.ledger,
}));

import { searchEverything } from './search';

const entity = (id: string, name: string, isArchived = false) => ({ id, name, isArchived });
const account = (id: string, name: string, isArchived = false) => ({ ...entity(id, name, isArchived), currency: 'EUR' });
const expense = (id: string, name: string) => ({ id, name, type: 'expense', amount: 13 });
const split = (id: string, title: string, date = '2026-11-03') => ({ id, kind: 'expense', title, date, amountCents: 1300, currency: 'EUR' });
const tx = (id: string, bookingDate: string, transactionDate?: string, counterpartyName = 'NETFLIX.COM') => ({
  id, bookingDate, transactionDate, amount: -12.5, currency: 'EUR', status: 'booked', counterpartyName,
});
const bank = (...linkIds: string[]) => [{ linkedAccounts: linkIds.map((id) => ({ id, name: id, accountRole: 'credit-card' })) }];
const keys = async (q: string) => (await searchEverything(q)).data!.map((r) => r.key);

beforeEach(() => {
  vi.resetAllMocks();
  h.userId = 'alex';
  h.accounts.mockResolvedValue([account('acc', 'Everyday'), account('old', 'Everyday old', true)]);
  h.items.mockResolvedValue({
    recurringItems: [expense('r', 'Netflix'), { ...expense('sal-item', 'Salary: Netflix'), type: 'income' }],
    plannedItems: [{ ...expense('o', 'Netflix'), isRecurringOverride: true }],
    salaryConfigs: [{ id: 's', name: 'Main job', netSalary: 3000, linkedRecurringItemId: 'sal-item' }],
    taxedIncomes: [],
  });
  h.goals.mockResolvedValue([{ ...entity('g', 'Net zero'), targetAmount: 10, currency: 'EUR' }]);
  h.budgets.mockResolvedValue([entity('b', 'Kesämökki')]);
  h.trips.mockResolvedValue([]);
  h.investments.mockResolvedValue([]);
  h.receivables.mockResolvedValue([]);
  h.debts.mockResolvedValue([entity('d', 'Car loan')]);
  h.groups.mockResolvedValue([entity('grp', 'Home')]);
  h.summary.mockResolvedValue({ monthsWithData: ['2026-11'] });
  h.splitMonth.mockResolvedValue([split('e', 'Netflix family')]);
  h.connections.mockResolvedValue(bank('link'));
  h.ledger.mockResolvedValue([tx('t-old', '2026-10-01'), tx('t-new', '2026-11-01')]);
});

it('finds items, shared expenses and bank rows, newest first, and links to each', async () => {
  const { data } = await searchEverything('netflix');
  expect(data!.map((r) => r.key)).toEqual(['item-acc:expense:r', 'split-grp:e', 'tx-link:t-new', 'tx-link:t-old']);
  expect(data![0].drawer).toEqual({ entityType: 'expense', entityId: 'r', accountId: 'acc' });
  expect(data![1].href).toBe('/split/grp?expense=e&month=2026-11');
  expect(data![2].href).toBe('/bank?account=link&tx=t-new');
});

it('finds the rest by name, whatever the case or Unicode normalization typed', async () => {
  expect(await keys('KESÄMÖKKI'.normalize('NFD'))).toEqual(['budget-b']);
  expect(await keys('loan car')).toEqual(['debt-d']);
  expect(await keys('everyday')).toEqual(['account-acc']);
  expect(await keys('main job')).toEqual(['item-acc:salary:s']);
});

it('ignores a single letter and needs a session before reading sources', async () => {
  expect(await keys('n')).toEqual([]);
  h.userId = null;
  expect((await searchEverything('netflix')).success).toBe(false);
  expect(h.accounts).not.toHaveBeenCalled();
  expect(h.connections).not.toHaveBeenCalled();
});

it('shares the result cap among all matching sources and keeps each source together', async () => {
  const names = (kind: string) => Array.from({ length: 5 }, (_, i) => entity(`${kind}-${i}`, `Netflix ${i}`));
  h.accounts.mockResolvedValue(names('account').map((row) => account(row.id, row.name)));
  h.goals.mockResolvedValue(names('goal'));
  h.budgets.mockResolvedValue(names('budget'));
  h.trips.mockResolvedValue(names('trip'));
  h.investments.mockResolvedValue(names('investment'));
  h.receivables.mockResolvedValue(names('receivable'));
  h.debts.mockResolvedValue(names('debt'));
  h.groups.mockResolvedValue(names('group'));
  h.splitMonth.mockImplementation(async (id) => [split(id, 'Netflix')]);
  h.ledger.mockResolvedValue(names('transaction').map((row) => tx(row.id, '2026-11-01')));

  const results = await keys('netflix');
  expect(results).toHaveLength(20);
  expect(results.slice(0, 4)).toEqual([
    'account-account-0', 'account-account-1', 'item-account-0:expense:r', 'item-account-1:expense:r',
  ]);
  expect(results.slice(-4)).toEqual(['group-group-0', 'group-group-1', 'split-group-0:group-0', 'tx-link:transaction-0']);
});

it('keeps scanning older history and orders the newest five by display date and key', async () => {
  h.connections.mockResolvedValue(bank('b', 'a', 'a'));
  h.ledger.mockImplementation(async (_userId, id) => id === 'b' ? [
    tx('late-booking', '2026-12-01', '2026-10-30'),
    tx('same-id', '2026-11-25', '2026-11-15'),
    tx('old-five', '2026-10-15'),
  ] : [
    tx('same-id', '2026-11-27', '2026-11-15'),
    tx('newest', '2026-11-23', '2026-11-22'),
    tx('second', '2026-11-20'),
    tx('old-six', '2026-10-03'),
    tx('decoy', '2026-12-05', undefined, 'Elsewhere'),
  ]);
  h.groups.mockResolvedValue([entity('g-b', 'Home'), entity('g-a', 'Home')]);
  h.summary.mockResolvedValue({ monthsWithData: ['2026-11', '2019-01'] });
  h.splitMonth.mockImplementation(async (_id, month) => month === '2019-01'
    ? [split('same-id', 'Netflix in Split', '2019-01-03')] : [split('decoy', 'Elsewhere')]);

  const results = await keys('netflix');
  expect(results.slice(1)).toEqual([
    'split-g-a:same-id', 'split-g-b:same-id',
    'tx-a:newest', 'tx-a:second', 'tx-a:same-id', 'tx-b:same-id', 'tx-b:late-booking',
  ]);
  expect(h.ledger).toHaveBeenCalledTimes(2);
});

it('scopes cashflow result keys to the account and item type', async () => {
  h.accounts.mockResolvedValue([account('acc', 'Everyday'), account('acc2', 'Savings')]);
  h.items.mockResolvedValue({
    recurringItems: [expense('same-id', 'Netflix')],
    plannedItems: [expense('same-id', 'Netflix')],
    salaryConfigs: [], taxedIncomes: [],
  });
  expect((await keys('netflix')).slice(0, 4)).toEqual([
    'item-acc:expense:same-id', 'item-acc:planned:same-id',
    'item-acc2:expense:same-id', 'item-acc2:planned:same-id',
  ]);
});

it('keeps sibling results when individual reads fail and never logs what was typed', async () => {
  const failure = new Error('netflix');
  failure.name = 'netflix';
  h.accounts.mockResolvedValue([account('acc', 'Netflix cash'), account('acc2', 'Savings')]);
  h.items.mockRejectedValueOnce(failure);
  h.goals.mockRejectedValue(failure);
  h.groups.mockResolvedValue([entity('g1', 'Netflix group'), entity('g2', 'Netflix household')]);
  h.summary.mockRejectedValueOnce(failure).mockResolvedValue({ monthsWithData: ['2026-10', '2026-11'] });
  h.splitMonth.mockRejectedValueOnce(failure);
  h.connections.mockResolvedValue(bank('broken', 'link'));
  h.ledger.mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await searchEverything('netflix');
    expect(result).toMatchObject({ success: true, partial: true });
    expect(result.data?.map((row) => row.key)).toEqual([
      'account-acc', 'item-acc2:expense:r', 'group-g1', 'group-g2', 'split-g2:e', 'tx-link:t-new', 'tx-link:t-old',
    ]);
    expect(log).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(log.mock.calls).toLowerCase()).not.toContain('netflix');
  } finally {
    log.mockRestore();
  }
});
