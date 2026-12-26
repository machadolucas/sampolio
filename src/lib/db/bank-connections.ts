/**
 * Enable Banking — connection storage.
 *
 * A BankConnection (one bank consent + its linked accounts) is stored
 * per-user, one row per connection (`bank_connection`). The live consent
 * secrets live in a SEPARATE table (`bank_session_secret`) that is NEVER
 * cached and never logged — only the action/sync layers read it, by an
 * uncached accessor.
 */

import { v4 as uuidv4 } from 'uuid';
import type {
  BankConnection,
  BankAccountLink,
  BankConnectionStatus,
  BankSessionSecret,
  FinancialAccount,
} from '@/types';
import { suggestStatementDay } from '@/lib/bank/card-billing';
import { STATEMENT_GRACE_DAYS } from '@/lib/bank/constants';
import type { MappedBankAccount } from '@/lib/bank/mappers';
import { reconcileLinks } from '@/lib/bank/reconcile-links';
import { mergeSyncLinks } from '@/lib/bank/merge-sync-links';
import { isReferenceReviewRequired } from '@/lib/bank-sync-display';
import type { UpdateBankAccountLinkInput } from '@/lib/schemas/bank.schema';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { bankConnection, bankSessionSecret, bankSyncRun, bankTransaction, finAccount, transactionCategory } from './sqlite/schema';

const connectionKey = (userId: string, connectionId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(connectionId),
});
const secretKey = (userId: string, connectionId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  connectionId: assertSafeId(connectionId, 'connectionId'),
});

// ============================================================
// Connections
// ============================================================

function readConnections(userId: string): BankConnection[] {
  return listDocs<BankConnection>(bankConnection, { userId: assertSafeId(userId, 'userId') }).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

export async function getBankConnections(userId: string): Promise<BankConnection[]> {
  return readConnections(userId);
}

export async function getBankConnectionById(
  userId: string,
  connectionId: string
): Promise<BankConnection | null> {
  return getDoc<BankConnection>(bankConnection, connectionKey(userId, connectionId));
}

export async function createBankConnection(
  userId: string,
  data: {
    aspspName: string;
    aspspCountry: string;
    applicationId?: string;
    status?: BankConnectionStatus;
  }
): Promise<BankConnection> {
  const now = new Date().toISOString();
  const connection: BankConnection = {
    id: uuidv4(),
    userId,
    aspspName: data.aspspName,
    aspspCountry: data.aspspCountry,
    applicationId: data.applicationId,
    status: data.status ?? 'pending',
    psuType: 'personal',
    linkedAccounts: [],
    createdAt: now,
    updatedAt: now,
  };
  putDoc(bankConnection, connectionKey(userId, connection.id), connection);
  return connection;
}

export class BankLinkEditError extends Error {}

/** Edit the stored link in place. A refresh or a second tab may have changed other fields. */
export async function patchBankAccountLink(
  userId: string,
  connectionId: string,
  linkId: string,
  patch: UpdateBankAccountLinkInput,
): Promise<{ connection: BankConnection; accountChanged: boolean }> {
  const key = connectionKey(userId, connectionId);
  assertSafeId(linkId, 'linkId');
  return inTx(() => {
    const connection = getDoc<BankConnection>(bankConnection, key);
    if (!connection) throw new BankLinkEditError('Connection not found.');
    const link = connection.linkedAccounts.find(candidate => candidate.id === linkId);
    if (!link) throw new BankLinkEditError('Account link not found. Reload your bank settings.');
    const now = new Date().toISOString();
    const roleChanged = patch.accountRole !== undefined && patch.accountRole !== link.accountRole;
    const enabling = patch.isExcluded === false && link.isExcluded;
    if (patch.accountRole !== undefined) link.accountRole = patch.accountRole;
    if (patch.customName !== undefined) link.customName = patch.customName?.trim() || undefined;
    if (patch.isExcluded !== undefined) link.isExcluded = patch.isExcluded;
    if (patch.linkedFinancialAccountId !== undefined) link.linkedFinancialAccountId = patch.linkedFinancialAccountId ?? undefined;

    const cardFields = ['statementDay', 'paymentDueDay', 'creditLimit', 'manualCreditLimit', 'expectedMonthlySpend'] as const;
    for (const field of cardFields) {
      if (patch[field] === undefined) continue;
      if (link.accountRole !== 'credit-card') {
        throw new BankLinkEditError('This account is no longer a credit card. Check its type before editing card settings.');
      }
      link[field] = patch[field] ?? undefined;
    }
    if (patch.paymentDueDay != null && patch.statementDay === undefined && link.statementDay == null) {
      link.statementDay = suggestStatementDay(patch.paymentDueDay, STATEMENT_GRACE_DAYS);
    }

    let accountChanged = false;
    // Older links may already need repair. Keep renaming, excluding and detaching them possible.
    if (link.linkedFinancialAccountId && (patch.linkedFinancialAccountId !== undefined || enabling || roleChanged)) {
      const target = { userId: key.userId, id: assertSafeId(link.linkedFinancialAccountId, 'accountId') };
      const account = getDoc<FinancialAccount>(finAccount, target);
      if (!account || account.isArchived || account.currency !== link.currency) {
        throw new BankLinkEditError(`Choose an active cash account in ${link.currency} or unlink this account.`);
      }
      if (!link.isExcluded && !account.bankSyncEnabled && (link.accountRole === 'cash' || link.accountRole === 'savings')) {
        putDoc(finAccount, target, { ...account, bankSyncEnabled: true, updatedAt: now });
        accountChanged = true;
      }
    }
    connection.updatedAt = now;
    putDoc(bankConnection, key, connection);
    return { connection, accountChanged };
  });
}

export async function updateBankConnection(
  userId: string,
  connectionId: string,
  updates: Partial<Omit<BankConnection, 'id' | 'userId' | 'createdAt'>>,
  syncFrom?: BankConnection,
): Promise<BankConnection | null> {
  return inTx(() => {
    const key = connectionKey(userId, connectionId);
    const existing = getDoc<BankConnection>(bankConnection, key);
    if (!existing) return null;
    if (syncFrom && (existing.id !== syncFrom.id || existing.consentGrantedAt !== syncFrom.consentGrantedAt)) return null;
    const updated: BankConnection = {
      ...existing,
      ...updates,
      id: existing.id,
      userId: existing.userId,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };

    if (syncFrom) {
      if (updates.linkedAccounts) {
        updated.linkedAccounts = mergeSyncLinks(existing.linkedAccounts, syncFrom.linkedAccounts, updates.linkedAccounts);
      }
      if (isReferenceReviewRequired(existing.lastError)) updated.lastError = existing.lastError;
      putDoc(bankConnection, key, updated);
      return updated;
    }

    // List replacements outside consent settlement also keep statement date overrides.
    const overridesById = new Map([...existing.linkedAccounts, ...(existing.formerAccounts ?? [])].map((link) => [
      link.id, link.statementCloseOverrides,
    ]));
    const withStoredOverrides = (link: BankAccountLink) => ({ ...link, statementCloseOverrides: overridesById.get(link.id) });
    if (updates.linkedAccounts) updated.linkedAccounts = updates.linkedAccounts.map(withStoredOverrides);
    if (updates.formerAccounts) updated.formerAccounts = updates.formerAccounts.map(withStoredOverrides);
    putDoc(bankConnection, key, updated);
    return updated;
  });
}

/** Set or clear one statement month against the latest stored credit-card link. */
export async function setCardStatementCloseOverride(
  userId: string,
  connectionId: string,
  linkId: string,
  month: string,
  closeDate: string | null,
): Promise<BankConnection | null> {
  const key = connectionKey(userId, connectionId);
  assertSafeId(linkId, 'linkId');
  return inTx(() => {
    const connection = getDoc<BankConnection>(bankConnection, key);
    const link = connection?.linkedAccounts.find((candidate) => candidate.id === linkId);
    if (!connection || link?.accountRole !== 'credit-card') return null;

    const overrides = { ...link.statementCloseOverrides };
    if (closeDate === null) delete overrides[month];
    else overrides[month] = closeDate;

    link.statementCloseOverrides = Object.keys(overrides).length ? overrides : undefined;
    connection.updatedAt = new Date().toISOString();
    putDoc(bankConnection, key, connection);
    return connection;
  });
}

/** Replace the full linked-account list (used after mapping accounts at consent). */
export async function setConnectionLinkedAccounts(
  userId: string,
  connectionId: string,
  linkedAccounts: BankAccountLink[]
): Promise<BankConnection | null> {
  return updateBankConnection(userId, connectionId, { linkedAccounts });
}

/** A pending request can coexist with the session it is renewing. Only a
 * session can be revoked. Older settled grants retained the authorization id. */
function hasUnconfirmedRequest(connection: BankConnection, secret?: BankSessionSecret | null): boolean {
  if (!secret?.sessionId || connection.status === 'pending') return true;
  return Boolean(secret.authorizationId && (!connection.consentGrantedAt ||
    Date.parse(secret.createdAt) > Date.parse(connection.consentGrantedAt)));
}

/** Call inside the same transaction that removes the secrets. Include orphan
 * rows. Session ids are server-only and must never be logged or returned to the UI. */
export function collectBankRevocations(userId: string) {
  const secrets = listDocs<BankSessionSecret>(bankSessionSecret, { userId: assertSafeId(userId, 'userId') });
  const byConnection = new Map(secrets.map((secret) => [secret.connectionId, secret]));
  return {
    sessionIds: [...new Set(secrets.flatMap(({ sessionId }) => sessionId ? [sessionId] : []))],
    unconfirmed: secrets.some((secret) => !secret.sessionId) ||
      readConnections(userId).some((connection) => hasUnconfirmedRequest(connection, byConnection.get(connection.id))),
  };
}

/** Remove the current connection and its local data together. */
export function detachBankConnection(
  userId: string,
  connectionId: string
): { connection: BankConnection; sessionId?: string; unconfirmed: boolean } | null {
  const key = connectionKey(userId, connectionId);
  const sessionKey = secretKey(userId, connectionId);
  return inTx(() => {
    const connection = getDoc<BankConnection>(bankConnection, key);
    if (!connection) return null;
    const secret = getDoc<BankSessionSecret>(bankSessionSecret, sessionKey);
    for (const link of [...connection.linkedAccounts, ...(connection.formerAccounts ?? [])]) {
      const scope = { userId: key.userId, linkedAccountId: assertSafeId(link.id, 'linkedAccountId') };
      deleteRows(bankTransaction, scope);
      deleteRows(transactionCategory, scope);
    }
    deleteRows(bankSyncRun, sessionKey);
    deleteRows(bankSessionSecret, sessionKey);
    deleteRows(bankConnection, key);
    return { connection, sessionId: secret?.sessionId, unconfirmed: hasUnconfirmedRequest(connection, secret) };
  });
}

export async function deleteBankConnection(
  userId: string,
  connectionId: string
): Promise<boolean> {
  detachBankConnection(userId, connectionId);
  return true;
}

// ============================================================
// Session secret — UNCACHED, never logged
// ============================================================

function readSessionSecret(userId: string, connectionId: string): BankSessionSecret | null {
  return getDoc<BankSessionSecret>(bankSessionSecret, secretKey(userId, connectionId));
}

/** Read the live consent secrets for a connection. Intentionally not cached. */
export async function getBankSessionSecret(
  userId: string,
  connectionId: string
): Promise<BankSessionSecret | null> {
  return readSessionSecret(userId, connectionId);
}

/** Publish the pending request without replacing a live session renewed during authorization. */
export function savePendingBankConsent(
  userId: string,
  pending: Omit<BankSessionSecret, 'sessionId'>,
  maxValiditySeconds?: number,
): void {
  const key = connectionKey(userId, pending.connectionId);
  inTx(() => {
    const current = getDoc<BankConnection>(bankConnection, key);
    if (!current) throw new Error('Bank connection no longer exists');
    const sessionId = readSessionSecret(userId, current.id)?.sessionId;
    putDoc(bankSessionSecret, secretKey(userId, current.id), { ...pending, sessionId });
    if (maxValiditySeconds !== undefined && maxValiditySeconds !== current.aspspMaxConsentValiditySeconds) {
      current.aspspMaxConsentValiditySeconds = maxValiditySeconds;
      current.updatedAt = new Date().toISOString();
      putDoc(bankConnection, key, current);
    }
  });
}

/** Settle only the request still pending after the bank exchange. A null grant
 * denotes a malformed response. It may mark a first attempt failed, but can
 * never replace an active session or a newer request. No network I/O in here. */
export function settleBankConsent(
  userId: string,
  connectionId: string,
  state: string,
  grant: { sessionId: string; nextState: string; expiresAt: string; accounts: MappedBankAccount[] } | null,
): BankConnection | null {
  const key = connectionKey(userId, connectionId);
  return inTx(() => {
    const current = getDoc<BankConnection>(bankConnection, key);
    const secret = readSessionSecret(userId, connectionId);
    if (!current || !secret || secret.state !== state) return null;
    if (!grant) {
      if (!secret.sessionId) {
        putDoc(bankConnection, key, {
          ...current, status: 'error', lastError: 'BAD_RESPONSE', updatedAt: new Date().toISOString(),
        });
      }
      return null;
    }

    const known = [...current.linkedAccounts, ...(current.formerAccounts ?? [])];
    const linkedAccounts = reconcileLinks(known, grant.accounts, connectionId);
    const formerAccounts = known.filter(old => !linkedAccounts.some(link => link.id === old.id));
    // The consent timestamp also distinguishes refreshes. Two grants can be
    // recorded within one millisecond (or while the host clock moves back).
    const previous = Date.parse(current.consentGrantedAt ?? '');
    const now = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    const updated: BankConnection = {
      ...current,
      status: 'active',
      linkedAccounts,
      formerAccounts: formerAccounts.length ? formerAccounts : undefined,
      consentGrantedAt: now,
      consentExpiresAt: grant.expiresAt,
      nextSyncDueAt: now,
      lastError: isReferenceReviewRequired(current.lastError) ? current.lastError : undefined,
      updatedAt: now,
    };
    putDoc(bankSessionSecret, secretKey(userId, connectionId), {
      ...secret, state: grant.nextState, sessionId: grant.sessionId,
    });
    putDoc(bankConnection, key, updated);
    return updated;
  });
}

export async function writeBankSessionSecret(
  userId: string,
  secret: BankSessionSecret
): Promise<void> {
  const key = connectionKey(userId, secret.connectionId);
  inTx(() => {
    if (!getDoc<BankConnection>(bankConnection, key)) throw new Error('Bank connection no longer exists');
    putDoc(bankSessionSecret, secretKey(userId, secret.connectionId), secret);
  });
}

export async function deleteBankSessionSecret(
  userId: string,
  connectionId: string
): Promise<void> {
  deleteRows(bankSessionSecret, secretKey(userId, connectionId));
}

/**
 * Find the pending connection for a user whose session secret carries the given
 * single-use `state`. Used by the OAuth callback for CSRF matching. Returns the
 * connection + its secret, or null when no match (or already consumed).
 */
export async function findConnectionByState(
  userId: string,
  state: string
): Promise<{ connection: BankConnection; secret: BankSessionSecret } | null> {
  for (const connection of readConnections(userId)) {
    const secret = readSessionSecret(userId, connection.id);
    if (secret && secret.state === state) {
      return { connection, secret };
    }
  }
  return null;
}
