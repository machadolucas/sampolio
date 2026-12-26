/**
 * Enable Banking — transaction store.
 *
 * One ordered list per linked bank account (`bank_transaction`, one row per
 * transaction, `seq` = list position), holding the full deduped transaction
 * list. A sync reconciles against the stored list inside the write transaction.
 */

import type { BankAccountLink, BankConnection, BankTransaction } from '@/types';
import type { BankDelivery } from '@/lib/bank/delivery-order';
import type { MergeResult } from '@/lib/bank/dedup';
import { linksShareIdentity } from '@/lib/bank/link-identity';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listDocs, replaceSeqDocs } from './sqlite/docs';
import { bankConnection, bankTransaction } from './sqlite/schema';

const scope = (userId: string, linkedAccountId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  linkedAccountId: assertSafeId(linkedAccountId, 'linkedAccountId'),
});

export async function getBankTransactions(
  userId: string,
  linkedAccountId: string
): Promise<BankTransaction[]> {
  return listDocs<BankTransaction>(bankTransaction, scope(userId, linkedAccountId), 'seq');
}

export interface BankLedgerTarget {
  userId: string;
  connection: Pick<BankConnection, 'id' | 'consentGrantedAt'>;
  link: BankAccountLink;
}

function currentLink({ userId, connection, link }: BankLedgerTarget): BankAccountLink | null {
  const stored = getDoc<BankConnection>(bankConnection, {
    userId: assertSafeId(userId, 'userId'), id: assertSafeId(connection.id, 'connectionId'),
  });
  if (!stored || stored.consentGrantedAt !== connection.consentGrantedAt) return null;
  const live = stored.linkedAccounts.find(candidate => candidate.id === link.id);
  if (!live || live.isExcluded || live.accountUid !== link.accountUid || live.currency !== link.currency) return null;
  return live;
}

/** Recheck both ends of a shared delivery and merge with the latest rows without yielding. */
export async function commitBankDelivery(
  target: BankLedgerTarget,
  source: BankLedgerTarget | null,
  merge: (current: BankTransaction[]) => MergeResult,
  delivery: BankDelivery,
): Promise<MergeResult | null> {
  if (!delivery.canApply(target.userId, target.link.id)) return null;
  const accepted = inTx(() => {
    const live = currentLink(target);
    if (!live) return null;
    if (source) {
      const origin = currentLink(source);
      if (!origin || origin.currency !== live.currency) return null;
      // Initial hash discovery belongs to the current session but can still
      // be pending publication on the source connection.
      if (!linksShareIdentity({
        ...origin,
        identificationHash: origin.identificationHash ?? source.link.identificationHash,
        identificationHashes: origin.identificationHashes?.length ? origin.identificationHashes : source.link.identificationHashes,
      }, live)) return null;
    }
    const key = scope(target.userId, live.id);
    const result = merge(listDocs<BankTransaction>(bankTransaction, key, 'seq'));
    replaceSeqDocs(bankTransaction, key, result.merged);
    return result;
  });
  if (accepted) delivery.accepted(target.userId, target.link.id);
  return accepted;
}

/** Replace the full transaction list for a linked account (post-merge), atomically. */
export async function writeBankTransactions(
  userId: string,
  linkedAccountId: string,
  transactions: BankTransaction[]
): Promise<void> {
  replaceSeqDocs(bankTransaction, scope(userId, linkedAccountId), transactions);
}

export async function deleteBankTransactionsForAccount(
  userId: string,
  linkedAccountId: string
): Promise<void> {
  deleteRows(bankTransaction, scope(userId, linkedAccountId));
}
