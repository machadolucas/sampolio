/**
 * Server-side gathering for the Spending views (plain module — NOT 'use
 * server': it takes a `userId`). Reads every linked account's cached ledger
 * plus the viewer's part of the Split expenses made from those transactions.
 */

import { cachedGetSplitExpensesForMonths, cachedGetSplitGroupsForUser, cachedGetSplitGroupSummary } from '@/lib/db/cached';
import { createBankDataLoader, type BankDataLoader } from '@/lib/projection-inputs';
import { maskIban } from '@/lib/bank-utils';
import { addMonths } from '@/lib/projection';
import { buildSpendingEntries, type SpendingEntry, type SpendingLedger } from '@/lib/spending';
import type { BankAccountLink, YearMonth } from '@/types';

export function bankAccountLabel(link: Pick<BankAccountLink, 'customName' | 'name' | 'iban' | 'accountRole'>): string {
  return link.customName || link.name || maskIban(link.iban) || (link.accountRole === 'credit-card' ? 'Credit card' : 'Account');
}

/** Transaction id → cents of it that are the viewer's own cost. */
async function myShareByTransaction(userId: string, from: YearMonth): Promise<Map<string, number>> {
  const shares = new Map<string, number>();
  const groups = await cachedGetSplitGroupsForUser(userId);
  await Promise.all(
    groups.map(async (group) => {
      const summary = await cachedGetSplitGroupSummary(group.id);
      const months = summary.monthsWithData.filter((m) => m >= from);
      if (months.length === 0) return;
      for (const row of await cachedGetSplitExpensesForMonths(group.id, months)) {
        if (row.kind !== 'expense' || row.bankLink?.ownerUserId !== userId) continue;
        // The payer's net is what the others owe; the rest is their own part.
        const mine = row.owed
          ? (row.owed.find((s) => s.userId === userId)?.amountCents ?? 0)
          : row.amountCents - Math.max(0, row.netByUserId[userId] ?? 0);
        shares.set(row.bankLink.txId, (shares.get(row.bankLink.txId) ?? 0) + mine);
      }
    })
  );
  return shares;
}

/** Categorized purchases from `from` on, across all linked accounts, newest first. */
export async function gatherSpending(
  userId: string,
  from: YearMonth,
  bankData: BankDataLoader = createBankDataLoader(userId)
): Promise<{ entries: SpendingEntry[]; hasBank: boolean }> {
  const connections = await bankData.connections();
  const links = connections.flatMap((c) => c.linkedAccounts).filter((l) => !l.isExcluded);
  if (links.length === 0) return { entries: [], hasBank: false };
  const [ledgers, categorize, shares] = await Promise.all([
    Promise.all(
      links.map(async (link): Promise<SpendingLedger> => ({
        link,
        label: bankAccountLabel(link),
        transactions: await bankData.ledger(link.id),
      }))
    ),
    bankData.categorizer(),
    // A shared expense can be dated a little before its bank booking.
    myShareByTransaction(userId, addMonths(from, -1)),
  ]);
  return { entries: buildSpendingEntries(ledgers, categorize, shares).filter((e) => e.month >= from), hasBank: true };
}
