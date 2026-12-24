'use server';

/** Reads for the Bank page, one request per step (see dashboard-data.ts for why). */

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { getMySplitLinkCandidates } from '@/lib/actions/split-groups';
import { ALL_ACCOUNTS_ID, sortConnectionsByAccountOrder, txDisplayDate } from '@/lib/bank-utils';
import { cachedGetAccounts, cachedGetBudgets, cachedGetUserPreferences } from '@/lib/db/cached';
import { createBankDataLoader, type BankDataLoader } from '@/lib/projection-inputs';
import { gatherRecurringSuggestions, type AccountRecurringSuggestion } from '@/lib/recurring-suggestions';
import { idSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, BankConnection, BankTransaction, Budget, SplitLinkCandidate } from '@/types';

export interface BankLedger {
  /** The linked account, or `ALL_ACCOUNTS_ID`. */
  linkId: string;
  transactions: BankTransaction[];
  /** Split expenses these rows may belong to; null when that read failed. */
  splitCandidates: SplitLinkCandidate[] | null;
}

export interface BankPageBudget extends Pick<Budget, 'id' | 'name' | 'currency' | 'startMonth' | 'endMonth'> {
  /** Bank transactions already logged in it. */
  txIds: string[];
}

export interface BankPageData {
  connections: BankConnection[];
  accountOrder?: string[];
  suggestions: AccountRecurringSuggestion[];
  /** Budgets a payment can be added to. */
  budgets: BankPageBudget[];
  /** The asked-for account's transactions, or the first account's. */
  ledger: BankLedger | null;
}

const linkIdSchema = z.union([z.literal(ALL_ACCOUNTS_ID), idSchema]);

/** Null when the account isn't one of the user's own. */
async function readLedger(bankData: BankDataLoader, linkId: string): Promise<BankLedger | null> {
  const links = (await bankData.connections()).flatMap((c) => c.linkedAccounts);
  if (linkId === ALL_ACCOUNTS_ID) {
    const ledgers = await Promise.all(links.map((l) => bankData.ledger(l.id)));
    // Searching everything leads to the account itself; Split is handled there.
    return { linkId, transactions: ledgers.flat(), splitCandidates: [] };
  }
  if (!links.some((l) => l.id === linkId)) return null;
  const transactions = await bankData.ledger(linkId);
  const months = [...new Set(transactions.map((t) => txDisplayDate(t).slice(0, 7)))];
  const candidates = months.length > 0 ? await getMySplitLinkCandidates(months, linkId).catch(() => null) : null;
  return {
    linkId,
    transactions,
    splitCandidates: months.length === 0 ? [] : candidates?.success && candidates.data ? candidates.data : null,
  };
}

/** Transactions of one linked account, or of all of them. */
export async function getBankLedger(linkId: string): Promise<ApiResponse<BankLedger>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = linkIdSchema.safeParse(linkId);
    if (!parsed.success) return { success: false, error: 'Account not found' };
    const ledger = await readLedger(createBankDataLoader(session.user.id), parsed.data);
    return ledger ? { success: true, data: ledger } : { success: false, error: 'Account not found' };
  } catch (error) {
    console.error('Get bank ledger error:', error);
    return { success: false, error: "Couldn't load transactions" };
  }
}

/** Everything the page shows first, with the transactions of `linkId` if given. */
export async function getBankPageData(linkId?: string | null): Promise<ApiResponse<BankPageData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    const wanted = linkIdSchema.safeParse(linkId);
    const bankData = createBankDataLoader(userId);
    const [connections, prefs, accounts, budgets] = await Promise.all([
      bankData.connections(),
      cachedGetUserPreferences(userId),
      cachedGetAccounts(userId),
      cachedGetBudgets(userId).catch(() => []), // only an extra action on a row
    ]);
    const first = sortConnectionsByAccountOrder(connections, prefs?.bankAccountOrder)
      .find((c) => c.linkedAccounts.length > 0)?.linkedAccounts[0].id;
    const firstLedger = () => (first ? readLedger(bankData, first) : null);
    const [ledger, suggestions] = await Promise.all([
      // A stale link (account removed since) falls back to the first account.
      wanted.success ? readLedger(bankData, wanted.data).then((l) => l ?? firstLedger()) : firstLedger(),
      Promise.all(
        accounts.filter((a) => !a.isArchived).map((a) =>
          gatherRecurringSuggestions(userId, a, bankData).catch((error): AccountRecurringSuggestion[] => {
            console.error('Recurring suggestions failed:', error);
            return []; // a convenience; never worth failing the page
          })
        )
      ),
    ]);
    return {
      success: true,
      data: {
        connections,
        accountOrder: prefs?.bankAccountOrder,
        suggestions: suggestions.flat(),
        budgets: budgets.filter((b) => !b.isArchived).map(({ id, name, currency, startMonth, endMonth, expenseEntries }) => ({
          id, name, currency, startMonth, endMonth, txIds: expenseEntries.flatMap((e) => (e.bankLink ? [e.bankLink.txId] : [])),
        })),
        ledger,
      },
    };
  } catch (error) {
    console.error('Get bank page error:', error);
    return { success: false, error: 'Failed to load your bank accounts' };
  }
}
