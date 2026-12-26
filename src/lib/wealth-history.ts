/**
 * Net worth at the end of each past month, rebuilt from what is already stored
 * (pure, unit-tested). The wealth projection starts at the current month; this
 * is the real line to its left.
 *
 * Every source is converted to a MONTH-END value first:
 *  - a bank retrospective row's `endingBalance` is one already;
 *  - a manual check-in for month M is M's opening balance, so it is the end of M−1;
 *  - a bank-sync snapshot for M carries `monthStartBalance` (the end of M−1), and
 *    its live balance stands in for the end of M when nothing better exists.
 *
 * Between known points the last confirmed value carries forward. A cash
 * account carries its first known balance backward too (the money existed
 * before it was tracked). Investments, receivables and debts count from their
 * start month. Without a confirmed closing balance, receivables apply posted
 * repayments. Months that needed a guess for cash are flagged `estimated`.
 *
 * Not covered: credit-card debt (its past level was never stored, so callers
 * must compare without it) and archived entities.
 */

import { addMonths } from '@/lib/projection';
import { receivableBalanceAt, receivableOpeningBalance } from '@/lib/receivable-balance';
import type {
  BalanceSnapshot,
  Debt,
  EntityType,
  FinancialAccount,
  InvestmentAccount,
  MonthlyProjection,
  MortgageProjectionMonth,
  Receivable,
  ReceivableRepayment,
  WealthProjectionMonth,
  YearMonth,
} from '@/types';

export const WEALTH_HISTORY_MONTHS = 24;

export interface WealthHistoryMonth extends WealthProjectionMonth {
  /** At least one cash balance had no record for this month end. */
  estimated: boolean;
}

export interface WealthHistoryInputs {
  /** Active entities only. */
  accounts: Pick<FinancialAccount, 'id' | 'name' | 'startingBalance' | 'startingDate'>[];
  investments: Pick<InvestmentAccount, 'id' | 'name' | 'startingValuation' | 'valuationDate'>[];
  receivables: Pick<Receivable, 'id' | 'name' | 'initialPrincipal' | 'startDate'>[];
  receivableRepayments?: Record<string, ReceivableRepayment[]>;
  debts: Pick<Debt, 'id' | 'name' | 'initialPrincipal' | 'originalPrincipal' | 'startDate'>[];
  snapshots: BalanceSnapshot[];
  /** Bank-actual past months per cash account id. */
  retrospectives: Record<string, Pick<MonthlyProjection, 'yearMonth' | 'endingBalance'>[]>;
  /** One full schedule per active mortgage. */
  mortgages: { name: string; months: MortgageProjectionMonth[] }[];
  /** Month-end Split position in currency units. */
  splitNetByMonth: Record<YearMonth, number>;
  userId: string;
}

/** Month-end values by month. */
type Points = Map<YearMonth, number>;

function snapshotPoints(snapshots: BalanceSnapshot[], type: EntityType, id: string, current: YearMonth): Points {
  const points: Points = new Map();
  const mine = snapshots.filter((s) => s.entityType === type && s.entityId === id);
  // Weakest evidence first, so a later `set` upgrades it.
  for (const s of mine) {
    if (s.source === 'bank-sync' && s.yearMonth < current) points.set(s.yearMonth, s.actualBalance);
  }
  for (const s of mine) {
    const opening = s.source === 'bank-sync' ? s.monthStartBalance : s.actualBalance;
    if (opening !== undefined) points.set(addMonths(s.yearMonth, -1), opening);
  }
  return points;
}

/** The point at `month`, else the last one before it, else the first after it. */
function valueAt(points: Points, month: YearMonth): { value: number; exact: boolean } | null {
  const exact = points.get(month);
  if (exact !== undefined) return { value: exact, exact: true };
  let before: YearMonth | null = null;
  let after: YearMonth | null = null;
  for (const m of points.keys()) {
    if (m < month && (before === null || m > before)) before = m;
    if (m > month && (after === null || m < after)) after = m;
  }
  const nearest = before ?? after;
  return nearest === null ? null : { value: points.get(nearest)!, exact: false };
}

/** Value of something that counts from `start` on; 0 before it existed. */
function startedValue(points: Points, start: YearMonth, month: YearMonth): number {
  if (month < start) return 0;
  return Math.abs(valueAt(points, month)?.value ?? 0);
}

/**
 * Oldest → newest, ending with the month before `current`. Empty when there is
 * no recorded cash balance to build on.
 */
export function computeWealthHistory(
  inputs: WealthHistoryInputs,
  current: YearMonth,
  monthsBack = WEALTH_HISTORY_MONTHS
): WealthHistoryMonth[] {
  const { snapshots, userId } = inputs;

  const cash = inputs.accounts.map((account) => {
    const points = snapshotPoints(snapshots, 'cash-account', account.id, current);
    for (const row of inputs.retrospectives[account.id] ?? []) {
      if (row.yearMonth < current) points.set(row.yearMonth, row.endingBalance);
    }
    // A check-in overwrites `startingBalance`, so it only dates back to the
    // start month on an account that was never checked in or synced.
    if (points.size === 0) points.set(addMonths(account.startingDate, -1), account.startingBalance);
    return { account, points };
  });

  const investments = inputs.investments.map((entity) => {
    const points = snapshotPoints(snapshots, 'investment', entity.id, current);
    const opening = addMonths(entity.valuationDate, -1);
    if (!points.has(opening)) points.set(opening, entity.startingValuation);
    return { entity, points, start: entity.valuationDate };
  });
  const receivableSnapshots = Map.groupBy(snapshots.filter(s => s.entityType === 'receivable'), s => s.entityId);
  const receivables = inputs.receivables.map((entity) => {
    const snapshots = receivableSnapshots.get(entity.id) ?? [];
    const confirmedOpenings = new Map<YearMonth, number>();
    for (const snapshot of snapshots) {
      const opening = receivableOpeningBalance(entity, snapshot);
      if (opening !== null) confirmedOpenings.set(snapshot.yearMonth, opening);
    }
    return { entity, snapshots, confirmedOpenings, repayments: inputs.receivableRepayments?.[entity.id] ?? [] };
  });
  const debts = inputs.debts.map((entity) => {
    const points = snapshotPoints(snapshots, 'debt', entity.id, current);
    const opening = addMonths(entity.startDate, -1);
    // Like a cash balance, `initialPrincipal` is overwritten by check-ins.
    const original = entity.originalPrincipal ?? (points.size === 0 ? entity.initialPrincipal : undefined);
    if (original !== undefined && !points.has(opening)) points.set(opening, original);
    return { entity, points, start: entity.startDate };
  });

  const earliest = addMonths(current, -monthsBack);
  const last = addMonths(current, -1);
  const known = cash.flatMap(({ points }) => [...points.keys()]).filter((m) => m <= last);
  if (known.length === 0) return [];
  const firstKnown = known.reduce((a, b) => (a < b ? a : b));

  const out: WealthHistoryMonth[] = [];
  for (let month = firstKnown > earliest ? firstKnown : earliest; month <= last; month = addMonths(month, 1)) {
    let estimated = false;
    const cashAccountsBreakdown = cash.map(({ account, points }) => {
      const found = valueAt(points, month);
      if (!found?.exact) estimated = true;
      return { accountId: account.id, name: account.name, balance: found?.value ?? 0 };
    });
    const investmentsBreakdown = investments.map(({ entity, points, start }) => ({
      accountId: entity.id, name: entity.name, valuation: startedValue(points, start, month),
    }));
    const nextMonth = addMonths(month, 1);
    const receivablesBreakdown = receivables.map(({ entity, snapshots, confirmedOpenings, repayments }) => ({
      receivableId: entity.id,
      name: entity.name,
      balance: month < entity.startDate
        ? 0
        : confirmedOpenings.get(nextMonth) ?? receivableBalanceAt(entity, repayments, snapshots, month).currentBalance,
    }));
    const debtsBreakdown = debts.map(({ entity, points, start }) => ({
      debtId: entity.id, name: entity.name, principal: startedValue(points, start, month),
    }));
    const mortgagesBreakdown = inputs.mortgages.flatMap(({ name, months }, index) => {
      const position = months.find((m) => m.yearMonth === month)?.members.find((m) => m.userId === userId);
      return position
        ? [{ mortgageId: `mortgage-${index}`, name, stake: position.stake, liability: position.liability, equity: position.equity }]
        : [];
    });

    const cashAccountsTotal = cashAccountsBreakdown.reduce((sum, r) => sum + r.balance, 0);
    const investmentsTotal = investmentsBreakdown.reduce((sum, r) => sum + r.valuation, 0);
    const receivablesTotal = receivablesBreakdown.reduce((sum, r) => sum + r.balance, 0);
    const debtsTotal = debtsBreakdown.reduce((sum, r) => sum + r.principal, 0);
    const mortgageEquityTotal = mortgagesBreakdown.reduce((sum, r) => sum + r.equity, 0);
    const splitNetTotal = inputs.splitNetByMonth[month] ?? 0;
    const [year, monthNumber] = month.split('-').map(Number);
    out.push({
      yearMonth: month,
      year,
      month: monthNumber,
      cashAccountsTotal,
      cashAccountsBreakdown,
      investmentsTotal,
      investmentsBreakdown,
      receivablesTotal,
      receivablesBreakdown,
      debtsTotal,
      debtsBreakdown,
      mortgageEquityTotal,
      mortgageLiabilityTotal: mortgagesBreakdown.reduce((sum, r) => sum + r.liability, 0),
      mortgageStakeTotal: mortgagesBreakdown.reduce((sum, r) => sum + r.stake, 0),
      mortgagesBreakdown,
      splitNetTotal,
      netWorth:
        cashAccountsTotal + investmentsTotal + receivablesTotal - debtsTotal +
        mortgageEquityTotal + splitNetTotal,
      estimated,
    });
  }
  return out;
}

/**
 * How net worth changed since the end of last month, or undefined when last
 * month isn't fully known. Compares without credit cards on both sides, because
 * past card debt isn't stored.
 */
export function netWorthChangeSinceLastMonth(
  history: readonly Pick<WealthHistoryMonth, 'yearMonth' | 'netWorth' | 'estimated'>[],
  current: YearMonth,
  netWorthWithoutCards: number
): number | undefined {
  const previous = history.find((m) => m.yearMonth === addMonths(current, -1));
  return previous && !previous.estimated ? netWorthWithoutCards - previous.netWorth : undefined;
}
