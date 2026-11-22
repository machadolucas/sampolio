import { describe, expect, it } from 'vitest';
import type { SplitExpense, SplitExpenseItem, SplitPayment } from '@/types';
import {
  EMPTY_SPLIT_HISTORY_FILTERS,
  filterSplitHistory,
  hasSplitHistoryFilters,
  type SplitHistoryFilters,
} from './split-history-search';

const members = [
  { userId: 'alex', name: 'Alex Example' },
  { userId: 'sam', name: 'Sam Example' },
];
const expense: SplitExpenseItem = {
  id: 'receipt', groupId: 'group', kind: 'expense', date: '2025-12-01',
  title: 'Café lunch', category: 'Food', note: 'Meeting before the train',
  currency: 'EUR', amountCents: 1250, source: 'manual',
  paidBy: [{ userId: 'alex', amountCents: 1250 }],
  owed: [{ userId: 'alex', amountCents: 1250 }], netByUserId: {},
  createdAt: '2026-01-10T16:00:00Z', updatedAt: '2026-01-10T16:00:00Z', createdByUserId: 'sam',
};
const imported: SplitExpenseItem = {
  ...expense, id: 'import', date: '2025-12-31', amountCents: 12500, note: undefined,
  title: 'Train fare', category: 'Travel', source: 'import', paidBy: undefined, owed: undefined,
  netByUserId: { alex: 0, sam: -6250, former: 6250 },
};
const payment: SplitPayment = {
  id: 'payment', groupId: 'group', kind: 'payment', date: '2026-01-01', currency: 'EUR',
  amountCents: 2000, source: 'manual', fromUserId: 'alex', toUserId: 'sam',
  createdByUserId: 'alex', netByUserId: { alex: 2000, sam: -2000 },
  createdAt: '2026-01-01T16:00:00Z', updatedAt: '2026-01-01T16:00:00Z',
};
const records = [payment, imported, expense];
const today = new Date(2026, 0, 14);

function match(query = '', filters: Partial<SplitHistoryFilters> = {}, rows: SplitExpense[] = records) {
  return filterSplitHistory(rows, members, query, { ...EMPTY_SPLIT_HISTORY_FILTERS, ...filters }, today, 'alex')
    .map((row) => row.id);
}

describe('split group history search', () => {
  it('matches titles, notes, categories and member names case-insensitively', () => {
    expect(match(' cafe\u0301 ')).toEqual(['receipt']);
    expect(match('BEFORE    the train')).toEqual(['receipt']);
    expect(match('travel')).toEqual(['import']);
    expect(match('sam example')).toEqual(['payment', 'import']);
    expect(match('you')).toEqual(['payment', 'receipt']);
  });

  it('matches full, exact amounts with either decimal separator', () => {
    expect(match('12,50')).toEqual(['receipt']);
    expect(match('€12.5')).toEqual(['receipt']);
    expect(match('125')).toEqual(['import']);
    expect(match('12')).toEqual([]);
    expect(match('12,4999')).toEqual([]);
    expect(match('1e2')).toEqual([]);
  });

  it('uses payment direction and supports both ledger and activity member labels', () => {
    expect(match('you paid Sam')).toEqual(['payment']);
    expect(match('Alex Example paid Sam Example')).toEqual(['payment']);
    expect(match('Sam paid you')).toEqual([]);
  });

  it('combines kind, category and people using paid/owed shares, import nets and both payment ends', () => {
    expect(match('', { person: 'alex', kind: 'expense' })).toEqual(['receipt']);
    expect(match('fare', { person: 'sam', kind: 'expense', category: 'Travel', date: 'last-month' })).toEqual(['import']);
    expect(match('fare', { person: 'alex' })).toEqual([]);
    expect(match('', { person: 'alex', kind: 'payment' })).toEqual(['payment']);
    expect(match('', { person: 'sam', kind: 'payment' })).toEqual(['payment']);
    const shared = { ...expense, owed: [{ userId: 'sam', amountCents: 1250 }] };
    expect(match('', { person: 'sam', kind: 'expense' }, [shared])).toEqual(['receipt']);
  });

  it('uses inclusive row dates, including backdated items created in another month', () => {
    expect(match('', { date: 'last-month' })).toEqual(['import', 'receipt']);
    expect(match('', { date: 'this-month' })).toEqual(['payment']);
    expect(match('', { date: 'custom', from: '2025-12-31', to: '2026-01-01' })).toEqual(['payment', 'import']);
    expect(match('', { date: 'custom', to: '2025-12-01' })).toEqual(['receipt']);
  });

  it('finds a row past the first 30 and drops an edited row when it stops matching', () => {
    const recent = Array.from({ length: 35 }, (_, i) => ({ ...payment, id: `payment-${i}` }));
    expect(match('café', {}, [...recent, expense])).toEqual(['receipt']);
    expect(match('café', {}, [...recent, { ...expense, title: 'Picnic' }])).toEqual([]);
  });

  it('treats only applied dimensions as active', () => {
    expect(hasSplitHistoryFilters({ ...EMPTY_SPLIT_HISTORY_FILTERS, from: '2026-01-01' })).toBe(false);
    expect(hasSplitHistoryFilters({ ...EMPTY_SPLIT_HISTORY_FILTERS, person: 'sam' })).toBe(true);
  });
});
