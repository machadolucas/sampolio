import { describe, it, expect } from 'vitest';
import { calculateMortgageProjection, type MortgageProjectionInput } from './mortgage-projection';
import { explainLoanMonth, findNextRateChange, formatDebitDay } from './mortgage-explain';
import {
  createMockSharedMortgage,
  createMockMortgageLoan,
  createMockMortgageRate,
  createMockMortgageCost,
  createMockMortgageActual,
  createMockMortgageExtraPayment,
} from '@/test/mocks';
import type { MortgageLoan } from '@/types';

// A synthetic €100k loan: debits on the 1st, resets on 15 December, €20
// insurance and a €3 invoicing fee.
function setup({
  loan: loanOverrides = {},
  rates = [['2026-06', 2.5], ['2027-02', 3.5]],
  ...rest
}: {
  loan?: Partial<MortgageLoan>;
  rates?: [string, number][];
  actuals?: MortgageProjectionInput['actuals'];
  extraPayments?: MortgageProjectionInput['extraPayments'];
} = {}) {
  const loan = createMockMortgageLoan({
    id: 'loan', initialPrincipal: 100000, startDate: '2026-06', originalTermMonths: 240, margin: 0.5, paymentDayOfMonth: 1, ...loanOverrides,
  });
  const months = calculateMortgageProjection(
    {
      mortgage: createMockSharedMortgage({ rateResetMonth: 12, rateResetDay: 15, loans: [loan] }),
      rates: rates.map(([effectiveDate, euriborRate]) => createMockMortgageRate({ effectiveDate, euriborRate })),
      costs: [
        createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan', effectiveDate: '2026-06', amount: 20 }),
        createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2026-06', amount: 3 }),
      ],
      extraPayments: [],
      snapshots: [],
      ...rest,
    },
    '2047-12'
  );
  const at = (yearMonth: string) => {
    const month = months.find((m) => m.yearMonth === yearMonth)!;
    return { row: month.loans[0], data: explainLoanMonth(month, month.loans[0], loan) };
  };
  return { months, at };
}

const ASP = { kind: 'asp' as const, aspSubsidy: { enabled: true, thresholdRate: 3.8, subsidyShare: 0.7, eligibilityYears: 10 } };

describe('explainLoanMonth', () => {
  it('always adds up to the charge and the new balance', () => {
    for (const { months, at } of [setup(), setup({ loan: ASP, rates: [['2026-06', 4.5], ['2027-02', 2.5]] })]) {
      for (const m of months) {
        const { row, data } = at(m.yearMonth);
        if (!data) continue;
        const p = data.payment;
        expect(p.interest + p.principal).toBeCloseTo(p.installment, 6);
        expect(p.installment - p.subsidy + p.extraPayment + p.insurance + p.invoicingFee).toBeCloseTo(row.monthlyCharge, 6);
        expect(p.owedBefore - p.principal - p.extraPayment).toBeCloseTo(p.owedAfter, 6);
        const segments = [...data.periods, ...data.catchUps.map((c) => c.segment)];
        expect(segments.reduce((sum, s) => sum + s.amount, 0)).toBeCloseTo(p.interest, 6);
        expect(data.strip.days).toHaveLength(row.periodDays);
      }
    }
  });

  it('explains a month where nothing moves', () => {
    const { data } = setup().at('2026-07');
    expect(data!.steps).toEqual(['days', 'interest', 'split']);
    expect(data!.strip.days).toHaveLength(30);
    expect(data!.strip.days).not.toContain('added');
    expect(data!.strip.sentence).toBe('Both charges fall on banking days, so nothing moves.');
  });

  it('marks the days a weekend adds', () => {
    const { strip } = setup().at('2026-08').data!;
    expect(strip).toMatchObject({ from: '2026-07-01', to: '2026-08-03' });
    expect(strip.days.filter((d) => d === 'added')).toHaveLength(2);
    expect(strip.sentence).toBe('1 August is a Saturday, so the bank charges on Mon 3 August. That adds 2 days of interest.');
  });

  it('names the holiday that moves a charge', () => {
    expect(setup().at('2027-01').data!.strip.sentence).toBe(
      "1 January is New Year's Day, so the bank charges on Mon 4 January. That adds 3 days of interest."
    );
  });

  it('says why the stretch after a late charge is short', () => {
    expect(setup().at('2026-09').data!.strip.sentence).toBe('The last charge came late, so this stretch is shorter and costs less.');
  });

  it('adds a step for the catch-up in the first month on a new rate', () => {
    const { at } = setup();
    const { data } = at('2027-02');
    expect(data!.steps).toEqual(['days', 'interest', 'catch-up', 'split']);
    expect(data!.resetDate).toBe('2026-12-15');
    expect(data!.catchUps).toHaveLength(1);
    expect(data!.catchUps[0]).toMatchObject({ oldRateDays: 14, segment: { days: 20, rate: 1 } });
    expect(at('2027-03').data!.steps).not.toContain('catch-up');
  });

  it('keeps an extra payment apart from the installment', () => {
    const { data } = setup({
      extraPayments: [createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-07', amount: 1000, mode: 'shorten-term' })],
    }).at('2026-07');
    expect(data!.payment.extraPayment).toBe(1000);
    expect(data!.payment.installment).toBeLessThan(1000);
  });

  it('shows a recorded extra payment, in the charge or paid on its own', () => {
    const extraPayments = [createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-07', amount: 1000, mode: 'shorten-term' })];
    const { row, data: forecast } = setup({ extraPayments }).at('2026-07');
    for (const repayment of [row.monthlyCharge, Math.round((row.monthlyCharge - 1000) * 100) / 100]) {
      const actuals = [createMockMortgageActual({ loanId: 'loan', yearMonth: '2026-07', remaining: row.endingPrincipal, repayment, interest: row.interestPaid, insurance: 20 })];
      const { data } = setup({ extraPayments, actuals }).at('2026-07');
      expect(data!.payment).toMatchObject({ extraPayment: 1000, installment: forecast!.payment.installment, subsidy: 0, charge: row.monthlyCharge });
      expect(data!.check).toEqual({ status: 'match' });
    }
  });

  it('shows an extra payment in the month it counts, when its own was recorded without it', () => {
    const extraPayments = [createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-07', amount: 1000, mode: 'shorten-term' })];
    const { row } = setup().at('2026-07');
    const actuals = [createMockMortgageActual({ loanId: 'loan', yearMonth: '2026-07', remaining: row.endingPrincipal, repayment: row.monthlyCharge, interest: row.interestPaid, insurance: 20 })];
    const { at } = setup({ extraPayments, actuals });
    expect(at('2026-07').data!.payment.extraPayment).toBe(0);
    const { payment } = at('2026-08').data!;
    expect(payment.extraPayment).toBe(1000);
    expect(payment.installment + payment.extraPayment + payment.insurance + payment.invoicingFee).toBeCloseTo(payment.charge, 6);
  });

  it('tells the end the payment was set for from the end after an extra payment', () => {
    const { at } = setup({
      extraPayments: [createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-09', amount: 20000, mode: 'shorten-term' })],
    });
    expect(at('2026-08').data!.term).toEqual({ clearsBy: '2046-05', endsIn: '2046-05' });
    const { clearsBy, endsIn } = at('2026-10').data!.term!;
    expect(clearsBy).toBe('2046-05');
    expect(endsIn < clearsBy).toBe(true);
    expect(at('2027-02').data!.term).toEqual({ clearsBy: endsIn, endsIn });
    expect(setup({ loan: { paymentMode: 'fixed-payment', currentMonthlyPayment: 700 } }).at('2026-07').data!.term).toBeNull();
  });

  it('says so when the count is only approximate', () => {
    const { data } = setup({ loan: { paymentDayOfMonth: undefined } }).at('2026-08');
    expect(data!.strip.from).toBeNull();
    expect(data!.strip.sentence).toContain('No payment day is set');
    expect(setup({ loan: { dayCount: '30E/360' } }).at('2026-08').data!.strip.sentence).toContain('every month as 30 days');
  });

  it('has nothing to explain once the loan is paid off', () => {
    expect(setup().at('2047-01').data).toBeNull();
  });
});

describe('the check on recorded months', () => {
  const forecast = setup().at('2026-07').row;
  const recorded = (changes: object = {}) =>
    createMockMortgageActual({
      loanId: 'loan', yearMonth: '2026-07', remaining: forecast.endingPrincipal, repayment: forecast.monthlyCharge,
      interest: forecast.interestPaid, insurance: 20, ...changes,
    });
  const checkOf = (...args: Parameters<typeof setup>) => setup(...args).at('2026-07').data!.check;

  it('passes when the bank and the rule agree, to the cent', () => {
    expect(checkOf({ actuals: [recorded()] })).toEqual({ status: 'match' });
    expect(checkOf({ actuals: [recorded({ interest: forecast.interestPaid + 0.01, remaining: forecast.endingPrincipal + 0.01 })] })).toEqual({ status: 'match' });
  });

  it('flags a month saved from an estimate', () => {
    const interest = Math.round((forecast.interestPaid + 8.32) * 100) / 100;
    expect(checkOf({ actuals: [recorded({ interest, remaining: forecast.endingPrincipal + 8.32 })] })).toEqual({
      status: 'differs', recorded: interest, rule: forecast.interestPaid,
    });
  });

  it('flags figures that do not add up to the charge', () => {
    expect(checkOf({ actuals: [recorded({ remaining: forecast.endingPrincipal - 50 })] }).status).toBe('differs');
  });

  it('has nothing to check on a forecast, a first payment or an approximate loan', () => {
    expect(checkOf().status).toBe('none');
    const first = setup({ actuals: [recorded({ yearMonth: '2026-06' })] }).at('2026-06').data!;
    expect(first.check.status).toBe('none');
    expect(checkOf({ actuals: [recorded()], loan: { paymentDayOfMonth: undefined } }).status).toBe('none');
  });

  it('accepts ASP interest recorded before or after the subsidy', () => {
    const asp = { loan: ASP, rates: [['2026-06', 4.5]] as [string, number][] };
    const row = setup(asp).at('2026-07').row;
    const base = { remaining: row.endingPrincipal, repayment: row.monthlyCharge, subsidy: row.subsidy };
    for (const interest of [row.interestPaid, row.interestAccrued]) {
      const { data } = setup({ ...asp, actuals: [recorded({ ...base, interest })] }).at('2026-07');
      expect(data!.check).toEqual({ status: 'match' });
      expect(data!.payment.subsidy).toBeCloseTo(row.subsidy, 6);
      expect(data!.payment.installment).toBeCloseTo(row.calc!.installment, 6);
    }
  });
});

describe('helpers', () => {
  it('finds the next rate change only', () => {
    const { months } = setup();
    expect(findNextRateChange(months, 'loan', '2026-08')).toBe('2027-02');
    expect(findNextRateChange(months, 'loan', '2027-02')).toBeNull();
  });
  it('formats a debit day with its weekday', () => {
    expect(formatDebitDay('2026-08-03')).toBe('Mon 3 August');
  });
});
