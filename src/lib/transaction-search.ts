/**
 * Finding a payment across every linked account (pure, unit-tested).
 */

import { txDisplayDate } from '@/lib/bank-utils';
import type { BankTransaction } from '@/types';

export interface TransactionFilters {
  query: string;
  from: string; // 'YYYY-MM-DD' or ''
  to: string;
  min: number | null; // absolute amounts
  max: number | null;
  direction: 'all' | 'in' | 'out';
}

export const EMPTY_TRANSACTION_FILTERS: TransactionFilters = { query: '', from: '', to: '', min: null, max: null, direction: 'all' };

export function hasTransactionFilters(f: TransactionFilters): boolean {
  return f.query.trim() !== '' || f.from !== '' || f.to !== '' || f.min !== null || f.max !== null || f.direction !== 'all';
}

const fold = (value: string) => value.toLocaleLowerCase('fi-FI').normalize('NFC').replace(/\s+/g, ' ').trim();

/** Every word of `query` appears somewhere in `texts`, in any order and case. */
export function matchesWords(query: string, texts: readonly (string | undefined)[]): boolean {
  const haystack = fold(texts.filter(Boolean).join(' '));
  return fold(query).split(' ').every((word) => haystack.includes(word));
}

/** "12,5", "1 234.50 €" → "12.5", "1234.50"; null for anything that isn't just an amount. */
function amountText(query: string): string | null {
  const text = query.replace(/[€\s\u00a0−-]/g, '').replace(',', '.');
  return /^\d+(\.\d{0,2})?$/.test(text) ? text : null;
}

type Searchable = Pick<
  BankTransaction,
  'amount' | 'bookingDate' | 'transactionDate' | 'counterpartyName' | 'remittanceInfo' | 'referenceNumber' | 'note'
>;

/**
 * Every word must appear somewhere in the shop name, message, note or reference
 * (in any order); a plain amount also matches the sums that start with it.
 */
export function matchesTransaction(tx: Searchable, f: TransactionFilters): boolean {
  if (f.direction === 'in' && tx.amount <= 0) return false;
  if (f.direction === 'out' && tx.amount >= 0) return false;
  const date = txDisplayDate(tx);
  if (f.from && date < f.from) return false;
  if (f.to && date > f.to) return false;
  const cents = Math.round(Math.abs(tx.amount) * 100);
  if (f.min !== null && cents < Math.round(f.min * 100)) return false;
  if (f.max !== null && cents > Math.round(f.max * 100)) return false;

  const query = fold(f.query);
  if (!query) return true;
  const amount = amountText(query);
  if (amount && (cents / 100).toFixed(2).startsWith(amount)) return true;
  return matchesWords(query, [tx.counterpartyName, tx.remittanceInfo, tx.note, tx.referenceNumber?.replace(/\s/g, '')]);
}

/** A deep link only clears the independent ledger filters that hide its target. */
export function filtersForTransaction(tx: Searchable, filters: TransactionFilters): TransactionFilters {
  const result = { ...EMPTY_TRANSACTION_FILTERS };
  for (const key of Object.keys(filters) as (keyof TransactionFilters)[]) {
    const condition = { [key]: filters[key] };
    if (matchesTransaction(tx, { ...EMPTY_TRANSACTION_FILTERS, ...condition })) Object.assign(result, condition);
  }
  return result;
}
