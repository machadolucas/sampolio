'use server';

/**
 * Finding anything of the user's by name (the search box). The query is only
 * compared, never stored or logged: it can be as private as what it finds.
 */

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { bankAccountLabel, txDisplayDate } from '@/lib/bank-utils';
import {
  cachedGetAccountProjectionData, cachedGetAccounts, cachedGetBudgets, cachedGetGoals, cachedGetSplitExpensesForMonths,
  cachedGetSplitGroupsForUser, cachedGetSplitGroupSummary, cachedGetTrips, cachedGetWealthData,
} from '@/lib/db/cached';
import { lineHref, splitExpenseHref } from '@/lib/line-links';
import { createBankDataLoader } from '@/lib/projection-inputs';
import { EMPTY_TRANSACTION_FILTERS, matchesTransaction, matchesWords } from '@/lib/transaction-search';
import type { ApiResponse, Currency, DrawerState } from '@/types';

export interface SearchResult {
  key: string;
  title: string;
  /** What it is, e.g. "Goal" or "Bank · Everyday". */
  kind: string;
  /** Formatted in the browser, where Demo mode can mask it. */
  amount?: number;
  currency?: Currency;
  date?: string;
  /** A page to open, or … */
  href?: string;
  /** … an item to open in its form. */
  drawer?: Pick<DrawerState, 'entityType' | 'entityId' | 'accountId'>;
}

const PER_KIND = 5;
const MAX_RESULTS = 20;
const querySchema = z.string().trim().min(2).max(100);

const take = <T>(rows: readonly T[], matches: (row: T) => boolean): T[] => {
  const found: T[] = [];
  for (const row of rows) {
    if (matches(row)) found.push(row);
    if (found.length === PER_KIND) break;
  }
  return found;
};

export async function searchEverything(input: string): Promise<ApiResponse<SearchResult[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) return { success: true, data: [] };
    const query = parsed.data;
    const userId = session.user.id;
    const named = (row: { name: string }) => matchesWords(query, [row.name]);
    const bank = createBankDataLoader(userId);

    // A part that fails is simply not found; the rest still is.
    const part = (load: () => Promise<SearchResult[]>) =>
      load().catch((error): SearchResult[] => {
        console.error('Search part failed:', error instanceof Error ? error.name : 'Unknown');
        return [];
      });

    const parts = await Promise.all([
      part(async () => {
        const accounts = (await cachedGetAccounts(userId)).filter((a) => !a.isArchived);
        const items = await Promise.all(accounts.map(async (account) => {
          const data = await cachedGetAccountProjectionData(userId, account.id);
          const salaryItems = new Set(data.salaryConfigs.map((s) => s.linkedRecurringItemId));
          const found = [
            ...data.recurringItems.filter((r) => !salaryItems.has(r.id)).map((r) => ({ id: r.id, name: r.name, amount: r.amount, entityType: r.type as string, kind: r.type === 'income' ? 'Income' : 'Expense' })),
            ...data.plannedItems.filter((p) => !p.isRecurringOverride).map((p) => ({ id: p.id, name: p.name, amount: p.amount, entityType: 'planned', kind: p.type === 'income' ? 'Planned income' : 'Planned expense' })),
            ...data.salaryConfigs.map((s) => ({ id: s.id, name: s.name, amount: s.netSalary, entityType: 'salary', kind: 'Salary' })),
            ...data.taxedIncomes.map((t) => ({ id: t.id, name: t.name, amount: t.netAmount, entityType: 'taxed-income', kind: 'Income' })),
          ];
          return take(found, named).map((i): SearchResult => ({
            key: `item-${i.id}`, title: i.name, kind: `${i.kind} · ${account.name}`, amount: i.amount, currency: account.currency,
            drawer: { entityType: i.entityType, entityId: i.id, accountId: account.id },
          }));
        }));
        return [
          ...take(accounts, named).map((a): SearchResult => ({ key: `account-${a.id}`, title: a.name, kind: 'Cash account', drawer: { entityType: 'account', entityId: a.id } })),
          ...items.flat().slice(0, PER_KIND * 2),
        ];
      }),
      part(async () => take((await cachedGetGoals(userId)).filter((g) => !g.isArchived), named).map((g) => ({
        key: `goal-${g.id}`, title: g.name, kind: 'Goal', amount: g.targetAmount, currency: g.currency, href: lineHref('goal', g.id)!,
      }))),
      part(async () => take(await cachedGetBudgets(userId), named).map((b) => ({
        key: `budget-${b.id}`, title: b.name, kind: 'Budget', href: lineHref('budget', b.id)!,
      }))),
      part(async () => take(await cachedGetTrips(userId), named).map((t) => ({
        key: `trip-${t.id}`, title: t.name, kind: 'Trip', href: lineHref('trip', t.id)!,
      }))),
      part(async () => {
        const wealth = await cachedGetWealthData(userId);
        const open = (entityType: string, kind: string, rows: { id: string; name: string; isArchived: boolean }[]) =>
          take(rows.filter((r) => !r.isArchived), named).map((r): SearchResult => ({ key: `${entityType}-${r.id}`, title: r.name, kind, drawer: { entityType, entityId: r.id } }));
        return [
          ...open('investment', 'Investment', wealth.investments),
          ...open('receivable', 'Money owed to you', wealth.receivables),
          ...open('debt', 'Debt', wealth.debts),
        ];
      }),
      part(async () => {
        const groups = await cachedGetSplitGroupsForUser(userId);
        const rows = (await Promise.all(groups.map(async (group) => {
          const { monthsWithData } = await cachedGetSplitGroupSummary(group.id);
          return (await cachedGetSplitExpensesForMonths(group.id, monthsWithData)).map((row) => ({ row, group }));
        }))).flat().sort((a, b) => b.row.date.localeCompare(a.row.date));
        return [
          ...take(groups, named).map((g): SearchResult => ({ key: `group-${g.id}`, title: g.name, kind: 'Split group', href: `/split/${g.id}` })),
          ...take(rows, ({ row }) => row.kind === 'expense' && matchesWords(query, [row.title, row.note])).map(({ row, group }): SearchResult => ({
            key: `split-${row.id}`, title: row.kind === 'expense' ? row.title : 'Payment', kind: `Split · ${group.name}`,
            amount: row.amountCents / 100, currency: row.currency, date: row.date, href: splitExpenseHref({ groupId: group.id, id: row.id, date: row.date }),
          })),
        ];
      }),
      part(async () => {
        const links = (await bank.connections()).flatMap((c) => c.linkedAccounts);
        const rows = (await Promise.all(links.map(async (link) => (await bank.ledger(link.id)).map((tx) => ({ tx, link })))))
          .flat().sort((a, b) => txDisplayDate(b.tx).localeCompare(txDisplayDate(a.tx)));
        return take(rows, ({ tx }) => matchesTransaction(tx, { ...EMPTY_TRANSACTION_FILTERS, query })).map(({ tx, link }): SearchResult => ({
          key: `tx-${tx.id}`, title: tx.counterpartyName ?? tx.remittanceInfo?.split('\n')[0] ?? 'Transaction', kind: `Bank · ${bankAccountLabel(link)}`,
          amount: tx.amount, currency: tx.currency, date: txDisplayDate(tx).slice(0, 10), href: `/bank?account=${link.id}&tx=${tx.id}`,
        }));
      }),
    ]);
    return { success: true, data: parts.flat().slice(0, MAX_RESULTS) };
  } catch (error) {
    // The message could repeat the query; the name is enough.
    console.error('Search error:', error instanceof Error ? error.name : 'Unknown');
    return { success: false, error: 'Search failed' };
  }
}
