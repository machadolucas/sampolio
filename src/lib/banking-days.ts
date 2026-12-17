/**
 * Finnish banking-day calendar (pure, client-safe).
 *
 * A loan debit that falls on a weekend or a bank holiday moves to the next
 * banking day, and interest keeps running until then, so the calendar decides
 * how many days of interest each payment carries.
 */

import { addDays, differenceInCalendarDays, isSameDay, isWeekend } from 'date-fns';
import type { YearMonth } from '@/types';
import { parseYearMonth } from './projection';

/** Easter Sunday (Gregorian, anonymous algorithm). */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return new Date(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

const FIXED_HOLIDAYS: Record<string, string> = {
  '1-1': "New Year's Day",
  '1-6': 'Epiphany',
  '5-1': 'May Day',
  '12-6': 'Independence Day',
  '12-24': 'Christmas Eve',
  '12-25': 'Christmas Day',
  '12-26': "St Stephen's Day",
};

/** Name of the Finnish bank holiday on `date`, or null. Weekends are not holidays. */
export function getBankHolidayName(date: Date): string | null {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const fixed = FIXED_HOLIDAYS[`${month}-${day}`];
  if (fixed) return fixed;

  // Midsummer Eve is the Friday between 19 and 25 June.
  if (month === 6 && date.getDay() === 5 && day >= 19 && day <= 25) return 'Midsummer Eve';

  const easter = easterSunday(date.getFullYear());
  if (isSameDay(date, addDays(easter, -2))) return 'Good Friday';
  if (isSameDay(date, addDays(easter, 1))) return 'Easter Monday';
  if (isSameDay(date, addDays(easter, 39))) return 'Ascension Day';
  return null;
}

export function isBankingDay(date: Date): boolean {
  return !isWeekend(date) && getBankHolidayName(date) === null;
}

/** `date` itself when banks are open, otherwise the next day they are. */
export function nextBankingDay(date: Date): Date {
  let day = date;
  while (!isBankingDay(day)) day = addDays(day, 1);
  return day;
}

export interface DebitDate {
  /** The agreed payment date (the day is clamped to the month's length). */
  nominal: Date;
  /** When the bank actually debits: the next banking day on or after `nominal`. */
  debit: Date;
}

export function getDebitDate(yearMonth: YearMonth, paymentDayOfMonth: number): DebitDate {
  const { year, month } = parseYearMonth(yearMonth);
  const lastDay = new Date(year, month, 0).getDate();
  const nominal = new Date(year, month - 1, Math.min(paymentDayOfMonth, lastDay));
  return { nominal, debit: nextBankingDay(nominal) };
}

/** Days of interest between two dates (the first counts, the last does not). */
export function daysBetween(from: Date, to: Date): number {
  return differenceInCalendarDays(to, from);
}
