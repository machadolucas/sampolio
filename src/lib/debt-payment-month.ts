import { isValid, parseISO } from 'date-fns';
import type { YearMonth } from '@/types';
import { isYearMonth } from './safe-id';

/** Use the stored calendar month for scheduling, leaving the original payment date intact. */
export function debtPaymentMonth(value: unknown): YearMonth | null {
  if (typeof value !== 'string') return null;
  if (value.length === 7 && isYearMonth(value)) return value;
  if (value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !isValid(parseISO(value))) return null;
  return value.slice(0, 7);
}
