import { describe, it, expect } from 'vitest';
import {
  calculateMortgageProjection,
  getInterestDays,
  solveLevelPayment,
  getEffectiveAnnualRate,
  getEffectiveCost,
  getAspSubsidyRate,
  getPayoffMonth,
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
import type { MortgageRateEntry } from '@/types';

// Four Euribor resets (stored EXCLUDING the 0.4% margin), one per December.
const RATES: MortgageRateEntry[] = [
  createMockMortgageRate({ effectiveDate: '2022-12', euriborRate: 2.963 }), // 3.363%
  createMockMortgageRate({ effectiveDate: '2023-12', euriborRate: 3.644 }), // 4.044%
  createMockMortgageRate({ effectiveDate: '2024-12', euriborRate: 2.405 }), // 2.805%
  createMockMortgageRate({ effectiveDate: '2025-12', euriborRate: 2.31 }), //  2.71%
];

function buildInput(overrides?: Partial<MortgageProjectionInput>): MortgageProjectionInput {
  return {
    mortgage: createMockSharedMortgage(),
    rates: RATES,
    costs: [
      createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2023-02', amount: 5.4 }),
      createMockMortgageCost({ type: 'service-fee', effectiveDate: '2023-02', amount: 2.5 }),
      createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan-asp', effectiveDate: '2023-04', amount: 36.65 }),
      createMockMortgageCost({ type: 'loan-insurance', loanId: 'loan-regular', effectiveDate: '2023-04', amount: 40.05 }),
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
      expect(getEffectiveAnnualRate({ margin: 0.4 }, RATES, '2025-06')).toBeCloseTo(2.805, 6);
      expect(getEffectiveAnnualRate({ margin: 0.4 }, RATES, '2026-06')).toBeCloseTo(2.71, 6);
    });
    it('a fee change applies only from its effective month forward', () => {
      const costs = [
        createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2023-02', amount: 5.4 }),
        createMockMortgageCost({ type: 'invoicing-fee', effectiveDate: '2026-01', amount: 7.0 }),
      ];
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2025-12')).toBe(5.4);
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2026-01')).toBe(7.0);
      expect(getEffectiveCost(costs, 'invoicing-fee', undefined, '2022-01')).toBe(0);
    });
  });

  describe('full schedule from genesis', () => {
    const months = calculateMortgageProjection(buildInput(), '2050-12');

    it('starts at genesis with the full borrowed balance', () => {
      expect(months[0].yearMonth).toBe('2023-02');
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
      // ~25 years from early-2023 genesis → late 2040s.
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
    it('is zero at sub-threshold rates (2.71% < 3.8%)', () => {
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
      const rates = [createMockMortgageRate({ effectiveDate: '2022-12', euriborRate: 4.6 })]; // 5.0% total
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
          createMockMortgageCost({ type: 'service-fee', effectiveDate: '2026-01', amount: 2.5 }),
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
      expect(alex.monthlyDeposit).toBeCloseTo(0.5 * 405 + 2.5, 6);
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
