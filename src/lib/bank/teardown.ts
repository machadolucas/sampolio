/**
 * Server-side bank teardown for banking and account self-service actions.
 */

import type { BankConnection } from '@/types';
import { detachBankConnection } from '@/lib/db/bank-connections';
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

/** Commit the local teardown before attempting to revoke the detached session. */
export async function teardownBankConnection(
  userId: string,
  connection: BankConnection
): Promise<{ linkIds: string[]; revokeFailed: boolean }> {
  const detached = detachBankConnection(userId, connection.id);
  if (!detached) return { linkIds: [], revokeFailed: false };
  const linkIds = [...detached.connection.linkedAccounts, ...(detached.connection.formerAccounts ?? [])].map((link) => link.id);
  const revokeFailed = await revokeBankSession(detached.sessionId);
  return { linkIds, revokeFailed };
}
