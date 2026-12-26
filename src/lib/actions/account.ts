'use server';

import { invalidateTags, updateTag } from '@/lib/cache-tags';
import { headers } from 'next/headers';
import { isAPIError } from 'better-auth/api';
import { auth, getSessionAgeMs } from '@/lib/auth';
import { PASSKEY_REGISTRATION_MAX_SESSION_AGE_MS, RECENT_SIGN_IN_REQUIRED_MESSAGE } from '@/lib/auth/constants';
import { getAuth } from '@/lib/auth/server';
import type { ApiResponse, AccountDeletionOutcome, AccountDeletionPreflight, PasskeySummary } from '@/types';
import {
  setUserAvatar,
  removeDeletedUserDirectory,
  getLockoutRetryAfterSeconds,
  isAccountLocked,
  recordFailedLogin,
  recordSuccessfulLogin,
} from '@/lib/db/users';
import { getUserPasskeys } from '@/lib/db/passkeys';
import { resetOwnedData } from '@/lib/db/user-data';
import { idSchema } from '@/lib/schemas/id.schema';
import { z } from 'zod';
import { cancelMoneyAlerts } from '@/lib/money-alert-lifecycle';
import { changePasswordSchema, type ChangePasswordFormData } from '@/lib/schemas/auth.schema';
import { avatarDataUriSchema, avatarDataUriToBuffer } from '@/lib/schemas/user.schema';
import { commitAccountDeletion, deletionGroupIds, readDeletionPreflight } from '@/lib/db/account-deletion';
import { withGroupLocks } from '@/lib/split-group-lock';
import { revokeRemovedSessions } from '@/lib/bank/teardown';

/** Change the current user's password after re-verifying the current one.
 * Better Auth's /change-password verifies the current password (bcrypt or
 * scrypt), stores a scrypt hash and revokes every other session; the fresh
 * session cookie for this browser is set by `nextCookies`. Passkeys are kept. */
export async function changeMyPassword(input: ChangePasswordFormData): Promise<ApiResponse<null>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Not authenticated' };

  const parsed = changePasswordSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Validation error' };

  // Per-user lockout on the current-password check: this action calls
  // auth.api directly (no Better Auth HTTP rate limit) and cookie-bearing
  // requests are exempt from the proxy limiter, so a stolen session cookie
  // could otherwise brute-force the password. Same map/limits as sign-in.
  const lockKey = passwordLockKey(session.user.id);
  if (await isAccountLocked(lockKey)) {
    return { success: false, error: lockedMessage(getLockoutRetryAfterSeconds(lockKey)) };
  }

  try {
    await getAuth().api.changePassword({
      body: {
        currentPassword: parsed.data.currentPassword,
        newPassword: parsed.data.newPassword,
        revokeOtherSessions: true,
      },
      headers: await headers(),
    });
  } catch (error) {
    if (isAPIError(error) && error.body?.code === 'INVALID_PASSWORD') {
      await recordFailedLogin(lockKey);
      if (await isAccountLocked(lockKey)) {
        return { success: false, error: lockedMessage(getLockoutRetryAfterSeconds(lockKey)) };
      }
      return { success: false, error: 'Current password is incorrect' };
    }
    if (isAPIError(error)) return { success: false, error: error.body?.message ?? 'Could not change password' };
    console.error('[account] change password failed:', error);
    return { success: false, error: 'Could not change password' };
  }
  await recordSuccessfulLogin(lockKey);
  return { success: true };
}

function passwordLockKey(userId: string): string {
  return `pw:${userId}`;
}

function lockedMessage(retryAfterSeconds: number): string {
  return `Too many incorrect passwords. Try again in ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} min.`;
}

/** The current user's registered passkeys (for Settings › Account). Rename,
 * delete and add go through the Better Auth passkey client. */
export async function listMyPasskeys(): Promise<ApiResponse<PasskeySummary[]>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Not authenticated' };
  return { success: true, data: getUserPasskeys(session.user.id) };
}

/** Set (data URI) or remove (null) the current user's own avatar. */
export async function updateMyAvatar(avatarDataUri: string | null): Promise<ApiResponse<null>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Not authenticated' };

  const parsed = avatarDataUriSchema.nullable().safeParse(avatarDataUri);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid image' };

  const image = parsed.data ? avatarDataUriToBuffer(parsed.data) : null;
  const updated = await setUserAvatar(session.user.id, image);
  if (!updated) return { success: false, error: 'User not found' };

  updateTag('users');
  return { success: true };
}

/** The review and the final transaction use the same uncached rules. */
export async function getAccountDeletionPreflight(): Promise<ApiResponse<AccountDeletionPreflight>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Not authenticated' };
  try {
    const preflight = readDeletionPreflight(session.user.id);
    return preflight
      ? { success: true, data: preflight }
      : { success: false, error: 'Your signed-in account is no longer available.' };
  } catch {
    return { success: false, error: 'Could not check your account. Try again.' };
  }
}

/** Wiping data or deleting the account needs a session younger than the
 * passkey-registration window, so a stolen long-lived cookie (or injected
 * script riding one) cannot erase everything in one call. Returns an error
 * message, or null when the session is recent enough. */
async function requireRecentSignIn(): Promise<string | null> {
  const ageMs = await getSessionAgeMs();
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > PASSKEY_REGISTRATION_MAX_SESSION_AGE_MS) return RECENT_SIGN_IN_REQUIRED_MESSAGE;
  return null;
}

const deletionSchema = z.object({
  reviewedUserId: idSchema,
  reviewId: z.string().regex(/^[0-9a-f]{64}$/),
  confirmationText: z.string().trim().min(1).max(320).toLowerCase(),
});

type DeletedAccount = Extract<ReturnType<typeof commitAccountDeletion>, { ok: true }>;

function publishDeletion(userId: string, { groups, mortgages }: DeletedAccount) {
  const tags = new Set([`user:${userId}`, 'users']);
  for (const group of groups) {
    const root = `split-group:${group.id}`;
    tags.add(root);
    for (const member of group.members) tags.add(`user:${member.userId}:split-groups`);
    if (group.members.length === 1) {
      for (const suffix of ['summary', 'expenses', 'expense-chunks']) tags.add(`${root}:${suffix}`);
    }
  }
  for (const item of mortgages) {
    const root = `mortgage:${item.id}`;
    tags.add(root);
    for (const member of item.members) tags.add(`user:${member.userId}:mortgages`);
    if (item.members.length === 1) {
      for (const suffix of ['rates', 'costs', 'payments', 'snapshots', 'actuals']) tags.add(`${root}:${suffix}`);
    }
  }
  invalidateTags(...tags);
}

export async function deleteMyAccount(
  input: z.input<typeof deletionSchema>
): Promise<ApiResponse<AccountDeletionOutcome>> {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) return { success: false, error: 'Not authenticated' };
  const userId = session.user.id;
  const reauth = await requireRecentSignIn();
  if (reauth) return { success: false, error: reauth };
  const parsed = deletionSchema.safeParse(input);
  if (!parsed.success || parsed.data.reviewedUserId !== userId) {
    return { success: false, error: 'Check the signed-in account and review the deletion summary again.' };
  }
  const { confirmationText, reviewId } = parsed.data;
  if (confirmationText !== session.user.email.trim().toLowerCase()) {
    return { success: false, error: 'Confirmation text does not match your account email' };
  }

  let deleted: DeletedAccount;
  try {
    const ids = deletionGroupIds(userId);
    const outcome = await withGroupLocks(ids, async () => {
      // The confirmation may have waited behind a shared import.
      const expired = await requireRecentSignIn();
      if (expired) return { ok: false, error: expired } as const;
      if (resetting.has(userId)) {
        return { ok: false, error: 'Start fresh is still running. Wait for it to finish and review your account again.' } as const;
      }
      const result = commitAccountDeletion(userId, confirmationText, reviewId, ids);
      if (result.ok) cancelMoneyAlerts(userId);
      return result;
    });
    if (!outcome.ok) return { success: false, error: outcome.error };
    deleted = outcome;
  } catch {
    console.error('[account] local account deletion failed');
    return { success: false, error: 'Could not delete the account. No changes were made.' };
  }

  // Auth sessions are already gone. Never report a cleanup problem as a failed
  // deletion, or hold other household members' locks while contacting a bank.
  publishDeletion(userId, deleted);
  const [avatarCleanupFailed, revokeUnconfirmed] = await Promise.all([
    removeDeletedUserDirectory(userId).then(() => false, () => {
      console.error('[account] failed to remove a deleted account’s avatar directory');
      return true;
    }),
    revokeRemovedSessions(deleted.revocations),
  ]);
  return { success: true, data: { avatarCleanupFailed, revokeUnconfirmed } };
}

const resetSchema = z.object({ reviewedUserId: idSchema });
const resetting = (globalThis as { __sampolioResetting?: Set<string> }).__sampolioResetting ??= new Set<string>();

/** The reviewed id is a guard against stale tabs. Only the authenticated
 * session determines which data is removed. No remote call precedes commit. */
export async function resetMyData(
  input: z.input<typeof resetSchema>
): Promise<ApiResponse<{ revokeUnconfirmed: boolean }>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Not authenticated' };
  const userId = session.user.id;
  const parsed = resetSchema.safeParse(input);
  if (!parsed.success || parsed.data.reviewedUserId !== userId) {
    return { success: false, error: 'Your signed-in account changed. Reload Settings and review the account before starting fresh.' };
  }
  const reauth = await requireRecentSignIn();
  if (reauth) return { success: false, error: reauth };
  if (resetting.has(userId)) {
    return { success: false, error: 'A reset is already in progress. Wait for it to finish before checking your data.' };
  }

  resetting.add(userId);
  try {
    let removed: ReturnType<typeof resetOwnedData>;
    try {
      removed = resetOwnedData(userId);
    } catch {
      console.error('[account] local data reset rolled back');
      return { success: false, error: 'Sampolio could not clear your data. No changes were made.' };
    }
    cancelMoneyAlerts(userId);
    invalidateTags(`user:${userId}`);
    return { success: true, data: { revokeUnconfirmed: await revokeRemovedSessions(removed) } };
  } finally {
    resetting.delete(userId);
  }
}
