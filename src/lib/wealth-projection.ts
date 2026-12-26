/**
 * Wealth Projection Engine
 * 
 * Computes unified projections for all asset and liability types:
 * - Cash accounts (from existing projection engine)
 * - Investment accounts (with growth and contributions)
 * - Receivables (with repayments)
 * - Debts (with amortization)
 */

import type {
  YearMonth,
  FinancialAccount,
  InvestmentAccount,
  InvestmentContribution,
  Receivable,
  ReceivableRepayment,
  Debt,
  DebtReferenceRate,
  DebtExtraPayment,
  WealthProjectionMonth,
  DebtAmortizationRow,
  InvestmentProjectionRow,
  ReceivableProjectionRow,
  MonthlyProjection,
  Frequency,
  BalanceSnapshot,
  CardLiability,
  MortgageProjectionMonth,
} from '@/types';
import {
  parseYearMonth,
  formatYearMonth,
  addMonths,
  compareYearMonths,
  getIntervalMonths,
  isYearMonthInRange,
  resolveAnchor,
} from './projection';
import { debtPaymentMonth } from './debt-payment-month';
import { createMonthStepper } from './month-stepper';
import { isYearMonth } from './safe-id';

// ============================================================
// INVESTMENT PROJECTION
// ============================================================

/**
 * Calculate monthly growth rate from annual rate
 * Formula: (1 + annualRate/100)^(1/12) - 1
 */
function getMonthlyGrowthRate(annualRate: number): number {
  return Math.pow(1 + annualRate / 100, 1 / 12) - 1;
}

/**
 * Check if a contribution applies to a specific month
 */
function isContributionActiveInMonth(
  contribution: InvestmentContribution,
  yearMonth: YearMonth
): boolean {
  if (!contribution.isActive) return false;

  if (contribution.kind === 'one-off') {
    return contribution.scheduledDate === yearMonth;
  }

  // Recurring contribution
  if (!contribution.startDate || !contribution.frequency) return false;

  if (!isYearMonthInRange(yearMonth, contribution.startDate, contribution.endDate)) {
    return false;
  }

  const intervalMonths = getIntervalMonths(
    contribution.frequency as Frequency,
    contribution.customIntervalMonths
  );
  if (intervalMonths > 1) {
    const startParsed = parseYearMonth(contribution.startDate);
    const currentParsed = parseYearMonth(yearMonth);
    const monthsSinceStart =
      (currentParsed.year - startParsed.year) * 12 +
      (currentParsed.month - startParsed.month);
    if (monthsSinceStart % intervalMonths !== 0) {
      return false;
    }
  }

  return true;
}

/**
 * Calculate investment projection for a single account. Exported for the
 * monthly check-in prefill (src/lib/reconcile-prefill.ts).
 */
export function calculateInvestmentProjection(
  investment: InvestmentAccount,
  contributions: InvestmentContribution[],
  startDate: YearMonth,
  endDate: YearMonth,
  latestSnapshot?: BalanceSnapshot | null
): InvestmentProjectionRow[] {
  const rows: InvestmentProjectionRow[] = [];
  const monthlyRate = getMonthlyGrowthRate(investment.annualGrowthRate);

  // Anchor on the latest reconciliation snapshot when available, else genesis.
  const anchor = resolveAnchor(investment.valuationDate, investment.startingValuation, latestSnapshot);
  let currentDate = anchor.startMonth;
  let currentValuation = anchor.startBalance;
  // Bounded, forward-only month steps (malformed stored months can't hang).
  const step = createMonthStepper();

  // If startDate is before the anchor, start from the anchor
  if (compareYearMonths(startDate, anchor.startMonth) < 0) {
    currentDate = anchor.startMonth;
  } else {
    // Project forward to startDate first
    while (compareYearMonths(currentDate, startDate) < 0) {
      const growth = currentValuation * monthlyRate;
      let monthContributions = 0;
      let monthWithdrawals = 0;

      for (const contrib of contributions) {
        if (isContributionActiveInMonth(contrib, currentDate)) {
          if (contrib.type === 'contribution') {
            monthContributions += contrib.amount;
          } else {
            monthWithdrawals += contrib.amount;
          }
        }
      }

      currentValuation = currentValuation + growth + monthContributions - monthWithdrawals;
      const next = step(currentDate);
      if (next === null) return rows;
      currentDate = next;
    }
  }

  // Now generate projections from startDate to endDate
  while (compareYearMonths(currentDate, endDate) <= 0) {
    const startingValuation = currentValuation;
    const growth = currentValuation * monthlyRate;
    let monthContributions = 0;
    let monthWithdrawals = 0;

    for (const contrib of contributions) {
      if (isContributionActiveInMonth(contrib, currentDate)) {
        if (contrib.type === 'contribution') {
          monthContributions += contrib.amount;
        } else {
          monthWithdrawals += contrib.amount;
        }
      }
    }

    const endingValuation = startingValuation + growth + monthContributions - monthWithdrawals;

    rows.push({
      yearMonth: currentDate,
      startingValuation,
      growth,
      contributions: monthContributions,
      withdrawals: monthWithdrawals,
      endingValuation,
    });

    currentValuation = endingValuation;
    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;
  }

  return rows;
}

// ============================================================
// RECEIVABLE PROJECTION
// ============================================================

/**
 * Calculate receivable projection. Exported for the monthly check-in prefill
 * (src/lib/reconcile-prefill.ts).
 */
export function calculateReceivableProjection(...args: Parameters<typeof projectReceivable>): ReceivableProjectionRow[] {
  return projectReceivable(...args).rows;
}

// The aggregate also needs the final balance when repayment precedes the
// requested range and consequently no visible row exists.
function projectReceivable(
  receivable: Receivable,
  repayments: ReceivableRepayment[],
  startDate: YearMonth,
  endDate: YearMonth,
  latestSnapshot?: BalanceSnapshot | null
) {
  const rows: ReceivableProjectionRow[] = [];

  // Build repayment map
  const repaymentsByMonth = new Map<YearMonth, number>();
  for (const repayment of repayments) {
    const existing = repaymentsByMonth.get(repayment.date) || 0;
    repaymentsByMonth.set(repayment.date, existing + repayment.amount);
  }

  // Anchor on the latest reconciliation snapshot when available, else genesis.
  const anchor = resolveAnchor(receivable.startDate, receivable.initialPrincipal, latestSnapshot);
  let currentDate = anchor.startMonth;
  let currentBalance = anchor.startBalance;
  const step = createMonthStepper();
  const monthlyInterestRate = receivable.hasInterest
    ? (receivable.annualInterestRate ?? 0) / 100 / 12
    : 0;

  // Project from receivable start to endDate
  while (compareYearMonths(currentDate, endDate) <= 0) {
    const startingBalance = currentBalance;
    const interestAccrued = currentBalance * monthlyInterestRate;
    const repaymentAmount = repaymentsByMonth.get(currentDate) || 0;

    // If no actual repayment, use expected monthly repayment for projection
    const projectedRepayment =
      repaymentAmount > 0
        ? repaymentAmount
        : compareYearMonths(currentDate, startDate) >= 0
          ? receivable.expectedMonthlyRepayment || 0
          : 0;

    const endingBalance = Math.max(
      0,
      startingBalance + interestAccrued - projectedRepayment
    );

    if (compareYearMonths(currentDate, startDate) >= 0) {
      rows.push({
        yearMonth: currentDate,
        startingBalance,
        repayments: projectedRepayment,
        interestAccrued,
        endingBalance,
      });
    }

    currentBalance = endingBalance;
    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;

    // Stop if fully repaid
    if (currentBalance <= 0) break;
  }

  return { rows, anchorMonth: anchor.startMonth, finalBalance: currentBalance };
}

// ============================================================
// DEBT AMORTIZATION PROJECTION
// ============================================================

/**
 * Get the effective interest rate for a month
 */
function getEffectiveRate(
  debt: Debt,
  referenceRates: DebtReferenceRate[],
  yearMonth: YearMonth
): number {
  if (debt.interestModelType === 'none') return 0;
  if (debt.interestModelType === 'fixed') return debt.fixedInterestRate ?? 0;

  // The schedule supplies reference rates newest first.
  const applicableRate = referenceRates.find(
    (r) => compareYearMonths(r.yearMonth, yearMonth) <= 0
  );

  const referenceRate = applicableRate?.rate ?? 0;
  return referenceRate + (debt.referenceRateMargin ?? 0);
}

/**
 * Calculate debt amortization schedule. Exported for the debt progress
 * framing (getDebtPayoffInfo + DebtProgressCard) in the entity drawer.
 */
export function calculateDebtAmortization(...args: Parameters<typeof projectDebt>): DebtAmortizationRow[] {
  return projectDebt(...args).rows;
}

function projectDebt(
  debt: Debt,
  referenceRates: DebtReferenceRate[],
  extraPayments: DebtExtraPayment[],
  startDate: YearMonth,
  endDate: YearMonth,
  latestSnapshot?: BalanceSnapshot | null
) {
  const rows: DebtAmortizationRow[] = [];
  const sortedRates = referenceRates
    .filter((rate) => isYearMonth(rate?.yearMonth) && Number.isFinite(rate.rate))
    .sort((a, b) => compareYearMonths(b.yearMonth, a.yearMonth));

  // Build extra payments map
  const extraPaymentsByMonth = new Map<YearMonth, number>();
  for (const payment of extraPayments) {
    const month = debtPaymentMonth(payment?.date);
    if (month === null || !Number.isFinite(payment.amount) || payment.amount <= 0) continue;
    const existing = extraPaymentsByMonth.get(month) ?? 0;
    extraPaymentsByMonth.set(month, existing + payment.amount);
  }

  // Anchor on the latest reconciliation snapshot when available, else genesis.
  // Debt snapshots are stored negative, so negate back to a positive principal.
  const anchored = !!latestSnapshot && compareYearMonths(latestSnapshot.yearMonth, debt.startDate) >= 0;
  const anchor = resolveAnchor(debt.startDate, debt.initialPrincipal, latestSnapshot, true);
  let currentDate = anchor.startMonth;
  let remainingPrincipal = anchor.startBalance;
  const step = createMonthStepper();

  // For fixed-installment debts: prefer the reconciled remaining count when anchored.
  let installmentsRemaining = anchored && debt.remainingInstallments != null
    ? debt.remainingInstallments
    : (debt.totalInstallments ?? 0);

  while (compareYearMonths(currentDate, endDate) <= 0 && remainingPrincipal > 0) {
    const startingPrincipal = remainingPrincipal;
    const annualRate = getEffectiveRate(debt, sortedRates, currentDate);
    const monthlyRate = annualRate / 100 / 12;

    let interestPaid = 0;
    let principalPaid = 0;
    let totalPayment = 0;

    if (debt.debtType === 'amortized') {
      // Amortized loan with interest
      interestPaid = remainingPrincipal * monthlyRate;
      const regularPayment = debt.monthlyPayment ?? 0;
      principalPaid = Math.min(remainingPrincipal, regularPayment - interestPaid);
      totalPayment = regularPayment;
    } else {
      // Fixed installment, no interest
      if (installmentsRemaining > 0) {
        const installment = debt.installmentAmount ?? 0;
        principalPaid = Math.min(remainingPrincipal, installment);
        totalPayment = principalPaid;
        installmentsRemaining--;
      }
    }

    // Add extra payments
    const extraPayment = extraPaymentsByMonth.get(currentDate) || 0;
    principalPaid += Math.min(remainingPrincipal - principalPaid, extraPayment);
    totalPayment += extraPayment;

    const endingPrincipal = Math.max(0, startingPrincipal - principalPaid);

    if (compareYearMonths(currentDate, startDate) >= 0) {
      rows.push({
        yearMonth: currentDate,
        startingPrincipal,
        interestPaid,
        principalPaid,
        totalPayment,
        endingPrincipal,
        interestRate: annualRate,
      });
    }

    remainingPrincipal = endingPrincipal;
    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;
  }

  return { rows, anchorMonth: anchor.startMonth, finalBalance: remainingPrincipal };
}

// ============================================================
// UNIFIED WEALTH PROJECTION
// ============================================================

export interface WealthProjectionData {
  cashAccounts: FinancialAccount[];
  cashProjections: Map<string, MonthlyProjection[]>;
  investments: InvestmentAccount[];
  investmentContributions: Map<string, InvestmentContribution[]>;
  receivables: Receivable[];
  receivableRepayments: Map<string, ReceivableRepayment[]>;
  debts: Debt[];
  debtReferenceRates: Map<string, DebtReferenceRate[]>;
  debtExtraPayments: Map<string, DebtExtraPayment[]>;
  // Latest reconciliation snapshot per entity, used to re-anchor projections
  // on the most recently confirmed balance. Optional/back-compatible.
  investmentSnapshots?: Map<string, BalanceSnapshot | null>;
  receivableSnapshots?: Map<string, BalanceSnapshot | null>;
  debtSnapshots?: Map<string, BalanceSnapshot | null>;
  // Shared mortgages the logged-in member belongs to: one pre-computed
  // projection series per mortgage. Folded into net worth as the member's
  // home equity (stake − loan-share liability). Optional / back-compatible.
  mortgageProjections?: MortgageProjectionMonth[][];
  mortgageNames?: string[]; // parallel to mortgageProjections
  currentUserId?: string;
  // Linked credit-card outstandings (from the bank sync). Each reduces net worth
  // until its bill is paid via the cashflow line. Optional / back-compatible.
  cardLiabilities?: CardLiability[];
  // Logged-in user's net split balance (Splitwise replacement), in the display
  // currency: positive = owed to them (a receivable), negative = they owe (a
  // debt). Folded flat into net worth. Optional / back-compatible.
  splitNetTotal?: number;
}

/** Index once per series. Preserve the first row for duplicate input months. */
function indexMonths<Row extends { yearMonth: YearMonth }>(rows: readonly Row[]): Map<YearMonth, Row> {
  const index = new Map<YearMonth, Row>();
  for (const row of rows) {
    if (!index.has(row.yearMonth)) index.set(row.yearMonth, row);
  }
  return index;
}

/** Missing rows before the anchor use the stored value. After the anchor use
 * the actual last balance, including zero on payoff and any residual when
 * the bounded month stepper stops early. */
function indexSchedule<Row extends { yearMonth: YearMonth }>(
  { rows, anchorMonth, finalBalance }: { rows: Row[]; anchorMonth: YearMonth; finalBalance: number },
  beforeAnchor: number,
) {
  return {
    byMonth: indexMonths(rows),
    fallback: (month: YearMonth) => compareYearMonths(month, anchorMonth) < 0 ? beforeAnchor : finalBalance,
  };
}

/** Only the part of an included cash payment attributable to today's debt
 * reduces that liability. A forecast buffer is future spending. */
function cardPaymentsByMonth(card: CardLiability, payer?: Map<YearMonth, MonthlyProjection>) {
  const cents = new Map<YearMonth, number>();
  if (!payer) return cents;
  for (const share of card.billShares) {
    const month = share.dueDate.slice(0, 7);
    const line = payer.get(month)?.expenseBreakdown.find((item) =>
      item.source === 'credit-card' && item.itemId === card.linkId &&
      item.cardStatementCloseDate === share.statementCloseDate && item.dueDate === share.dueDate
    );
    if (!line) continue;

    // A bank balance already reflects settlements. The ledger-only estimate
    // sums gross cycle spend, so also retire an exact payment already matched
    // to the current cash ledger when no bank balance was available.
    const covered = line.isPaid
      ? (card.isEstimated && line.matchedTxId ? line.amount : 0)
      : (line.remainingAmount ?? line.amount);
    const paid = Math.round(Math.min(share.amount, covered) * 100);
    if (paid > 0) cents.set(month, (cents.get(month) ?? 0) + paid);
  }
  return cents;
}

/**
 * Calculate unified wealth projection across all asset types
 */
export function calculateWealthProjection(
  data: WealthProjectionData,
  startDate: YearMonth,
  endDate: YearMonth
): WealthProjectionMonth[] {
  const months: WealthProjectionMonth[] = [];

  const cash = data.cashAccounts.map((account) => {
    const rows = data.cashProjections.get(account.id) ?? [];
    return { account, byMonth: indexMonths(rows), last: rows.at(-1) };
  });
  const cards = (data.cardLiabilities ?? []).map((card) => {
    const payer = cash.find(({ account }) =>
      account.id === card.payerAccountId && !account.isArchived && account.currency === card.currency
    );
    return {
      card,
      remainingCents: Math.round(card.outstanding * 100),
      payments: cardPaymentsByMonth(card, payer?.byMonth),
    };
  });
  const investments = data.investments.map((inv) => ({
    inv,
    byMonth: indexMonths(calculateInvestmentProjection(
      inv, data.investmentContributions.get(inv.id) ?? [], startDate, endDate, data.investmentSnapshots?.get(inv.id)
    )),
  }));
  const receivables = data.receivables.map((rec) => ({
    rec,
    ...indexSchedule(projectReceivable(
      rec, data.receivableRepayments.get(rec.id) ?? [], startDate, endDate, data.receivableSnapshots?.get(rec.id)
    ), rec.currentBalance),
  }));
  const debts = data.debts.map((debt) => ({
    debt,
    ...indexSchedule(projectDebt(
      debt, data.debtReferenceRates.get(debt.id) ?? [], data.debtExtraPayments.get(debt.id) ?? [],
      startDate, endDate, data.debtSnapshots?.get(debt.id)
    ), debt.initialPrincipal),
  }));
  const mortgages = data.mortgageProjections?.map(indexMonths);

  // Generate month-by-month wealth projection
  let currentDate = startDate;
  const step = createMonthStepper();
  while (compareYearMonths(currentDate, endDate) <= 0) {
    const { year, month } = parseYearMonth(currentDate);

    // Cash accounts
    const cashAccountsBreakdown: WealthProjectionMonth['cashAccountsBreakdown'] = [];
    let cashAccountsTotal = 0;

    for (const { account, byMonth, last } of cash) {
      // Carry the last projected balance past the account's own horizon.
      const balance = byMonth.get(currentDate)?.endingBalance ??
        (last && compareYearMonths(currentDate, last.yearMonth) > 0 ? last.endingBalance : account.startingBalance);
      cashAccountsBreakdown.push({
        accountId: account.id,
        name: account.name,
        balance,
      });
      cashAccountsTotal += balance;
    }

    // Investments
    const investmentsBreakdown: WealthProjectionMonth['investmentsBreakdown'] = [];
    let investmentsTotal = 0;

    for (const { inv, byMonth } of investments) {
      const valuation = byMonth.get(currentDate)?.endingValuation ?? inv.currentValuation ?? inv.startingValuation;
      investmentsBreakdown.push({
        accountId: inv.id,
        name: inv.name,
        valuation,
      });
      investmentsTotal += valuation;
    }

    // Receivables
    const receivablesBreakdown: WealthProjectionMonth['receivablesBreakdown'] = [];
    let receivablesTotal = 0;

    for (const { rec, byMonth, fallback } of receivables) {
      const balance = byMonth.get(currentDate)?.endingBalance ?? fallback(currentDate);
      receivablesBreakdown.push({
        receivableId: rec.id,
        name: rec.name,
        balance,
      });
      receivablesTotal += balance;
    }

    // Debts (negative values)
    const debtsBreakdown: WealthProjectionMonth['debtsBreakdown'] = [];
    let debtsTotal = 0;

    for (const { debt, byMonth, fallback } of debts) {
      const monthProjection = byMonth.get(currentDate);
      const principal = monthProjection?.endingPrincipal ?? fallback(currentDate);
      debtsBreakdown.push({
        debtId: debt.id,
        name: debt.name,
        principal,
        interestPaid: monthProjection?.interestPaid,
      });
      debtsTotal += principal;
    }

    // Shared mortgages — the logged-in member's slice. Home equity (stake −
    // loan-share liability) is folded into net worth; stake and liability are
    // exposed separately so the wealth chart can show the home asset and the
    // loan liability as distinct bands. Never double-counted as a Debt.
    let mortgageEquityTotal: number | undefined;
    let mortgageLiabilityTotal: number | undefined;
    let mortgageStakeTotal: number | undefined;
    let mortgagesBreakdown: WealthProjectionMonth['mortgagesBreakdown'];

    if (mortgages && data.currentUserId) {
      mortgageEquityTotal = 0;
      mortgageLiabilityTotal = 0;
      mortgageStakeTotal = 0;
      mortgagesBreakdown = [];
      mortgages.forEach((projection, idx) => {
        const monthRow = projection.get(currentDate);
        const pos = monthRow?.members.find((m) => m.userId === data.currentUserId);
        if (!pos) return;
        mortgageEquityTotal! += pos.equity;
        mortgageLiabilityTotal! += pos.liability;
        mortgageStakeTotal! += pos.stake;
        mortgagesBreakdown!.push({
          mortgageId: `mortgage-${idx}`,
          name: data.mortgageNames?.[idx] ?? 'Mortgage',
          stake: pos.stake,
          liability: pos.liability,
          equity: pos.equity,
        });
      });
    }

    // Only retire debt in months covered by the paying account's forecast.
    // Unidentified balances and bills past the cash horizon remain outstanding.
    let cardLiabilitiesTotal: number | undefined;
    let cardLiabilitiesBreakdown: WealthProjectionMonth['cardLiabilitiesBreakdown'];
    if (cards.length > 0) {
      let totalCents = 0;
      cardLiabilitiesBreakdown = [];
      for (const state of cards) {
        state.remainingCents = Math.max(0, state.remainingCents - (state.payments.get(currentDate) ?? 0));
        if (state.remainingCents > 0) {
          totalCents += state.remainingCents;
          cardLiabilitiesBreakdown.push({
            linkId: state.card.linkId, name: state.card.name, outstanding: state.remainingCents / 100,
          });
        }
      }
      cardLiabilitiesTotal = totalCents / 100;
    }

    // Net worth = assets - liabilities (+ member's home equity, if any)
    const netWorth =
      cashAccountsTotal +
      investmentsTotal +
      receivablesTotal -
      debtsTotal +
      (mortgageEquityTotal ?? 0) -
      (cardLiabilitiesTotal ?? 0) +
      (data.splitNetTotal ?? 0);

    months.push({
      yearMonth: currentDate,
      year,
      month,
      cashAccountsTotal,
      cashAccountsBreakdown,
      investmentsTotal,
      investmentsBreakdown,
      receivablesTotal,
      receivablesBreakdown,
      debtsTotal,
      debtsBreakdown,
      mortgageEquityTotal,
      mortgageLiabilityTotal,
      mortgageStakeTotal,
      mortgagesBreakdown,
      cardLiabilitiesTotal,
      cardLiabilitiesBreakdown,
      splitNetTotal: data.splitNetTotal,
      netWorth,
    });

    const next = step(currentDate);
    if (next === null) break;
    currentDate = next;
  }

  return months;
}

/**
 * Get earliest start date across all entities
 */
export function getEarliestStartDate(data: WealthProjectionData): YearMonth {
  let earliest: YearMonth | null = null;

  for (const account of data.cashAccounts) {
    if (!earliest || compareYearMonths(account.startingDate, earliest) < 0) {
      earliest = account.startingDate;
    }
  }

  for (const inv of data.investments) {
    if (!earliest || compareYearMonths(inv.valuationDate, earliest) < 0) {
      earliest = inv.valuationDate;
    }
  }

  for (const rec of data.receivables) {
    if (!earliest || compareYearMonths(rec.startDate, earliest) < 0) {
      earliest = rec.startDate;
    }
  }

  for (const debt of data.debts) {
    if (!earliest || compareYearMonths(debt.startDate, earliest) < 0) {
      earliest = debt.startDate;
    }
  }

  return earliest ?? formatYearMonth(new Date().getFullYear(), new Date().getMonth() + 1);
}

/**
 * Get latest end date across all entities
 */
export function getLatestEndDate(
  data: WealthProjectionData,
  defaultHorizonMonths: number = 120
): YearMonth {
  let latest: YearMonth | null = null;

  for (const account of data.cashAccounts) {
    const endDate = account.customEndDate
      ? account.customEndDate
      : addMonths(account.startingDate, account.planningHorizonMonths - 1);
    if (!latest || compareYearMonths(endDate, latest) > 0) {
      latest = endDate;
    }
  }

  // For other entities, use default horizon if no explicit end
  const defaultEnd = addMonths(
    formatYearMonth(new Date().getFullYear(), new Date().getMonth() + 1),
    defaultHorizonMonths
  );

  return latest && compareYearMonths(latest, defaultEnd) > 0 ? latest : defaultEnd;
}
