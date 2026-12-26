import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from './sqlite/client';
import { user } from './sqlite/schema';

export class SharedMembershipError extends Error {
  constructor(readonly reason: 'inactive-actor' | 'inactive-invitee' | 'not-owner' | 'already-member') {
    super(reason);
  }
}

function activeAccount(userId: string): { email: string } | undefined {
  return getDb().select({ email: user.email }).from(user)
    .where(and(eq(user.id, userId), eq(user.isActive, true), isNull(user.deletedAt))).get();
}

/** Call inside the transaction that creates the shared membership. */
export function requireActiveSharedAccounts(
  actorId: string,
  invitees: readonly { userId: string; email: string }[],
): void {
  if (!activeAccount(actorId)) throw new SharedMembershipError('inactive-actor');
  for (const invitee of invitees) {
    if (activeAccount(invitee.userId)?.email.toLowerCase() !== invitee.email.toLowerCase()) {
      throw new SharedMembershipError('inactive-invitee');
    }
  }
}
