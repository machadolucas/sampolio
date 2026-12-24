/**
 * Which money alerts were already sent, so each is sent once. Written by the
 * background scheduler, so it is never read through the `'use cache'` layer.
 */

import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { alertLog } from './sqlite/schema';

export interface AlertLogEntry {
  key: string; // dedupe key, e.g. 'below-zero-<accountId>-2027-02'
  sentAt: string;
}

/** Long enough that a yearly or half-yearly alert is not repeated. */
export const ALERT_LOG_RETENTION_DAYS = 400;

const rowKey = (userId: string, key: string) => ({ userId: assertSafeId(userId, 'userId'), id: assertSafeId(key) });

/**
 * Claim an alert before sending it: true exactly once per key. Claiming first
 * means a crash loses one alert instead of repeating it on every sync.
 */
export function claimAlert(userId: string, key: string, now: Date = new Date()): boolean {
  return inTx(() => {
    if (getDoc<AlertLogEntry>(alertLog, rowKey(userId, key))) return false;
    putDoc(alertLog, rowKey(userId, key), { key, sentAt: now.toISOString() } satisfies AlertLogEntry);
    return true;
  });
}

/** Drop a claim, e.g. when the condition ended and may be reported again later. */
export function releaseAlert(userId: string, key: string): void {
  deleteRows(alertLog, rowKey(userId, key));
}

export function pruneAlertLog(userId: string, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - ALERT_LOG_RETENTION_DAYS * 86_400_000).toISOString();
  return inTx(() =>
    listDocs<AlertLogEntry>(alertLog, { userId: assertSafeId(userId, 'userId') })
      .filter((entry) => entry.sentAt < cutoff)
      .reduce((removed, entry) => removed + deleteRows(alertLog, rowKey(userId, entry.key)), 0)
  );
}
