import { format, subMonths } from 'date-fns';
import type { SplitExpense, SplitGroupMember } from '@/types';
import { parseAmountToCents } from './split-csv';

export interface SplitHistoryFilters {
  date: 'all' | 'this-month' | 'last-month' | 'custom';
  from: string;
  to: string;
  category: string;
  person: string;
  kind: 'all' | SplitExpense['kind'];
}

export const EMPTY_SPLIT_HISTORY_FILTERS: SplitHistoryFilters = {
  date: 'all', from: '', to: '', category: '', person: '', kind: 'all',
};

export function hasSplitHistoryFilters(filters: SplitHistoryFilters): boolean {
  return filters.date !== 'all' || !!filters.category || !!filters.person || filters.kind !== 'all';
}

function searchText(value: string): string {
  return value.trim().toLocaleLowerCase('fi-FI').normalize('NFC').replace(/\s+/g, ' ');
}

function involvedMembers(row: SplitExpense): string[] {
  if (row.kind === 'payment') return [row.fromUserId, row.toUserId];
  if (row.paidBy || row.owed) {
    return [...new Set([...(row.paidBy ?? []), ...(row.owed ?? [])]
      .filter((share) => share.amountCents !== 0)
      .map((share) => share.userId))];
  }
  // Imported rows can only identify people with a known net contribution.
  return Object.keys(row.netByUserId).filter((id) => row.netByUserId[id] !== 0);
}

/** Match raw ledger rows before either view orders and pages the results. */
export function filterSplitHistory(
  rows: readonly SplitExpense[],
  members: ReadonlyArray<Pick<SplitGroupMember, 'userId' | 'name'>>,
  query: string,
  filters: SplitHistoryFilters,
  today = new Date(),
  viewerId?: string,
): SplitExpense[] {
  const needle = searchText(query);
  // Restrict amount searches to currency precision: the CSV parser also accepts
  // scientific notation and rounds extra decimals, which are poor search matches.
  const amount = /^[€$£]?\s*\d+(?:\s\d{3})*(?:[.,]\d{1,2})?\s*[€$£]?$/.test(needle)
    ? parseAmountToCents(needle)
    : null;
  const names = new Map(members.map((m) => [m.userId, m.name]));
  const nameOf = (id: string) => names.get(id) ?? 'Someone';
  const ledgerName = (id: string) => id === viewerId ? 'You' : nameOf(id).trim().split(/\s+/)[0];
  const month = filters.date === 'this-month' || filters.date === 'last-month'
    ? format(filters.date === 'last-month' ? subMonths(today, 1) : today, 'yyyy-MM')
    : '';

  return rows.filter((row) => {
    if (filters.kind !== 'all' && filters.kind !== row.kind) return false;
    if (month && !row.date.startsWith(month)) return false;
    if (filters.date === 'custom' &&
        ((filters.from && row.date < filters.from) || (filters.to && row.date > filters.to))) return false;
    const category = row.kind === 'expense' ? row.category : 'Payment';
    if (filters.category && category !== filters.category) return false;
    if (!filters.person && !needle) return true;
    const involved = involvedMembers(row);
    if (filters.person && !involved.includes(filters.person)) return false;
    if (!needle || row.amountCents === amount) return true;

    const titles = row.kind === 'expense' ? [row.title] : [
      `${nameOf(row.fromUserId)} paid ${nameOf(row.toUserId)}`,
      `${ledgerName(row.fromUserId)} paid ${ledgerName(row.toUserId)}`,
    ];
    return [...titles, row.note ?? '', category, ...involved.map(nameOf),
      ...(viewerId && involved.includes(viewerId) ? ['You'] : []),
    ].some((field) => searchText(field).includes(needle));
  });
}
