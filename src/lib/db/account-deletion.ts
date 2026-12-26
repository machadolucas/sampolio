import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { AccountDeletionPreflight, SharedMortgage, SplitGroup, SplitGroupSummary } from '@/types';
import { collectBankRevocations } from './bank-connections';
import { assertSafeId } from './encryption';
import { deleteMortgageSync, removeMortgageMemberSync } from './shared-mortgages';
import { deleteSplitGroupSync, removeSplitGroupMemberSync } from './split-groups';
import { getDb, getSqlite } from './sqlite/client';
import { deleteRows, distinctValues, getDoc, inTx, listRows } from './sqlite/docs';
import {
  bankConnection, budget, debt, finAccount, goal, investment, mortgage, mortgageMemberIndex,
  receivable, splitGroup, splitGroupMemberIndex, splitGroupSummary, trip, user,
} from './sqlite/schema';
import { deleteUserRows } from './users';

type Membership = Pick<SplitGroup | SharedMortgage, 'id' | 'name' | 'members'>;
const solo = (item: Membership) => item.members.length === 1;
const hasOtherOwner = (item: Membership, userId: string) =>
  item.members.some((m) => m.userId !== userId && m.role === 'owner');

// Deletion is rare. Check the actual memberships, including archived records,
// even if an old reverse index is missing an entry or points to a different group.
function memberships<T extends Membership>(table: typeof splitGroup | typeof mortgage, userId: string) {
  const found: T[] = [];
  for (const { keys, doc } of listRows<T>(table)) {
    if (!doc.members.some((member) => member.userId === userId)) continue;
    // Never use a mismatched document id to cascade through another record.
    if (keys.id !== assertSafeId(doc.id) || new Set(doc.members.map((m) => m.userId)).size !== doc.members.length) {
      throw new Error('Invalid shared record');
    }
    found.push(doc);
  }
  return found;
}

export function deletionGroupIds(userId: string): string[] {
  return memberships<SplitGroup>(splitGroup, assertSafeId(userId, 'userId')).map((group) => group.id);
}

/** Check the summary and the rows independently. A missing or stale summary
 * must not make a balance disappear at the point of irreversible deletion. */
function unsettled(group: SplitGroup, userId: string): boolean {
  const groupId = assertSafeId(group.id, 'groupId');
  const summary = getDoc<SplitGroupSummary>(splitGroupSummary, { groupId });
  if (summary && (summary.netByUserId[userId] ?? 0) !== 0) return true;
  return !!getSqlite().prepare(`
    SELECT 1 FROM split_expense e, json_each(e.data, '$.netByUserId') net
    WHERE e.groupId = ? AND (net.key = ? OR ? = 1)
    GROUP BY net.key HAVING SUM(net.value) != 0 LIMIT 1
  `).get(groupId, userId, Number(solo(group)));
}

function reviewAccount(userId: string) {
  const scope = { userId: assertSafeId(userId, 'userId') };
  const users = getDb().select({ id: user.id, role: user.role, email: user.email }).from(user)
    .where(and(eq(user.isActive, true), isNull(user.deletedAt))).all();
  const me = users.find((row) => row.id === userId);
  if (!me) return null;
  const groups = memberships<SplitGroup>(splitGroup, userId);
  const mortgages = memberships<SharedMortgage>(mortgage, userId);
  const blockers: AccountDeletionPreflight['blockers'] = [];
  for (const group of groups) {
    if (unsettled(group, userId)) blockers.push({ message: `Settle the balance in "${group.name}" first` });
    if (!solo(group) && !hasOtherOwner(group, userId)) {
      blockers.push({ message: `Make another member an owner of "${group.name}", or delete the group first` });
    }
  }
  for (const item of mortgages) {
    if (!solo(item) && !hasOtherOwner(item, userId)) {
      blockers.push({ message: `Make another member an owner of "${item.name}", or delete it first` });
    }
  }
  if (me.role === 'admin' && users.length > 1 && !users.some((row) => row.id !== userId && row.role === 'admin')) {
    blockers.push({ message: 'You are the only admin. Promote another user to admin first.' });
  }

  // Include identities, not only counts. Swapping which group would be
  // deleted and which would survive must invalidate even an identical total.
  const owned = [finAccount, goal, budget, trip, bankConnection, investment, debt, receivable]
    .map((table) => distinctValues(table, 'id', scope));
  const [accounts, goals, budgets, trips, banks] = owned;
  const membership = (item: Membership) => [item.id, item.members.map((m) => [m.userId, m.role])];
  const reviewId = createHash('sha256')
    .update(JSON.stringify([userId, owned, groups.map(membership), mortgages.map(membership)]))
    .digest('hex');
  const splitGroupsToDelete = groups.filter(solo).length;
  const mortgagesToDelete = mortgages.filter(solo).length;
  const preflight: AccountDeletionPreflight = {
    reviewedUserId: userId, reviewId, blockers,
    summary: {
      accounts: accounts.length, goals: goals.length, budgets: budgets.length, trips: trips.length,
      bankConnections: banks.length, splitGroupsToDelete, splitGroupsToLeave: groups.length - splitGroupsToDelete,
      mortgagesToDelete, mortgagesToLeave: mortgages.length - mortgagesToDelete,
    },
  };
  return { preflight, email: me.email, groups, mortgages };
}

export function readDeletionPreflight(userId: string): AccountDeletionPreflight | null {
  return inTx(() => reviewAccount(userId)?.preflight ?? null);
}

const changed = 'Your account or shared memberships changed. Check the deletion summary again.';

/** The caller holds all listed Split locks. Re-read inside the transaction
 * before changing anything. Refuse rather than write to an unlocked group. */
export function commitAccountDeletion(
  userId: string, confirmedEmail: string, reviewId: string, lockedGroupIds: readonly string[],
) {
  return inTx(() => {
    const current = reviewAccount(userId);
    if (!current || current.email.trim().toLowerCase() !== confirmedEmail) {
      return { ok: false, error: 'Your signed-in account changed. Reload Settings and review your account.' } as const;
    }
    const { preflight, groups, mortgages } = current;
    if (preflight.blockers.length) {
      return { ok: false, error: preflight.blockers.map((b) => b.message).join(' ') } as const;
    }
    const locks = new Set(lockedGroupIds);
    if (preflight.reviewId !== reviewId || groups.some((group) => !locks.has(group.id))) {
      return { ok: false, error: changed } as const;
    }
    const revocations = collectBankRevocations(userId);
    for (const group of groups) {
      if (solo(group)) deleteSplitGroupSync(group.id);
      else if (!removeSplitGroupMemberSync(group.id, userId)) throw new Error('Missing Split group');
    }
    for (const item of mortgages) {
      if (solo(item)) deleteMortgageSync(item.id);
      else if (!removeMortgageMemberSync(item.id, userId)) throw new Error('Missing mortgage');
    }
    // Clear orphaned index rows too, without touching unrelated parent docs.
    deleteRows(splitGroupMemberIndex, { userId });
    deleteRows(mortgageMemberIndex, { userId });
    deleteUserRows(userId);
    return { ok: true, groups, mortgages, revocations } as const;
  });
}
