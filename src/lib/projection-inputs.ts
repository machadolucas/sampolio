/**
 * Projection input gathering (server-only, plain module — NOT 'use server').
 *
 * Shared by the cashflow projection action (`src/lib/actions/projection.ts`)
 * and the "What If?" scenario action (`src/lib/actions/scenario.ts`) so both
 * feed `calculateProjection` identical inputs: the account's items, the latest
 * reconciliation anchor, and the injected read-only transfer lines (mortgage
 * payments, confirmed budgets, credit-card bills).
 *
 * Deliberately NOT a server-action file: these helpers take a `userId`
 * parameter and must never become client-invokable endpoints (same pattern as
 * the server-only `src/lib/bank/*` modules).
 */

import { format } from 'date-fns';
import { getDebitDate } from '@/lib/banking-days';
import {
  cachedGetAccountById,
  cachedGetAccountProjectionData,
  cachedGetLatestSnapshot,
  cachedGetMortgagesForUser,
  cachedGetMortgageProjectionData,
  cachedGetBudgets,
  cachedGetBankConnections,
  cachedGetBankTransactions,
  cachedGetMerchantRules,
  cachedGetTransactionCategories,
  cachedGetGoals,
  cachedGetTrips,
} from '@/lib/db/cached';
import { createCategorizer, type Categorize } from '@/lib/spending';
import {
  addMonths,
  compareYearMonths,
  getCurrentYearMonth,
  MAX_MONTH_ITERATIONS,
  isRecurringItemActiveInMonth,
  getPlannedRepeatingOccurrences,
  resolveAnchor,
  type MortgageTransfer,
  type BudgetTransfer,
  type CardBillTransfer,
  type CurrentMonthActuals,
  type GoalTransfer,
  type TripTransfer,
  dateInMonth,
} from '@/lib/projection';
import { isYearMonth } from '@/lib/safe-id';
import { calculateMortgageProjection, getMortgageStartDate } from '@/lib/mortgage-projection';
import { computeBudgetTransfers, hydrateBudgetFundingFromTrips, tripIdsFundedByActiveBudgets } from '@/lib/budget-utils';
import { goalInjectsIntoCashflow } from '@/lib/goal-utils';
import { calculatePerDiem } from '@/lib/per-diem-utils';
import { computeCardBilling, getOpenCycleMonths, toCardTxn } from '@/lib/bank/card-billing';
import { bookedCardPaymentCredits, type CardPaymentSource } from '@/lib/bank/card-payment-match';
import {
  liveAnchorAsOf,
  anchorMonthActuals,
  anchorMonthOpeningBalance,
  shouldActualizeAnchorMonth,
  hasBookedRowsInMonth,
} from '@/lib/live-anchor';
import type {
  BankConnection,
  FinancialAccount,
  RecurringItem,
  PlannedItem,
  TaxedIncome,
  SalaryConfig,
  BalanceSnapshot,
  BankTransaction,
  YearMonth,
} from '@/types';

// Re-exported for existing importers; the rule lives with the other anchor helpers.
export { shouldActualizeAnchorMonth };

/**
 * Per-request memo of the user's bank connections and linked-account ledgers.
 * One projection needs the connection list in several helpers and the same
 * ledgers twice (cash: actuals + retrospective; cards: payment sources + bills);
 * a `'use cache'` hit still decodes the whole stored entry, so every helper
 * takes this loader and each connection list / ledger is read at most once.
 */
export interface BankDataLoader {
  connections(): Promise<BankConnection[]>;
  ledger(linkId: string): Promise<BankTransaction[]>;
  /** Decides a transaction's spending category, the user's own choices included.
   * Never rejects: categories are a refinement, so a failed read falls back to
   * guessing instead of costing the caller its bank rows. */
  categorizer(): Promise<Categorize>;
}

async function loadCategorizer(userId: string): Promise<Categorize> {
  try {
    const [rules, choices] = await Promise.all([cachedGetMerchantRules(userId), cachedGetTransactionCategories(userId)]);
    return createCategorizer(rules, choices);
  } catch (error) {
    console.error('Spending categories failed to load, guessing instead:', error);
    return createCategorizer([], []);
  }
}

export function createBankDataLoader(userId: string): BankDataLoader {
  let connectionsPromise: Promise<BankConnection[]> | null = null;
  const ledgers = new Map<string, Promise<BankTransaction[]>>();
  let categorizerPromise: Promise<Categorize> | null = null;
  return {
    categorizer() {
      categorizerPromise ??= loadCategorizer(userId);
      return categorizerPromise;
    },
    connections() {
      connectionsPromise ??= cachedGetBankConnections(userId);
      return connectionsPromise;
    },
    ledger(linkId: string) {
      let p = ledgers.get(linkId);
      if (!p) {
        p = cachedGetBankTransactions(userId, linkId);
        ledgers.set(linkId, p);
      }
      return p;
    },
  };
}

export interface ProjectionInputs {
  account: FinancialAccount;
  recurringItems: RecurringItem[];
  plannedItems: PlannedItem[];
  salaryConfigs: SalaryConfig[];
  taxedIncomes: TaxedIncome[];
  /**
   * The latest stored snapshot (the anchor), unchanged. For an actualized
   * anchor month the engine starts from `currentMonthActuals.openingBalance`
   * plus the month's booked rows instead of its `actualBalance`.
   */
  latestSnapshot: BalanceSnapshot | null;
  mortgageTransfers: MortgageTransfer[];
  budgetTransfers: BudgetTransfer[];
  goalTransfers: GoalTransfer[];
  tripTransfers: TripTransfer[];
  /**
   * The actualized anchor month's inputs — EVERY booked row of that month in
   * the linked ledger plus its month-start balance O (`openingBalance`); feed
   * this straight into `calculateProjection`'s `currentMonthActuals` param.
   * Null when the anchor month is not actualized
   * (`getCurrentMonthActualsForAccount`).
   */
  currentMonthActuals: CurrentMonthActuals | null;
  /**
   * The as-of date of a live bank-sync anchor (`liveAnchorAsOf`), else null.
   * Pass it to `calculateRetrospective` alongside `anchorMonthStartBalance`.
   */
  anchorLiveAsOf: string | null;
  /**
   * The anchor month's start-of-month balance O (`anchorMonthOpeningBalance`:
   * a bank-sync snapshot's stored `monthStartBalance` or legacy
   * reconstruction, else the manual/genesis balance) — the same O the forecast
   * starts the actualized month from. `calculateRetrospective` seeds from it.
   */
  anchorMonthStartBalance: number;
  /** Memoized bank reads — reuse it for the card-bill and retrospective helpers. */
  bankData: BankDataLoader;
}

/**
 * Gather everything `calculateProjection` needs for one account: the account,
 * its items + taxed incomes, the latest reconciliation snapshot (anchor), and
 * the injected mortgage/budget transfer lines (fetched in parallel).
 *
 * Card-bill transfers are deliberately NOT gathered here — they depend on the
 * item lists (tagged card spend feeds the forecast cycles), and the scenario
 * action needs to recompute them per modified list. Call
 * `computeCardBillTransfersForAccount` separately.
 *
 * Returns null when the account doesn't exist (or isn't this user's).
 */
export async function gatherProjectionInputs(
  userId: string,
  accountId: string,
  onIncomplete?: () => void,
): Promise<ProjectionInputs | null> {
  const account = await cachedGetAccountById(userId, accountId);
  if (!account) return null;

  const [{ recurringItems, plannedItems, salaryConfigs, taxedIncomes }, storedSnapshot] = await Promise.all([
    cachedGetAccountProjectionData(userId, accountId),
    cachedGetLatestSnapshot(userId, 'cash-account', accountId),
  ]);

  // The anchor's month only depends on the stored snapshot (already
  // available), so the actuals fetch can run alongside the mortgage/budget
  // transfers.
  const anchor = resolveAnchor(account.startingDate, account.startingBalance, storedSnapshot);
  const anchorLiveAsOf = liveAnchorAsOf(account.startingDate, storedSnapshot);
  const bankData = createBankDataLoader(userId);
  const [mortgageTransfers, budgetTransfers, goalTransfers, tripTransfers, currentMonthActuals] = await Promise.all([
    getMortgageTransfersForAccount(userId, accountId, onIncomplete),
    getBudgetTransfersForAccount(userId, accountId, onIncomplete),
    getGoalTransfersForAccount(userId, account.id, account.currency, onIncomplete),
    getTripTransfersForAccount(userId, accountId, onIncomplete),
    getCurrentMonthActualsForAccount(userId, accountId, account, storedSnapshot, bankData, onIncomplete),
  ]);
  // Not actualized ⇒ no live anchor (a manual/genesis anchor of an earlier
  // month), whose own balance is already the month-start balance.
  const anchorMonthStartBalance = currentMonthActuals?.openingBalance ?? anchor.startBalance;

  return {
    account,
    recurringItems,
    plannedItems,
    salaryConfigs,
    taxedIncomes,
    latestSnapshot: storedSnapshot,
    mortgageTransfers,
    budgetTransfers,
    goalTransfers,
    tripTransfers,
    currentMonthActuals,
    anchorLiveAsOf,
    anchorMonthStartBalance,
    bankData,
  };
}

/**
 * Booked bank transactions from this account's linked (non-excluded)
 * cash/savings bank accounts, flattened across links. Returns [] when no
 * such link exists.
 */
export async function getLinkedCashBankTransactions(
  userId: string,
  accountId: string,
  bankData: BankDataLoader = createBankDataLoader(userId)
): Promise<BankTransaction[]> {
  const connections = await bankData.connections();
  const cashLinks = connections.flatMap((conn) =>
    conn.linkedAccounts.filter(
      (link) =>
        (link.accountRole === 'cash' || link.accountRole === 'savings') &&
        link.linkedFinancialAccountId === accountId &&
        !link.isExcluded
    )
  );
  if (cashLinks.length === 0) return [];

  const txGroups = await Promise.all(cashLinks.map((link) => bankData.ledger(link.id)));
  return txGroups.flat();
}

/**
 * Settlement-credit sources for every credit card PAID FROM this account: one
 * `CardPaymentSource` per non-excluded card link, listing its booked payment
 * credits (the money paid INTO the card, identified by `isCardPayment`). The
 * retrospective engine matches these against opaque cash-ledger bill-payment
 * debits so a past-month card bill collapses into one drillable "Card: X" line.
 * Returns [] when no card is linked (so non-card accounts are unaffected), and
 * a bank problem never breaks the core cashflow.
 */
export async function getCardPaymentSourcesForAccount(
  userId: string,
  accountId: string,
  bankData: BankDataLoader = createBankDataLoader(userId)
): Promise<CardPaymentSource[]> {
  try {
    const connections = await bankData.connections();
    const cardLinks = connections.flatMap((conn) =>
      conn.linkedAccounts
        .filter(
          (link) =>
            link.accountRole === 'credit-card' &&
            !link.isExcluded &&
            link.linkedFinancialAccountId === accountId
        )
        .map((link) => ({ link, aspspName: conn.aspspName }))
    );
    if (cardLinks.length === 0) return [];

    const sources = await Promise.all(
      cardLinks.map(async ({ link, aspspName }) => {
        const txs = await bankData.ledger(link.id);
        const cardName = link.customName || link.name || `${aspspName} card`;
        return { linkId: link.id, cardName, credits: bookedCardPaymentCredits(txs) };
      })
    );
    return sources.filter((s) => s.credits.length > 0);
  } catch (error) {
    console.error('Card payment source gathering failed:', error);
    return [];
  }
}

/**
 * The actualized anchor month's `currentMonthActuals` (see
 * `shouldActualizeAnchorMonth` and `anchorMonthActuals` in
 * src/lib/live-anchor.ts): every booked row of the anchor month from the
 * account's linked cash/savings ledgers plus the month-start balance O. The
 * engine starts that month at O + Σ rows and marks matching forecast lines
 * paid. Returns null when the month is not actualized. A bank problem must
 * never break the core cashflow projection: a failed ledger read yields no
 * rows (a stored `monthStartBalance` is still honoured).
 */
export async function getCurrentMonthActualsForAccount(
  userId: string,
  accountId: string,
  account: FinancialAccount,
  storedSnapshot: BalanceSnapshot | null,
  bankData: BankDataLoader = createBankDataLoader(userId),
  onIncomplete?: () => void,
): Promise<CurrentMonthActuals | null> {
  const anchor = resolveAnchor(account.startingDate, account.startingBalance, storedSnapshot);
  const asOf = liveAnchorAsOf(account.startingDate, storedSnapshot);
  const currentMonth = getCurrentYearMonth();
  // Cheap exits first: a future anchor, or a past manual/genesis anchor on an
  // account with no linked ledger, never actualizes.
  if (compareYearMonths(anchor.startMonth, currentMonth) > 0) return null;
  let transactions: BankTransaction[] = [];
  let categorize: Categorize | null = null;
  try {
    [transactions, categorize] = await Promise.all([
      getLinkedCashBankTransactions(userId, accountId, bankData),
      bankData.categorizer(),
    ]);
  } catch (error) {
    console.error('Current-month actuals gathering failed:', error);
    onIncomplete?.();
  }
  if (!shouldActualizeAnchorMonth(anchor.startMonth, asOf, currentMonth, hasBookedRowsInMonth(transactions, anchor.startMonth))) {
    return null;
  }
  const opening = anchorMonthOpeningBalance(account.startingDate, account.startingBalance, storedSnapshot, transactions);
  const actuals = anchorMonthActuals(anchor.startMonth, opening, transactions);
  if (!categorize) return actuals;
  const byId = new Map(transactions.map((t) => [t.id, t]));
  return {
    ...actuals,
    transactions: actuals.transactions.map((t) => ({
      ...t,
      spendingCategory: categorize(byId.get(t.id)!).category ?? undefined,
    })),
  };
}

/**
 * Per-month mortgage transfers this user owes from a given cash account. For each
 * shared mortgage where the user's membership links to `accountId`, run the
 * amortization engine and emit the user's `monthlyDeposit` per month. Returns []
 * when no mortgage is linked, so accounts without a mortgage are unaffected.
 */
export async function getMortgageTransfersForAccount(userId: string, accountId: string, onIncomplete?: () => void): Promise<MortgageTransfer[]> {
  const transfers: MortgageTransfer[] = [];
  try {
    const mortgages = await cachedGetMortgagesForUser(userId);
    // Only mortgages this user pays from `accountId`; usually 0-1, but fetch
    // their projection inputs in parallel rather than awaiting in a loop.
    const relevant = mortgages.filter((m) => {
      if (m.isArchived) return false;
      const me = m.members.find((mem) => mem.userId === userId);
      return !!me && me.linkedAccountId === accountId;
    });

    const perMortgage = await Promise.all(
      relevant.map(async (m) => {
        const inputs = await cachedGetMortgageProjectionData(m.id);
        if (!inputs) { onIncomplete?.(); return [] as MortgageTransfer[]; }
        const genesis = getMortgageStartDate(inputs.mortgage);
        const maxTerm = Math.max(...inputs.mortgage.loans.map((l) => l.originalTermMonths), 12);
        const end = addMonths(genesis, maxTerm + 24);
        const months = calculateMortgageProjection(inputs, end);
        const paymentDay = inputs.mortgage.loans.find((l) => l.paymentDayOfMonth)?.paymentDayOfMonth;
        return months.flatMap((mm) => {
          const pos = mm.members.find((p) => p.userId === userId);
          return pos && pos.monthlyDeposit > 0.005
            ? [{
                yearMonth: mm.yearMonth, mortgageId: m.id, mortgageName: inputs.mortgage.name, amount: pos.monthlyDeposit,
                ...(paymentDay ? { dueDate: format(getDebitDate(mm.yearMonth, paymentDay).debit, 'yyyy-MM-dd') } : {}),
              }]
            : [];
        });
      }),
    );
    transfers.push(...perMortgage.flat());
  } catch (error) {
    // A mortgage problem must never break the core cashflow projection.
    console.error('Mortgage transfer injection failed:', error);
    onIncomplete?.();
  }
  return transfers;
}

/**
 * Sum of expenses tagged "paid by this card" that occur in a given month.
 * A recurring item's occurrence override (a planned row with
 * `isRecurringOverride`, keyed by `linkedRecurringItemId` + `scheduledDate`)
 * applies exactly as in `calculateProjection`: `skipOccurrence` drops that
 * month, an override `amount` replaces the item's amount.
 * Exported for tests.
 */
export function taggedSpendForMonth(
  recurring: RecurringItem[],
  planned: PlannedItem[],
  month: YearMonth,
  cardLinkId: string
): number {
  const eff = (amount: number, isShared?: boolean, ratio?: number) =>
    isShared ? amount * (ratio ?? 0.5) : amount;
  const overrides = new Map<string, PlannedItem>();
  for (const p of planned) {
    if (p.isRecurringOverride && p.linkedRecurringItemId && p.scheduledDate === month) {
      overrides.set(p.linkedRecurringItemId, p);
    }
  }
  let total = 0;
  for (const item of recurring) {
    if (item.paidByCardLinkId !== cardLinkId || item.type !== 'expense') continue;
    if (!isRecurringItemActiveInMonth(item, month)) continue;
    const override = overrides.get(item.id);
    if (override?.skipOccurrence) continue;
    total += eff(override?.amount ?? item.amount, item.isShared, item.shareRatio);
  }
  for (const item of planned) {
    // Override rows only modify their recurring item (above), never add spend.
    if (item.isRecurringOverride) continue;
    if (item.paidByCardLinkId !== cardLinkId || item.type !== 'expense') continue;
    if (item.kind === 'one-off') {
      if (item.scheduledDate === month) total += eff(item.amount, item.isShared, item.shareRatio);
    } else if (getPlannedRepeatingOccurrences(item, month, month).length > 0) {
      total += eff(item.amount, item.isShared, item.shareRatio);
    }
  }
  return total;
}

/**
 * Per-month credit-card bills for cards PAID FROM this account:
 *  - REAL bills for closed statements (computeCardBilling, basis 'statement').
 *  - The OPEN cycle's bill = actual booked+pending spend so far + the cycle
 *    forecast (tagged items + expectedMonthlySpend) pro-rated over the days
 *    still ahead (basis 'open-cycle') — real transactions drive the number.
 *  - FORECAST bills for cycles beyond that = the expenses tagged "paid by this
 *    card" due that cycle + the expectedMonthlySpend buffer (basis 'forecast'),
 *    so long-term projections keep assuming ongoing card costs.
 * Pass the FULL (unfiltered) item lists — tagged card spend feeds the forecast.
 * `endDate` (optional) caps the forecast bills at the projection's own end
 * month. Returns [] when no card is linked. A card problem must never break
 * cashflow.
 */
export async function computeCardBillTransfersForAccount(
  userId: string,
  accountId: string,
  account: FinancialAccount,
  recurring: RecurringItem[],
  planned: PlannedItem[],
  bankData: BankDataLoader = createBankDataLoader(userId),
  endDate?: YearMonth,
  onIncomplete?: () => void,
): Promise<CardBillTransfer[]> {
  try {
    const connections = await bankData.connections();
    const currentYM = getCurrentYearMonth();
    // Backups can carry custom horizons longer than the current action allows.
    // Bound forecast work independently, using the core projection's limit.
    const safetyEnd = addMonths(currentYM, MAX_MONTH_ITERATIONS);
    const rollingMonths = Math.min(Math.max(account.planningHorizonMonths ?? 120, 1), MAX_MONTH_ITERATIONS);
    const planHorizonEnd = isYearMonth(account.customEndDate)
      ? account.customEndDate
      : addMonths(currentYM, rollingMonths);
    // A caller whose projection stops at `endDate` (e.g. the Home glance's
    // current month) needs no forecast bills past it.
    const cappedEnd = endDate && compareYearMonths(endDate, planHorizonEnd) < 0 ? endDate : planHorizonEnd;
    const horizonEnd = compareYearMonths(cappedEnd, safetyEnd) < 0 ? cappedEnd : safetyEnd;

    const cardLinks = connections.flatMap((conn) =>
      conn.linkedAccounts
        .filter(
          (link) =>
            link.accountRole === 'credit-card' &&
            !link.isExcluded &&
            link.linkedFinancialAccountId === accountId
        )
        .map((link) => ({ link, aspspName: conn.aspspName }))
    );

    // Cards are independent — load and bill them in parallel, then flatten in
    // connection/link order so the output order stays deterministic.
    const perCard = await Promise.allSettled(
      cardLinks.map(async ({ link, aspspName }) => {
        const transfers: CardBillTransfer[] = [];
        const txs = await bankData.ledger(link.id);
        const cardName = link.customName || link.name || `${aspspName} card`;
        const buffer = link.expectedMonthlySpend ?? 0;
        const now = new Date();

        // Expected total for the open cycle: tagged items for the cycle's
        // spend month + the buffer. The engine adds only its pro-rata share
        // for the not-yet-elapsed part of the cycle on top of actuals.
        let openCycleForecast = 0;
        if (link.statementDay && link.paymentDueDay) {
          const { spendYearMonth } = getOpenCycleMonths(
            link.statementDay, link.paymentDueDay, now, link.statementCloseOverrides
          );
          openCycleForecast = taggedSpendForMonth(recurring, planned, spendYearMonth, link.id) + buffer;
        }

        const result = computeCardBilling({
          statementDay: link.statementDay,
          statementCloseOverrides: link.statementCloseOverrides,
          paymentDueDay: link.paymentDueDay,
          outstanding: link.outstanding,
          lastStatementBalance: link.lastStatementBalance,
          transactions: txs.map(toCardTxn),
          openCycleForecast,
          now,
        });

        // Real bills from the bank statement + the blended open cycle.
        let lastCoveredDue = currentYM;
        for (const bill of result.bills) {
          transfers.push({
            yearMonth: bill.billYearMonth,
            linkId: link.id,
            cardName,
            amount: bill.amount,
            isEstimate: bill.isEstimate,
            basis: bill.basis,
            dueDate: bill.dueDate,
            statementCloseDate: bill.statementCloseDate,
          });
          if (compareYearMonths(bill.billYearMonth, lastCoveredDue) > 0) lastCoveredDue = bill.billYearMonth;
        }

        // Forecast future cycles beyond the open one (needs cycle config).
        if (link.statementDay && link.paymentDueDay) {
          let due = addMonths(lastCoveredDue, 1);
          while (compareYearMonths(due, horizonEnd) <= 0) {
            // The cycle paid by a bill due in `due` closes the prior month when
            // the due day is on/before the statement day, else the same month.
            const spendMonth = link.paymentDueDay <= link.statementDay ? addMonths(due, -1) : due;
            const amount = taggedSpendForMonth(recurring, planned, spendMonth, link.id) + buffer;
            if (amount > 0.005) {
              transfers.push({
                yearMonth: due, linkId: link.id, cardName, amount, isEstimate: true, basis: 'forecast',
                dueDate: dateInMonth(due, link.paymentDueDay),
              });
            }
            due = addMonths(due, 1);
          }
        }
        return transfers;
      })
    );
    // A failed ledger must not discard the other cards' forecasts.
    if (perCard.some(result => result.status === 'rejected')) {
      console.error('Some card bills could not be calculated.');
      onIncomplete?.();
    }
    return perCard.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  } catch (error) {
    console.error('Card bill injection failed:', error);
    onIncomplete?.();
    return [];
  }
}

/**
 * Per-month flows of the user's confirmed budgets linked to this account
 * (planned costs out, usable funding in), computed by the budget engine.
 * Returns [] when no budget is linked, so other accounts are unaffected.
 */
export async function getBudgetTransfersForAccount(userId: string, accountId: string, onIncomplete?: () => void): Promise<BudgetTransfer[]> {
  try {
    const [budgets, trips] = await Promise.all([cachedGetBudgets(userId), cachedGetTrips(userId)]);
    return budgets
      .filter(b => b.status === 'confirmed' && !b.isArchived && b.linkedAccountId === accountId)
      // A trip-linked per-diem source's amount is hydrated live from the trip
      // (stored amount is only a snapshot); do this before the funding-income
      // line is computed so the injected income matches the trip.
      .map(b => hydrateBudgetFundingFromTrips(b, trips))
      .flatMap(b => computeBudgetTransfers(b));
  } catch (error) {
    // A budget problem must never break the core cashflow projection.
    console.error('Budget transfer injection failed:', error);
    onIncomplete?.();
    return [];
  }
}

/**
 * Per-goal target-amount transfer for goals that qualify for cashflow
 * injection (`goalInjectsIntoCashflow`, `src/lib/goal-utils.ts`) and are
 * linked to this account. One transfer per goal, at its target month.
 * Returns [] when no such goal is linked, so other accounts are unaffected.
 */
export async function getGoalTransfersForAccount(userId: string, accountId: string, currency: FinancialAccount['currency'], onIncomplete?: () => void): Promise<GoalTransfer[]> {
  try {
    const goals = await cachedGetGoals(userId);
    return goals
      .filter((g) => goalInjectsIntoCashflow(g) && g.linkedAccountId === accountId && g.currency === currency)
      .map((g) => ({ yearMonth: g.targetDate!, goalId: g.id, goalName: g.name, amount: g.targetAmount }));
  } catch (error) {
    // A goal problem must never break the core cashflow projection.
    console.error('Goal transfer injection failed:', error);
    onIncomplete?.();
    return [];
  }
}

/**
 * Per-trip expected per-diem reimbursement transfer for trips linked to this
 * account. Only non-reimbursed trips (status 'planned'/'completed') inject —
 * marking a trip 'reimbursed' stops the cashflow injection, same as a settled
 * budget/goal. The amount is `calculatePerDiem`'s total against the trip's
 * snapshotted rates, so a later per-diem rate change never retroactively
 * alters an already-planned trip.
 */
export async function getTripTransfersForAccount(userId: string, accountId: string, onIncomplete?: () => void): Promise<TripTransfer[]> {
  try {
    const [trips, budgets] = await Promise.all([cachedGetTrips(userId), cachedGetBudgets(userId)]);
    // Double-count guard: a trip whose per-diem already reaches cashflow via a
    // confirmed, account-linked budget (tripIdsFundedByActiveBudgets) must not
    // also inject its own reimbursement income.
    const funded = tripIdsFundedByActiveBudgets(budgets);
    return trips
      .filter((t) => t.status !== 'reimbursed' && t.linkedAccountId === accountId && !funded.has(t.id))
      .map((t) => ({
        yearMonth: t.expectedReimbursementMonth,
        tripId: t.id,
        tripName: t.name,
        amount: calculatePerDiem(t).total,
      }));
  } catch (error) {
    // A trip problem must never break the core cashflow projection.
    console.error('Trip transfer injection failed:', error);
    onIncomplete?.();
    return [];
  }
}
