/**
 * Turns one loan-month of the mortgage schedule into the steps of the "How is
 * this calculated?" explainer: counting days, working out interest, catching up
 * a new rate, and splitting the payment.
 *
 * Pure and client-safe. Every figure comes from the engine's row (`calc`), so
 * the explanation can't disagree with the ledger. Amounts are returned as
 * numbers; the component formats them, which keeps demo masking in one place.
 */

import { addDays, format, isWeekend, parseISO } from 'date-fns';
import type {
  MortgageInstallmentTerm,
  MortgageInterestSegment,
  MortgageLoan,
  MortgageLoanProjectionMonth,
  MortgageProjectionMonth,
  YearMonth,
} from '@/types';
import { daysBetween, getDebitDate } from './banking-days';
import { addMonths } from './projection';
import { formatDayMonth } from './constants';

export type ExplainStep = 'days' | 'interest' | 'catch-up' | 'split';

export type DayKind = 'weekday' | 'weekend' | 'added';

export interface DayStrip {
  /** One entry per day of interest, in order. */
  days: DayKind[];
  from: string | null; // YYYY-MM-DD; null when the dates are only approximate
  to: string | null;
  sentence: string;
}

export interface CatchUpPart {
  segment: MortgageInterestSegment;
  /** Days of the same period before the new rate started, which stay as charged. */
  oldRateDays: number;
}

export type RuleCheck =
  | { status: 'match' }
  | { status: 'differs'; recorded: number; rule: number }
  /** Nothing recorded yet, or the rule can't be applied (no payment day, first payment). */
  | { status: 'none' };

export interface LoanMonthExplanation {
  steps: ExplainStep[];
  strip: DayStrip;
  /** The stretches of this period; two when the new rate starts inside it. */
  periods: MortgageInterestSegment[];
  catchUps: CatchUpPart[];
  resetDate: string | null;
  payment: {
    installment: number;
    interest: number; // before any subsidy
    principal: number;
    extraPayment: number;
    subsidy: number;
    insurance: number;
    invoicingFee: number;
    charge: number;
    owedBefore: number;
    owedAfter: number;
    /** 0–1, interest's part of the installment. */
    interestFraction: number;
  };
  term: MortgageInstallmentTerm | null;
  check: RuleCheck;
}

/** A recorded cent of difference is the bank's own rounding, not an error. */
const CENT = 0.01 + 1e-6;

const cents = (n: number) => Math.round(n * 100) / 100;
const weekday = (iso: string) => format(parseISO(iso), 'EEEE');
const count = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** "Mon 3 August" */
export function formatDebitDay(iso: string): string {
  return `${format(parseISO(iso), 'EEE')} ${formatDayMonth(iso)}`;
}

function describeDays(
  row: MortgageLoanProjectionMonth,
  loan: Pick<MortgageLoan, 'dayCount' | 'paymentDayOfMonth'>,
  yearMonth: YearMonth,
  addedDays: number
): string {
  const calc = row.calc!;
  if (loan.dayCount === '30E/360') return 'This loan counts every month as 30 days, however long it is.';
  if (!calc.usesDebitDates) {
    return `No payment day is set, so this counts the ${count(row.periodDays)} of the calendar month. Your bank's count can differ a little.`;
  }
  if (calc.nominalDayOff && addedDays > 0) {
    const why = calc.nominalDayOff === 'weekend' ? `a ${weekday(calc.nominalDebit)}` : calc.nominalDayOff;
    return `${formatDayMonth(calc.nominalDebit)} is ${why}, so the bank charges on ${formatDebitDay(calc.debit)}. That adds ${count(addedDays)} of interest.`;
  }
  const previous = getDebitDate(addMonths(yearMonth, -1), loan.paymentDayOfMonth!);
  if (previous.debit.getTime() !== previous.nominal.getTime()) {
    return 'The last charge came late, so this stretch is shorter and costs less.';
  }
  return 'Both charges fall on banking days, so nothing moves.';
}

function buildStrip(
  row: MortgageLoanProjectionMonth,
  loan: Pick<MortgageLoan, 'dayCount' | 'paymentDayOfMonth'>,
  yearMonth: YearMonth
): DayStrip {
  const calc = row.calc!;
  if (!calc.usesDebitDates) {
    return {
      days: Array.from({ length: row.periodDays }, () => 'weekday'),
      from: null,
      to: null,
      sentence: describeDays(row, loan, yearMonth, 0),
    };
  }
  const periods = calc.segments.filter((s) => s.kind === 'period');
  const from = periods[0].from;
  const start = parseISO(from);
  const nominal = parseISO(calc.nominalDebit);
  const days = Array.from({ length: row.periodDays }, (_, i): DayKind => {
    const day = addDays(start, i);
    if (day >= nominal) return 'added';
    return isWeekend(day) ? 'weekend' : 'weekday';
  });
  const addedDays = days.filter((d) => d === 'added').length;
  return { days, from, to: calc.debit, sentence: describeDays(row, loan, yearMonth, addedDays) };
}

/**
 * Explain a loan-month, or null when the loan isn't running in it.
 *
 * Recorded months show the bank's own figures. Its "interest" may have been
 * recorded before or after the ASP subsidy, so the reading nearest the rule is
 * used, and the subsidy is what makes the parts add up to the charge.
 */
export function explainLoanMonth(
  month: Pick<MortgageProjectionMonth, 'yearMonth'>,
  row: MortgageLoanProjectionMonth | undefined,
  loan: Pick<MortgageLoan, 'kind' | 'dayCount' | 'paymentDayOfMonth' | 'aspSubsidy'>
): LoanMonthExplanation | null {
  const calc = row?.calc;
  if (!row || !calc) return null;

  let interest = calc.interest;
  let subsidy = calc.subsidy;
  const principal = cents(row.principalPaid - row.extraPayment);
  if (row.isActual) {
    const afterSubsidy = cents(row.interestPaid + row.subsidy);
    interest =
      Math.abs(row.interestPaid - calc.interest) <= Math.abs(afterSubsidy - calc.interest)
        ? row.interestPaid
        : afterSubsidy;
    subsidy = cents(principal + interest - row.scheduledPayment);
  }
  const installment = cents(principal + interest);

  let check: RuleCheck = { status: 'none' };
  if (row.isActual && calc.usesDebitDates && !calc.isFirstPayment) {
    // Without an ASP subsidy the parts must add up to the charge by themselves.
    const addsUp = (loan.kind === 'asp' && !!loan.aspSubsidy?.enabled) || Math.abs(subsidy) <= CENT;
    check =
      Math.abs(interest - calc.interest) <= CENT && addsUp
        ? { status: 'match' }
        : { status: 'differs', recorded: interest, rule: calc.interest };
  }

  const catchUps = calc.segments
    .filter((s) => s.kind === 'catch-up')
    .map((segment): CatchUpPart => ({
      segment,
      oldRateDays: daysBetween(parseISO(segment.periodFrom), parseISO(segment.from)),
    }));

  return {
    steps: ['days', 'interest', ...(catchUps.length > 0 ? (['catch-up'] as const) : []), 'split'],
    strip: buildStrip(row, loan, month.yearMonth),
    periods: calc.segments.filter((s) => s.kind === 'period'),
    catchUps,
    resetDate: calc.resetDate,
    payment: {
      installment,
      interest,
      principal,
      extraPayment: row.extraPayment,
      subsidy,
      insurance: row.insurance,
      invoicingFee: row.invoicingFeeShare,
      // Not `monthlyCharge`, which leaves out an extra payment made on its own.
      charge: cents(row.scheduledPayment + row.extraPayment + row.insurance + row.invoicingFeeShare),
      owedBefore: row.startingPrincipal,
      owedAfter: row.endingPrincipal,
      interestFraction: installment > 0 ? Math.min(1, Math.max(0, interest / installment)) : 0,
    },
    term: calc.term,
    check,
  };
}

/** The next month after `from` whose rate differs from the month before it. */
export function findNextRateChange(
  months: MortgageProjectionMonth[],
  loanId: string,
  from: YearMonth
): YearMonth | null {
  const rateOf = (m: MortgageProjectionMonth) => {
    const row = m.loans.find((l) => l.loanId === loanId);
    return row?.calc ? row.effectiveAnnualRate : null;
  };
  for (let i = 1; i < months.length; i++) {
    if (months[i].yearMonth <= from) continue;
    const before = rateOf(months[i - 1]);
    const now = rateOf(months[i]);
    if (before !== null && now !== null && now !== before) return months[i].yearMonth;
  }
  return null;
}
