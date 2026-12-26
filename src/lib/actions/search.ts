'use server';

/**
 * Finding anything of the user's by name (the search box). The query is only
 * compared, never stored or logged: it can be as private as what it finds.
 */

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { bankAccountLabel, txDisplayDate } from '@/lib/bank-utils';
import {
  cachedGetAccountProjectionData,
  cachedGetAccounts,
  cachedGetBankConnections,
  cachedGetBankTransactions,
  cachedGetBudgets,
  cachedGetDebts,
  cachedGetGoals,
  cachedGetInvestmentAccounts,
  cachedGetReceivableIdentities,
  cachedGetSplitExpensesForMonth,
  cachedGetSplitGroupSummary,
  cachedGetSplitGroupsForUser,
  cachedGetTrips,
} from '@/lib/db/cached';
import { lineHref, splitExpenseHref } from '@/lib/line-links';
import { createTransactionMatcher, createWordMatcher, EMPTY_TRANSACTION_FILTERS } from '@/lib/transaction-search';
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

type DatedSearchResult = SearchResult & { date: string };
type NamedEntity = { id: string; name: string; isArchived: boolean };

const PER_KIND = 5;
const MAX_RESULTS = 20;
const querySchema = z.string().trim().min(2).max(100);

function take<T>(rows: readonly T[], matches: (row: T) => boolean): T[] {
  const found: T[] = [];
  for (const row of rows) {
    if (matches(row)) found.push(row);
    if (found.length === PER_KIND) break;
  }
  return found;
}

/** Retain only the newest matches. Keys break date ties independently of read order. */
function keepNewest(results: DatedSearchResult[], candidate: DatedSearchResult): void {
  const before = results.findIndex((result) =>
    candidate.date > result.date || (candidate.date === result.date && candidate.key < result.key));
  if (before === -1) {
    if (results.length < PER_KIND) results.push(candidate);
    return;
  }
  results.splice(before, 0, candidate);
  if (results.length > PER_KIND) results.pop();
}

function canBeNewest(results: DatedSearchResult[], date: string): boolean {
  return results.length < PER_KIND || date >= results[PER_KIND - 1].date;
}

/** Allocate slots one per matching source in each round, then preserve source grouping. */
function limitResults(sources: SearchResult[][]): SearchResult[] {
  const counts = sources.map(() => 0);
  let remaining = MAX_RESULTS;
  const longest = Math.max(...sources.map((source) => source.length));
  for (let rank = 0; rank < longest && remaining > 0; rank++) {
    for (const [index, source] of sources.entries()) {
      if (source.length <= rank) continue;
      counts[index]++;
      if (--remaining === 0) break;
    }
  }
  return sources.flatMap((source, index) => source.slice(0, counts[index]));
}

export async function searchEverything(input: string): Promise<ApiResponse<SearchResult[]> & { partial?: boolean }> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) return { success: true, data: [] };
    const query = parsed.data;
    const userId = session.user.id;
    const matchesText = createWordMatcher(query);
    const named = (row: { name: string }) => matchesText([row.name]);
    let partial = false;

    async function read<T>(source: string, load: () => Promise<T>): Promise<T | undefined> {
      try {
        return await load();
      } catch {
        partial = true;
        console.error('Search source failed:', source);
        return undefined;
      }
    }

    const accounts = read('cash accounts', async () => (await cachedGetAccounts(userId)).filter((a) => !a.isArchived));
    const groups = read('Split groups', () => cachedGetSplitGroupsForUser(userId));
    const open = (entityType: string, kind: string, source: NamedEntity[]) =>
      take(source, (row) => !row.isArchived && named(row)).map((row): SearchResult => ({
        key: `${entityType}-${row.id}`, title: row.name, kind, drawer: { entityType, entityId: row.id },
      }));

    const sources = await Promise.all([
      accounts.then((rows) => open('account', 'Cash account', rows ?? [])),
      (async () => {
        const items = await Promise.all((await accounts ?? []).map((account) => read('cashflow items', async () => {
          const data = await cachedGetAccountProjectionData(userId, account.id);
          const salaryItems = new Set(data.salaryConfigs.map((s) => s.linkedRecurringItemId));
          const found = [
            ...data.recurringItems.filter((r) => !salaryItems.has(r.id)).map((r) => ({ id: r.id, name: r.name, amount: r.amount, entityType: r.type, kind: r.type === 'income' ? 'Income' : 'Expense' })),
            ...data.plannedItems.filter((p) => !p.isRecurringOverride).map((p) => ({ id: p.id, name: p.name, amount: p.amount, entityType: 'planned', kind: p.type === 'income' ? 'Planned income' : 'Planned expense' })),
            ...data.salaryConfigs.map((s) => ({ id: s.id, name: s.name, amount: s.netSalary, entityType: 'salary', kind: 'Salary' })),
            ...data.taxedIncomes.map((t) => ({ id: t.id, name: t.name, amount: t.netAmount, entityType: 'taxed-income', kind: 'Income' })),
          ];
          return take(found, named).map((item): SearchResult => ({
            key: `item-${account.id}:${item.entityType}:${item.id}`, title: item.name, kind: `${item.kind} · ${account.name}`,
            amount: item.amount, currency: account.currency,
            drawer: { entityType: item.entityType, entityId: item.id, accountId: account.id },
          }));
        })));
        return items.flatMap((rows) => rows ?? []).slice(0, PER_KIND * 2);
      })(),
      read('goals', async () => take(await cachedGetGoals(userId), (goal) => !goal.isArchived && named(goal)).map((goal) => ({
        key: `goal-${goal.id}`, title: goal.name, kind: 'Goal', amount: goal.targetAmount, currency: goal.currency, href: lineHref('goal', goal.id)!,
      }))),
      read('budgets', async () => take(await cachedGetBudgets(userId), named).map((budget) => ({
        key: `budget-${budget.id}`, title: budget.name, kind: 'Budget', href: lineHref('budget', budget.id)!,
      }))),
      read('trips', async () => take(await cachedGetTrips(userId), named).map((trip) => ({
        key: `trip-${trip.id}`, title: trip.name, kind: 'Trip', href: lineHref('trip', trip.id)!,
      }))),
      read('investments', async () => open('investment', 'Investment', await cachedGetInvestmentAccounts(userId))),
      read('receivables', async () => open('receivable', 'Money owed to you', await cachedGetReceivableIdentities(userId))),
      read('debts', async () => open('debt', 'Debt', await cachedGetDebts(userId))),
      groups.then((rows) => take(rows ?? [], named).map((group) => ({
        key: `group-${group.id}`, title: group.name, kind: 'Split group', href: `/split/${group.id}`,
      }))),
      (async () => {
        const results: DatedSearchResult[] = [];
        await Promise.all((await groups ?? []).map(async (group) => {
          const summary = await read('Split summary', () => cachedGetSplitGroupSummary(group.id));
          for (const month of new Set(summary?.monthsWithData)) {
            await read('Split month', async () => {
              for (const row of await cachedGetSplitExpensesForMonth(group.id, month)) {
                if (row.kind !== 'expense' || !canBeNewest(results, row.date) || !matchesText([row.title, row.note])) continue;
                keepNewest(results, {
                  key: `split-${group.id}:${row.id}`, title: row.title, kind: `Split · ${group.name}`,
                  amount: row.amountCents / 100, currency: row.currency, date: row.date,
                  href: splitExpenseHref({ groupId: group.id, id: row.id, date: row.date }),
                });
              }
            });
          }
        }));
        return results;
      })(),
      read('bank connections', async () => {
        const results: DatedSearchResult[] = [];
        const matchesTransaction = createTransactionMatcher({ ...EMPTY_TRANSACTION_FILTERS, query });
        const linkedAccounts = (await cachedGetBankConnections(userId)).flatMap((connection) => connection.linkedAccounts);
        const visited = new Set<string>();
        for (const link of linkedAccounts) {
          if (visited.has(link.id)) continue;
          visited.add(link.id);
          await read('bank ledger', async () => {
            const label = bankAccountLabel(link);
            for (const tx of await cachedGetBankTransactions(userId, link.id)) {
              const date = txDisplayDate(tx);
              if (!canBeNewest(results, date) || !matchesTransaction(tx)) continue;
              keepNewest(results, {
                key: `tx-${link.id}:${tx.id}`, title: tx.counterpartyName ?? tx.remittanceInfo?.split('\n')[0] ?? 'Transaction',
                kind: `Bank · ${label}`, amount: tx.amount, currency: tx.currency, date,
                href: `/bank?account=${link.id}&tx=${tx.id}`,
              });
            }
          });
        }
        return results;
      }),
    ]);
    const data = limitResults(sources.map((source) => source ?? []));
    return partial ? { success: true, data, partial } : { success: true, data };
  } catch {
    console.error('Search action failed');
    return { success: false, error: 'Search failed' };
  }
}
