/**
 * Shared Mortgage amortization engine.
 *
 * Auto-amortizes a Finnish-style mortgage made of one or more sub-loans
 * (e.g. an interest-subsidized ASP loan + a regular loan) from its genesis,
 * driven only by a yearly Euribor rate schedule. Interest accrues actual/360
 * between real debit dates and is rounded to the cent; payments are level
 * installments re-solved at each rate reset to keep maturity fixed (tasaerä),
 * where maturity is the agreed one or the earlier one an extra payment bought.
 * Time-effective fee/insurance schedules and one-off extra payments are
 * supported, and an observed balance ("drift snapshot") re-bases the schedule
 * from that month forward.
 *
 * Pure functions, no I/O. Modeled on src/lib/wealth-projection.ts.
 */

import type {
  YearMonth,
  SharedMortgage,
  MortgageLoan,
  MortgageRateEntry,
  MortgageCostEntry,
  MortgageExtraPayment,
  MortgageBalanceSnapshot,
  MortgageActualEntry,
  MortgageCostType,
  MortgageInterestSegment,
  MortgageLoanProjectionMonth,
  MortgageProjectionMonth,
  MortgageMemberPosition,
} from '@/types';
import { format, isAfter } from 'date-fns';
import { daysBetween, getBankHolidayName, getDebitDate } from './banking-days';
import {
  parseYearMonth,
  addMonths,
  compareYearMonths,
  getMonthsBetween,
  getCurrentYearMonth,
} from './projection';
import { createMonthStepper } from './month-stepper';

// ============================================================
// DAY COUNT
// ============================================================

function daysInMonth(yearMonth: YearMonth): number {
  const { year, month } = parseYearMonth(yearMonth);
  return new Date(year, month, 0).getDate();
}

/**
 * Days of interest a period carries, on a 360-day year.
 * - 30E/360 → always 30.
 * - actual/360 → exact days between the two debits when paymentDayOfMonth is
 *   set (each debit rolled to a banking day), otherwise the calendar days of
 *   the period month, which is only an approximation.
 */
export function getInterestDays(
  loan: Pick<MortgageLoan, 'dayCount' | 'paymentDayOfMonth'>,
  prevMonth: YearMonth,
  periodMonth: YearMonth
): number {
  if (loan.dayCount === '30E/360') return 30;
  if (!loan.paymentDayOfMonth) return daysInMonth(periodMonth);
  return daysBetween(
    getDebitDate(prevMonth, loan.paymentDayOfMonth).debit,
    getDebitDate(periodMonth, loan.paymentDayOfMonth).debit
  );
}

// ============================================================
// CENT ARITHMETIC
// ============================================================

const toCents = (amount: number) => Math.round(amount * 100);
const roundCents = (amount: number) => toCents(amount) / 100;

/**
 * `balance × rate% × days / 360` in whole cents, rounded half away from zero.
 * Balance, rate (1e-5 %) and days are multiplied as exact integers, so a value
 * that sits on half a cent never rounds the wrong way through float drift.
 */
function accrueCents(balanceCents: number, annualRatePct: number, days: number): number {
  const product = balanceCents * Math.round(annualRatePct * 1e5) * days;
  return Math.sign(product) * Math.round(Math.abs(product) / 3.6e9);
}

// ============================================================
// RATE & COST LOOKUPS (time-effective schedules)
// ============================================================

/**
 * Effective annual rate (%) for a loan in a given month: the most recent
 * Euribor entry with effectiveDate <= the month, plus the loan's margin.
 * Falls back to the earliest known rate for months before the first entry.
 */
export function getEffectiveAnnualRate(
  loan: Pick<MortgageLoan, 'margin'>,
  rates: MortgageRateEntry[],
  yearMonth: YearMonth
): number {
  if (rates.length === 0) return loan.margin;
  const sorted = [...rates].sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
  const applicable =
    sorted.find((r) => compareYearMonths(r.effectiveDate, yearMonth) <= 0) ??
    sorted[sorted.length - 1]; // earliest, for months before the first reset
  return applicable.euriborRate + loan.margin;
}

/**
 * Effective monthly cost for a fee/insurance type in a given month: the most
 * recent matching entry with effectiveDate <= the month (else 0). Lets fees
 * change from a chosen month while keeping earlier history intact.
 */
export function getEffectiveCost(
  costs: MortgageCostEntry[],
  type: MortgageCostType,
  loanId: string | undefined,
  yearMonth: YearMonth
): number {
  const matching = costs
    .filter((c) => c.type === type && (type !== 'loan-insurance' || c.loanId === loanId))
    .filter((c) => compareYearMonths(c.effectiveDate, yearMonth) <= 0)
    .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
  return matching[0]?.amount ?? 0;
}

// ============================================================
// ANNUITY & SUBSIDY
// ============================================================

/**
 * The level installment (principal + interest) a bank sets at a rate reset: the
 * smallest whole-cent payment that clears `balance` by the last payment, when
 * interest accrues over the real number of days of each period.
 *
 * @param firstInterest interest due with the first payment (it can include a
 *   rate-reset catch-up, so the caller computes it).
 * @param laterPeriodDays interest days of every payment after the first.
 */
export function solveLevelPayment(
  balance: number,
  annualRatePct: number,
  firstInterest: number,
  laterPeriodDays: number[]
): number {
  const startCents = toCents(balance);
  const firstInterestCents = toCents(firstInterest);
  const clearsLoan = (paymentCents: number): boolean => {
    let due = startCents + firstInterestCents;
    for (const days of laterPeriodDays) {
      const remaining = due - paymentCents;
      if (remaining <= 0) return true;
      due = remaining + accrueCents(remaining, annualRatePct, days);
    }
    return due <= paymentCents;
  };

  let low = 1;
  let high = Math.max(1, startCents + firstInterestCents); // one payment always clears it
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (clearsLoan(middle)) high = middle;
    else low = middle + 1;
  }
  return low / 100;
}

/**
 * The part of the annual rate (%) the state pays on an ASP loan. Zero unless
 * the loan is an enabled ASP loan, still within its eligibility window, and the
 * effective rate exceeds the threshold — then `subsidyShare` of the excess.
 */
export function getAspSubsidyRate(
  loan: Pick<MortgageLoan, 'kind' | 'aspSubsidy'>,
  effectiveAnnualRate: number,
  monthsSinceStart: number
): number {
  const cfg = loan.aspSubsidy;
  if (loan.kind !== 'asp' || !cfg?.enabled) return 0;
  if (monthsSinceStart >= cfg.eligibilityYears * 12) return 0;
  return Math.max(0, effectiveAnnualRate - cfg.thresholdRate) * cfg.subsidyShare;
}

// ============================================================
// RATE RESET
// ============================================================

/** A rate entered this many payments after its reset date is still caught up. */
const MAX_CATCH_UP_PERIODS = 3;

interface InterestPeriod {
  from: Date;
  to: Date;
  balance: number;
  rate: number;
}

type RateResetAnchor = Pick<SharedMortgage, 'rateResetMonth' | 'rateResetDay'>;

/** The latest yearly reset date on or before `date`. */
function latestResetDate({ rateResetMonth, rateResetDay }: RateResetAnchor, date: Date): Date {
  const inYear = (year: number) =>
    new Date(year, rateResetMonth - 1, Math.min(rateResetDay, new Date(year, rateResetMonth, 0).getDate()));
  const sameYear = inYear(date.getFullYear());
  return isAfter(sameYear, date) ? inYear(date.getFullYear() - 1) : sameYear;
}

const isoDate = (date: Date) => format(date, 'yyyy-MM-dd');

function interestSegment(
  kind: MortgageInterestSegment['kind'],
  periodFrom: Date,
  from: Date,
  to: Date,
  balance: number,
  rate: number
): MortgageInterestSegment {
  const days = daysBetween(from, to);
  return {
    kind,
    periodFrom: isoDate(periodFrom),
    from: isoDate(from),
    to: isoDate(to),
    days,
    rate,
    balance,
    amount: accrueCents(toCents(balance), rate, days) / 100,
  };
}

/**
 * Interest for the first payment on a new rate. The rate runs from the reset
 * date, which a bank's notice period usually puts one or more payments earlier:
 * those days were charged at the old rate, so their difference is added here.
 * A reset inside the current period splits that period instead. Returns null
 * when the reset is too far back to belong to this change (an off-cycle entry).
 */
function resetSegments(
  period: InterestPeriod,
  history: InterestPeriod[],
  anchor: RateResetAnchor
): { segments: MortgageInterestSegment[]; resetDate: Date } | null {
  const resetDate = latestResetDate(anchor, period.to);
  const previousRate = history[history.length - 1]?.rate;
  if (previousRate === undefined) return null;

  if (isAfter(resetDate, period.from)) {
    return {
      resetDate,
      segments: [
        interestSegment('period', period.from, period.from, resetDate, period.balance, previousRate),
        interestSegment('period', period.from, resetDate, period.to, period.balance, period.rate),
      ].filter((s) => s.days > 0),
    };
  }

  const recent = history.slice(-MAX_CATCH_UP_PERIODS);
  if (isAfter(recent[0].from, resetDate)) return null;
  const catchUps = recent
    .filter((past) => isAfter(past.to, resetDate))
    .map((past) =>
      interestSegment(
        'catch-up',
        past.from,
        isAfter(resetDate, past.from) ? resetDate : past.from,
        past.to,
        past.balance,
        period.rate - past.rate
      )
    );
  return {
    resetDate,
    segments: [interestSegment('period', period.from, period.from, period.to, period.balance, period.rate), ...catchUps],
  };
}

// ============================================================
// EXTRA PAYMENTS
// ============================================================

const totalOf = (payments: MortgageExtraPayment[]) =>
  roundCents(payments.reduce((sum, p) => sum + p.amount, 0));

/** The group whose total comes nearest to `amount`; empty when zero is at least as near. */
function nearestGroup(groups: MortgageExtraPayment[][], amount: number): MortgageExtraPayment[] {
  return groups.reduce<MortgageExtraPayment[]>(
    (best, group) => (Math.abs(totalOf(group) - amount) < Math.abs(totalOf(best) - amount) ? group : best),
    []
  );
}

// ============================================================
// SINGLE-LOAN PROJECTION
// ============================================================

interface LoanProjectionInput {
  loan: MortgageLoan;
  rates: MortgageRateEntry[];
  costs: MortgageCostEntry[];
  extraPayments: MortgageExtraPayment[];
  snapshots: MortgageBalanceSnapshot[];
  actuals: MortgageActualEntry[];
  loanCount: number; // to split the mortgage-level invoicing fee
  resetAnchor: RateResetAnchor;
}

interface LoanRowWithMonth {
  yearMonth: YearMonth;
  row: MortgageLoanProjectionMonth;
}

/**
 * Project one sub-loan month-by-month from its genesis to `endDate` (or payoff).
 * Drift snapshots are applied inline (the loan's balance is reset to the observed
 * value at the start of the snapshot's month), so history stays continuous and
 * forward months re-base on the latest real number.
 */
function projectLoan(
  input: LoanProjectionInput,
  endDate: YearMonth
): LoanRowWithMonth[] {
  const { loan, rates, costs, extraPayments, snapshots, actuals, loanCount, resetAnchor } = input;
  const rows: LoanRowWithMonth[] = [];

  const extrasByMonth = new Map<YearMonth, MortgageExtraPayment[]>();
  for (const ep of extraPayments) {
    const list = extrasByMonth.get(ep.date) ?? [];
    list.push(ep);
    extrasByMonth.set(ep.date, list);
  }
  const snapByMonth = new Map<YearMonth, number>();
  for (const s of snapshots) snapByMonth.set(s.yearMonth, s.actualBalance);
  const actualByMonth = new Map<YearMonth, MortgageActualEntry>();
  for (const ac of actuals) actualByMonth.set(ac.yearMonth, ac);

  // Real debit dates exist only with a payment day; 30E/360 ignores them.
  const paymentDay = loan.paymentDayOfMonth;
  const usesDebitDates = paymentDay !== undefined && loan.dayCount === 'actual/360';
  const debitOf = (month: YearMonth) => getDebitDate(month, paymentDay ?? 1);

  const isFixedPayment = loan.paymentMode === 'fixed-payment';
  // Maturity. Rate resets keep it; only a 'shorten-term' extra payment moves it, always earlier.
  let lastPayment = addMonths(loan.startDate, loan.originalTermMonths - 1);
  let installmentClearsBy = lastPayment; // the maturity the installment in force was solved for

  /** Level payment that clears `fromBalance` by maturity, first paid in `month`. */
  const solveFrom = (month: YearMonth, fromBalance: number, rate: number, firstInterest?: number): number => {
    const payments = Math.max(1, getMonthsBetween(month, lastPayment) + 1);
    const days = Array.from({ length: payments }, (_, i) =>
      getInterestDays(loan, addMonths(month, i - 1), addMonths(month, i))
    );
    const interest = firstInterest ?? accrueCents(toCents(fromBalance), rate, days[0]) / 100;
    return solveLevelPayment(fromBalance, rate, interest, days.slice(1));
  };

  /** Month whose payment clears what is `owed` after `month`, at an unchanged installment and rate. */
  const payoffFrom = (month: YearMonth, owed: number, rate: number, installment: number): YearMonth => {
    let current = month;
    let due = toCents(owed);
    while (due > 0 && compareYearMonths(current, lastPayment) < 0) {
      const next = addMonths(current, 1);
      due += accrueCents(due, rate, getInterestDays(loan, current, next)) - toCents(installment);
      current = next;
    }
    return current;
  };

  let currentDate = loan.startDate;
  let balance = roundCents(loan.initialPrincipal);
  let prevDate = addMonths(loan.startDate, -1);
  const step = createMonthStepper(); // forward-only, bounded (on top of the term guard)
  let prevRate = NaN;
  const history: InterestPeriod[] = []; // past interest periods, for rate-reset catch-ups
  // Extra payments their own month was recorded without: they were paid after its charge.
  let late: MortgageExtraPayment[] = [];
  // The level installment, before any ASP subsidy. null ⇒ solve it when needed.
  let levelPayment: number | null = loan.currentMonthlyPayment ?? null;

  // Safety cap: never loop past 2x the original term.
  let guard = loan.originalTermMonths * 2 + 24;

  while (compareYearMonths(currentDate, endDate) <= 0 && balance > 0.005 && guard-- > 0) {
    // Apply a drift correction at the start of its month.
    const snap = snapByMonth.get(currentDate);
    if (snap != null) {
      balance = roundCents(snap);
      late = []; // an observed balance already holds them
    }

    const startingPrincipal = balance;
    const rate = getEffectiveAnnualRate(loan, rates, currentDate);
    const rateChanged = !Number.isNaN(prevRate) && rate !== prevRate;
    const monthsSinceStart = getMonthsBetween(loan.startDate, currentDate);
    const actual = actualByMonth.get(currentDate);
    const invShare = loanCount > 0 ? getEffectiveCost(costs, 'invoicing-fee', undefined, currentDate) / loanCount : 0;

    // The interest this period carries by the bank's rule. Computed for recorded
    // months too, so the two can be compared.
    const periodDays = getInterestDays(loan, prevDate, currentDate);
    const { nominal, debit } = debitOf(currentDate);
    const period: InterestPeriod = { from: debitOf(prevDate).debit, to: debit, balance, rate };
    const reset = usesDebitDates && rateChanged ? resetSegments(period, history, resetAnchor) : null;
    const segments: MortgageInterestSegment[] = reset?.segments ?? [
      {
        kind: 'period',
        periodFrom: isoDate(period.from),
        from: isoDate(period.from),
        to: isoDate(period.to),
        days: periodDays,
        rate,
        balance,
        amount: accrueCents(toCents(balance), rate, periodDays) / 100,
      },
    ];
    const interestAccrued = roundCents(segments.reduce((sum, s) => sum + s.amount, 0));
    const subsidyRate = getAspSubsidyRate(loan, rate, monthsSinceStart);
    const ruleSubsidy = roundCents(
      segments.reduce((sum, s) => {
        // A catch-up corrects the subsidy already given at the old rate as well.
        const segmentRate =
          s.kind === 'catch-up'
            ? subsidyRate - getAspSubsidyRate(loan, rate - s.rate, monthsSinceStart)
            : getAspSubsidyRate(loan, s.rate, monthsSinceStart);
        return sum + accrueCents(toCents(s.balance), segmentRate, s.days) / 100;
      }, 0)
    );

    // The bank only changes the installment at a reset — between resets it's fixed.
    if (rateChanged && !isFixedPayment) levelPayment = null;
    if (levelPayment === null) installmentClearsBy = lastPayment;

    const own = extrasByMonth.get(currentDate) ?? [];
    let counted: MortgageExtraPayment[] = [...late, ...own]; // what comes off the balance this month

    let interestPaid: number;
    let subsidy: number;
    let insurance: number;
    let principalPaid: number;
    let scheduledPayment: number; // principal + interest actually paid (after subsidy, excl. insurance/fees)
    let extraPayment = 0;
    let endingPrincipal: number;
    let monthlyCharge: number; // full bank charge: P+I + invoicing share + insurance + extra
    let installment: number; // principal + interest before subsidy

    if (actual) {
      // Recorded actual: use the bank's real figures verbatim.
      interestPaid = actual.interest;
      subsidy = actual.subsidy ?? 0;
      insurance = actual.insurance;
      endingPrincipal = Math.max(0, actual.remaining);
      principalPaid = Math.max(0, startingPrincipal - endingPrincipal);
      monthlyCharge = actual.repayment; // full bank charge incl insurance + invoicing share
      scheduledPayment = Math.max(0, monthlyCharge - insurance - invShare); // P+I paid

      // The charge holds an extra payment, or leaves it out when the bank booked it on its
      // own; the balance shows it, or doesn't yet. What goes beyond the installment tells.
      const groups = [own, late, counted];
      const ruleInstallment = () => solveFrom(currentDate, balance, rate, interestAccrued);
      const inForce = levelPayment ?? ruleInstallment();
      const inCharge = totalOf(nearestGroup(groups, scheduledPayment - (inForce - subsidy)));
      if (inCharge > 0) scheduledPayment = roundCents(scheduledPayment - inCharge);

      // The bank's figures can also show an extra payment that isn't saved here: it was never
      // entered, or deleted. No bank doubles an installment, so a charge that does holds one.
      // With nothing to compare it to, the loan terms may just be off: then only a far higher
      // charge counts.
      const last = rows.at(-1)?.row;
      const charged = scheduledPayment + subsidy;
      const fitsForecast = !!last && Math.abs(principalPaid - (charged - subsidy - interestPaid)) < inForce / 10;
      const factor = last?.isActual || fitsForecast ? 2 : 5;
      let startIsExact = snap != null || !last || last.isActual;
      if (charged > factor * Math.max(last?.calc?.installment ?? 0, inForce) && charged > factor * ruleInstallment()) {
        scheduledPayment = roundCents(Math.max(levelPayment ?? 0, ruleInstallment()) - subsidy);
        startIsExact = true; // the charge itself vouches for the drop in the balance
      }

      const beyondInstallment = principalPaid - Math.max(0, scheduledPayment - interestPaid);
      counted = nearestGroup(groups, beyondInstallment);
      extraPayment = Math.min(totalOf(counted), principalPaid);
      // The recorded balance wins over the saved amount, unless the gap can be older than this month.
      if (startIsExact && Math.abs(beyondInstallment - extraPayment) > (scheduledPayment + subsidy) / 2) {
        extraPayment = roundCents(Math.max(0, beyondInstallment));
      }
      // Carry the bank's installment forward — forecasts hold it until the next reset.
      installment = roundCents(scheduledPayment + subsidy);
      levelPayment = installment;
    } else {
      levelPayment ??= solveFrom(currentDate, balance, rate, interestAccrued);
      subsidy = ruleSubsidy;
      interestPaid = roundCents(interestAccrued - subsidy);
      installment = isFixedPayment ? loan.currentMonthlyPayment ?? levelPayment : levelPayment;
      // The payoff month only charges what is left: the remaining balance plus
      // this month's interest (after a shorten-term extra payment, in
      // fixed-payment mode, or the slightly smaller last installment).
      installment = roundCents(Math.min(installment, Math.max(0, balance + interestAccrued)));
      principalPaid = roundCents(Math.min(balance, Math.max(0, installment - interestAccrued)));
      // The subsidy lowers what is charged; it does not pay the loan off faster.
      scheduledPayment = roundCents(installment - subsidy);

      extraPayment = roundCents(Math.min(balance - principalPaid, totalOf(counted)));
      principalPaid = roundCents(principalPaid + extraPayment);
      endingPrincipal = roundCents(Math.max(0, startingPrincipal - principalPaid));
      insurance = getEffectiveCost(costs, 'loan-insurance', loan.id, currentDate);
      // A late extra payment left the account before this charge.
      monthlyCharge = scheduledPayment + invShare + insurance + Math.max(0, extraPayment - totalOf(late));
    }
    late = own.filter((p) => !counted.includes(p));

    // From the next payment on, an extra payment ends the loan sooner at the same installment
    // ('shorten-term') or shrinks the installment and keeps the end ('lower-payment').
    if (extraPayment > 0 && !isFixedPayment) {
      const toLower = totalOf(counted.filter((p) => p.mode === 'lower-payment'));
      if (counted.some((p) => p.mode === 'shorten-term')) {
        const sooner = payoffFrom(currentDate, endingPrincipal + toLower, rate, levelPayment);
        if (compareYearMonths(sooner, lastPayment) < 0) lastPayment = sooner;
      }
      if (toLower > 0) levelPayment = null;
    }

    const isWeekendDebit = nominal.getDay() === 0 || nominal.getDay() === 6;
    rows.push({
      yearMonth: currentDate,
      row: {
        loanId: loan.id,
        startingPrincipal,
        effectiveAnnualRate: rate,
        periodDays,
        scheduledPayment,
        interestAccrued: interestPaid + subsidy,
        subsidy,
        interestPaid,
        principalPaid,
        extraPayment,
        insurance,
        invoicingFeeShare: invShare,
        monthlyCharge,
        endingPrincipal,
        isActual: !!actual,
        calc: {
          usesDebitDates,
          isFirstPayment: rows.length === 0,
          nominalDebit: isoDate(nominal),
          debit: isoDate(debit),
          nominalDayOff: isWeekendDebit ? 'weekend' : getBankHolidayName(nominal),
          segments,
          resetDate: reset ? isoDate(reset.resetDate) : null,
          interest: interestAccrued,
          subsidy: ruleSubsidy,
          installment,
          term: isFixedPayment ? null : { clearsBy: installmentClearsBy, endsIn: lastPayment },
          extraPaymentIds: counted.map((p) => p.id),
        },
      },
    });

    history.push(period);
    balance = endingPrincipal;
    prevRate = rate;
    prevDate = currentDate;
    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;
  }

  return rows;
}

// ============================================================
// AGGREGATE MORTGAGE PROJECTION
// ============================================================

export interface MortgageProjectionInput {
  mortgage: SharedMortgage;
  rates: MortgageRateEntry[];
  costs: MortgageCostEntry[];
  extraPayments: MortgageExtraPayment[];
  snapshots: MortgageBalanceSnapshot[];
  actuals?: MortgageActualEntry[];
}

/** Earliest start month across all sub-loans (the mortgage's genesis). */
export function getMortgageStartDate(mortgage: SharedMortgage): YearMonth {
  return mortgage.loans.reduce<YearMonth>(
    (earliest, loan) =>
      !earliest || compareYearMonths(loan.startDate, earliest) < 0 ? loan.startDate : earliest,
    mortgage.loans[0]?.startDate ?? getCurrentYearMonth()
  );
}

function zeroLoanRow(loanId: string): MortgageLoanProjectionMonth {
  return {
    loanId,
    startingPrincipal: 0,
    effectiveAnnualRate: 0,
    periodDays: 0,
    scheduledPayment: 0,
    interestAccrued: 0,
    subsidy: 0,
    interestPaid: 0,
    principalPaid: 0,
    extraPayment: 0,
    insurance: 0,
    invoicingFeeShare: 0,
    monthlyCharge: 0,
    endingPrincipal: 0,
    isActual: false,
  };
}

/**
 * Build the full month-by-month schedule from genesis to `endDate`, with
 * per-loan detail, summary totals (sums of the per-loan values), running
 * cumulative totals, mortgage-level fees, and each member's ownership/equity.
 */
export function calculateMortgageProjection(
  input: MortgageProjectionInput,
  endDate: YearMonth
): MortgageProjectionMonth[] {
  const { mortgage, rates, costs, extraPayments, snapshots, actuals = [] } = input;
  const loans = mortgage.loans;
  const initialLoanTotal = loans.reduce((sum, l) => sum + l.initialPrincipal, 0);
  const currentMonth = getCurrentYearMonth();

  // Project each loan and index its rows by month.
  const loanRows = new Map<string, Map<YearMonth, MortgageLoanProjectionMonth>>();
  for (const loan of loans) {
    const rows = projectLoan(
      {
        loan,
        rates,
        costs,
        extraPayments: extraPayments.filter((e) => e.loanId === loan.id),
        snapshots: snapshots.filter((s) => s.loanId === loan.id),
        actuals: actuals.filter((a) => a.loanId === loan.id),
        loanCount: loans.length,
        resetAnchor: mortgage,
      },
      endDate
    );
    const byMonth = new Map<YearMonth, MortgageLoanProjectionMonth>();
    for (const { yearMonth, row } of rows) byMonth.set(yearMonth, row);
    loanRows.set(loan.id, byMonth);
  }

  const genesis = getMortgageStartDate(mortgage);
  const months: MortgageProjectionMonth[] = [];
  let cumPrincipalPaid = 0;
  let cumInterestPaid = 0;
  let cumInsurancePaid = 0;
  let cumFeesPaid = 0;

  let currentDate = genesis;
  const step = createMonthStepper(); // malformed stored months can't hang the loop
  while (compareYearMonths(currentDate, endDate) <= 0) {
    const { year, month } = parseYearMonth(currentDate);

    // Per-loan rows for this month (active loans only).
    const activeLoanIds: string[] = [];
    const perLoan: MortgageLoanProjectionMonth[] = loans.map((loan) => {
      const row = loanRows.get(loan.id)?.get(currentDate);
      if (row) {
        activeLoanIds.push(loan.id);
        return { ...row };
      }
      // Before this loan started → not yet borrowed; after payoff → 0.
      return zeroLoanRow(loan.id);
    });

    // Mortgage-level fees are only charged while some loan is running — never
    // before the first loan starts or after the last one is paid off.
    const anyLoanActive = activeLoanIds.length > 0;
    const invoicingFee = anyLoanActive ? getEffectiveCost(costs, 'invoicing-fee', undefined, currentDate) : 0;
    const serviceFee = anyLoanActive ? getEffectiveCost(costs, 'service-fee', undefined, currentDate) : 0;

    // projectLoan already set each row's invoicingFeeShare and monthlyCharge.
    const isAllActual = activeLoanIds.length > 0 && perLoan.every((r) => !activeLoanIds.includes(r.loanId) || r.isActual);
    const totalRemaining = perLoan.reduce((s, r) => s + r.endingPrincipal, 0);
    const totalRepayment = perLoan.reduce((s, r) => s + r.scheduledPayment + r.extraPayment, 0);
    const totalCharge = perLoan.reduce((s, r) => s + r.monthlyCharge, 0);
    const totalInterest = perLoan.reduce((s, r) => s + r.interestPaid, 0);
    const totalSubsidy = perLoan.reduce((s, r) => s + r.subsidy, 0);
    const totalInsurance = perLoan.reduce((s, r) => s + r.insurance, 0);
    const monthPrincipalPaid = perLoan.reduce((s, r) => s + r.principalPaid, 0);
    const principalPaidTotal = initialLoanTotal - totalRemaining;

    cumPrincipalPaid += monthPrincipalPaid;
    cumInterestPaid += totalInterest;
    cumInsurancePaid += totalInsurance;
    cumFeesPaid += invoicingFee + serviceFee;

    const members: MortgageMemberPosition[] = mortgage.members.map((m) => {
      const stake = m.initialPayment + m.loanSharePercent * initialLoanTotal;
      const liability = m.loanSharePercent * totalRemaining;
      const equity = stake - liability;
      return {
        userId: m.userId,
        stake,
        liability,
        equity,
        ownershipPercent: mortgage.housePrice > 0 ? equity / mortgage.housePrice : 0,
        leftToOwnTarget: m.ownershipTargetPercent * mortgage.housePrice - equity,
        // Amount this member transfers to the loan account: their share of the
        // full monthly bank charge (P+I + insurance + invoicing) plus the
        // per-person service fee — matches the spreadsheet's "deposits" columns.
        monthlyDeposit: m.loanSharePercent * totalCharge + serviceFee,
      };
    });

    months.push({
      yearMonth: currentDate,
      year,
      month,
      periodDays: perLoan.find((r) => activeLoanIds.includes(r.loanId))?.periodDays ?? 0,
      isHistorical: compareYearMonths(currentDate, currentMonth) <= 0,
      isAllActual,
      loans: perLoan,
      totalRemaining,
      totalRepayment,
      totalCharge,
      totalInterest,
      totalSubsidy,
      totalInsurance,
      invoicingFee,
      serviceFee,
      principalPaidTotal,
      cumPrincipalPaid,
      cumInterestPaid,
      cumInsurancePaid,
      cumFeesPaid,
      members,
    });

    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;
  }

  return months;
}

/** Find a member's position in a given month (or null). */
export function getMemberPositionForMonth(
  months: MortgageProjectionMonth[],
  userId: string,
  yearMonth: YearMonth
): MortgageMemberPosition | null {
  const m = months.find((x) => x.yearMonth === yearMonth);
  return m?.members.find((p) => p.userId === userId) ?? null;
}

/** First month the mortgage is fully paid off, if any. */
export function getPayoffMonth(months: MortgageProjectionMonth[]): YearMonth | null {
  const row = months.find((m) => m.totalRemaining <= 0.005);
  return row?.yearMonth ?? null;
}

/** Month of a sub-loan's last payment; null when `months` stop before it. */
export function getLoanPayoffMonth(months: MortgageProjectionMonth[], loanId: string): YearMonth | null {
  const last = months.find((m) => m.loans.some((l) => l.loanId === loanId && l.calc && l.endingPrincipal <= 0.005));
  return last?.yearMonth ?? null;
}
