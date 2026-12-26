/**
 * Which money alerts were already sent, so each is sent once. Written by the
 * background scheduler, so it is never read through the `'use cache'` layer.
 */

import { and, eq, isNull } from 'drizzle-orm';
import type { UserPreferences } from '@/types';
import { assertSafeId } from './encryption';
import { getDb } from './sqlite/client';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { alertLog, user, userPreferences } from './sqlite/schema';

export interface AlertLogEntry {
  key: string; // dedupe key, e.g. 'below-zero-<accountId>-2027-02'
  sentAt: string;
  claimToken?: string;
}

/** Long enough that a yearly or half-yearly alert is not repeated. */
export const ALERT_LOG_RETENTION_DAYS = 400;

const rowKey = (userId: string, key: string) => ({ userId: assertSafeId(userId, 'userId'), id: assertSafeId(key) });

/** Read the current destination and opt-ins without yielding before claim and send. */
export function readMoneyAlertDeliveryState(userId: string) {
  assertSafeId(userId, 'userId');
  const recipient = getDb().select({ id: user.id, name: user.name, email: user.email }).from(user)
    .where(and(eq(user.id, userId), eq(user.isActive, true), isNull(user.deletedAt))).get();
  if (!recipient) return null;
  return { recipient, prefs: getDoc<UserPreferences>(userPreferences, { userId }) };
}

/**
 * Claim an alert before sending it: true exactly once per key. Claiming first
 * means a crash loses one alert instead of repeating it on every sync.
 */
export function claimAlert(userId: string, key: string, now: Date = new Date(), claimToken?: string): boolean {
  return inTx(() => {
    const row = rowKey(userId, key);
    if (getDoc<AlertLogEntry>(alertLog, row)) return false;
    putDoc(alertLog, row, { key, sentAt: now.toISOString(), claimToken } satisfies AlertLogEntry);
    return true;
  });
}

/** Drop a claim, e.g. when the condition ended and may be reported again later. */
export function releaseAlert(userId: string, key: string): void {
  deleteRows(alertLog, rowKey(userId, key));
}

/** Drop a failed delivery's own claim, even if a reset let a new run take the key. */
export function releaseAlertClaim(userId: string, key: string, claimToken: string): void {
  inTx(() => {
    const row = rowKey(userId, key);
    if (getDoc<AlertLogEntry>(alertLog, row)?.claimToken === claimToken) deleteRows(alertLog, row);
  });
}

export function pruneAlertLog(userId: string, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - ALERT_LOG_RETENTION_DAYS * 86_400_000).toISOString();
  return inTx(() =>
    listDocs<AlertLogEntry>(alertLog, { userId: assertSafeId(userId, 'userId') })
      .filter((entry) => entry.sentAt < cutoff)
      .reduce((removed, entry) => removed + deleteRows(alertLog, rowKey(userId, entry.key)), 0)
  );
}
