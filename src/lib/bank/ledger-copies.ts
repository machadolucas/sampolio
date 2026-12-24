/**
 * A shared bank account has one ledger at the bank but one copy per person here
 * (`fanOutToSiblings` in sync.ts), each behind its owner's own account link; so
 * does an account that one person connected twice. A Split entry names a row in
 * the copy it was made from (`SplitExpenseBankLink`), so anything that compares
 * it with another copy goes through this module.
 *
 * Rows that one sync wrote to both copies share their id. Rows each side fetched
 * alone don't; those are paired by what the bank says: the same account
 * (`linksShareIdentity`) and the same `dedupKey`. The reference alone is not
 * enough, because banks reuse one across different accounts.
 *
 * SERVER-ONLY PLAIN MODULE — NOT 'use server': it takes user ids and reads other
 * people's ledgers, so it only ever answers with the viewer's own rows, or with
 * bare ids for a uniqueness check. Reads are uncached: it works in background
 * jobs and sees the current rows inside a mutation.
 */

import { getBankConnections } from '@/lib/db/bank-connections';
import { getBankTransactions } from '@/lib/db/bank-transactions';
import { getAllUsers } from '@/lib/db/users';
import type { BankAccountLink, BankTransaction, SplitExpenseBankLink } from '@/types';
import { linksShareIdentity } from './link-identity';

/** The part of a Split link that says which bank row it was made from. */
type BankRow = Pick<SplitExpenseBankLink, 'ownerUserId' | 'linkedAccountId' | 'txId' | 'bankName'>;

export interface OwnBankRow {
  /** Absent: the account the link was made from is no longer connected, so nothing says which one it was. */
  linkedAccountId?: string;
  /** Absent: the transaction isn't in the viewer's copy (any more). */
  txId?: string;
}

type Account = BankAccountLink & { bankName: string; former: boolean };

/** Accounts left out of the latest consent included: entries still point at their rows. */
async function accountsOf(userId: string): Promise<Account[]> {
  return (await getBankConnections(userId)).flatMap((c) => {
    const as = (former: boolean) => (link: BankAccountLink): Account => ({ ...link, bankName: c.aspspName, former });
    return [...c.linkedAccounts.map(as(false)), ...(c.formerAccounts ?? []).map(as(true))];
  });
}

/** The same transaction in another copy of its account. */
function copyOf(original: BankTransaction, rows: readonly BankTransaction[]): BankTransaction | undefined {
  return (
    rows.find((t) => t.id === original.id) ??
    rows.find((t) => t.dedupKey === original.dedupKey && t.amount === original.amount && t.currency === original.currency)
  );
}

/** One viewer's side of the comparison, limited to one of their accounts when given.
 * Create it per request: every list it needs is read once and kept. */
export function createLedgerCopies(viewerId: string, accountId?: string) {
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!reads.has(key)) reads.set(key, read());
    return reads.get(key) as Promise<T>;
  };
  const accounts = (userId: string) => once(`accounts/${userId}`, () => accountsOf(userId));
  const rows = (userId: string, linkId: string) => once(`rows/${userId}/${linkId}`, () => getBankTransactions(userId, linkId));
  const mine = () =>
    once('mine', async () => {
      const own = (await accounts(viewerId)).filter((a) => !a.former && (!accountId || a.id === accountId));
      const accountByTxId = new Map<string, string>();
      for (const account of own) for (const t of await rows(viewerId, account.id)) accountByTxId.set(t.id, account.id);
      return { own, accountByTxId };
    });

  /** The viewer's own row behind a Split link. Null: it is about another account. */
  async function find(link: BankRow): Promise<OwnBankRow | null> {
    const { own, accountByTxId } = await mine();
    const sameId = accountByTxId.get(link.txId);
    if (sameId) return { linkedAccountId: sameId, txId: link.txId };

    const source = (await accounts(link.ownerUserId)).find((a) => a.id === link.linkedAccountId);
    if (!source) return own.some((a) => !link.bankName || a.bankName === link.bankName) ? {} : null;

    const account = own.find((a) => a.id === source.id) ?? own.find((a) => linksShareIdentity(a, source));
    if (!account) return null;
    const original = (await rows(link.ownerUserId, source.id)).find((t) => t.id === link.txId);
    return { linkedAccountId: account.id, txId: original && copyOf(original, await rows(viewerId, account.id))?.id };
  }

  /** The link as if the viewer had made it from their own copy; unchanged when it is about another account. */
  async function translate<T extends BankRow>(link: T): Promise<Omit<T, 'linkedAccountId'> & { linkedAccountId?: string }> {
    // The usual case needs no reads: the viewer's own link, on the account it was made from.
    if (link.ownerUserId === viewerId && link.linkedAccountId === accountId) return link;
    const own = await find(link);
    if (!own) return link;
    return { ...link, ownerUserId: viewerId, linkedAccountId: own.linkedAccountId, txId: own.txId ?? link.txId };
  }

  return { find, translate };
}

/** Every id one bank transaction goes by: the given one, and those in other copies of its account. */
export async function idsInEveryCopy(row: BankRow): Promise<string[]> {
  const ids = new Set([row.txId]);
  const source = (await accountsOf(row.ownerUserId)).find((a) => a.id === row.linkedAccountId);
  const original = source && (await getBankTransactions(row.ownerUserId, source.id)).find((t) => t.id === row.txId);
  if (!source || !original) return [...ids];
  for (const user of await getAllUsers()) {
    for (const account of await accountsOf(user.id)) {
      if (account.id === source.id || !linksShareIdentity(account, source)) continue;
      const copy = copyOf(original, await getBankTransactions(user.id, account.id));
      if (copy) ids.add(copy.id);
    }
  }
  return [...ids];
}
