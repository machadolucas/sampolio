import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planGoals } from './goal-plan';
import { computeGoalShifts } from './goal-impact';
import { computeGoalPlan } from './goal-utils';
import { createMockAccount } from '@/test/mocks';
import type { WealthInputs } from './wealth-assembly';
import type { Currency, Goal, MonthlyProjection } from '@/types';

const start = '2026-03';
const cash = (id: string, currency: Currency, startingBalance: number) =>
  createMockAccount({ id, currency, startingBalance, startingDate: start });
const rows = (n: number): MonthlyProjection[] => [0, 100, 200].map((delta, i) => ({
  year: 2026, month: i + 3, yearMonth: '2026-0' + (i + 3), startingBalance: n + Math.max(0, delta - 100), endingBalance: n + delta,
  totalExpenses: 0, totalIncome: 0, expenseBreakdown: [], incomeBreakdown: [], netChange: 0,
}));
const wealth: WealthInputs = {
  accounts: [cash('eur', 'EUR', 1000), cash('usd', 'USD', 240)],
  cashProjections: {
    eur: { monthly: rows(1000), retrospective: [] },
    usd: { monthly: rows(240), retrospective: [] },
    old: { monthly: rows(600), retrospective: [] },
  },
  investments: [], receivables: [], debts: [], contributions: {}, repayments: {}, referenceRates: {}, extraPayments: {},
  latestSnapshots: {}, mortgages: [], cardLiabilities: [], splitNetByCurrency: { EUR: 1300, USD: -1300, GBP: 5200 },
};
function goal(id: string, currency: Currency, priority: number, linkedAccountId?: string): Goal {
  return {
    id, name: id, currency, priority, userId: 'alex', targetAmount: 1020,
    trackingMethod: linkedAccountId ? 'account-balance' : 'net-worth', linkedAccountId,
    isArchived: false, createdAt: '', updatedAt: '',
  };
}

describe('currency-specific goal claims', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 1, 12));
  });
  afterEach(() => vi.useRealTimers());
  it('uses the goal currency, including balances without a corresponding cash account', () => {
    const goals = [goal('dollars', 'USD', 2), goal('pounds', 'GBP', 3), goal('euros', 'EUR', 1)];
    const { entries } = planGoals(goals, wealth, 'alex', start);
    expect(entries.map((e) => [e.goal.id, e.progress.currentAmount, e.competingGoalIds])).toEqual([
      ['euros', 1013, []], ['dollars', 227, []], ['pounds', 52, []],
    ]);
    expect(entries[0].progress.percentComplete).toBeCloseTo(99.31);
    expect(() => computeGoalPlan(goals, new Map(), [])).toThrow(/one currency/);
  });
  it('reserves only once, against a contributing account of that currency, in priority order', () => {
    const goals = [
      { ...goal('reserve', 'USD', 2, 'usd'), targetAmount: 100 },
      { ...goal('old reserve', 'EUR', 1, 'old'), targetAmount: 400 },
      goal('current', 'EUR', 3), goal('next', 'USD', 4),
    ];
    const accounts = [...wealth.accounts, { ...cash('old', 'EUR', 600), isArchived: true }];
    const { entries } = planGoals(goals, wealth, 'alex', start, accounts);
    expect(entries.map((e) => e.progress.currentAmount)).toEqual([600, 240, 1013, 127]);
    expect(entries[3].competingGoalIds).toEqual(['reserve']);
    expect(entries[2].competingGoalIds).toEqual([]);
  });
  it('keeps missing and mismatched goals editable without consuming money or adding back a transfer', () => {
    const goals = [
      { ...goal('mismatch', 'USD', 1, 'eur'), goalType: 'spend' as const, injectIntoCashflow: true, targetDate: start },
      goal('missing', 'USD', 2, 'gone'), goal('dollars', 'USD', 3),
    ];
    const { entries } = planGoals(goals, wealth, 'alex', start);
    expect(entries[0]).toMatchObject({ warning: expect.stringMatching(/USD.*EUR/), injects: false, progress: { projectedDate: null } });
    expect(entries[1].warning).toContain('unavailable');
    expect(entries[2]).toMatchObject({ progress: { currentAmount: 227 }, competingGoalIds: [] });
  });
  it('an account scenario cannot move another currency’s target', () => {
    const goals = [goal('euros', 'EUR', 1), { ...goal('dollars', 'USD', 2), targetAmount: 300 }];
    const changes = computeGoalShifts(goals, wealth, 'alex', 'eur', rows(1200), start);
    expect(changes).toMatchObject([{ goalId: 'euros', before: '2026-04', after: start }]);
  });
});
