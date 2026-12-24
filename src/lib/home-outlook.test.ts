import { describe, expect, it } from 'vitest';
import { computeSafeToSpend, computeUpcoming, usualDay } from './home-outlook';
import { calculateProjection, dateInMonth } from './projection';
import { createMockAccount, createMockRecurringItem } from '@/test/mocks';
import type { MonthlyProjection, ProjectionLineItem } from '@/types';

const line = (name: string, amount: number, over: Partial<ProjectionLineItem> = {}): ProjectionLineItem => ({
  itemId: name, name, amount, source: 'recurring', ...over,
});
const month = (yearMonth: string, expenses: ProjectionLineItem[], income: ProjectionLineItem[] = [], over: Partial<MonthlyProjection> = {}) => ({
  yearMonth, startingBalance: 1000, isActualized: true, expenseBreakdown: expenses, incomeBreakdown: income, ...over,
}) as MonthlyProjection;
const booked = (counterpartyName: string, amount: number, bookingDate: string) => ({ counterpartyName, amount, bookingDate, status: 'booked' as const });

describe('computeSafeToSpend', () => {
  it('takes what is still to pay, and pending card holds, from the real balance', () => {
    const row = month('2026-12', [line('Rent', 500, { isPaid: true, remainingAmount: 0 }), line('Food', 300, { remainingAmount: 120 }), line('Phone', 20)]);
    expect(computeSafeToSpend(row, 60, [], '2026-12-22')).toEqual({
      available: 1000, pending: 60, stillToPay: 140, amount: 800, daysLeft: 10, perDay: 80, forGoals: 0,
    });
  });

  it('ignores income that has not arrived', () => {
    const row = month('2026-12', [], [line('Salary', 3000)]);
    expect(computeSafeToSpend(row, 0, [], '2026-12-31')).toMatchObject({ amount: 1000, daysLeft: 1, perDay: 1000 });
  });

  it('goes negative honestly, without a daily allowance', () => {
    expect(computeSafeToSpend(month('2026-12', [line('Tax', 1500)]), 0, [], '2026-12-22')).toMatchObject({ amount: -500, perDay: 0 });
  });

  it('reports goal money separately, capped at what is there', () => {
    expect(computeSafeToSpend(month('2026-12', []), 0, [300, 200], '2026-12-22')).toMatchObject({ amount: 1000, forGoals: 500 });
    expect(computeSafeToSpend(month('2026-12', []), 0, [5000], '2026-12-22')?.forGoals).toBe(1000);
  });

  it('stays silent without a live balance or for another month', () => {
    expect(computeSafeToSpend(month('2026-12', [], [], { isActualized: undefined }), 0, [], '2026-12-22')).toBeNull();
    expect(computeSafeToSpend(month('2026-11', []), 0, [], '2026-12-22')).toBeNull();
  });
});

describe('usualDay', () => {
  const history = [booked('ELISA OYJ', -20, '2026-09-15'), booked('Elisa Oyj', -21, '2026-10-16'), booked('Elisa Oyj', -20, '2026-11-15')];

  it('learns the day from matching rows', () => {
    expect(usualDay({ name: 'Elisa phone', amount: 20 }, 'expense', history)).toBe(15);
  });

  it('needs the same direction, a similar amount, a shared word and two agreeing months', () => {
    expect(usualDay({ name: 'Elisa phone', amount: 20 }, 'income', history)).toBeNull();
    expect(usualDay({ name: 'Elisa phone', amount: 90 }, 'expense', history)).toBeNull();
    expect(usualDay({ name: 'Gym', amount: 20 }, 'expense', history)).toBeNull();
    expect(usualDay({ name: 'Elisa phone', amount: 20 }, 'expense', history.slice(0, 1))).toBeNull();
    const scattered = [booked('Elisa', -20, '2026-09-02'), booked('Elisa', -20, '2026-10-15'), booked('Elisa', -20, '2026-11-28')];
    expect(usualDay({ name: 'Elisa phone', amount: 20 }, 'expense', scattered)).toBeNull();
  });
});

describe('computeUpcoming', () => {
  const today = '2026-12-24';

  it('lists dated items for two weeks across the month change, then undated ones', () => {
    const months = [
      month('2026-12', [line('Haircut', 30), line('Card: Visa', 400, { source: 'credit-card', dueDate: '2026-12-28' }), line('Gone', 9, { isPaid: true })]),
      month('2027-01', [line('Rent', 900, { dueDate: '2027-01-02' }), line('Later', 10, { dueDate: '2027-01-20' }), line('Undated', 5)], [line('Salary', 3000, { dueDate: '2027-01-05' })]),
    ];
    expect(computeUpcoming(months, [], today).map((i) => [i.name, i.date, i.type])).toEqual([
      ['Visa', '2026-12-28', 'expense'], ['Rent', '2027-01-02', 'expense'], ['Salary', '2027-01-05', 'income'], ['Haircut', null, 'expense'],
    ]);
  });

  it('keeps an unpaid item whose day has passed, marked late', () => {
    expect(computeUpcoming([month('2026-12', [line('Water', 40, { dueDate: '2026-12-15' })])], [], today)).toMatchObject([{ name: 'Water', isLate: true }]);
  });

  it('uses the usual day from the bank and says so', () => {
    const history = [booked('Netflix', -13, '2026-10-28'), booked('Netflix', -13, '2026-11-28')];
    expect(computeUpcoming([month('2026-12', [line('Netflix', 13)])], history, today)).toMatchObject([{ date: '2026-12-28', isUsualDay: true }]);
  });

  it('shows only what is left of a partly paid item, and no month-wide budgets', () => {
    const rows = [month('2026-12', [line('Food', 300, { remainingAmount: 40.004 }), line('Budget: Trip', 500, { source: 'budget' })])];
    expect(computeUpcoming(rows, [], today).map((i) => [i.name, i.amount])).toEqual([['Food', 40]]);
  });
});

describe('due days on forecast lines', () => {
  it('clamps to short months', () => {
    expect(dateInMonth('2027-02', 31)).toBe('2027-02-28');
    expect(dateInMonth('2028-02', 30)).toBe('2028-02-29');
  });

  it('follow the item into every month it applies', () => {
    const account = createMockAccount({ id: 'a', startingDate: '2027-01', planningHorizonMonths: 3 });
    const rent = createMockRecurringItem({ accountId: 'a', type: 'expense', frequency: 'monthly', startDate: '2027-01', dueDay: 31 });
    const rows = calculateProjection(account, [rent], [], []);
    expect(rows.slice(0, 2).map((r) => r.expenseBreakdown[0].dueDate)).toEqual(['2027-01-31', '2027-02-28']);
  });
});
