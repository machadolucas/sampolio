import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The gatherer's collaborators are all mocked: the cached readers need the
// Next runtime, and the reused read actions need a session.
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccounts: vi.fn(),
  cachedGetWealthData: vi.fn(),
  cachedGetLatestSnapshotsByEntity: vi.fn(),
  cachedGetBalanceSnapshots: vi.fn(),
  cachedGetMortgagesForUser: vi.fn(),
  cachedGetMortgageProjectionData: vi.fn(),
  cachedGetSplitGroupsForUser: vi.fn(),
  cachedGetSplitGroupSummary: vi.fn(),
  cachedGetSplitExpensesForMonth: vi.fn(),
}));
vi.mock('@/lib/account-projection', () => ({ computeAccountProjection: vi.fn() }));
vi.mock('@/lib/actions/bank', () => ({ getCardLiabilities: vi.fn() }));
vi.mock('@/lib/actions/split-groups', () => ({ getMySplitNetBalance: vi.fn() }));

import {
  cachedGetAccounts,
  cachedGetWealthData,
  cachedGetLatestSnapshotsByEntity,
  cachedGetBalanceSnapshots,
  cachedGetMortgagesForUser,
  cachedGetMortgageProjectionData,
  cachedGetSplitGroupsForUser,
  cachedGetSplitGroupSummary,
  cachedGetSplitExpensesForMonth,
} from '@/lib/db/cached';
import { computeAccountProjection } from '@/lib/account-projection';
import { getCardLiabilities } from '@/lib/actions/bank';
import { getMySplitNetBalance } from '@/lib/actions/split-groups';
import { addMonths } from '@/lib/projection';
import { WEALTH_HISTORY_MONTHS } from '@/lib/wealth-history';
import { gatherWealthInputs, gatherWealthWithHistory, WealthInputError } from './wealth-inputs';
import {
  createMockAccount,
  createMockDebt,
  createMockExtraPayment,
  createMockInvestment,
  createMockContribution,
  createMockReferenceRate,
  createMockSharedMortgage,
  createMockSnapshot,
} from '@/test/mocks';
import type { SplitExpense, SplitGroup, SplitGroupSummary } from '@/types';

const userId = 'alex';

function projectionFor(id: string, withRetrospective: boolean) {
  return {
    monthly: [{ yearMonth: '2026-09', accountId: id }],
    retrospective: withRetrospective ? [{ yearMonth: '2026-08' }] : [],
    categories: [],
    salaryConfigs: [],
    taxedIncomes: [],
    account: createMockAccount({ id }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(cachedGetAccounts).mockResolvedValue([
    createMockAccount({ id: 'main' }),
    createMockAccount({ id: 'old', isArchived: true }),
    createMockAccount({ id: 'savings' }),
  ]);
  vi.mocked(cachedGetWealthData).mockResolvedValue({
    investments: [
      { ...createMockInvestment({ id: 'inv' }), contributions: [createMockContribution({ id: 'c1' })] },
      { ...createMockInvestment({ id: 'inv-archived', isArchived: true }), contributions: [] },
    ],
    debts: [{ ...createMockDebt({ id: 'debt' }), referenceRates: [createMockReferenceRate({ id: 'r1' })], extraPayments: [createMockExtraPayment({ id: 'e1' })] }],
    receivables: [],
  });
  vi.mocked(cachedGetLatestSnapshotsByEntity).mockResolvedValue({});
  vi.mocked(cachedGetMortgagesForUser).mockResolvedValue([]);
  vi.mocked(computeAccountProjection).mockImplementation(async (_u, id, opts) =>
    projectionFor(id, !!opts?.withRetrospective) as never
  );
  vi.mocked(getCardLiabilities).mockResolvedValue({
    success: true, data: [{ linkId: 'card', name: 'Card', currency: 'EUR', outstanding: 120, isEstimated: false, billShares: [] }],
  });
  vi.mocked(getMySplitNetBalance).mockResolvedValue({ success: true, data: { netCents: -500 } });
});

describe('gatherWealthInputs', () => {
  it('returns active entities with child rows keyed by parent id (embedded arrays stripped)', async () => {
    const inputs = await gatherWealthInputs(userId);
    expect(inputs.accounts.map((a) => a.id)).toEqual(['main', 'savings']);
    expect(inputs.investments.map((i) => i.id)).toEqual(['inv']);
    expect(inputs.investments[0]).not.toHaveProperty('contributions');
    expect(inputs.debts[0]).not.toHaveProperty('referenceRates');
    expect(inputs.debts[0]).not.toHaveProperty('extraPayments');
    expect(inputs.contributions.inv.map((c) => c.id)).toEqual(['c1']);
    expect(inputs.referenceRates.debt.map((r) => r.id)).toEqual(['r1']);
    expect(inputs.extraPayments.debt.map((e) => e.id)).toEqual(['e1']);
    expect(inputs.cardLiabilities).toHaveLength(1);
    expect(inputs.splitNetCents).toBe(-500);
    expect(Object.keys(inputs.cashProjections).sort()).toEqual(['main', 'savings']);
  });

  it('reconstructs past months for every active account when asked', async () => {
    const inputs = await gatherWealthInputs(userId, { withRetrospectives: true, extraProjectionAccountIds: ['old'] });
    expect(inputs.cashProjections.main.retrospective).toHaveLength(1);
    expect(inputs.cashProjections.savings.retrospective).toHaveLength(1);
    expect(inputs.cashProjections.old.retrospective).toHaveLength(0); // archived
    const plain = await gatherWealthInputs(userId);
    expect(plain.cashProjections.main.retrospective).toHaveLength(0);
  });

  it('projects extra (archived) accounts without adding them to the totals, and skips unknown ids', async () => {
    const inputs = await gatherWealthInputs(userId, { extraProjectionAccountIds: ['old', 'deleted-account'] });
    expect(inputs.accounts.map((a) => a.id)).not.toContain('old');
    expect(Object.keys(inputs.cashProjections).sort()).toEqual(['main', 'old', 'savings']);
    expect(computeAccountProjection).toHaveBeenCalledTimes(3);
  });

  it('skips a mortgage that vanished or no longer lists the user', async () => {
    const mine = createMockSharedMortgage({ id: 'mine', name: 'Home' });
    const stale = createMockSharedMortgage({ id: 'stale', name: 'Old flat' });
    vi.mocked(cachedGetMortgagesForUser).mockResolvedValue([mine, stale, createMockSharedMortgage({ id: 'gone' })]);
    vi.mocked(cachedGetMortgageProjectionData).mockImplementation(async (id) => {
      if (id === 'gone') return null;
      const mortgage = id === 'stale' ? { ...stale, members: stale.members.filter((m) => m.userId !== userId) } : mine;
      return { mortgage, rates: [], costs: [], extraPayments: [], snapshots: [], actuals: [] };
    });
    const inputs = await gatherWealthInputs(userId);
    expect(inputs.mortgages.map((m) => m.name)).toEqual(['Home']);
  });

  it.each([
    ['credit cards', () => vi.mocked(getCardLiabilities).mockResolvedValue({ success: false, error: 'boom' })],
    ['split balances', () => vi.mocked(getMySplitNetBalance).mockRejectedValue(new Error('disk'))],
    ['investments, receivables and debts', () => vi.mocked(cachedGetWealthData).mockRejectedValue(new Error('decrypt'))],
    ['latest balances', () => vi.mocked(cachedGetLatestSnapshotsByEntity).mockRejectedValue(new Error('decrypt'))],
    ['cash projections', () => vi.mocked(computeAccountProjection).mockResolvedValue(null)],
  ])('fails as a whole, naming the part, when %s cannot be read (never substitutes [] / 0)', async (part, arrange) => {
    arrange();
    const promise = gatherWealthInputs(userId);
    await expect(promise).rejects.toBeInstanceOf(WealthInputError);
    await expect(promise).rejects.toMatchObject({ part });
  });
});

describe('gatherWealthWithHistory', () => {
  const current = '2026-09';
  const first = addMonths(current, -WEALTH_HISTORY_MONTHS);
  const old = addMonths(first, -1);
  const firstCheckIn = addMonths(first, 1);
  const updatedAt = '2026-09-15T12:00:00Z';

  function group(id: string, isArchived = false, owner = userId): SplitGroup {
    const sam = { userId: 'sam', email: 'sam@example.com', name: 'Sam' };
    return {
      id, name: id, currency: 'EUR', isArchived, recurrenceRules: [],
      members: owner === userId
        ? [{ userId, email: 'alex@example.com', name: 'Alex', role: 'owner' }, { ...sam, role: 'member' }]
        : [{ ...sam, role: 'owner' }],
      createdBy: owner, updatedBy: owner, createdAt: updatedAt, updatedAt,
    };
  }

  function summary(groupId: string, netCents: number, monthsWithData: string[]): SplitGroupSummary {
    return {
      groupId, netByUserId: { alex: netCents, sam: -netCents },
      expenseCount: monthsWithData.length, paymentCount: 0, monthsWithData, updatedAt,
    };
  }

  function row(groupId: string, month: string, netCents: number): SplitExpense {
    const date = `${month}-01`;
    return {
      kind: 'expense', id: `${groupId}-${date}`, groupId, date, currency: 'EUR',
      title: 'Shared expense', category: 'Other', amountCents: Math.abs(netCents),
      netByUserId: { alex: netCents, sam: -netCents },
      source: 'manual', createdByUserId: userId, createdAt: updatedAt, updatedAt,
    };
  }

  function useFlatCashHistory() {
    vi.mocked(cachedGetAccounts).mockResolvedValue([createMockAccount({ id: 'main' })]);
    vi.mocked(cachedGetWealthData).mockResolvedValue({ investments: [], debts: [], receivables: [] });
    vi.mocked(cachedGetBalanceSnapshots).mockResolvedValue([
      createMockSnapshot({ entityType: 'cash-account', entityId: 'main', yearMonth: firstCheckIn, source: 'manual', actualBalance: 1000 }),
    ]);
    vi.mocked(computeAccountProjection).mockResolvedValue(projectionFor('main', false) as never);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 8, 15, 12));
    vi.mocked(cachedGetBalanceSnapshots).mockResolvedValue([]);
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([]);
    vi.mocked(cachedGetSplitGroupSummary).mockResolvedValue(summary('active', 0, []));
    vi.mocked(cachedGetSplitExpensesForMonth).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends only the primary account’s past months to the client', async () => {
    const { wealth, history } = await gatherWealthWithHistory(userId);
    expect(wealth.cashProjections.main.retrospective).toHaveLength(1);
    expect(wealth.cashProjections.savings.retrospective).toHaveLength(0);
    expect(Array.isArray(history)).toBe(true);
  });

  it('rewinds active and archived balances for the viewer through each past month end', async () => {
    useFlatCashHistory();
    const july = '2026-07';
    const august = '2026-08';
    const future = '2027-01';
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([
      group('active'), group('archived', true), group('stale', false, 'sam'),
    ]);
    vi.mocked(cachedGetSplitGroupSummary).mockImplementation(async (id) =>
      id === 'active'
        ? summary(id, -5900, [first, august, current, future])
        : summary(id, 2200, [old, july])
    );
    const rows = new Map([
      [july, row('archived', july, -800)],
      [august, row('active', august, 500)],
      [current, row('active', current, -1000)],
      [future, row('active', future, -1400)],
    ]);
    vi.mocked(cachedGetSplitExpensesForMonth).mockImplementation(async (_id, month) => {
      const entry = rows.get(month);
      return entry ? [entry] : [];
    });

    const { history } = await gatherWealthWithHistory(userId);

    expect(cachedGetSplitGroupsForUser).toHaveBeenCalledExactlyOnceWith(userId);
    expect(vi.mocked(cachedGetSplitGroupSummary).mock.calls).toEqual([['active'], ['archived']]);
    expect(vi.mocked(cachedGetSplitExpensesForMonth).mock.calls).toEqual([
      ['active', august], ['active', current], ['active', future], ['archived', july],
    ]);
    expect(history[0]).toMatchObject({ yearMonth: first, netWorth: 990 });
    expect(history.slice(-2).map(({ yearMonth, netWorth }) => [yearMonth, netWorth])).toEqual([
      [july, 982], [august, 987],
    ]);
  });

  it('carries an archived balance without reading chunks before the window', async () => {
    useFlatCashHistory();
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([group('archived', true)]);
    vi.mocked(cachedGetSplitGroupSummary).mockResolvedValue(summary('archived', 6000, [old]));

    const { history } = await gatherWealthWithHistory(userId);

    expect(cachedGetSplitExpensesForMonth).not.toHaveBeenCalled();
    expect(history).toHaveLength(WEALTH_HISTORY_MONTHS);
    expect(history.every((month) => month.netWorth === 1060)).toBe(true);
  });

  it.each([
    ['groups', () => vi.mocked(cachedGetSplitGroupsForUser).mockRejectedValue(new Error('groups'))],
    ['summary', () => vi.mocked(cachedGetSplitGroupSummary).mockRejectedValue(new Error('summary'))],
    ['month chunks', () => vi.mocked(cachedGetSplitExpensesForMonth).mockRejectedValue(new Error('chunk'))],
  ])('keeps current totals when Split history %s cannot be read', async (_part, failRead) => {
    useFlatCashHistory();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([group('active')]);
    vi.mocked(cachedGetSplitGroupSummary).mockResolvedValue(summary('active', -500, [current]));
    failRead();

    const { wealth, history } = await gatherWealthWithHistory(userId);

    expect(history).toEqual([]);
    expect(wealth.accounts.map((account) => account.id)).toEqual(['main']);
    expect(wealth.splitNetCents).toBe(-500);
    expect(log).toHaveBeenCalledOnce();
  });
});
