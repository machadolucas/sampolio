/**
 * Server-side bank teardown for banking and account self-service actions.
 */

import type { BankConnection } from '@/types';
import { type collectBankRevocations, detachBankConnection } from '@/lib/db/bank-connections';
import { cancelMoneyAlerts } from '@/lib/money-alert-lifecycle';
import { deleteSession, redactBankError } from '@/lib/bank/client';

/** Revoke a detached session at the bank. Returns true if the revocation failed. */
export async function revokeBankSession(sessionId?: string): Promise<boolean> {
  if (!sessionId) return false;
  try {
    await deleteSession(sessionId);
    return false;
  } catch (err) {
    console.error('[bank] session revoke failed (continuing):', redactBankError(err));
    return true;
  }
}

/** Revoke every distinct session, including those from incomplete connections.
 * Do not short circuit when an earlier request could not be confirmed. */
export async function revokeRemovedSessions({ sessionIds, unconfirmed }: ReturnType<typeof collectBankRevocations>): Promise<boolean> {
  const failed = await Promise.all(sessionIds.map((id) => revokeBankSession(id)));
  return unconfirmed || failed.some(Boolean);
}

/** Commit the local teardown and publish the change before awaiting the bank. */
export async function teardownBankConnection(
  userId: string,
  connection: Pick<BankConnection, 'id'>,
  onDetached?: (linkIds: string[]) => void,
): Promise<{ removed: boolean; linkIds: string[]; revokeFailed: boolean }> {
  const detached = detachBankConnection(userId, connection.id);
  if (!detached) return { removed: false, linkIds: [], revokeFailed: true };
  cancelMoneyAlerts(userId);
  const linkIds = [...detached.connection.linkedAccounts, ...(detached.connection.formerAccounts ?? [])].map((link) => link.id);
  onDetached?.(linkIds);
  const revokeFailed = await revokeBankSession(detached.sessionId);
  return { removed: true, linkIds, revokeFailed: revokeFailed || detached.unconfirmed };
}
