/**
 * Home's two forward-looking answers (pure, unit-tested):
 *  - "Safe to spend": what is left of the money that is really in the account
 *    after everything still expected to go out this month;
 *  - "Coming up": the dated bills and income of the next two weeks.
 */

import { addDays, differenceInCalendarDays, format, parseISO } from 'date-fns';
import { nameWords } from '@/lib/category-utils';
import { dateInMonth } from '@/lib/projection';
import type { BankTransaction, MonthlyProjection, ProjectionLineItem, YearMonth } from '@/types';

const round2 = (n: number) => Math.round(n * 100) / 100;
const remainingOf = (line: ProjectionLineItem) => (line.isPaid ? 0 : (line.remainingAmount ?? line.amount));

export interface SafeToSpend {
  /** Booked balance right now. */
  available: number;
  /** Card holds and other outgoing rows the bank hasn't booked yet (positive). */
  pending: number;
  /** Bills and planned spending still to come this month (positive). */
  stillToPay: number;
  /** available − pending − stillToPay; negative when the month doesn't add up. */
  amount: number;
  daysLeft: number; // today included
  perDay: number; // 0 when nothing is left
  /** Part of `available` meant for savings goals on this account. */
  forGoals: number;
}

/**
 * Null unless the month is actualized from bank data: without a live balance
 * the number would only be a forecast wearing a promise. Income that hasn't
 * arrived is deliberately left out.
 */
export function computeSafeToSpend(
  month: Pick<MonthlyProjection, 'yearMonth' | 'startingBalance' | 'expenseBreakdown' | 'isActualized'>,
  pendingOut: number,
  goalTargets: readonly number[],
  today: string
): SafeToSpend | null {
  if (!month.isActualized || today.slice(0, 7) !== month.yearMonth) return null;
  const stillToPay = month.expenseBreakdown.reduce((sum, line) => sum + remainingOf(line), 0);
  const available = month.startingBalance;
  const amount = available - pendingOut - stillToPay;
  const daysLeft = differenceInCalendarDays(parseISO(dateInMonth(month.yearMonth, 31)), parseISO(today)) + 1;
  const goals = goalTargets.reduce((sum, target) => sum + Math.max(0, target), 0);
  return {
    available: round2(available),
    pending: round2(pendingOut),
    stillToPay: round2(stillToPay),
    amount: round2(amount),
    daysLeft,
    perDay: amount > 0 ? round2(amount / daysLeft) : 0,
    forGoals: round2(Math.min(goals, Math.max(0, available))),
  };
}

/**
 * The day an item usually moves, learned from up to a year of booked rows with
 * the same direction, a similar amount and a shared distinctive word. Null when
 * fewer than two months agree within a few days.
 */
export function usualDay(
  line: Pick<ProjectionLineItem, 'name' | 'amount'>,
  type: 'income' | 'expense',
  transactions: readonly Pick<BankTransaction, 'amount' | 'bookingDate' | 'counterpartyName' | 'remittanceInfo' | 'status'>[]
): number | null {
  const wanted = new Set(nameWords(line.name).filter((w) => w.length >= 4));
  if (wanted.size === 0) return null;
  const sign = type === 'income' ? 1 : -1;
  const dayByMonth = new Map<YearMonth, number>();
  for (const tx of transactions) {
    if (tx.status !== 'booked' || Math.sign(tx.amount) !== sign) continue;
    if (Math.abs(Math.abs(tx.amount) - line.amount) > Math.max(2, line.amount * 0.2)) continue;
    const words = nameWords(`${tx.counterpartyName ?? ''} ${tx.remittanceInfo ?? ''}`);
    if (!words.some((w) => wanted.has(w))) continue;
    dayByMonth.set(tx.bookingDate.slice(0, 7), Number(tx.bookingDate.slice(8, 10)));
  }
  const days = [...dayByMonth.values()].sort((a, b) => a - b);
  if (days.length < 2) return null;
  const median = days[Math.floor((days.length - 1) / 2)];
  return days.filter((d) => Math.abs(d - median) <= 4).length * 2 > days.length ? median : null;
}

export interface UpcomingItem {
  /** Stable list key. */
  key: string;
  itemId: string;
  name: string;
  amount: number;
  type: 'income' | 'expense';
  source: ProjectionLineItem['source'];
  /** 'YYYY-MM-DD', or null for "sometime this month". */
  date: string | null;
  /** The date was learned from the bank rather than set or known. */
  isUsualDay: boolean;
  /** Its day has passed but the bank hasn't shown it. */
  isLate: boolean;
  isEstimate: boolean;
}

export const UPCOMING_DAYS = 14;

/**
 * What is expected from today through `days` ahead, soonest first, then this
 * month's undated items. `months` are the projection rows of this and the next
 * month (paid lines and planned budgets for the month as a whole are skipped).
 */
export function computeUpcoming(
  months: readonly Pick<MonthlyProjection, 'yearMonth' | 'incomeBreakdown' | 'expenseBreakdown'>[],
  transactions: Parameters<typeof usualDay>[2],
  today: string,
  days = UPCOMING_DAYS
): UpcomingItem[] {
  const until = format(addDays(parseISO(today), days), 'yyyy-MM-dd');
  const thisMonth = today.slice(0, 7);
  const items: UpcomingItem[] = [];
  for (const month of months) {
    const lines = [
      ...month.incomeBreakdown.map((line) => ({ line, type: 'income' as const })),
      ...month.expenseBreakdown.map((line) => ({ line, type: 'expense' as const })),
    ];
    for (const { line, type } of lines) {
      const amount = remainingOf(line);
      if (amount < 0.005) continue;
      // Budgets are a month's worth of spending, not a payment on a day.
      if (line.source === 'budget' || line.source === 'bank-actual') continue;
      const learned = line.dueDate ? null : usualDay(line, type, transactions);
      const date = line.dueDate ?? (learned ? dateInMonth(month.yearMonth, learned) : null);
      if (date === null && month.yearMonth !== thisMonth) continue;
      if (date !== null && (date > until || (date < today && month.yearMonth !== thisMonth))) continue;
      items.push({
        key: `${month.yearMonth}:${line.source}:${line.itemId}:${type}`,
        itemId: line.itemId,
        name: line.name.replace(/^(Mortgage|Card|Goal): /, ''),
        amount: round2(amount),
        type,
        source: line.source,
        date,
        isUsualDay: learned !== null,
        isLate: date !== null && date < today,
        isEstimate: line.source === 'credit-card' && /\((cycle in progress|estimate)\)$/.test(line.name),
      });
    }
  }
  return items.sort((a, b) => {
    if (a.date !== b.date) return a.date === null ? 1 : b.date === null ? -1 : a.date.localeCompare(b.date);
    return b.amount - a.amount || a.key.localeCompare(b.key);
  });
}
