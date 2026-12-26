import { describe, it, expect } from 'vitest';
import { calculateWealthProjection } from './wealth-projection';
import type { WealthProjectionData } from './wealth-projection';
import {
  createMockAccount,
  createMockDebt,
  createMockInvestment,
  createMockContribution,
  createMockReceivable,
  createMockRepayment,
  createMockReferenceRate,
  createMockExtraPayment,
  createMockSnapshot,
  createMockSharedMortgage,
  createMockMortgageRate,
} from '@/test/mocks';
import { calculateMortgageProjection } from './mortgage-projection';
import { calculateProjection, MAX_MONTH_ITERATIONS, type CardBillTransfer } from './projection';
import type { CardLiability, MonthlyProjection } from '@/types';

function buildWealthData(overrides?: Partial<WealthProjectionData>): WealthProjectionData {
  return {
    cashAccounts: [],
    cashProjections: new Map(),
    investments: [],
    investmentContributions: new Map(),
    receivables: [],
    receivableRepayments: new Map(),
    debts: [],
    debtReferenceRates: new Map(),
    debtExtraPayments: new Map(),
    ...overrides,
  };
}

describe('calculateWealthProjection', () => {
  describe('investment projection', () => {
    it('applies compound growth correctly', () => {
      const inv = createMockInvestment({
        startingValuation: 10000,
        annualGrowthRate: 12, // ~0.949% monthly
        valuationDate: '2026-01',
      });

      const data = buildWealthData({
        investments: [inv],
        investmentContributions: new Map([[inv.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-12');

      expect(result).toHaveLength(12);
      // After 12 months at 12% annual, should be ~11268
      expect(result[11].investmentsTotal).toBeGreaterThan(11200);
      expect(result[11].investmentsTotal).toBeLessThan(11300);
    });

    it('includes contributions in growth', () => {
      const inv = createMockInvestment({
        startingValuation: 10000,
        annualGrowthRate: 0, // no growth, just contributions
        valuationDate: '2026-01',
      });

      const contrib = createMockContribution({
        investmentAccountId: inv.id,
        type: 'contribution',
        kind: 'recurring',
        amount: 500,
        frequency: 'monthly',
        startDate: '2026-01',
      });

      const data = buildWealthData({
        investments: [inv],
        investmentContributions: new Map([[inv.id, [contrib]]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');

      // After 6 months: 10000 + 6*500 = 13000
      expect(result[5].investmentsTotal).toBe(13000);
    });
  });

  describe('debt amortization', () => {
    it('fixed rate amortized debt reduces principal', () => {
      const debt = createMockDebt({
        debtType: 'amortized',
        initialPrincipal: 100000,
        interestModelType: 'fixed',
        fixedInterestRate: 3.6, // 0.3% monthly
        monthlyPayment: 1000,
        startDate: '2026-01',
      });

      const data = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');

      // Month 1: interest = 100000 * 0.003 = 300, principal paid = 700
      // Remaining = 99300
      expect(result[0].debtsTotal).toBeCloseTo(99300, 0);
      // Debt total should decrease each month
      expect(result[5].debtsTotal).toBeLessThan(result[0].debtsTotal);
    });

    it('extra payments reduce principal faster', () => {
      const debt = createMockDebt({
        debtType: 'amortized',
        initialPrincipal: 100000,
        interestModelType: 'fixed',
        fixedInterestRate: 3.6,
        monthlyPayment: 1000,
        startDate: '2026-01',
      });

      const extra = createMockExtraPayment({
        debtId: debt.id,
        date: '2026-03',
        amount: 5000,
      });

      const dataNoExtra = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
      });

      const dataWithExtra = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, [extra]]]),
      });

      const resultNoExtra = calculateWealthProjection(dataNoExtra, '2026-01', '2026-06');
      const resultWithExtra = calculateWealthProjection(dataWithExtra, '2026-01', '2026-06');

      // With extra payment, debt should be lower
      expect(resultWithExtra[5].debtsTotal).toBeLessThan(resultNoExtra[5].debtsTotal);
    });

    it('ignores malformed payments while summing valid payments in the same month', () => {
      const debt = createMockDebt({
        id: 'test-debt', debtType: 'amortized', initialPrincipal: 1000, interestModelType: 'none',
        monthlyPayment: 100, startDate: '2026-01',
      });
      const payments = [
        createMockExtraPayment({ date: '2026-02', amount: 100 }),
        createMockExtraPayment({ date: '2026-02-28', amount: 200 }),
        createMockExtraPayment({ date: '2026-02-29', amount: 500 }),
        createMockExtraPayment({ date: '2026-02', amount: -50 }),
        createMockExtraPayment({ date: '2026-02', amount: 0 }),
        createMockExtraPayment({ date: '2026-02', amount: Number.POSITIVE_INFINITY }),
      ];
      const data = buildWealthData({ debts: [debt], debtExtraPayments: new Map([[debt.id, payments]]) });

      expect(calculateWealthProjection(data, '2026-01', '2026-03').map(row => row.debtsTotal)).toEqual([900, 500, 400]);
    });

    it('fixed-installment debt reduces without interest', () => {
      const debt = createMockDebt({
        debtType: 'fixed-installment',
        initialPrincipal: 6000,
        interestModelType: 'none',
        installmentAmount: 1000,
        totalInstallments: 6,
        startDate: '2026-01',
      });

      const data = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');

      expect(result[0].debtsTotal).toBe(5000);  // 6000 - 1000
      expect(result[5].debtsTotal).toBe(0);      // Fully paid
    });

    it('variable rate debt uses reference rates', () => {
      const debt = createMockDebt({
        debtType: 'amortized',
        initialPrincipal: 100000,
        interestModelType: 'variable',
        referenceRateMargin: 1.0,
        monthlyPayment: 1000,
        startDate: '2026-01',
      });

      const rate = createMockReferenceRate({
        debtId: debt.id,
        yearMonth: '2026-01',
        rate: 2.5, // reference rate
      });

      const data = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, [rate]]]),
        debtExtraPayments: new Map([[debt.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');

      // Effective rate = 2.5 + 1.0 = 3.5% annual
      // Monthly rate = 3.5/100/12 = 0.002917
      // Month 1 interest: 100000 * 0.002917 ≈ 291.67
      // Principal paid: 1000 - 291.67 ≈ 708.33
      expect(result[0].debtsTotal).toBeGreaterThan(99200);
      expect(result[0].debtsTotal).toBeLessThan(99400);
    });

    it('keeps negative and zero reference rates and ignores malformed rates', () => {
      const debt = createMockDebt({
        id: 'test-debt', debtType: 'amortized', initialPrincipal: 12000, interestModelType: 'variable',
        referenceRateMargin: 2, monthlyPayment: 100, startDate: '2026-01',
      });
      const rates = [
        createMockReferenceRate({ yearMonth: '2026-01', rate: -0.5 }),
        createMockReferenceRate({ yearMonth: '2026-02-15', rate: 9 }),
        createMockReferenceRate({ yearMonth: '2026-02', rate: 0 }),
        createMockReferenceRate({ yearMonth: '2026-03', rate: Number.NaN }),
      ];
      const data = buildWealthData({ debts: [debt], debtReferenceRates: new Map([[debt.id, rates]]) });

      const [january, february, march] = calculateWealthProjection(data, '2026-01', '2026-03');
      expect(january.debtsBreakdown[0].interestPaid).toBeCloseTo(15);
      expect(february.debtsBreakdown[0].interestPaid).toBeCloseTo(11915 * (0.02 / 12));
      expect(march.debtsBreakdown[0].interestPaid).toBeCloseTo(february.debtsTotal * (0.02 / 12));
    });
  });

  describe('receivable projection', () => {
    it('repayments reduce balance', () => {
      const rec = createMockReceivable({
        initialPrincipal: 5000,
        currentBalance: 5000,
        hasInterest: false,
        expectedMonthlyRepayment: 500,
        startDate: '2026-01',
      });

      const data = buildWealthData({
        receivables: [rec],
        receivableRepayments: new Map([[rec.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');

      // Expected: 5000, 4500, 4000, 3500, 3000, 2500
      expect(result[0].receivablesTotal).toBe(4500);
      expect(result[5].receivablesTotal).toBe(2000);
    });

    it('interest accrues on receivable', () => {
      const rec = createMockReceivable({
        initialPrincipal: 10000,
        currentBalance: 10000,
        hasInterest: true,
        annualInterestRate: 12, // 1% monthly
        expectedMonthlyRepayment: 0,
        startDate: '2026-01',
      });

      const data = buildWealthData({
        receivables: [rec],
        receivableRepayments: new Map([[rec.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-03');

      // Month 1: 10000 + 100 = 10100
      expect(result[0].receivablesTotal).toBeCloseTo(10100, 0);
    });
  });

  describe('coverage-tail fallbacks (regression)', () => {
    it('keeps scheduled, installment and early debt payoffs at zero when all rows precede the chart', () => {
      const base = { initialPrincipal: 1000, interestModelType: 'none' as const, startDate: '2026-01' };
      const regular = createMockDebt({ ...base, monthlyPayment: 500 });
      const installments = createMockDebt({ ...base, debtType: 'fixed-installment', totalInstallments: 2, installmentAmount: 500 });
      const early = createMockDebt({ ...base, monthlyPayment: 50 });
      const data = buildWealthData({
        debts: [regular, installments, early],
        debtExtraPayments: new Map([[early.id, [createMockExtraPayment({ debtId: early.id, date: '2026-02', amount: 900 })]]]),
      });
      const full = calculateWealthProjection(data, '2026-01', '2026-04');
      const late = calculateWealthProjection(data, '2026-03', '2026-04');
      expect(full.map((m) => m.debtsTotal)).toEqual([1950, 0, 0, 0]);
      expect(late).toEqual(full.slice(2));
    });

    it('does not restore principal after a zero check-in, even when no visible payment was needed', () => {
      const debt = createMockDebt({ startDate: '2026-01', initialPrincipal: 750 });
      const rec = createMockReceivable({ startDate: '2026-01', currentBalance: 320 });
      const data = buildWealthData({
        debts: [debt], receivables: [rec],
        debtSnapshots: new Map([[debt.id, createMockSnapshot({
          entityId: debt.id, entityType: 'debt', actualBalance: 0, yearMonth: '2026-03',
        })]]),
        receivableSnapshots: new Map([[rec.id, createMockSnapshot({
          entityId: rec.id, entityType: 'receivable', actualBalance: 0, yearMonth: '2026-03',
        })]]),
      });
      const startingInApril = calculateWealthProjection(data, '2026-04', '2026-05');
      expect(startingInApril.map((m) => [m.debtsTotal, m.receivablesTotal])).toEqual([[0, 0], [0, 0]]);
      const crossingAnchor = calculateWealthProjection(data, '2026-02', '2026-04');
      expect(crossingAnchor.map((m) => [m.debtsTotal, m.receivablesTotal])).toEqual([[750, 320], [0, 0], [0, 0]]);
    });

    it('applies recorded pre-window repayments without assuming missed expected payments were made', () => {
      const paid = createMockReceivable({ startDate: '2026-01', initialPrincipal: 500, currentBalance: -25 });
      const active = createMockReceivable({ startDate: '2026-01', initialPrincipal: 800, currentBalance: 800, expectedMonthlyRepayment: 100 });
      const data = buildWealthData({
        receivables: [paid, active],
        receivableRepayments: new Map([[paid.id, [createMockRepayment({ receivableId: paid.id, date: '2026-02', amount: 525 })]]]),
      });
      const months = calculateWealthProjection(data, '2026-04', '2026-05');
      expect(months.map((m) => m.receivablesBreakdown.map((r) => r.balance))).toEqual([[0, 700], [0, 600]]);
    });

    it('keeps a nonzero balance when the month safety bound cuts a schedule short', () => {
      const debt = createMockDebt({ startDate: '1800-01', initialPrincipal: 9000, monthlyPayment: 1, interestModelType: 'none' });
      const months = calculateWealthProjection(buildWealthData({ debts: [debt] }), '2026-01', '2026-02');
      const lastKnown = 9000 - (MAX_MONTH_ITERATIONS + 1);
      expect(months.map((m) => m.debtsTotal)).toEqual([lastKnown, lastKnown]);
    });

    it('carries forward the last projected cash balance past projection coverage', () => {
      // Cash account with a genesis of 1000 but rows only for 3 months, ending
      // at 25000. Over a 6-month wealth window, months 4-6 fall past coverage.
      const account = createMockAccount({ startingBalance: 1000, startingDate: '2026-01', planningHorizonMonths: 3 });
      const data = buildWealthData({
        cashAccounts: [account],
        cashProjections: new Map([[account.id, [
          { yearMonth: '2026-01', year: 2026, month: 1, startingBalance: 1000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 9000, incomeBreakdown: [], expenseBreakdown: [] },
          { yearMonth: '2026-02', year: 2026, month: 2, startingBalance: 9000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 17000, incomeBreakdown: [], expenseBreakdown: [] },
          { yearMonth: '2026-03', year: 2026, month: 3, startingBalance: 17000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 25000, incomeBreakdown: [], expenseBreakdown: [] },
        ]]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');
      expect(result).toHaveLength(6);
      // Months 4-6 (indices 3-5): carry forward 25000, NOT collapse to 1000.
      expect(result[3].cashAccountsTotal).toBe(25000);
      expect(result[4].cashAccountsTotal).toBe(25000);
      expect(result[5].cashAccountsTotal).toBe(25000);
    });

    it('treats a fully-repaid receivable as 0 past its last projected row', () => {
      // 1000 receivable, 500/mo → repaid after month 2. Over a 6-month window,
      // months 3-6 must read 0, not resurrect at currentBalance.
      const rec = createMockReceivable({
        initialPrincipal: 1000, currentBalance: 1000, hasInterest: false,
        expectedMonthlyRepayment: 500, startDate: '2026-01',
      });
      const data = buildWealthData({
        receivables: [rec],
        receivableRepayments: new Map([[rec.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-06');
      expect(result).toHaveLength(6);
      expect(result[0].receivablesTotal).toBe(500); // 1000 - 500
      expect(result[1].receivablesTotal).toBe(0);   // fully repaid
      // Months 3-6: stays 0 (would be 1000 pre-fix).
      expect(result[2].receivablesTotal).toBe(0);
      expect(result[5].receivablesTotal).toBe(0);
    });

    it('uses startingBalance for cash months before projection coverage', () => {
      // Rows begin at month 3 of the window; months 1-2 precede coverage.
      const account = createMockAccount({ startingBalance: 4000, startingDate: '2026-03', planningHorizonMonths: 3 });
      const data = buildWealthData({
        cashAccounts: [account],
        cashProjections: new Map([[account.id, [
          { yearMonth: '2026-03', year: 2026, month: 3, startingBalance: 4000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 6000, incomeBreakdown: [], expenseBreakdown: [] },
          { yearMonth: '2026-04', year: 2026, month: 4, startingBalance: 6000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 8000, incomeBreakdown: [], expenseBreakdown: [] },
        ]]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-04');
      expect(result).toHaveLength(4);
      // Months 1-2 (Jan, Feb) precede the first row → startingBalance.
      expect(result[0].cashAccountsTotal).toBe(4000);
      expect(result[1].cashAccountsTotal).toBe(4000);
      // Month 3-4 use the projected rows.
      expect(result[2].cashAccountsTotal).toBe(6000);
      expect(result[3].cashAccountsTotal).toBe(8000);
    });
  });

  describe('net worth aggregation', () => {
    it.each([-120, 120])('retains the signed Split contribution of %i for the chart', (splitNetTotal) => {
      const months = calculateWealthProjection(buildWealthData({ splitNetTotal }), '2026-01', '2026-02');
      expect(months.map((m) => [m.splitNetTotal, m.netWorth])).toEqual([
        [splitNetTotal, splitNetTotal], [splitNetTotal, splitNetTotal],
      ]);
    });

    it('calculates net worth = assets - liabilities', () => {
      const account = createMockAccount({
        startingBalance: 10000,
        startingDate: '2026-01',
        planningHorizonMonths: 3,
      });
      const inv = createMockInvestment({
        startingValuation: 5000,
        annualGrowthRate: 0,
        valuationDate: '2026-01',
      });
      const debt = createMockDebt({
        debtType: 'fixed-installment',
        initialPrincipal: 3000,
        interestModelType: 'none',
        installmentAmount: 1000,
        totalInstallments: 3,
        startDate: '2026-01',
      });

      const data = buildWealthData({
        cashAccounts: [account],
        cashProjections: new Map([[account.id, [
          { yearMonth: '2026-01', year: 2026, month: 1, startingBalance: 10000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 10000, incomeBreakdown: [], expenseBreakdown: [] },
          { yearMonth: '2026-02', year: 2026, month: 2, startingBalance: 10000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 10000, incomeBreakdown: [], expenseBreakdown: [] },
          { yearMonth: '2026-03', year: 2026, month: 3, startingBalance: 10000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 10000, incomeBreakdown: [], expenseBreakdown: [] },
        ]]]),
        investments: [inv],
        investmentContributions: new Map([[inv.id, []]]),
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-03');

      // Month 1: cash 10000 + inv 5000 - debt 2000 = 13000
      expect(result[0].netWorth).toBe(13000);
      // Month 3: cash 10000 + inv 5000 - debt 0 = 15000
      expect(result[2].netWorth).toBe(15000);
    });
  });

  describe('snapshot anchoring', () => {
    it('anchors an investment on its latest snapshot (positive balance)', () => {
      const inv = createMockInvestment({ startingValuation: 10000, annualGrowthRate: 0, valuationDate: '2026-01' });
      const snapshot = createMockSnapshot({ entityType: 'investment', entityId: inv.id, yearMonth: '2026-03', actualBalance: 22000 });

      const data = buildWealthData({
        investments: [inv],
        investmentContributions: new Map([[inv.id, []]]),
        investmentSnapshots: new Map([[inv.id, snapshot]]),
      });

      const result = calculateWealthProjection(data, '2026-03', '2026-05');
      // No growth, no contributions → stays at the reconciled value, not the genesis 10000.
      expect(result[0].yearMonth).toBe('2026-03');
      expect(result[0].investmentsTotal).toBe(22000);
    });

    it('anchors a debt on its latest (negative) snapshot, abs back to principal', () => {
      const debt = createMockDebt({
        debtType: 'fixed-installment', initialPrincipal: 100000, interestModelType: 'none',
        installmentAmount: 1000, totalInstallments: 100, remainingInstallments: 10, startDate: '2025-01',
      });
      const snapshot = createMockSnapshot({ entityType: 'debt', entityId: debt.id, yearMonth: '2026-01', actualBalance: -8000 });

      const data = buildWealthData({
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
        debtSnapshots: new Map([[debt.id, snapshot]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-03');
      // Anchored at 8000 principal (|−8000|); 1000/mo installment → 7000, 6000.
      expect(result[0].debtsTotal).toBe(7000);
      expect(result[1].debtsTotal).toBe(6000);
    });

    it('anchors a receivable on its latest snapshot', () => {
      const rec = createMockReceivable({
        initialPrincipal: 5000, currentBalance: 5000, hasInterest: false,
        expectedMonthlyRepayment: 500, startDate: '2025-06',
      });
      const snapshot = createMockSnapshot({ entityType: 'receivable', entityId: rec.id, yearMonth: '2026-01', actualBalance: 2000 });

      const data = buildWealthData({
        receivables: [rec],
        receivableRepayments: new Map([[rec.id, []]]),
        receivableSnapshots: new Map([[rec.id, snapshot]]),
      });

      const result = calculateWealthProjection(data, '2026-01', '2026-03');
      // Anchored at 2000, 500/mo repayment → 1500, 1000, 500.
      expect(result[0].receivablesTotal).toBe(1500);
      expect(result[2].receivablesTotal).toBe(500);
    });

    it('ignores a snapshot earlier than the entity genesis', () => {
      const inv = createMockInvestment({ startingValuation: 10000, annualGrowthRate: 0, valuationDate: '2026-06' });
      const snapshot = createMockSnapshot({ entityType: 'investment', entityId: inv.id, yearMonth: '2026-01', actualBalance: 99999 });

      const data = buildWealthData({
        investments: [inv],
        investmentContributions: new Map([[inv.id, []]]),
        investmentSnapshots: new Map([[inv.id, snapshot]]),
      });

      const result = calculateWealthProjection(data, '2026-06', '2026-07');
      expect(result[0].investmentsTotal).toBe(10000); // genesis, snapshot ignored
    });
  });

  describe('card liabilities and the actual paying account', () => {
    const payer = createMockAccount({ id: 'cash', startingDate: '2026-07', startingBalance: 1000, planningHorizonMonths: 3 });
    const closed = { statementCloseDate: '2026-07-13', dueDate: '2026-08-01', amount: 100 };
    const open = { statementCloseDate: '2026-08-13', dueDate: '2026-09-01', amount: 200 };
    const card: CardLiability = {
      linkId: 'visa', name: 'Visa', currency: 'EUR', payerAccountId: payer.id,
      outstanding: 300, billShares: [closed, open], isEstimated: false,
    };
    const bill = (share: typeof closed, overrides: Partial<CardBillTransfer> = {}): CardBillTransfer => ({
      ...share, yearMonth: share.dueDate.slice(0, 7), linkId: card.linkId,
      cardName: card.name, basis: 'statement', isEstimate: false, ...overrides,
    });
    const cash = (...bills: CardBillTransfer[]) =>
      calculateProjection(payer, [], [], [], undefined, null, [], [], bills);
    const project = (rows: MonthlyProjection[], cards = [card], accounts = [payer]) =>
      calculateWealthProjection(buildWealthData({
        cashAccounts: accounts, cashProjections: new Map([[payer.id, rows]]), cardLiabilities: cards,
      }), '2026-07', '2026-10');
    const owed = (rows: MonthlyProjection[], cards = [card], accounts = [payer]) =>
      project(rows, cards, accounts).map((m) => m.cardLiabilitiesTotal);

    it('leaves wealth unchanged as existing debt is paid over two bills', () => {
      const months = project(cash(bill(closed), bill(open, { basis: 'open-cycle', isEstimate: true })));
      expect(months.map((m) => m.cardLiabilitiesTotal)).toEqual([300, 200, 0, 0]);
      expect(months.map((m) => m.netWorth)).toEqual([700, 700, 700, 700]);
      expect(months[1].cardLiabilitiesBreakdown).toEqual([{ linkId: 'visa', name: 'Visa', outstanding: 200 }]);
    });

    it('leaves unallocated debt outstanding even if the forecast contains extra spending', () => {
      const rows = cash(bill(closed), bill(open, { basis: 'open-cycle', isEstimate: true, amount: 280 }));
      const months = project(rows, [{ ...card, outstanding: 350.42 }]);
      expect(months.map((m) => m.cardLiabilitiesTotal)).toEqual([350.42, 250.42, 50.42, 50.42]);
      expect(months[2].netWorth).toBeCloseTo(569.58, 2);
      expect(owed(rows.slice(0, 2))).toEqual([300, 200, 200, 200]);
    });

    it('requires the correct active payer, card, currency, due day and closing date', () => {
      const rows = cash(bill(closed));
      const unchanged = [300, 300, 300, 300];
      expect(owed(rows, [{ ...card, payerAccountId: undefined }])).toEqual(unchanged);
      expect(owed(rows, [{ ...card, payerAccountId: 'other' }])).toEqual(unchanged);
      expect(owed(rows, [card], [])).toEqual(unchanged);
      expect(owed(rows, [card], [{ ...payer, isArchived: true }])).toEqual(unchanged);
      expect(owed(rows, [{ ...card, currency: 'USD' }])).toEqual(unchanged);
      expect(owed(cash(bill(closed, { statementCloseDate: '2026-07-12' })))).toEqual(unchanged);
      expect(owed(cash(bill(closed, { dueDate: '2026-08-02' })))).toEqual(unchanged);
      expect(owed(cash(bill(closed, { basis: 'forecast', statementCloseDate: undefined })))).toEqual(unchanged);
      expect(owed(rows, [card, { ...card, linkId: 'other' }])).toEqual([600, 500, 500, 500]);
    });

    it('distinguishes cycles on the same due date and caps release at the remaining cash debit', () => {
      const newer = { ...open, dueDate: closed.dueDate };
      const rows = cash(bill(closed), bill(newer));
      const [paid, partial] = rows[1].expenseBreakdown;
      Object.assign(paid, { remainingAmount: 0, isPaid: true, matchedTxId: 'paid' });
      partial.remainingAmount = 72.12;
      const sameDue = { ...card, billShares: [newer, closed] };
      expect(owed(rows, [sameDue])).toEqual([300, 227.88, 227.88, 227.88]);
      // The ledger-only estimate includes gross spend even after a settlement.
      expect(owed(rows, [{ ...sameDue, isEstimated: true }])).toEqual([300, 127.88, 127.88, 127.88]);
    });
  });

  describe('shared mortgage integration', () => {
    const rates = [
      createMockMortgageRate({ effectiveDate: '2022-11', euriborRate: 3.0 }),
      createMockMortgageRate({ effectiveDate: '2023-11', euriborRate: 3.4 }),
      createMockMortgageRate({ effectiveDate: '2024-11', euriborRate: 2.6 }),
      createMockMortgageRate({ effectiveDate: '2025-11', euriborRate: 2.1 }),
    ];
    const mortgageMonths = calculateMortgageProjection(
      { mortgage: createMockSharedMortgage(), rates, costs: [], extraPayments: [], snapshots: [] },
      '2050-12'
    );

    it('folds the member home equity into net worth (equity = stake − liability)', () => {
      const account = createMockAccount({ startingBalance: 10000, startingDate: '2026-06', planningHorizonMonths: 1 });
      const data = buildWealthData({
        cashAccounts: [account],
        cashProjections: new Map([[account.id, [{ yearMonth: '2026-06', year: 2026, month: 6, startingBalance: 10000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 10000, incomeBreakdown: [], expenseBreakdown: [] }]]]),
        mortgageProjections: [mortgageMonths],
        mortgageNames: ['Home'],
        currentUserId: 'alex',
      });
      const result = calculateWealthProjection(data, '2026-06', '2026-06');
      const m = result[0];
      expect(m.mortgageEquityTotal).toBeGreaterThan(0);
      expect(m.mortgageStakeTotal).toBeCloseTo(125000, -2);
      expect(m.mortgageEquityTotal!).toBeCloseTo(m.mortgageStakeTotal! - m.mortgageLiabilityTotal!, 4);
      expect(m.netWorth).toBeCloseTo(10000 + m.mortgageEquityTotal!, 4);
    });

    it('leaves net worth unchanged when no mortgage data is supplied (back-compat)', () => {
      const account = createMockAccount({ startingBalance: 10000, startingDate: '2026-06', planningHorizonMonths: 1 });
      const data = buildWealthData({
        cashAccounts: [account],
        cashProjections: new Map([[account.id, [{ yearMonth: '2026-06', year: 2026, month: 6, startingBalance: 10000, totalIncome: 0, totalExpenses: 0, netChange: 0, endingBalance: 10000, incomeBreakdown: [], expenseBreakdown: [] }]]]),
      });
      const result = calculateWealthProjection(data, '2026-06', '2026-06');
      expect(result[0].netWorth).toBe(10000);
      expect(result[0].mortgageEquityTotal).toBeUndefined();
    });
  });

  describe('malformed stored months (bounded loops)', () => {
    it('stops at MAX_MONTH_ITERATIONS instead of hanging on a NaN end month', () => {
      // "NaN-NaN" sorts after every real month, so an unbounded loop would never end.
      const inv = createMockInvestment({ valuationDate: '2026-01', startingValuation: 1000 });
      const debt = createMockDebt({ startDate: '2026-01', initialPrincipal: 1e12, monthlyPayment: 1 });
      const rec = createMockReceivable({ startDate: '2026-01', initialPrincipal: 1e12, expectedMonthlyRepayment: 1 });
      const data = buildWealthData({
        investments: [inv],
        investmentContributions: new Map([[inv.id, []]]),
        debts: [debt],
        debtReferenceRates: new Map([[debt.id, []]]),
        debtExtraPayments: new Map([[debt.id, []]]),
        receivables: [rec],
        receivableRepayments: new Map([[rec.id, []]]),
      });
      const result = calculateWealthProjection(data, '2026-01', 'NaN-NaN');
      expect(result).toHaveLength(MAX_MONTH_ITERATIONS + 1);
    });

    it('projects nothing (rather than spinning) from a non-advancing start month', () => {
      const inv = createMockInvestment({ valuationDate: '2026-01' });
      const data = buildWealthData({ investments: [inv], investmentContributions: new Map([[inv.id, []]]) });
      expect(calculateWealthProjection(data, 'NaN-NaN', 'NaN-NaN')).toHaveLength(1);
    });

    it('bounds the shared-mortgage month loop too', () => {
      const mortgage = createMockSharedMortgage();
      const months = calculateMortgageProjection(
        { mortgage, rates: [createMockMortgageRate({ effectiveDate: '2022-12', euriborRate: 3 })], costs: [], extraPayments: [], snapshots: [] },
        'NaN-NaN'
      );
      expect(months.length).toBeLessThanOrEqual(MAX_MONTH_ITERATIONS + 1);
    });
  });
});

