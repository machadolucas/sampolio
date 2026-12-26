import { describe, expect, it } from 'vitest';
import { computeGoalShifts } from './goal-impact';
import { addMonths } from './projection';
import type { WealthInputs } from './wealth-assembly';
import type { Goal, MonthlyProjection } from '@/types';

const START = '2027-01';
const saving = (from: number, perMonth: number): MonthlyProjection[] =>
  Array.from({ length: 24 }, (_, i) => ({
    yearMonth: addMonths(START, i), startingBalance: from + i * perMonth, endingBalance: from + (i + 1) * perMonth,
    totalIncome: perMonth, totalExpenses: 0, netChange: perMonth, incomeBreakdown: [], expenseBreakdown: [],
  }) as unknown as MonthlyProjection);
const wealth = {
  accounts: [{ id: 'acc', isArchived: false, currency: 'EUR', startingBalance: 1000, startingDate: START }],
  investments: [], receivables: [], debts: [], contributions: {}, repayments: {}, referenceRates: {}, extraPayments: {},
  latestSnapshots: {}, cashProjections: { acc: { monthly: saving(1000, 100), retrospective: [] } }, mortgages: [], cardLiabilities: [], splitNetByCurrency: {},
} as unknown as WealthInputs;
const goal = (over: Partial<Goal>): Goal => ({
  id: 'g', userId: 'alex', name: 'Holiday', targetAmount: 2000, currency: 'EUR', trackingMethod: 'account-balance', linkedAccountId: 'acc',
  isArchived: false, createdAt: '', updatedAt: '', ...over,
}) as Goal;
const shifts = (goals: Goal[], modified: MonthlyProjection[]) => computeGoalShifts(goals, wealth, 'alex', 'acc', modified, START);

describe('computeGoalShifts', () => {
  it('shows a goal reached sooner, or no longer reached', () => {
    expect(shifts([goal({})], saving(1000, 200))).toMatchObject([{ before: '2027-10', after: '2027-05' }]);
    expect(shifts([goal({})], saving(1000, 0))).toMatchObject([{ before: '2027-10', after: null }]);
  });

  it('moves net-worth goals too', () => {
    const [shift] = shifts([goal({ trackingMethod: 'net-worth', linkedAccountId: undefined })], saving(1000, 200));
    expect(shift.after! < shift.before!).toBe(true);
  });

  it('leaves out goals that do not move', () => {
    expect(shifts([goal({ trackingMethod: 'manual' }), goal({ id: 'done', targetAmount: 500 }), goal({ id: 'old', isArchived: true })], saving(1000, 200))).toEqual([]);
  });
});
