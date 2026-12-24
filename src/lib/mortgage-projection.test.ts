import { describe, it, expect } from 'vitest';
import {
  calculateMortgageProjection,
  getInterestDays,
  solveLevelPayment,
  getEffectiveAnnualRate,
  getEffectiveCost,
  getAspSubsidyRate,
  getPayoffMonth,
  getLoanPayoffMonth,
  getMemberPositionForMonth,
  type MortgageProjectionInput,
} from './mortgage-projection';
import {
  createMockSharedMortgage,
  createMockMortgageRate,
  createMockMortgageCost,
  createMockMortgageExtraPayment,
  createMockMortgageSnapshot,
  createMockMortgageLoan,
  createMockMortgageMember,
  createMockMortgageActual,
} from '@/test/mocks';
import type { MortgageActualEntry, MortgageExtraPayment, MortgageRateEntry } from '@/types';

// Four Euribor resets (stored EXCLUDING the 0.5% margin), one per November.
const RATES: MortgageRateEntry[] = [
  createMockMortgageRate({ effectiveDate: '2022-11', euriborRate: 3.0 }), // 3.5%
  createMockMortgageRate({ effectiveDate: '2023-11', euriborRate: 3.4 }), // 3.9%
  createMockMortgageRate({ effectiveDate: '2024-11', euriborRate: 2.6 }), // 3.1%
  createMockMortgageRate({ effectiveDate: '2025-11', euriborRate: 2.1 }), // 2.6%
];

function buildInput(overrides?: Partial<MortgageProjectionInput>): MortgageProjectionInput {
  return {
    mortgage: createMockSharedMortgage(),
    rates: RATES,
    costs: [
      createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2023-05', amount: 4 }),
      createMockMortgageCost({ type: 'service-fee', effectiveDate: '2023-05', amount: 2 }),
      createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan-asp', effectiveDate: '2023-07', amount: 21 }),
      createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan-regular', effectiveDate: '2023-07', amount: 24 }),
    ],
    extraPayments: [],
    snapshots: [],
    ...overrides,
  };
}

describe('mortgage-projection engine', () => {
  describe('interest days', () => {
    it('30E/360 always counts 30 days', () => {
      expect(getInterestDays({ dayCount: '30E/360' }, '2026-01', '2026-02')).toBe(30);
      expect(getInterestDays({ dayCount: '30E/360', paymentDayOfMonth: 1 }, '2026-07', '2026-08')).toBe(30);
    });
    it('actual/360 falls back to the calendar days of the period month', () => {
      expect(getInterestDays({ dayCount: 'actual/360' }, '2026-02', '2026-03')).toBe(31);
      expect(getInterestDays({ dayCount: 'actual/360' }, '2026-01', '2026-02')).toBe(28);
    });
    it('actual/360 counts real debit-to-debit days when a payment day is set', () => {
      const loan = { dayCount: 'actual/360', paymentDayOfMonth: 1 } as const;
      expect(getInterestDays(loan, '2026-06', '2026-07')).toBe(30); // 1 Jun → 1 Jul, not July's 31
      expect(getInterestDays(loan, '2026-07', '2026-08')).toBe(33); // 1 Aug is a Saturday → Mon 3 Aug
      expect(getInterestDays(loan, '2026-08', '2026-09')).toBe(29); // the late August debit shortens September
      expect(getInterestDays(loan, '2026-12', '2027-01')).toBe(34); // New Year's Day, then a weekend
    });
  });

  describe('level payment', () => {
    it('splits a zero-rate balance evenly over the term', () => {
      expect(solveLevelPayment(120000, 0, 0, Array(239).fill(30))).toBe(500);
    });
    it('is the closed-form annuity rounded up to the cent on 30-day months', () => {
      // 100000 @ 6%/yr over 360 months = 599.5505…
      expect(solveLevelPayment(100000, 6, 500, Array(359).fill(30))).toBe(599.56);
    });
    it('rises when the periods are longer than 30 days', () => {
      const flat = solveLevelPayment(100000, 4, 333.33, Array(239).fill(30));
      const actual = solveLevelPayment(100000, 4, 333.33, Array.from({ length: 239 }, (_, i) => (i % 2 ? 31 : 30)));
      expect(actual).toBeGreaterThan(flat);
    });
  });

  describe('rate & cost lookups', () => {
    it('picks the most recent effective rate and adds the margin', () => {
      expect(getEffectiveAnnualRate({ margin: 0.5 }, RATES, '2025-06')).toBeCloseTo(3.1, 6);
      expect(getEffectiveAnnualRate({ margin: 0.5 }, RATES, '2026-06')).toBeCloseTo(2.6, 6);
    });
    it('a fee change applies only from its effective month forward', () => {
      const costs = [
        createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2023-05', amount: 4 }),
        createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2026-01', amount: 5 }),
      ];
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2025-12')).toBe(4);
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2026-01')).toBe(5);
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2022-01')).toBe(0);
    });
  });

  describe('full schedule from genesis', () => {
    const months = calculateMortgageProjection(buildInput(), '2050-12');

    it('starts at genesis with the full borrowed balance', () => {
      expect(months[0].yearMonth).toBe('2023-05');
      expect(months[0].totalRemaining).toBeGreaterThan(217000);
      expect(months[0].totalRemaining).toBeLessThanOrEqual(220000);
    });

    it('every total equals the sum of its per-loan components', () => {
      for (const m of months) {
        const sumRemaining = m.loans.reduce((s, l) => s + l.endingPrincipal, 0);
        const sumInterest = m.loans.reduce((s, l) => s + l.interestPaid, 0);
        const sumInsurance = m.loans.reduce((s, l) => s + l.insurance, 0);
        expect(m.totalRemaining).toBeCloseTo(sumRemaining, 6);
        expect(m.totalInterest).toBeCloseTo(sumInterest, 6);
        expect(m.totalInsurance).toBeCloseTo(sumInsurance, 6);
        expect(m.principalPaidTotal).toBeCloseTo(220000 - m.totalRemaining, 4);
      }
    });

    it('balance decreases monotonically and pays off near the term', () => {
      const payoff = getPayoffMonth(months);
      expect(payoff).not.toBeNull();
      // ~25 years from the 2023 genesis → late 2040s.
      expect(payoff! >= '2046-01' && payoff! <= '2049-12').toBe(true);
    });

    it('remaining balance at 2026-06 sits in the expected band', () => {
      const june = months.find((m) => m.yearMonth === '2026-06')!;
      expect(june.totalRemaining).toBeGreaterThan(190000);
      expect(june.totalRemaining).toBeLessThan(210000);
    });
  });

  describe('ownership / equity identities', () => {
    const months = calculateMortgageProjection(buildInput(), '2050-12');

    it('each member stake is constant and the two stakes sum to the house price', () => {
      for (const m of months) {
        const sumStake = m.members.reduce((s, p) => s + p.stake, 0);
        expect(sumStake).toBeCloseTo(250000, 0);
        for (const p of m.members) {
          // equity == stake − liability, exactly
          expect(p.equity).toBeCloseTo(p.stake - p.liability, 6);
        }
      }
    });

    it('member stakes are ~€125k each (half the house)', () => {
      const first = months[0];
      for (const p of first.members) expect(p.stake).toBeCloseTo(125000, -2);
    });

    it('liability shrinks and ownership converges toward 50% at payoff', () => {
      const payoff = getPayoffMonth(months)!;
      const alex = getMemberPositionForMonth(months, 'alex', payoff)!;
      const sam = getMemberPositionForMonth(months, 'sam', payoff)!;
      expect(alex.liability).toBeCloseTo(0, 0);
      expect(sam.liability).toBeCloseTo(0, 0);
      expect(alex.ownershipPercent).toBeCloseTo(0.5, 2);
      expect(sam.ownershipPercent).toBeCloseTo(0.5, 2);
    });
  });

  describe('ASP subsidy', () => {
    it('is zero at sub-threshold rates (2.6% < 3.8%)', () => {
      const months = calculateMortgageProjection(buildInput(), '2030-12');
      const totalSubsidy = months.reduce((s, m) => s + m.totalSubsidy, 0);
      expect(totalSubsidy).toBe(0);
    });

    it('activates on the ASP loan when the rate exceeds 3.8%', () => {
      const mortgage = createMockSharedMortgage();
      mortgage.loans[0].aspSubsidy = {
        enabled: true,
        thresholdRate: 3.8,
        subsidyShare: 0.7,
        eligibilityYears: 10,
      };
      const rates = [createMockMortgageRate({ effectiveDate: '2022-11', euriborRate: 4.5 })]; // 5.0% total
      const months = calculateMortgageProjection(buildInput({ mortgage, rates }), '2026-12');
      const aspRow = months[2].loans.find((l) => l.loanId === 'loan-asp')!;
      const regularRow = months[2].loans.find((l) => l.loanId === 'loan-regular')!;
      // ASP gets a subsidy proportional to the rate above the threshold; regular never does.
      const expectedFraction = (5.0 - 3.8) / 5.0; // 0.24
      expect(aspRow.subsidy).toBeCloseTo(aspRow.interestAccrued * expectedFraction * 0.7, 1);
      expect(regularRow.subsidy).toBe(0);
      expect(getAspSubsidyRate(mortgage.loans[1], 5.0, 0)).toBe(0); // never for a regular loan
      expect(getAspSubsidyRate(mortgage.loans[0], 5.0, 120)).toBe(0); // nor after the 10-year window
    });
  });

  describe('extra payments', () => {
    it('shorten-term keeps the payment and finishes the loan earlier', () => {
      // Overall payoff is governed by whichever loan finishes last, so check the
      // targeted sub-loan's own payoff month.
      const loanPayoff = (months: ReturnType<typeof calculateMortgageProjection>, loanId: string) =>
        months.find((m) => (m.loans.find((l) => l.loanId === loanId)?.endingPrincipal ?? 1) <= 0.005)?.yearMonth ?? '9999-12';
      const base = calculateMortgageProjection(buildInput(), '2050-12');
      const withExtra = calculateMortgageProjection(
        buildInput({
          extraPayments: [
            createMockMortgageExtraPayment({ loanId: 'loan-regular', date: '2026-01', amount: 20000, mode: 'shorten-term' }),
          ],
        }),
        '2050-12'
      );
      expect(loanPayoff(withExtra, 'loan-regular') < loanPayoff(base, 'loan-regular')).toBe(true);
    });

    it('lower-payment keeps the term and reduces later installments', () => {
      const base = calculateMortgageProjection(buildInput(), '2050-12');
      const withExtra = calculateMortgageProjection(
        buildInput({
          extraPayments: [
            createMockMortgageExtraPayment({ loanId: 'loan-regular', date: '2026-01', amount: 20000, mode: 'lower-payment' }),
          ],
        }),
        '2050-12'
      );
      const baseRegAfter = base.find((m) => m.yearMonth === '2026-06')!.loans.find((l) => l.loanId === 'loan-regular')!;
      const lowerRegAfter = withExtra.find((m) => m.yearMonth === '2026-06')!.loans.find((l) => l.loanId === 'loan-regular')!;
      expect(lowerRegAfter.scheduledPayment).toBeLessThan(baseRegAfter.scheduledPayment);
    });
  });

  // A synthetic €100k loan over 240 months: 3 %, then 4 % from February 2027.
  describe('extra payments and rate changes', () => {
    const NEW_RATE: [string, number][] = [['2026-06', 2.5], ['2027-02', 3.5]];
    const extra = (over: Partial<MortgageExtraPayment> = {}) =>
      createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-09', amount: 20000, mode: 'shorten-term', ...over });
    const run = (
      extraPayments: MortgageExtraPayment[],
      { rates = NEW_RATE, actuals = [] as MortgageActualEntry[], subsidized = false, corrected = null as number | null } = {}
    ) => {
      const months = calculateMortgageProjection(
        {
          mortgage: createMockSharedMortgage({
            rateResetMonth: 12,
            rateResetDay: 15,
            loans: [
              createMockMortgageLoan({
                id: 'loan', initialPrincipal: 100000, startDate: '2026-06', originalTermMonths: 240, margin: 0.5, paymentDayOfMonth: 1,
                ...(subsidized && { kind: 'asp' as const, aspSubsidy: { enabled: true, thresholdRate: 3.8, subsidyShare: 0.7, eligibilityYears: 10 } }),
              }),
            ],
          }),
          rates: rates.map(([effectiveDate, euriborRate]) => createMockMortgageRate({ effectiveDate, euriborRate })),
          costs: [
            createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan', effectiveDate: '2026-06', amount: 20 }),
            createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2026-06', amount: 4 }),
          ],
          extraPayments,
          snapshots: corrected === null ? [] : [createMockMortgageSnapshot({ loanId: 'loan', yearMonth: '2026-10', actualBalance: corrected })],
          actuals,
        },
        '2050-12'
      );
      const at = (ym: string) => months.find((m) => m.yearMonth === ym)!.loans[0];
      return { at, ends: months.find((m) => m.loans[0].endingPrincipal === 0)!.yearMonth };
    };
    /** The month as the reconcile dialog saves it: the forecast's own figures, unless changed. */
    const recorded = (forecast: ReturnType<typeof run>, over: Partial<MortgageActualEntry> = {}, yearMonth = '2026-09') => {
      const row = forecast.at(yearMonth);
      return createMockMortgageActual({
        loanId: 'loan', yearMonth, remaining: row.endingPrincipal, repayment: row.monthlyCharge,
        interest: row.interestPaid, insurance: row.insurance, subsidy: row.subsidy, ...over,
      });
    };
    const ORIGINAL_END = '2046-05'; // 240th payment

    it('keeps the earlier end when the rate changes later', () => {
      const steady = run([extra()], { rates: [['2026-06', 2.5]] });
      const changed = run([extra()]);
      expect(steady.ends < ORIGINAL_END).toBe(true);
      expect(changed.ends).toBe(steady.ends);
      // Until the change the installment stays; then it is the smallest that still ends in time.
      expect(changed.at('2026-10').scheduledPayment).toBe(run([]).at('2026-10').scheduledPayment);
      expect(changed.at('2027-01').scheduledPayment).toBe(changed.at('2026-08').scheduledPayment);
      expect(changed.at('2027-02').scheduledPayment).toBeGreaterThan(changed.at('2027-01').scheduledPayment);
      expect(changed.at(changed.ends).scheduledPayment).toBeLessThanOrEqual(changed.at('2027-02').scheduledPayment);
    });

    it('keeps it through every later rate change, up or down', () => {
      const { ends } = run([extra()], { rates: [['2026-06', 2.5]] });
      expect(run([extra()], { rates: [...NEW_RATE, ['2028-02', 1.5], ['2029-02', 4.5]] }).ends).toBe(ends);
    });

    it('adds up several extra payments', () => {
      const one = run([extra()]).ends;
      const two = run([extra(), extra({ date: '2028-03', amount: 10000 })]).ends;
      expect(two < one).toBe(true);
      expect(run([extra(), extra({ date: '2028-03', amount: 10000 })], { rates: [...NEW_RATE, ['2029-02', 1.5]] }).ends).toBe(two);
    });

    it('lower-payment keeps the end it finds, original or already earlier', () => {
      expect(run([extra({ mode: 'lower-payment' })]).ends).toBe(ORIGINAL_END);
      const shorter = run([extra()]);
      const both = run([extra(), extra({ date: '2026-11', amount: 5000, mode: 'lower-payment' })]);
      expect(both.ends).toBe(shorter.ends);
      expect(both.at('2026-12').scheduledPayment).toBeLessThan(shorter.at('2026-12').scheduledPayment);
    });

    it('splits the effect when both kinds fall in one month, in any order', () => {
      const lower = extra({ amount: 5000, mode: 'lower-payment' });
      const shorter = run([extra()]);
      for (const both of [run([extra(), lower]), run([lower, extra()])]) {
        expect(both.ends).toBe(shorter.ends);
        expect(both.at('2026-10').scheduledPayment).toBeLessThan(shorter.at('2026-10').scheduledPayment);
      }
    });

    it('ends the loan when the extra payment covers the rest', () => {
      const { at, ends } = run([extra({ amount: 500000 })]);
      expect(ends).toBe('2026-09');
      expect(at('2026-10').monthlyCharge).toBe(0);
    });

    it('stays the same once the month is recorded, with or without the extra payment in the charge', () => {
      for (const mode of ['shorten-term', 'lower-payment'] as const) {
        const forecast = run([extra({ mode })]);
        const charge = forecast.at('2026-09').monthlyCharge;
        for (const repayment of [charge, Math.round((charge - 20000) * 100) / 100]) {
          const after = run([extra({ mode })], { actuals: [recorded(forecast, { repayment })] });
          expect(after.at('2026-09')).toMatchObject({
            isActual: true, extraPayment: 20000, monthlyCharge: repayment, scheduledPayment: forecast.at('2026-09').scheduledPayment,
          });
          for (const ym of ['2026-10', '2027-02', '2040-01']) {
            expect(after.at(ym).scheduledPayment, `${mode} ${ym}`).toBe(forecast.at(ym).scheduledPayment);
          }
          expect(after.ends).toBe(forecast.ends);
        }
      }
    });

    it('reads a recorded month with state support the same way', () => {
      const options = { rates: [['2026-06', 4.5], ['2027-02', 4]] as [string, number][], subsidized: true };
      const forecast = run([extra()], options);
      expect(forecast.at('2026-09').subsidy).toBeGreaterThan(0);
      const after = run([extra()], { ...options, actuals: [recorded(forecast)] });
      expect(after.at('2026-10').scheduledPayment).toBe(forecast.at('2026-10').scheduledPayment);
      expect(after.ends).toBe(forecast.ends);
    });

    // Paid after September's charge was recorded, so September's figures can't show it.
    describe('when its own month is recorded without it', () => {
      const without = run([]);
      const september = recorded(without);
      const counted = run([extra()], { actuals: [september] });

      it('counts from the next month, without charging it again', () => {
        expect(counted.at('2026-09')).toMatchObject({ extraPayment: 0, endingPrincipal: september.remaining });
        expect(counted.at('2026-10')).toMatchObject({
          extraPayment: 20000, startingPrincipal: september.remaining, monthlyCharge: without.at('2026-10').monthlyCharge,
        });
        expect(counted.at('2026-10').endingPrincipal).toBeCloseTo(without.at('2026-10').endingPrincipal - 20000, 2);
        expect(counted.ends < ORIGINAL_END).toBe(true);
        expect(counted.ends).toBe(run([extra()], { actuals: [september], rates: [['2026-06', 2.5]] }).ends);
      });

      it('is found in the next month once that is recorded too', () => {
        const after = run([extra()], { actuals: [september, recorded(counted, {}, '2026-10')] });
        expect(after.at('2026-10')).toMatchObject({ isActual: true, extraPayment: 20000 });
        for (const ym of ['2026-11', '2027-02']) expect(after.at(ym).scheduledPayment).toBe(counted.at(ym).scheduledPayment);
        expect(after.ends).toBe(counted.ends);
      });

      it('is dropped when the next recorded month does not show it either', () => {
        const after = run([extra()], { actuals: [september, recorded(without, {}, '2026-10')] });
        for (const ym of ['2026-10', '2026-11']) expect(after.at(ym).extraPayment).toBe(0);
        expect(after.at('2026-11').endingPrincipal).toBe(without.at('2026-11').endingPrincipal);
        expect(after.ends).toBe(ORIGINAL_END);
      });

      it('is told apart from an extra payment of the next month', () => {
        const october = extra({ date: '2026-10', amount: 5000 });
        const both = run([extra(), october], { actuals: [september] });
        expect(both.at('2026-10').extraPayment).toBe(25000);
        expect(both.at('2026-10').monthlyCharge).toBeCloseTo(without.at('2026-10').monthlyCharge + 5000, 2);
        const allShown = run([extra(), october], { actuals: [september, recorded(both, {}, '2026-10')] });
        expect(allShown.at('2026-10').extraPayment).toBe(25000);
        expect(allShown.ends).toBe(both.ends);
        const onlyOctober = recorded(run([october]), {}, '2026-10');
        expect(run([extra(), october], { actuals: [september, onlyOctober] }).at('2026-10').extraPayment).toBe(5000);
      });

      it('does not come off a corrected balance a second time', () => {
        const after = run([extra()], { actuals: [september], corrected: 79000 });
        expect(after.at('2026-10')).toMatchObject({ startingPrincipal: 79000, extraPayment: 0 });
      });
    });

    // Never entered, or deleted again: the bank's figures still show it.
    describe('when recorded figures show a payment that is not saved', () => {
      const forecast = run([extra()]);
      const august = recorded(forecast, {}, '2026-08');
      const charge = forecast.at('2026-09').monthlyCharge;

      it.each([['in the charge', charge], ['paid on its own', Math.round((charge - 20000) * 100) / 100]])(
        'keeps it out of the installment, %s',
        (_, repayment) => {
          const { at, ends } = run([], { actuals: [august, recorded(forecast, { repayment })] });
          expect(at('2026-09')).toMatchObject({ extraPayment: 20000, monthlyCharge: repayment, endingPrincipal: forecast.at('2026-09').endingPrincipal });
          expect(at('2026-10').scheduledPayment).toBe(forecast.at('2026-08').scheduledPayment);
          expect(ends).toBe(ORIGINAL_END); // nothing says the loan should end sooner
        }
      );

      it('goes by the recorded amount when the saved one has a typo', () => {
        const typo = extra({ amount: 2000 });
        for (const repayment of [charge, Math.round((charge - 20000) * 100) / 100]) {
          const { at, ends } = run([typo], { actuals: [august, recorded(forecast, { repayment })] });
          expect(at('2026-09').extraPayment).toBe(20000);
          expect(at('2026-10').scheduledPayment).toBe(forecast.at('2026-10').scheduledPayment);
          expect(ends).toBe(forecast.ends);
        }
      });

      it('still takes over an installment the bank really changed', () => {
        const raised = (yearMonth: string, installment: number) => {
          const row = forecast.at(yearMonth);
          return recorded(forecast, { repayment: installment + 24, remaining: Math.round((row.startingPrincipal + row.interestPaid - installment) * 100) / 100 }, yearMonth);
        };
        // A higher rate that isn't entered yet, and the first full payment after interest-only months.
        expect(run([], { actuals: [august, raised('2026-09', 760)] }).at('2026-10').scheduledPayment).toBe(760);
        const interestOnly = recorded(forecast, { repayment: forecast.at('2026-07').interestPaid + 24, remaining: forecast.at('2026-07').startingPrincipal }, '2026-07');
        const full = run([], { actuals: [interestOnly] });
        expect(full.at('2026-08').scheduledPayment).toBeLessThan(300);
        expect(run([], { actuals: [interestOnly, recorded(full, { repayment: 584.5, remaining: 99400 }, '2026-08')] }).at('2026-09').scheduledPayment).toBe(560.5);
      });

      it('does not take the interest of a steep rate rise for one', () => {
        // 1 % to 7 %: with the catch-up, February's interest is more than the whole installment.
        const rates: [string, number][] = [['2026-06', 0.5], ['2027-02', 6.5]];
        const steep = run([], { rates });
        expect(steep.at('2027-02').principalPaid).toBe(0);
        const months = ['2026-12', '2027-01', '2027-02'].map((ym) => recorded(steep, {}, ym));
        expect(run([], { rates, actuals: months }).at('2027-02').extraPayment).toBe(0);
      });

      it('follows the bank when the terms saved here are off', () => {
        // The real loan runs 90 months, not 240, so the bank charges more than twice the rule's installment.
        let balance = 100000;
        const actuals = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02'].map((yearMonth) => {
          const interest = Math.round(balance * 0.25) / 100;
          balance = Math.round((balance - (1240 - interest)) * 100) / 100;
          return createMockMortgageActual({ loanId: 'loan', yearMonth, remaining: balance, repayment: 1264, interest, insurance: 20 });
        });
        const { at } = run([], { actuals });
        for (const { yearMonth } of actuals) expect(at(yearMonth), yearMonth).toMatchObject({ extraPayment: 0, scheduledPayment: 1240 });
        expect(at('2027-03').scheduledPayment).toBe(1240);
      });

      it('does not take a corrected forecast for an extra payment', () => {
        // Nothing before September is recorded, so the gap can be older than September.
        const after = run([], { actuals: [recorded(run([]), { remaining: 95000 })] });
        expect(after.at('2026-09').extraPayment).toBe(0);
      });
    });

    it('names the saved payments a month counts', () => {
      const ids = (r: ReturnType<typeof run>, ym: string) => r.at(ym).calc!.extraPaymentIds;
      const payment = extra();
      const planned = run([payment]);
      expect([ids(planned, '2026-08'), ids(planned, '2026-09'), ids(planned, '2026-10')]).toEqual([[], [payment.id], []]);
      const later = run([payment], { actuals: [recorded(run([]))] });
      expect([ids(later, '2026-09'), ids(later, '2026-10')]).toEqual([[], [payment.id]]);
      const dropped = run([payment], { actuals: [recorded(run([])), recorded(run([]), {}, '2026-10')] });
      expect([ids(dropped, '2026-09'), ids(dropped, '2026-10'), ids(dropped, '2026-11')]).toEqual([[], [], []]);
    });

    it('says which end the installment was set for', () => {
      const { at, ends } = run([extra()]);
      expect(at('2026-08').calc!.term).toEqual({ clearsBy: ORIGINAL_END, endsIn: ORIGINAL_END });
      expect(at('2026-09').calc!.term).toEqual({ clearsBy: ORIGINAL_END, endsIn: ends });
      expect(at('2027-01').calc!.term).toEqual({ clearsBy: ORIGINAL_END, endsIn: ends });
      expect(at('2027-02').calc!.term).toEqual({ clearsBy: ends, endsIn: ends });
    });
  });

  describe('drift re-anchor', () => {
    it('re-bases the loan balance from a snapshot month, leaving earlier months untouched', () => {
      const base = calculateMortgageProjection(buildInput(), '2030-12');
      const drifted = calculateMortgageProjection(
        buildInput({
          snapshots: [
            createMockMortgageSnapshot({ loanId: 'loan-regular', yearMonth: '2025-06', actualBalance: 120000 }),
          ],
        }),
        '2030-12'
      );
      const before = '2025-01';
      expect(drifted.find((m) => m.yearMonth === before)!.totalRemaining).toBeCloseTo(
        base.find((m) => m.yearMonth === before)!.totalRemaining,
        4
      );
      // From the snapshot on, the regular loan starts at the observed 120000.
      const at = drifted.find((m) => m.yearMonth === '2025-06')!.loans.find((l) => l.loanId === 'loan-regular')!;
      expect(at.startingPrincipal).toBeCloseTo(120000, 6);
    });
  });


  it('finds the last payment of each sub-loan, also when one starts later', () => {
    const loans = [
      createMockMortgageLoan({ id: 'long', initialPrincipal: 10000, startDate: '2026-01', originalTermMonths: 24 }),
      createMockMortgageLoan({ id: 'late', initialPrincipal: 5000, startDate: '2026-04', originalTermMonths: 12 }),
    ];
    const months = calculateMortgageProjection({ mortgage: createMockSharedMortgage({ loans }), rates: RATES, costs: [], extraPayments: [], snapshots: [] }, '2029-01');
    expect(getLoanPayoffMonth(months, 'long')).toBe('2027-12');
    expect(getLoanPayoffMonth(months, 'late')).toBe('2027-03'); // not January 2026, before it starts
    expect(getLoanPayoffMonth(months.slice(0, 6), 'late')).toBeNull();
  });

  describe('payoff month and fees after payoff', () => {
    // One €1,000 loan at 0% paying a fixed €600/month: €600 in Jan, €400 left for Feb.
    const mortgage = createMockSharedMortgage({
      loans: [
        createMockMortgageLoan({
          id: 'loan-small',
          initialPrincipal: 1000,
          startDate: '2026-01',
          originalTermMonths: 12,
          paymentMode: 'fixed-payment',
          currentMonthlyPayment: 600,
          margin: 0,
          dayCount: '30E/360',
        }),
      ],
      members: [
        createMockMortgageMember({ userId: 'alex', name: 'Alex', loanSharePercent: 0.5 }),
        createMockMortgageMember({ userId: 'sam', name: 'Sam', email: 'sam@example.com', role: 'member', loanSharePercent: 0.5 }),
      ],
    });
    const months = calculateMortgageProjection(
      {
        mortgage,
        rates: [createMockMortgageRate({ effectiveDate: '2025-12', euriborRate: 0 })],
        costs: [
          createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2026-01', amount: 5 }),
          createMockMortgageCost({ type: 'service-fee', effectiveDate: '2026-01', amount: 2 }),
        ],
        extraPayments: [],
        snapshots: [],
      },
      '2026-06'
    );
    const at = (ym: string) => months.find((m) => m.yearMonth === ym)!;

    it('charges only the remaining balance plus interest in the payoff month', () => {
      const feb = at('2026-02').loans[0];
      expect(at('2026-01').loans[0].scheduledPayment).toBeCloseTo(600, 6);
      expect(feb.scheduledPayment).toBeCloseTo(400, 6);
      expect(feb.principalPaid).toBeCloseTo(400, 6);
      expect(feb.monthlyCharge).toBeCloseTo(405, 6); // 400 + invoicing fee
      const alex = at('2026-02').members.find((p) => p.userId === 'alex')!;
      expect(alex.monthlyDeposit).toBeCloseTo(0.5 * 405 + 2, 6);
    });

    it('stops the invoicing and service fees once every loan is paid off', () => {
      for (const ym of ['2026-03', '2026-04', '2026-06']) {
        const m = at(ym);
        expect(m.totalRemaining).toBe(0);
        expect(m.serviceFee).toBe(0);
        expect(m.invoicingFee).toBe(0);
        for (const p of m.members) expect(p.monthlyDeposit).toBe(0);
      }
    });
  });

  // A synthetic €100k loan that debits on the 1st, with a yearly reset on
  // 15 December whose new rate reaches the installment in February.
  describe("the bank's calendar and rate resets", () => {
    const aspSubsidy = { enabled: true, thresholdRate: 3.8, subsidyShare: 0.7, eligibilityYears: 10 };
    const project = (
      rates: [string, number][],
      { loan = {}, actuals = [] as MortgageProjectionInput['actuals'], resetDay = 15 } = {}
    ) => {
      const months = calculateMortgageProjection(
        {
          mortgage: createMockSharedMortgage({
            rateResetMonth: 12,
            rateResetDay: resetDay,
            loans: [
              createMockMortgageLoan({
                id: 'loan', initialPrincipal: 100000, startDate: '2026-06', originalTermMonths: 240, margin: 0.5, paymentDayOfMonth: 1, ...loan,
              }),
            ],
          }),
          rates: rates.map(([effectiveDate, euriborRate]) => createMockMortgageRate({ effectiveDate, euriborRate })),
          costs: [],
          extraPayments: [],
          snapshots: [],
          actuals,
        },
        '2050-12'
      );
      return (ym: string) => months.find((m) => m.yearMonth === ym)!.loans[0];
    };
    const cents = (n: number) => Math.round(n * 100) / 100;

    it('rolls debits to a banking day and charges the extra days', () => {
      const at = project([['2026-06', 2.5]]);
      const aug = at('2026-08');
      expect(aug.calc).toMatchObject({ nominalDebit: '2026-08-01', debit: '2026-08-03', nominalDayOff: 'weekend' });
      expect(aug.periodDays).toBe(33);
      expect(aug.interestPaid).toBe(cents((aug.startingPrincipal * 0.03 * 33) / 360));
      expect(at('2027-01').calc).toMatchObject({ debit: '2027-01-04', nominalDayOff: "New Year's Day" });
    });

    it('keeps every figure in whole cents', () => {
      const at = project([['2026-06', 2.5], ['2027-02', 3.1]]);
      for (const ym of ['2026-06', '2027-02', '2031-07', '2040-10']) {
        const r = at(ym);
        for (const value of [r.interestPaid, r.principalPaid, r.scheduledPayment, r.endingPrincipal]) {
          expect(value).toBe(cents(value));
        }
        expect(cents(r.startingPrincipal - r.principalPaid)).toBe(r.endingPrincipal);
      }
    });

    it('pays off exactly at maturity with a last installment no larger than the rest', () => {
      const at = project([['2026-06', 2.5], ['2027-02', 3.1]]);
      const last = at('2046-05'); // 240th payment
      expect(last.endingPrincipal).toBe(0);
      expect(at('2046-04').endingPrincipal).toBeGreaterThan(0);
      expect(last.scheduledPayment).toBeLessThanOrEqual(at('2046-04').scheduledPayment);
      expect(at('2046-04').scheduledPayment - last.scheduledPayment).toBeLessThan(5);
    });

    it('catches up the days between the reset date and the last old-rate payment', () => {
      const at = project([['2026-06', 2.5], ['2027-02', 3.5]]);
      const feb = at('2027-02');
      expect(feb.calc!.resetDate).toBe('2026-12-15');
      // January was charged at 3 %; 15 Dec → 4 Jan is 20 days at 4 % − 3 %.
      expect(feb.calc!.segments).toEqual([
        { kind: 'period', periodFrom: '2027-01-04', from: '2027-01-04', to: '2027-02-01', days: 28, rate: 4, balance: feb.startingPrincipal, amount: cents((feb.startingPrincipal * 0.04 * 28) / 360) },
        { kind: 'catch-up', periodFrom: '2026-12-01', from: '2026-12-15', to: '2027-01-04', days: 20, rate: 1, balance: at('2027-01').startingPrincipal, amount: cents((at('2027-01').startingPrincipal * 0.01 * 20) / 360) },
      ]);
      expect(feb.interestPaid).toBe(cents(feb.calc!.segments[0].amount + feb.calc!.segments[1].amount));
      expect(at('2027-03').calc!.segments).toHaveLength(1); // one time only
      expect(feb.scheduledPayment).toBe(at('2027-03').scheduledPayment); // the installment doesn't move
    });

    it('gives interest back when the rate falls', () => {
      const feb = project([['2026-06', 2.5], ['2027-02', 1.5]])('2027-02');
      expect(feb.calc!.segments[1].amount).toBeLessThan(0);
    });

    it('splits the period when the new rate starts inside it', () => {
      const jan = project([['2026-06', 2.5], ['2027-01', 3.5]])('2027-01');
      expect(jan.calc!.segments.map((s) => [s.kind, s.days, s.rate])).toEqual([
        ['period', 14, 3],
        ['period', 20, 4],
      ]);
    });

    it('does not catch up a rate entered off the yearly cycle', () => {
      const sep = project([['2026-06', 2.5], ['2027-09', 3.5]])('2027-09');
      expect(sep.calc!.segments).toHaveLength(1);
      expect(sep.calc!.resetDate).toBeNull();
    });

    it('an ASP subsidy lowers the charge without paying the loan off faster', () => {
      const rates: [string, number][] = [['2026-06', 4.5]]; // 5 %, above the 3.8 % threshold
      const asp = project(rates, { loan: { kind: 'asp', aspSubsidy } })('2026-07');
      const plain = project(rates)('2026-07');
      expect(asp.subsidy).toBeGreaterThan(0);
      expect(asp.principalPaid).toBe(plain.principalPaid);
      expect(asp.endingPrincipal).toBe(plain.endingPrincipal);
      expect(asp.scheduledPayment).toBe(cents(plain.scheduledPayment - asp.subsidy));
    });

    it('takes back subsidy for the caught-up days when the rate drops below the threshold', () => {
      const at = project([['2026-06', 4.5], ['2027-02', 2.5]], { loan: { kind: 'asp', aspSubsidy } });
      expect(at('2027-02').subsidy).toBe(-cents((at('2027-01').startingPrincipal * 0.0084 * 20) / 360));
      expect(at('2027-02').scheduledPayment).toBeGreaterThan(at('2027-03').scheduledPayment);
      expect(at('2027-03').subsidy).toBe(0);
    });

    it('keeps what the bank recorded, and what the rule gives beside it', () => {
      const actual = createMockMortgageActual({ loanId: 'loan', yearMonth: '2026-06', remaining: 99700, repayment: 560, interest: 260, insurance: 0 });
      const june = project([['2026-06', 2.5]], { actuals: [actual] })('2026-06');
      expect(june.interestPaid).toBe(260);
      expect(june.calc!.interest).toBe(cents((100000 * 0.03 * 28) / 360)); // May Day is a Friday, so 4 May → 1 Jun
    });

    it('adds the subsidy back when carrying a recorded installment forward', () => {
      const actual = createMockMortgageActual({ loanId: 'loan', yearMonth: '2026-06', remaining: 99700, repayment: 650, interest: 350, insurance: 0, subsidy: 50 });
      const july = project([['2026-06', 4.5]], { loan: { kind: 'asp', aspSubsidy }, actuals: [actual] })('2026-07');
      expect(july.calc!.installment).toBe(700);
    });
  });
});
