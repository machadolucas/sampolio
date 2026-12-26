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
}));
vi.mock('@/lib/account-projection', () => ({ computeAccountProjection: vi.fn() }));
vi.mock('@/lib/actions/bank', () => ({ getCardLiabilities: vi.fn() }));
vi.mock('@/lib/db/split-groups', () => ({ getSplitBalanceTimeline: vi.fn() }));

import {
  cachedGetAccounts,
  cachedGetWealthData,
  cachedGetLatestSnapshotsByEntity,
  cachedGetBalanceSnapshots,
  cachedGetMortgagesForUser,
  cachedGetMortgageProjectionData,
} from '@/lib/db/cached';
import { computeAccountProjection } from '@/lib/account-projection';
import { getCardLiabilities } from '@/lib/actions/bank';
import { getSplitBalanceTimeline } from '@/lib/db/split-groups';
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
  vi.mocked(getSplitBalanceTimeline).mockReturnValue({ currentCents: { EUR: -500 }, closingCents: {} });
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
    expect(inputs.splitNetByCurrency.EUR).toBe(-500);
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
    ['split balances', () => vi.mocked(getSplitBalanceTimeline).mockImplementation(() => { throw new Error('disk'); })],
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
  const firstCheckIn = addMonths(first, 1);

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
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends a single Plan Check history for the first active account of each currency', async () => {
    vi.mocked(cachedGetAccounts).mockResolvedValue([
      createMockAccount({ id: 'main' }), createMockAccount({ id: 'savings' }),
      createMockAccount({ id: 'dollar', currency: 'USD' }), createMockAccount({ id: 'extra', currency: 'USD' }),
    ]);
    const { wealth, historyByCurrency } = await gatherWealthWithHistory(userId);
    expect(wealth.cashProjections.main.retrospective).toHaveLength(1);
    expect(wealth.cashProjections.savings.retrospective).toHaveLength(0);
    expect(wealth.cashProjections.dollar.retrospective).toHaveLength(1);
    expect(wealth.cashProjections.extra.retrospective).toHaveLength(0);
    expect(Object.keys(historyByCurrency)).toEqual(['EUR', 'USD']);
  });

  it('uses the same as-of day and one Split read for both current and past positions, in cents', async () => {
    useFlatCashHistory();
    vi.mocked(getSplitBalanceTimeline).mockReturnValue({
      currentCents: { EUR: -3700, USD: 3700 },
      closingCents: { EUR: { [first]: -1000, '2026-07': -1800, '2026-08': -1300 }, USD: { '2026-08': 1300 } },
    });
    const { wealth, historyByCurrency } = await gatherWealthWithHistory(userId);
    expect(getSplitBalanceTimeline).toHaveBeenCalledExactlyOnceWith(userId, '2026-09-15', first);
    expect(wealth.splitNetByCurrency).toEqual({ EUR: -3700, USD: 3700 });
    const history = historyByCurrency.EUR!;
    expect(history[0]).toMatchObject({ yearMonth: first, netWorth: 990 });
    expect(history.slice(-2).map(({ yearMonth, netWorth }) => [yearMonth, netWorth])).toEqual([
      ['2026-07', 982], ['2026-08', 987],
    ]);
    expect(historyByCurrency.USD).toEqual([]);
  });

  it('keeps the currencies of cash, investments, loans and Split separate in recorded history', async () => {
    useFlatCashHistory();
    vi.mocked(cachedGetAccounts).mockResolvedValue([createMockAccount({ id: 'main' }), createMockAccount({
      id: 'second', currency: 'USD', startingBalance: 200, startingDate: firstCheckIn,
    })]);
    vi.mocked(cachedGetWealthData).mockResolvedValue({
      investments: [{ ...createMockInvestment({ id: 'i', currency: 'USD', valuationDate: '2024-01', startingValuation: 700 }), contributions: [] }],
      debts: [{ ...createMockDebt({ id: 'd', currency: 'EUR', startDate: '2024-01', originalPrincipal: 120 }), referenceRates: [], extraPayments: [] }],
      receivables: [],
    });
    vi.mocked(getSplitBalanceTimeline).mockReturnValue({
      currentCents: { EUR: 0, USD: -500 },
      closingCents: { EUR: { '2026-08': 1500 }, USD: { '2026-08': -500 } },
    });
    const { historyByCurrency } = await gatherWealthWithHistory(userId);
    expect(historyByCurrency.EUR?.at(-1)).toMatchObject({ netWorth: 895, debtsTotal: 120, investmentsTotal: 0 });
    expect(historyByCurrency.USD?.at(-1)).toMatchObject({ netWorth: 895, cashAccountsTotal: 200, debtsTotal: 0, investmentsTotal: 700 });
  });

  it.each(['split', 'snapshots'])('keeps current totals when the optional %s history fails', async (part) => {
    useFlatCashHistory();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (part === 'split') vi.mocked(getSplitBalanceTimeline).mockImplementationOnce(() => { throw new Error('damaged history'); });
    else vi.mocked(cachedGetBalanceSnapshots).mockRejectedValueOnce(new Error('snapshots'));
    const { wealth, historyByCurrency } = await gatherWealthWithHistory(userId);
    expect(historyByCurrency).toEqual({});
    expect(wealth.accounts.map((account) => account.id)).toEqual(['main']);
    expect(wealth.splitNetByCurrency).toEqual({ EUR: -500 });
    expect(log).toHaveBeenCalledOnce();
  });
});
