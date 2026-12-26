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

/** Every query word appears somewhere in the fields, in any order and case. */
export function createWordMatcher(query: string) {
  const words = fold(query).split(' ');
  return (texts: readonly (string | undefined)[]): boolean => {
    const haystack = fold(texts.filter(Boolean).join(' '));
    return words.every((word) => haystack.includes(word));
  };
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
export function createTransactionMatcher(f: TransactionFilters) {
  const query = fold(f.query);
  const amount = amountText(query);
  const matchesWords = createWordMatcher(query);
  const minCents = f.min === null ? null : Math.round(f.min * 100);
  const maxCents = f.max === null ? null : Math.round(f.max * 100);

  return (tx: Searchable): boolean => {
    if (f.direction === 'in' && tx.amount <= 0) return false;
    if (f.direction === 'out' && tx.amount >= 0) return false;
    if (f.from || f.to) {
      const date = txDisplayDate(tx);
      if (f.from && date < f.from) return false;
      if (f.to && date > f.to) return false;
    }
    if (amount || minCents !== null || maxCents !== null) {
      const cents = Math.round(Math.abs(tx.amount) * 100);
      if (minCents !== null && cents < minCents) return false;
      if (maxCents !== null && cents > maxCents) return false;
      if (amount && (cents / 100).toFixed(2).startsWith(amount)) return true;
    }
    return !query || matchesWords([tx.counterpartyName, tx.remittanceInfo, tx.note, tx.referenceNumber?.replace(/\s/g, '')]);
  };
}

export function matchesTransaction(tx: Searchable, filters: TransactionFilters): boolean {
  return createTransactionMatcher(filters)(tx);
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
