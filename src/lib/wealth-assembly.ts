/**
 * Pure assembly of the full wealth projection from the raw inputs that the
 * dashboard aggregate reads return (`getOverviewData` / `getGoalsPageData` in
 * `src/lib/actions/dashboard-data.ts`, gathered server-side by
 * `gatherWealthInputs` in `src/lib/wealth-inputs.ts`).
 *
 * Client-safe (no server imports): the engines (`calculateWealthProjection`,
 * `calculateMortgageProjection`) still run in the browser exactly as before —
 * only the data fetching moved server-side. Overview and net-worth goals share
 * this so they can't drift apart.
 */

import { calculateWealthProjection, getLatestEndDate, type WealthProjectionData } from '@/lib/wealth-projection';
import { calculateMortgageProjection } from '@/lib/mortgage-projection';
import { isEuriborUpdateDue } from '@/lib/mortgage-utils';
import { addMonths, compareYearMonths } from '@/lib/projection';
import { computeActualsRollup } from '@/lib/budget-utils';
import { snapshotEntityKey } from '@/lib/latest-snapshots';
import type { MortgageProjectionInputsResult } from '@/lib/actions/shared-mortgages';
import type {
  BalanceSnapshot,
  CashBalance,
  Budget,
  CardLiability,
  Currency,
  Debt,
  DebtExtraPayment,
  DebtReferenceRate,
  FinancialAccount,
  InvestmentAccount,
  InvestmentContribution,
  MonthlyProjection,
  Receivable,
  ReceivableRepayment,
  WealthProjectionMonth,
  YearMonth,
} from '@/types';

/** One cash account's projection as the wealth engine consumes it. */
export interface CashProjectionSlice {
  monthly: MonthlyProjection[];
  /** Bank-actual past months — only filled for the account(s) that asked for it. */
  retrospective: MonthlyProjection[];
}

export interface WealthMortgageInput {
  name: string;
  inputs: MortgageProjectionInputsResult;
}

/**
 * Everything the wealth projection needs, as plain serializable data. Entity
 * lists hold ACTIVE (non-archived) entities only; child rows are keyed by the
 * parent id; `latestSnapshots` is keyed by `snapshotEntityKey`.
 */
export interface WealthInputs {
  accounts: FinancialAccount[];
  investments: InvestmentAccount[];
  receivables: Receivable[];
  debts: Debt[];
  contributions: Record<string, InvestmentContribution[]>;
  repayments: Record<string, ReceivableRepayment[]>;
  referenceRates: Record<string, DebtReferenceRate[]>;
  extraPayments: Record<string, DebtExtraPayment[]>;
  latestSnapshots: Record<string, BalanceSnapshot>;
  cashProjections: Record<string, CashProjectionSlice>;
  mortgages: WealthMortgageInput[];
  cardLiabilities: CardLiability[];
  /** Today's balance, including archived groups, in the ledger's own cents. */
  splitNetByCurrency: Partial<Record<Currency, number>>;
}

/** Raw multi-currency inputs cannot be passed to the projection engine. */
export interface ScopedWealthInputs extends Omit<WealthInputs, 'splitNetByCurrency'> {
  currency: Currency;
  splitNetCents: number;
}

/** Keep the primary account first. An account is not required to hold a
 * foreign investment, loan, credit card, mortgage or open Split balance. */
export function getWealthCurrencies(inputs: WealthInputs): Currency[] {
  const currencies = new Set<Currency>();
  for (const list of [inputs.accounts, inputs.investments, inputs.receivables, inputs.debts, inputs.cardLiabilities]) {
    for (const item of list) currencies.add(item.currency);
  }
  for (const { inputs: { mortgage } } of inputs.mortgages) currencies.add(mortgage.currency);
  for (const [currency, cents] of Object.entries(inputs.splitNetByCurrency)) {
    if (cents) currencies.add(currency as Currency);
  }
  return currencies.size ? [...currencies] : ['EUR'];
}

/** Filter before any arithmetic. Child records are looked up only by the
 * parent's id. Limit projections too, including extra linked accounts. */
export function selectWealthCurrency(inputs: WealthInputs, currency: Currency): ScopedWealthInputs {
  const matches = (item: { currency: Currency }) => item.currency === currency;
  const accounts = inputs.accounts.filter(matches);
  const { splitNetByCurrency, ...rest } = inputs;
  return {
    ...rest,
    currency,
    accounts,
    cashProjections: Object.fromEntries(accounts.flatMap(({ id }) =>
      inputs.cashProjections[id] ? [[id, inputs.cashProjections[id]]] : [])),
    investments: inputs.investments.filter(matches),
    receivables: inputs.receivables.filter(matches),
    debts: inputs.debts.filter(matches),
    mortgages: inputs.mortgages.filter(({ inputs: { mortgage } }) => matches(mortgage)),
    cardLiabilities: inputs.cardLiabilities.filter(matches),
    splitNetCents: splitNetByCurrency[currency] ?? 0,
  };
}

export interface WealthAssembly {
  months: WealthProjectionMonth[];
  startDate: YearMonth;
  endDate: YearMonth;
  /** First active mortgage whose yearly Euribor reset is due (reminder banner). */
  euriborDue: { name: string; lastResetDate: Date } | null;
  /** The member's current-month slice across their mortgages, or null. */
  mortgageSlice: { equity: number; liability: number; stake: number } | null;
}

function toMap<T>(record: Record<string, T>): Map<string, T> {
  return new Map(Object.entries(record));
}

function snapshotMap(inputs: ScopedWealthInputs, type: 'investment' | 'receivable' | 'debt', ids: string[]) {
  return new Map<string, BalanceSnapshot | null>(
    ids.map((id) => [id, inputs.latestSnapshots[snapshotEntityKey(type, id)] ?? null])
  );
}

/** The engine's input shape, minus the mortgage series (added by `assembleWealthProjection`). */
export function buildWealthProjectionData(inputs: ScopedWealthInputs, currentUserId: string | undefined): WealthProjectionData {
  return {
    cashAccounts: inputs.accounts,
    cashProjections: new Map(
      Object.entries(inputs.cashProjections).map(([id, p]) => [id, p.monthly] as [string, MonthlyProjection[]])
    ),
    investments: inputs.investments,
    investmentContributions: toMap(inputs.contributions),
    receivables: inputs.receivables,
    receivableRepayments: toMap(inputs.repayments),
    debts: inputs.debts,
    debtReferenceRates: toMap(inputs.referenceRates),
    debtExtraPayments: toMap(inputs.extraPayments),
    investmentSnapshots: snapshotMap(inputs, 'investment', inputs.investments.map((i) => i.id)),
    receivableSnapshots: snapshotMap(inputs, 'receivable', inputs.receivables.map((r) => r.id)),
    debtSnapshots: snapshotMap(inputs, 'debt', inputs.debts.map((d) => d.id)),
    mortgageProjections: [],
    mortgageNames: [],
    currentUserId,
    cardLiabilities: inputs.cardLiabilities,
    splitNetTotal: inputs.splitNetCents / 100,
  };
}

/** Reminders apply to all mortgages even when viewing another currency. */
export function getEuriborDue(mortgages: WealthMortgageInput[], now: Date): WealthAssembly['euriborDue'] {
  for (const { name, inputs } of mortgages) {
    const due = isEuriborUpdateDue(inputs.mortgage, inputs.rates, now);
    if (due.due) return { name, lastResetDate: due.lastResetDate };
  }
  return null;
}

/**
 * Project mortgages to the wealth horizon, fold them in, and run the wealth
 * engine from `startDate` (the current month).
 */
export function assembleWealthProjection(
  inputs: ScopedWealthInputs,
  currentUserId: string | undefined,
  startDate: YearMonth,
  horizonMonths = 60,
  now: Date = new Date()
): WealthAssembly {
  const data = buildWealthProjectionData(inputs, currentUserId);
  const endDate = getLatestEndDate(data, horizonMonths);

  const euriborDue = getEuriborDue(inputs.mortgages, now);
  for (const { name, inputs: m } of inputs.mortgages) {
    data.mortgageProjections!.push(calculateMortgageProjection(m, endDate));
    data.mortgageNames!.push(name);
  }

  const months = calculateWealthProjection(data, startDate, endDate);
  const current = months[0];
  const mortgageSlice = inputs.mortgages.length > 0 && currentUserId
    ? {
        equity: current?.mortgageEquityTotal ?? 0,
        liability: current?.mortgageLiabilityTotal ?? 0,
        stake: current?.mortgageStakeTotal ?? 0,
      }
    : null;

  return {
    months,
    startDate,
    endDate,
    euriborDue,
    mortgageSlice,
  };
}

/**
 * Each active cash account's current value: its latest real balance (bank-sync
 * or check-in snapshot) when one exists, else the manual starting balance.
 */
export function currentCashBalances(inputs: Pick<WealthInputs, 'accounts' | 'latestSnapshots'>): Map<string, number> {
  return new Map(inputs.accounts.map((a) => [a.id, describeCashBalance(a, inputs.latestSnapshots).amount] as [string, number]));
}

/** One cash account's current balance and its origin. */
export function describeCashBalance(
  account: Pick<FinancialAccount, 'id' | 'startingBalance' | 'startingDate'>,
  latestSnapshots: Record<string, BalanceSnapshot>
): CashBalance {
  const snapshot = latestSnapshots[snapshotEntityKey('cash-account', account.id)];
  if (!snapshot) return { amount: account.startingBalance, source: 'starting', asOf: account.startingDate };
  return snapshot.source === 'bank-sync'
    ? { amount: snapshot.actualBalance, source: 'bank', asOf: snapshot.balanceAsOf ?? snapshot.createdAt.slice(0, 10) }
    : { amount: snapshot.actualBalance, source: 'check-in', asOf: snapshot.yearMonth };
}

/** Card outstanding total + available-of-limit (only cards with a known limit count toward the ratio). */
export function summarizeCardCredit(cards: Pick<CardLiability, 'linkId' | 'name' | 'outstanding' | 'creditLimit' | 'availableCredit'>[]): {
  outstandingTotal: number;
  credit: { available: number; limit: number } | null;
} {
  const outstandingTotal = cards.reduce((s, c) => s + c.outstanding, 0);
  const withLimit = cards.filter((c) => typeof c.creditLimit === 'number' && c.creditLimit > 0);
  const limit = withLimit.reduce((s, c) => s + (c.creditLimit ?? 0), 0);
  const available = withLimit.reduce(
    (s, c) => s + (c.availableCredit ?? Math.max(0, (c.creditLimit ?? 0) - c.outstanding)),
    0
  );
  return { outstandingTotal, credit: limit > 0 ? { available, limit } : null };
}

export type BudgetBanner = { type: 'upcoming' | 'over-budget'; budget: Budget; category?: string };

/**
 * At most one budget reminder: an over-budget category on an active confirmed
 * budget beats a confirmed budget starting this or next month.
 */
export function pickBudgetBanner(budgets: Budget[], currentYearMonth: YearMonth): BudgetBanner | null {
  const confirmed = budgets.filter((b) => b.status === 'confirmed' && !b.isArchived);
  for (const b of confirmed) {
    const isActive = compareYearMonths(b.startMonth, currentYearMonth) <= 0 && compareYearMonths(currentYearMonth, b.endMonth) <= 0;
    if (!isActive) continue;
    const over = computeActualsRollup(b).perCategory.find((c) => c.planned > 0 && c.actual > c.planned);
    if (over) return { type: 'over-budget', budget: b, category: over.category };
  }
  const next = addMonths(currentYearMonth, 1);
  const upcoming = confirmed.find((b) => b.startMonth === currentYearMonth || b.startMonth === next);
  if (upcoming && compareYearMonths(currentYearMonth, upcoming.endMonth) <= 0) return { type: 'upcoming', budget: upcoming };
  return null;
}
