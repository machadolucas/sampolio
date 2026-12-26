import { describe, expect, it } from 'vitest';
import { EMPTY_TRANSACTION_FILTERS as none, filtersForTransaction, hasTransactionFilters, matchesTransaction } from './transaction-search';

const tx = { amount: -12.5, bookingDate: '2026-12-02', transactionDate: '2026-11-30', counterpartyName: 'KAHVILA Ääni', remittanceInfo: 'Korttiosto\nHelsinki', referenceNumber: '1234 5672' };
const match = (over: Partial<typeof none>) => matchesTransaction(tx, { ...none, ...over });

describe('matchesTransaction', () => {
  it('finds words in any order across name, message and reference', () => {
    expect(match({ query: 'helsinki kahvila' })).toBe(true);
    expect(match({ query: 'ääni' })).toBe(true);
    expect(match({ query: '12345672' })).toBe(true);
    expect(match({ query: 'kahvila turku' })).toBe(false);
  });

  it('finds an amount typed the Finnish or English way, from its first digits', () => {
    expect(match({ query: '12,50' })).toBe(true);
    expect(match({ query: '−12.5 €' })).toBe(true);
    expect(match({ query: '12,5' })).toBe(true);
    expect(match({ query: '2,50' })).toBe(false);
  });

  it('filters by purchase date, amount and direction', () => {
    expect(match({ from: '2026-11-30', to: '2026-11-30' })).toBe(true);
    expect(match({ from: '2026-12-01' })).toBe(false);
    expect(match({ min: 12.5, max: 12.5 })).toBe(true);
    expect(match({ min: 13 })).toBe(false);
    expect(match({ direction: 'in' })).toBe(false);
    expect(match({ direction: 'out' })).toBe(true);
  });

  it('knows when nothing was asked', () => {
    expect(hasTransactionFilters({ ...none, query: '  ' })).toBe(false);
    expect(hasTransactionFilters({ ...none, max: 0 })).toBe(true);
  });
});

describe('filtersForTransaction', () => {
  it('reveals a linked purchase while preserving each compatible filter', () => {
    const filters = { ...none, from: '2026-12-01', to: '2026-11-30', min: 13, max: 14, direction: 'in' as const, query: 'ääni' };
    const compatible = filtersForTransaction(tx, filters);
    expect(compatible).toEqual({ ...none, to: '2026-11-30', max: 14, query: 'ääni' });
    expect(matchesTransaction(tx, compatible)).toBe(true);
    expect(filtersForTransaction(tx, { ...compatible, query: 'other', max: 0, direction: 'out' }))
      .toEqual({ ...none, to: '2026-11-30', direction: 'out' });
  });
});
