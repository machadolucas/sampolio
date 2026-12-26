import { describe, it, expect, vi, beforeEach } from 'vitest';
import { addMonths, format } from 'date-fns';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccounts: vi.fn(),
  cachedGetSplitGroupsForUser: vi.fn(),
  cachedGetGoals: vi.fn(),
  cachedGetLatestCompletedSession: vi.fn(),
  cachedGetMortgagesForUser: vi.fn(async () => []),
  cachedGetMortgageProjectionData: vi.fn(async () => null),
  cachedGetBankConnections: vi.fn(async () => []),
  cachedGetUserPreferences: vi.fn(),
}));
vi.mock('@/lib/account-projection', () => ({ computeAccountProjection: vi.fn() }));
vi.mock('@/lib/wealth-inputs', async () => {
  const actual = await vi.importActual<typeof import('@/lib/wealth-inputs')>('@/lib/wealth-inputs');
  return { WealthInputError: actual.WealthInputError, gatherWealthInputs: vi.fn(), gatherWealthWithHistory: vi.fn() };
});
vi.mock('@/lib/actions/budgets', () => ({ getBudgets: vi.fn() }));
vi.mock('@/lib/actions/bank', () => ({
  getBankConnectionsNeedingAttention: vi.fn(),
  getHomeBankGlance: vi.fn(),
}));
vi.mock('@/lib/actions/split-groups', () => ({
  getSplitActivity: vi.fn(),
  getSplitGroupView: vi.fn(),
}));

import { auth } from '@/lib/auth';
import { cachedGetAccounts, cachedGetSplitGroupsForUser, cachedGetGoals, cachedGetLatestCompletedSession, cachedGetUserPreferences } from '@/lib/db/cached';
import { computeAccountProjection } from '@/lib/account-projection';
import { gatherWealthInputs, gatherWealthWithHistory, WealthInputError } from '@/lib/wealth-inputs';
import { getBudgets } from '@/lib/actions/budgets';
import { getBankConnectionsNeedingAttention, getHomeBankGlance } from '@/lib/actions/bank';
import { getSplitActivity, getSplitGroupView } from '@/lib/actions/split-groups';
import { getGoalsPageData, getHomeData, getOverviewData } from './dashboard-data';
import { createMockAccount } from '@/test/mocks';
import type { WealthInputs } from '@/lib/wealth-assembly';

const wealth = { accounts: [], cashProjections: {} } as unknown as WealthInputs;

beforeEach(() => {
  vi.clearAllMocks();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(auth).mockResolvedValue({ user: { id: 'alex', email: 'alex@example.com', name: 'Alex', role: 'user' } } as any);
  vi.mocked(gatherWealthInputs).mockResolvedValue(wealth);
  vi.mocked(gatherWealthWithHistory).mockResolvedValue({ wealth, historyByCurrency: {} });
  vi.mocked(cachedGetGoals).mockResolvedValue([]);
  vi.mocked(cachedGetLatestCompletedSession).mockResolvedValue(null);
  vi.mocked(cachedGetUserPreferences).mockResolvedValue({ checkInRemindersEnabled: false } as never);
  vi.mocked(getBudgets).mockResolvedValue({ success: true, data: [] });
  vi.mocked(getBankConnectionsNeedingAttention).mockResolvedValue({ success: true, data: [] });
  vi.mocked(getHomeBankGlance).mockResolvedValue({ success: true, data: [] });
  vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([]);
  vi.mocked(getSplitActivity).mockResolvedValue({ success: true, data: [] });
});

describe('getOverviewData', () => {
  it('requires a session and rejects arguments', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null);
    expect(await getOverviewData()).toEqual({ success: false, error: 'Unauthorized' });
    expect(await getOverviewData('smuggled')).toEqual({ success: false, error: 'Invalid request' });
    expect(gatherWealthWithHistory).not.toHaveBeenCalled();
  });

  it('gathers the wealth inputs, the history and the user in one read, plus reminder inputs', async () => {
    vi.mocked(cachedGetLatestCompletedSession).mockResolvedValue({ yearMonth: '2026-08' } as never);
    const res = await getOverviewData();
    expect(res.success).toBe(true);
    expect(gatherWealthWithHistory).toHaveBeenCalledExactlyOnceWith('alex');
    expect(res.data).toMatchObject({ userId: 'alex', historyByCurrency: {}, wealth, lastReconciledMonth: '2026-08', checkInRemindersEnabled: false, budgets: [], bankAttention: [] });
  });

  it('fails as a whole, naming the part, when a required wealth read fails', async () => {
    vi.mocked(gatherWealthWithHistory).mockRejectedValue(new WealthInputError('investments, receivables and debts'));
    const res = await getOverviewData();
    expect(res.success).toBe(false);
    expect(res.error).toContain('investments, receivables and debts');
    expect(res.data).toBeUndefined();
  });

  it('falls back quietly when only a reminder input fails', async () => {
    vi.mocked(getBudgets).mockRejectedValue(new Error('disk'));
    vi.mocked(cachedGetUserPreferences).mockRejectedValue(new Error('disk'));
    vi.mocked(getBankConnectionsNeedingAttention).mockResolvedValue({ success: false, error: 'x' });
    const res = await getOverviewData();
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ budgets: [], checkInRemindersEnabled: true, bankAttention: [] });
  });
});

describe('getGoalsPageData', () => {
  it('skips the wealth gather when every active goal is manual', async () => {
    vi.mocked(cachedGetGoals).mockResolvedValue([{ id: 'g', trackingMethod: 'manual', isArchived: false }] as never);
    vi.mocked(cachedGetAccounts).mockResolvedValue([]);
    const res = await getGoalsPageData();
    expect(res.data?.wealth).toBeNull();
    expect(gatherWealthInputs).not.toHaveBeenCalled();
  });

  it('gathers once, adding goal-linked accounts to the projected set', async () => {
    vi.mocked(cachedGetGoals).mockResolvedValue([
      { id: 'g1', trackingMethod: 'account-balance', linkedAccountId: 'old', isArchived: false },
      { id: 'g2', trackingMethod: 'account-balance', linkedAccountId: 'old', isArchived: false },
      { id: 'g3', trackingMethod: 'account-balance', linkedAccountId: 'ignored', isArchived: true },
    ] as never);
    vi.mocked(cachedGetAccounts).mockResolvedValue([]);
    const res = await getGoalsPageData();
    expect(res.data?.wealth).toBe(wealth);
    expect(gatherWealthInputs).toHaveBeenCalledTimes(1);
    expect(gatherWealthInputs).toHaveBeenCalledWith('alex', { extraProjectionAccountIds: ['old'] });
  });
});

describe('getHomeData', () => {
  it('projects each active account only to the end of next month, without a retrospective', async () => {
    const ym = format(new Date(), 'yyyy-MM');
    vi.mocked(cachedGetAccounts).mockResolvedValue([
      createMockAccount({ id: 'archived', isArchived: true }),
      createMockAccount({ id: 'main', startingDate: '2020-01' }),
    ]);
    vi.mocked(computeAccountProjection).mockResolvedValue({
      monthly: [{ yearMonth: ym, startingBalance: 10, totalIncome: 5, totalExpenses: 3, endingBalance: 12, netChange: 2, incomeBreakdown: [], expenseBreakdown: [] }],
    } as never);
    const res = await getHomeData();
    expect(computeAccountProjection).toHaveBeenCalledExactlyOnceWith('alex', 'main', { filters: { endDate: format(addMonths(new Date(), 1), 'yyyy-MM') } });
    const opts = vi.mocked(computeAccountProjection).mock.calls[0][2];
    expect(opts).not.toHaveProperty('withRetrospective');
    expect(opts?.filters).not.toHaveProperty('startDate');
    // No live bank balance: the glance stays a forecast, with no "safe to spend".
    expect(res.data?.glance).toMatchObject({ yearMonth: ym, endingBalance: 12, netChange: 2, currency: 'EUR', safeToSpend: null });
  });

  it('answers what is safe to spend and what is coming up from the bank-actualized month', async () => {
    const ym = format(new Date(), 'yyyy-MM');
    vi.mocked(cachedGetGoals).mockResolvedValue([
      { trackingMethod: 'account-balance', currency: 'EUR', linkedAccountId: 'main', targetAmount: 100, goalType: 'reserve' },
      { trackingMethod: 'account-balance', currency: 'USD', linkedAccountId: 'main', targetAmount: 5000, goalType: 'reserve' },
      { trackingMethod: 'account-balance', currency: 'EUR', linkedAccountId: 'other', targetAmount: 999, goalType: 'reserve' },
      { trackingMethod: 'account-balance', currency: 'EUR', linkedAccountId: 'main', targetAmount: 999, goalType: 'spend' },
    ] as never);
    vi.mocked(cachedGetAccounts).mockResolvedValue([createMockAccount({ id: 'main', name: 'Everyday', startingDate: '2020-01' })]);
    vi.mocked(computeAccountProjection).mockResolvedValue({
      monthly: [{
        yearMonth: ym, startingBalance: 1000, totalIncome: 0, totalExpenses: 300, endingBalance: 700, netChange: -300, isActualized: true,
        incomeBreakdown: [], expenseBreakdown: [{ itemId: 'rent', name: 'Rent', amount: 300, source: 'recurring' }],
      }],
    } as never);
    const res = await getHomeData();
    expect(res.data?.glance?.safeToSpend).toMatchObject({ available: 1000, stillToPay: 300, amount: 700, forGoals: 100 });
    expect(res.data?.upcoming).toMatchObject([{ itemId: 'rent', accountId: 'main', accountName: 'Everyday', currency: 'EUR', date: null }]);
  });

  it('carries the reminders Simple mode would otherwise never see', async () => {
    vi.mocked(cachedGetAccounts).mockResolvedValue([]);
    vi.mocked(cachedGetUserPreferences).mockResolvedValue({} as never);
    vi.mocked(cachedGetLatestCompletedSession).mockResolvedValue({ yearMonth: '2026-08' } as never);
    expect((await getHomeData()).data?.reminders).toEqual({
      checkInRemindersEnabled: true, lastReconciledMonth: '2026-08', euriborDue: null, budgetBanner: null,
    });
  });

  it('builds split lines from the group views and keeps other parts when one fails', async () => {
    vi.mocked(cachedGetAccounts).mockRejectedValue(new Error('disk'));
    const group = { id: 'grp', currency: 'EUR', members: [] };
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue([group] as never);
    vi.mocked(getSplitGroupView).mockResolvedValue({ success: true, data: { group, balances: [{ userId: 'alex', name: 'Alex', netCents: 700 }] } as never });
    const res = await getHomeData();
    expect(res.success).toBe(true);
    expect(res.data?.glance).toBeNull();
    expect(res.data?.splitGroups).toEqual([{ group: { id: 'grp', currency: 'EUR', members: [] }, balances: [{ userId: 'alex', name: 'Alex', netCents: 700 }] }]);
  });

  it('keeps outstanding archived balances and flags failed group reads instead of showing zero', async () => {
    vi.mocked(cachedGetAccounts).mockResolvedValue([]);
    const groups = ['closed', 'open'].map((id) => ({ id, currency: 'EUR', members: [], isArchived: true }));
    vi.mocked(cachedGetSplitGroupsForUser).mockResolvedValue(groups as never);
    vi.mocked(getSplitGroupView).mockImplementation(async (id) => ({
      success: true, data: { group: groups.find((g) => g.id === id), balances: [{ userId: 'alex', netCents: id === 'open' ? 100 : 0 }] } as never,
    }));
    expect((await getHomeData()).data?.splitGroups.map(({ group }) => group.id)).toEqual(['open']);
    vi.mocked(getSplitGroupView).mockResolvedValueOnce({ success: false });
    expect((await getHomeData()).data).toMatchObject({ splitGroups: [], splitGroupsFailed: true });
  });
});
