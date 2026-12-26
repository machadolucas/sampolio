import { describe, it, expect } from 'vitest';
import {
  assembleWealthProjection,
  buildWealthProjectionData,
  currentCashBalances,
  describeCashBalance,
  pickBudgetBanner,
  summarizeCardCredit,
  type ScopedWealthInputs,
  getWealthCurrencies, selectWealthCurrency,
} from './wealth-assembly';
import { snapshotEntityKey } from './latest-snapshots';
import { addMonths, getCurrentYearMonth } from './projection';
import {
  createMockAccount,
  createMockBudget,
  createMockBudgetExpenseEntry,
  createMockBudgetLine,
  createMockDebt,
  createMockInvestment,
  createMockMortgageLoan,
  createMockMortgageRate,
  createMockSharedMortgage,
  createMockSnapshot,
  createMockReceivable,
} from '@/test/mocks';
import type { MonthlyProjection } from '@/types';

function emptyInputs(overrides: Partial<ScopedWealthInputs> = {}): ScopedWealthInputs {
  return {
    accounts: [],
    investments: [],
    receivables: [],
    debts: [],
    contributions: {},
    repayments: {},
    referenceRates: {},
    extraPayments: {},
    latestSnapshots: {},
    cashProjections: {},
    mortgages: [],
    cardLiabilities: [],
    currency: 'EUR', splitNetCents: 0,
    ...overrides,
  };
}

function row(yearMonth: string, endingBalance: number): MonthlyProjection {
  const [year, month] = yearMonth.split('-').map(Number);
  return {
    yearMonth, year, month,
    startingBalance: endingBalance, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance,
    incomeBreakdown: [], expenseBreakdown: [],
  };
}

describe('buildWealthProjectionData', () => {
  it('turns keyed records into the engine maps and picks each entity snapshot by type', () => {
    const inv = createMockInvestment({ id: 'inv-1' });
    const debt = createMockDebt({ id: 'debt-1' });
    const invSnap = createMockSnapshot({ entityType: 'investment', entityId: 'inv-1', actualBalance: 42 });
    const data = buildWealthProjectionData(
      emptyInputs({
        investments: [inv],
        debts: [debt],
        contributions: { 'inv-1': [] },
        referenceRates: { 'debt-1': [] },
        extraPayments: { 'debt-1': [] },
        latestSnapshots: { [snapshotEntityKey('investment', 'inv-1')]: invSnap },
        splitNetCents: -1250,
      }),
      'alex'
    );
    expect(data.investmentSnapshots?.get('inv-1')).toBe(invSnap);
    expect(data.debtSnapshots?.get('debt-1')).toBeNull();
    expect(data.investmentContributions.get('inv-1')).toEqual([]);
    expect(data.splitNetTotal).toBe(-12.5);
    expect(data.currentUserId).toBe('alex');
  });
});

describe('assembleWealthProjection', () => {
  it('starts at the given month and uses the cash projections', () => {
    const account = createMockAccount({ id: 'acc', startingDate: '2026-09', planningHorizonMonths: 3 });
    const result = assembleWealthProjection(
      emptyInputs({
        accounts: [account],
        cashProjections: { acc: { monthly: [row('2026-09', 1200), row('2026-10', 1300)], retrospective: [] } },
      }),
      'alex',
      '2026-09',
      2,
      new Date(2026, 8, 15)
    );
    expect(result.startDate).toBe('2026-09');
    expect(result.months[0].yearMonth).toBe('2026-09');
    expect(result.months[0].cashAccountsTotal).toBe(1200);
    expect(result.months[1].cashAccountsTotal).toBe(1300);
    expect(result.mortgageSlice).toBeNull();
    expect(result.euriborDue).toBeNull();
  });

  it('folds a shared mortgage in and reports the member slice for the start month', () => {
    const mortgage = createMockSharedMortgage();
    const rates = [createMockMortgageRate()];
    const result = assembleWealthProjection(
      emptyInputs({
        mortgages: [{ name: 'Home', inputs: { mortgage, rates, costs: [], extraPayments: [], snapshots: [], actuals: [] } }],
      }),
      'alex',
      '2026-09',
      12,
      new Date(2026, 8, 15)
    );
    expect(result.mortgageSlice).not.toBeNull();
    expect(result.mortgageSlice!.stake).toBeGreaterThan(0);
    // Equity is net of Alex's loan share.
    expect(result.mortgageSlice!.equity).toBeCloseTo(result.mortgageSlice!.stake - result.mortgageSlice!.liability, 6);
    expect(result.months[0].netWorth).toBeCloseTo(result.mortgageSlice!.equity, 6);
  });

  it.each([
    { scenario: 'alone', activeNames: [] },
    { scenario: 'alongside an active mortgage', activeNames: ['Home'] },
  ])('excludes a future mortgage from the current slice $scenario', ({ activeNames }) => {
    const startDate = getCurrentYearMonth();
    const futureStart = addMonths(startDate, 2);
    const active = activeNames.map((name) => ({
      name,
      inputs: {
        mortgage: createMockSharedMortgage(),
        rates: [createMockMortgageRate()],
        costs: [], extraPayments: [], snapshots: [], actuals: [],
      },
    }));
    const future = {
      name: 'Next home',
      inputs: {
        mortgage: createMockSharedMortgage({
          id: 'future-mortgage',
          loans: [createMockMortgageLoan({ startDate: futureStart })],
        }),
        rates: [], costs: [], extraPayments: [], snapshots: [], actuals: [],
      },
    };

    const result = assembleWealthProjection(emptyInputs({ mortgages: [...active, future] }), 'alex', startDate, 6);

    const current = result.months[0];
    expect(current.mortgagesBreakdown?.map(({ name }) => name)).toEqual(activeNames);
    expect(result.mortgageSlice).toEqual({
      equity: current.mortgageEquityTotal,
      liability: current.mortgageLiabilityTotal,
      stake: current.mortgageStakeTotal,
    });
    expect(result.months.find((month) => month.yearMonth === futureStart)?.mortgagesBreakdown)
      .toContainEqual(expect.objectContaining({ name: future.name }));
  });

  it('has no member slice for a viewer who is not a member', () => {
    const mortgage = createMockSharedMortgage();
    const result = assembleWealthProjection(
      emptyInputs({
        mortgages: [{ name: 'Home', inputs: { mortgage, rates: [createMockMortgageRate()], costs: [], extraPayments: [], snapshots: [], actuals: [] } }],
      }),
      'someone-else',
      '2026-09',
      12,
      new Date(2026, 8, 15)
    );
    expect(result.mortgageSlice).toEqual({ equity: 0, liability: 0, stake: 0 });
  });
});

describe('currentCashBalances', () => {
  it('uses the latest cash snapshot when present, else the starting balance', () => {
    const synced = createMockAccount({ id: 'synced', startingBalance: 100 });
    const manual = createMockAccount({ id: 'manual', startingBalance: 250 });
    const map = currentCashBalances(emptyInputs({
      accounts: [synced, manual],
      latestSnapshots: {
        [snapshotEntityKey('cash-account', 'synced')]: createMockSnapshot({ entityId: 'synced', actualBalance: 0 }),
      },
    }));
    // A real 0 balance wins over the starting value (no truthiness fallback).
    expect(map.get('synced')).toBe(0);
    expect(map.get('manual')).toBe(250);
  });
});

describe('summarizeCardCredit', () => {
  it('totals outstanding and derives available credit only from cards with a limit', () => {
    const summary = summarizeCardCredit([
      { linkId: 'c1', name: 'Card 1', outstanding: 300, creditLimit: 1000, availableCredit: 650 },
      { linkId: 'c2', name: 'Card 2', outstanding: 200, creditLimit: 500 },
      { linkId: 'c3', name: 'Card 3', outstanding: 50 },
    ]);
    expect(summary.outstandingTotal).toBe(550);
    expect(summary.credit).toEqual({ available: 650 + 300, limit: 1500 });
  });

  it('has no credit summary when no card exposes a limit', () => {
    expect(summarizeCardCredit([{ linkId: 'c', name: 'C', outstanding: 10 }]).credit).toBeNull();
    expect(summarizeCardCredit([])).toEqual({ outstandingTotal: 0, credit: null });
  });
});

describe('pickBudgetBanner', () => {
  it('prefers an over-budget category on an active confirmed budget', () => {
    const over = createMockBudget({
      id: 'over',
      currency: 'EUR',
      status: 'confirmed',
      startMonth: '2026-09',
      endMonth: '2026-10',
      lines: [createMockBudgetLine({ category: 'Accommodation', amount: 100, kind: 'one-off' })],
      expenseEntries: [createMockBudgetExpenseEntry({ category: 'Accommodation', amount: 400, date: '2026-09-05' })],
    });
    const upcoming = createMockBudget({ id: 'next', currency: 'EUR', status: 'confirmed', startMonth: '2026-10', endMonth: '2026-10' });
    const banner = pickBudgetBanner([upcoming, over], '2026-09');
    expect(banner?.type).toBe('over-budget');
    expect(banner?.budget.id).toBe('over');
    expect(banner?.category).toBe('Accommodation');
  });

  it('falls back to a confirmed budget starting this or next month; ignores drafts and archived', () => {
    const draft = createMockBudget({ status: 'draft', startMonth: '2026-09', endMonth: '2026-09' });
    const archived = createMockBudget({ status: 'confirmed', isArchived: true, startMonth: '2026-09', endMonth: '2026-09' });
    const next = createMockBudget({ id: 'next', status: 'confirmed', startMonth: '2026-10', endMonth: '2026-11' });
    expect(pickBudgetBanner([draft, archived, next], '2026-09')).toMatchObject({ type: 'upcoming', budget: { id: 'next' } });
    expect(pickBudgetBanner([draft, archived], '2026-09')).toBeNull();
  });
});

describe('describeCashBalance', () => {
  const account = createMockAccount({ id: 'a', startingBalance: 10, startingDate: '2026-01' });
  const withSnapshot = (over: object) => ({
    [snapshotEntityKey('cash-account', 'a')]: createMockSnapshot({ entityId: 'a', yearMonth: '2026-05', actualBalance: 42, ...over }),
  });

  it('names where the current balance comes from', () => {
    expect(describeCashBalance(account, {})).toEqual({ amount: 10, source: 'starting', asOf: '2026-01' });
    expect(describeCashBalance(account, withSnapshot({ source: 'manual' }))).toEqual({ amount: 42, source: 'check-in', asOf: '2026-05' });
    expect(describeCashBalance(account, withSnapshot({ source: 'bank-sync', balanceAsOf: '2026-05-20' }))).toEqual({ amount: 42, source: 'bank', asOf: '2026-05-20' });
  });
});

describe('wealth currency selection', () => {
  it('uses the first cash account then exposes every other position without changing currencies', () => {
    const source = {
      ...emptyInputs(),
      accounts: [createMockAccount({ currency: 'USD', id: 'us' }), createMockAccount({ currency: 'EUR', id: 'eu' })],
      investments: [createMockInvestment({ currency: 'AUD' })],
      receivables: [createMockReceivable({ currency: 'BRL' })],
      debts: [createMockDebt({ currency: 'DKK' })],
      mortgages: [{ name: 'Home', inputs: {
        mortgage: createMockSharedMortgage({ currency: 'CHF' }), rates: [], costs: [], extraPayments: [], snapshots: [], actuals: [],
      } }],
      cashProjections: {
        eu: { monthly: [row('2026-09', 500)], retrospective: [] },
        us: { monthly: [row('2026-09', 800)], retrospective: [] },
      },
      cardLiabilities: [{ currency: 'GBP' as const, linkId: 'card', name: 'Card', outstanding: 100, isEstimated: false, billShares: [] }],
      splitNetByCurrency: { EUR: 100, GBP: -100, CAD: 650, SEK: 0 },
    };
    expect(getWealthCurrencies(source)).toEqual(['USD', 'EUR', 'AUD', 'BRL', 'DKK', 'GBP', 'CHF', 'CAD']);
    const euros = selectWealthCurrency(source, 'EUR');
    expect(euros).toMatchObject({
      accounts: [{ id: 'eu' }], investments: [], receivables: [], debts: [], mortgages: [], cardLiabilities: [], splitNetCents: 100,
    });
    expect(Object.keys(euros.cashProjections)).toEqual(['eu']);
    expect(assembleWealthProjection(euros, 'alex', getCurrentYearMonth()).months[0].splitNetTotal).toBe(1);
    expect(selectWealthCurrency(source, 'CHF').mortgages).toHaveLength(1);
    expect(selectWealthCurrency(source, 'BRL').receivables).toHaveLength(1);
    expect(selectWealthCurrency(source, 'AUD').investments).toHaveLength(1);
    expect(selectWealthCurrency(source, 'DKK').debts).toHaveLength(1);
    const pounds = selectWealthCurrency(source, 'GBP');
    expect(assembleWealthProjection(pounds, 'alex', getCurrentYearMonth()).months[0].netWorth).toBe(-101);
    expect(source.accounts).toHaveLength(2);
  });

  it('shows a foreign-only position without creating an empty euro balance', () => {
    const source = { ...emptyInputs(), splitNetByCurrency: {} };
    expect(getWealthCurrencies(source)).toEqual(['EUR']);
    expect(getWealthCurrencies({ ...source, splitNetByCurrency: { GBP: -300 } })).toEqual(['GBP']);
  });
});
