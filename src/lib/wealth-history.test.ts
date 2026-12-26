import { describe, expect, it } from 'vitest';
import { computeWealthHistory, netWorthChangeSinceLastMonth, type WealthHistoryInputs } from './wealth-history';
import { createMockAccount, createMockDebt, createMockInvestment, createMockReceivable, createMockRepayment, createMockSnapshot } from '@/test/mocks';

const CURRENT = '2026-06';
const base = (over: Partial<WealthHistoryInputs> = {}): WealthHistoryInputs => ({
  accounts: [], investments: [], receivables: [], debts: [], snapshots: [],
  retrospectives: {}, mortgages: [], splitNetByMonth: {}, userId: 'alex', ...over,
});
const everyday = createMockAccount({ id: 'everyday', startingDate: '2026-01', startingBalance: 9999 });
const cashSnapshot = (yearMonth: string, actualBalance: number, over = {}) =>
  createMockSnapshot({ entityType: 'cash-account', entityId: 'everyday', yearMonth, actualBalance, source: 'manual', ...over });
const summary = (inputs: WealthHistoryInputs, monthsBack?: number) =>
  computeWealthHistory(inputs, CURRENT, monthsBack).map((m) => [m.yearMonth, m.netWorth, m.estimated]);

describe('computeWealthHistory', () => {
  it("reads a check-in as the previous month's closing balance", () => {
    const inputs = base({ accounts: [everyday], snapshots: [cashSnapshot('2026-05', 100), cashSnapshot('2026-06', 250)] });
    expect(summary(inputs)).toEqual([['2026-04', 100, false], ['2026-05', 250, false]]);
  });

  it('prefers the bank month end over a live bank balance, and uses the live one when alone', () => {
    const inputs = base({
      accounts: [everyday],
      snapshots: [
        cashSnapshot('2026-04', 480, { source: 'bank-sync' }), // live during April, nothing better exists
        cashSnapshot('2026-06', 700, { source: 'bank-sync', monthStartBalance: 650 }), // current month
      ],
    });
    expect(summary(inputs)).toEqual([['2026-04', 480, false], ['2026-05', 650, false]]);
    const withBankRows = { ...inputs, retrospectives: { everyday: [{ yearMonth: '2026-04', endingBalance: 500 }] } };
    expect(summary(withBankRows)[0]).toEqual(['2026-04', 500, false]);
  });

  it('flags months without a record instead of inventing precision', () => {
    const inputs = base({ accounts: [everyday], snapshots: [cashSnapshot('2026-03', 100), cashSnapshot('2026-06', 400)] });
    expect(summary(inputs)).toEqual([
      ['2026-02', 100, false], ['2026-03', 100, true], ['2026-04', 100, true], ['2026-05', 400, false],
    ]);
  });

  it('carries a later-added account backward, so adding one is not a jump in wealth', () => {
    const savings = createMockAccount({ id: 'savings', startingDate: '2026-06', startingBalance: 1000 });
    const inputs = base({ accounts: [everyday, savings], snapshots: [cashSnapshot('2026-05', 100), cashSnapshot('2026-06', 200)] });
    expect(summary(inputs)).toEqual([['2026-04', 1100, true], ['2026-05', 1200, false]]);
  });

  it('counts investments and debts from their start month, at the last confirmed value', () => {
    const fund = createMockInvestment({ id: 'fund', valuationDate: '2026-05', startingValuation: 300 });
    const loan = createMockDebt({ id: 'loan', startDate: '2026-04', initialPrincipal: 80, originalPrincipal: 100 });
    const inputs = base({
      accounts: [everyday], investments: [fund], debts: [loan],
      snapshots: [
        cashSnapshot('2026-04', 1000), cashSnapshot('2026-05', 1000), cashSnapshot('2026-06', 1000),
        createMockSnapshot({ entityType: 'debt', entityId: 'loan', yearMonth: '2026-06', actualBalance: -80, source: 'manual' }),
      ],
    });
    // March: neither exists yet. April: the loan. May: the fund too, and the check-in's lower debt.
    expect(summary(inputs)).toEqual([['2026-03', 1000, false], ['2026-04', 900, false], ['2026-05', 1220, false]]);
  });

  it('uses posted receivable repayments between confirmed closings', () => {
    const receivable = createMockReceivable({ startDate: '2026-02', initialPrincipal: 1000, expectedMonthlyRepayment: 150 });
    const loanOpening = (yearMonth: string, actualBalance: number) => createMockSnapshot({
      entityType: 'receivable', entityId: receivable.id, source: 'manual', yearMonth, actualBalance,
    });
    const payment = (date: string, amount: number) => createMockRepayment({ receivableId: receivable.id, date, amount });
    const inputs = base({
      accounts: [everyday],
      receivables: [receivable],
      receivableRepayments: {
        [receivable.id]: [payment('2026-02', 100), payment('2026-04', 50), payment('2026-05', 40), payment('2026-06', 70)],
      },
      snapshots: [
        ...['2026-02', '2026-03', '2026-04', '2026-05', '2026-06'].map(month => cashSnapshot(month, 1000)),
        loanOpening('2026-02', 1000), loanOpening('2026-04', 720), loanOpening('2026-06', 600),
      ],
    });

    const rows = computeWealthHistory(inputs, CURRENT);
    expect(rows.map(row => [row.yearMonth, row.receivablesTotal, row.netWorth, row.estimated])).toEqual([
      ['2026-01', 0, 1000, false],
      ['2026-02', 900, 1900, false],
      ['2026-03', 720, 1720, false],
      ['2026-04', 670, 1670, false],
      ['2026-05', 600, 1600, false],
    ]);
  });

  it('adds the split position and the member’s home equity', () => {
    const inputs = base({
      accounts: [everyday],
      snapshots: [cashSnapshot('2026-06', 100)],
      splitNetByMonth: { '2026-05': -30 },
      mortgages: [{
        name: 'Home',
        months: [{ yearMonth: '2026-05', members: [{ userId: 'alex', equity: 500, stake: 900, liability: 400 }, { userId: 'sam', equity: 1 }] }] as never,
      }],
    });
    const [may] = computeWealthHistory(inputs, CURRENT);
    expect(may).toMatchObject({ netWorth: 570, splitNetTotal: -30, mortgageEquityTotal: 500, mortgageStakeTotal: 900, mortgageLiabilityTotal: 400 });
  });

  it('is limited to the requested window and empty without any cash record', () => {
    const snapshots = ['2026-02', '2026-03', '2026-04', '2026-05', '2026-06'].map((m) => cashSnapshot(m, 10));
    expect(summary(base({ accounts: [everyday], snapshots }), 2).map(([m]) => m)).toEqual(['2026-04', '2026-05']);
    expect(computeWealthHistory(base(), CURRENT)).toEqual([]);
  });

  it('uses the starting balance of an account that was never checked in', () => {
    const untouched = createMockAccount({ id: 'cash', startingDate: '2026-06', startingBalance: 75 });
    expect(summary(base({ accounts: [untouched] }))).toEqual([['2026-05', 75, false]]);
  });
});

describe('netWorthChangeSinceLastMonth', () => {
  const month = (yearMonth: string, netWorth: number, estimated = false) => ({ yearMonth, netWorth, estimated });

  it('compares with the end of last month', () => {
    expect(netWorthChangeSinceLastMonth([month('2026-04', 1), month('2026-05', 900)], CURRENT, 1000)).toBe(100);
  });

  it('stays silent when last month is missing or only estimated', () => {
    expect(netWorthChangeSinceLastMonth([], CURRENT, 1000)).toBeUndefined();
    expect(netWorthChangeSinceLastMonth([month('2026-05', 900, true)], CURRENT, 1000)).toBeUndefined();
  });
});
