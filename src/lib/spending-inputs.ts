/**
 * Server-side gathering for the Spending views (plain module — NOT 'use
 * server': it takes a `userId`). Reads every linked account's cached ledger
 * plus the viewer's part of the Split expenses made from those transactions.
 */

import { getBankLinkedSplitRows } from '@/lib/db/split-groups';
import { createLedgerCopies } from '@/lib/bank/ledger-copies';
import { createBankDataLoader, type BankDataLoader } from '@/lib/projection-inputs';
import { bankAccountLabel } from '@/lib/bank-utils';
import { buildSpendingEntries, type SpendingEntry, type SpendingLedger } from '@/lib/spending';
import type { YearMonth } from '@/types';

/** Transaction id → cents of it that are the viewer's own cost, whoever split it:
 * on a shared account that is often the other person. */
async function myShareByTransaction(userId: string): Promise<Map<string, number>> {
  const shares = new Map<string, number>();
  const copies = createLedgerCopies(userId);
  for (const row of await getBankLinkedSplitRows(userId)) {
    if (row.kind !== 'expense') continue;
    const txId = (await copies.find(row.bankLink))?.txId;
    if (!txId) continue; // paid from an account the viewer doesn't have
    // Imported rows only know each member's net: what the others owe the viewer,
    // or (below zero) what the viewer owes for a purchase someone else paid.
    const net = row.netByUserId[userId] ?? 0;
    const mine = row.owed
      ? (row.owed.find((s) => s.userId === userId)?.amountCents ?? 0)
      : net < 0 ? -net : row.amountCents - net;
    shares.set(txId, (shares.get(txId) ?? 0) + mine);
  }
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
    myShareByTransaction(userId),
  ]);
  return { entries: buildSpendingEntries(ledgers, categorize, shares).filter((e) => e.month >= from), hasBank: true };
}
