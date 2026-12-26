/**
 * Phone alerts about money: the forecast going below zero, a bank connection
 * that needs attention, a payment that is larger than usual.
 *
 * SERVER-ONLY PLAIN MODULE. Runs in the background after a bank sync, so every
 * read bypasses the `'use cache'` layer (`withoutCache`). Alerts are opt-in per
 * kind, sent once each (`alert_log`), and never contain amounts, because they
 * appear on lock screens. They travel over the same Home Assistant webhook as
 * Split notifications (`split-notify.ts`).
 */

import { createHash } from 'node:crypto';
import { differenceInCalendarDays, format, parseISO } from 'date-fns';
import { getConsentExpiryInfo, isSyncFailing } from '@/lib/bank-utils';
import { computeAccountProjection } from '@/lib/account-projection';
import { formatYearMonth } from '@/lib/constants';
import { claimAlert, pruneAlertLog, readMoneyAlertDeliveryState, releaseAlert, releaseAlertClaim } from '@/lib/db/alert-log';
import { getAccounts } from '@/lib/db/accounts';
import { getBankConnections } from '@/lib/db/bank-connections';
import { withoutCache } from '@/lib/db/read-mode';
import { beginMoneyAlertRun } from '@/lib/money-alert-lifecycle';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { gatherSpending } from '@/lib/spending-inputs';
import { merchantKey, type SpendingEntry } from '@/lib/spending';
import { getSplitNotifyConfig, postWebhook } from '@/lib/split-notify';
import type { BankConnection, MoneyAlertKind, MonthlyProjection, User, UserPreferences, YearMonth } from '@/types';

export interface MoneyAlert {
  kind: MoneyAlertKind;
  /** Dedupe key; a safe id of at most 64 characters. */
  key: string;
  message: string;
  /** Page to open, app-relative. */
  path: string;
}

/** Alerts are off until the user turns a kind on. */
export function isMoneyAlertEnabled(prefs: UserPreferences | null | undefined, kind: MoneyAlertKind): boolean {
  return prefs?.moneyAlertPrefs?.[kind] === true;
}

/** This month and the two after it: near enough to act on. */
export const BELOW_ZERO_MONTHS_AHEAD = 2;

/** The first month an account that is in the black now is forecast to end below zero. */
export function belowZeroAlert(
  account: { id: string; name: string },
  monthly: readonly MonthlyProjection[],
  currentMonth: YearMonth
): MoneyAlert | null {
  const from = monthly.findIndex((m) => m.yearMonth === currentMonth);
  if (from < 0 || monthly[from].startingBalance < 0) return null;
  const first = monthly.slice(from, from + 1 + BELOW_ZERO_MONTHS_AHEAD).find((m) => m.endingBalance < 0);
  if (!first) return null;
  return {
    kind: 'below-zero',
    key: `below-zero-${account.id}-${first.yearMonth}`,
    message: `${account.name} is forecast to go below zero in ${formatYearMonth(first.yearMonth)}. See what is coming up.`,
    path: '/cashflow',
  };
}

const syncFailingKey = (connectionId: string) => `sync-failing-${connectionId}`;

export function connectionAlerts(connection: BankConnection, now: Date): MoneyAlert[] {
  const path = '/settings?tab=banking';
  const consent = getConsentExpiryInfo(connection, now);
  // One reminder when the end is near and one when it has passed, per consent.
  const until = consent.expiresAt ? format(consent.expiresAt, 'yyyy-MM-dd') : 'unknown';
  if (consent.expired) {
    return [{
      kind: 'connection',
      key: `consent-over-${connection.id}-${until}`,
      message: `The connection to ${connection.aspspName} has expired. Renew it to keep your balances up to date.`,
      path,
    }];
  }
  const alerts: MoneyAlert[] = [];
  if (consent.expiringSoon) {
    const days = consent.daysUntilExpiry ?? 0;
    alerts.push({
      kind: 'connection',
      key: `consent-soon-${connection.id}-${until}`,
      message: `The connection to ${connection.aspspName} expires in ${days} ${days === 1 ? 'day' : 'days'}. Renew it in a minute.`,
      path,
    });
  }
  if (isSyncFailing(connection)) {
    alerts.push({
      kind: 'connection',
      key: syncFailingKey(connection.id),
      message: `Sampolio can't update your accounts at ${connection.aspspName}. Check the connection.`,
      path,
    });
  }
  return alerts;
}

const RECENT_DAYS = 4;
const HISTORY_DAYS = 365;
const KNOWN_SHOP_CHARGES = 3;
const KNOWN_SHOP_FACTOR = 3;
const KNOWN_SHOP_EXTRA = 50;
const NEW_SHOP_MIN = 200;
const NEW_SHOP_HISTORY = 30;
/** Never more than this many payment alerts from one sync. */
const MAX_CHARGE_ALERTS = 3;

/**
 * Payments of the last days that stand out: three times what this shop usually
 * takes, or a first purchase somewhere that is bigger than anything else in a
 * year.
 */
export function unusualCharges(entries: readonly SpendingEntry[], today: string): MoneyAlert[] {
  const age = (e: SpendingEntry) => differenceInCalendarDays(parseISO(today), parseISO(e.date));
  const purchases = entries.filter((e) => e.amount > 0);
  const history = purchases.filter((e) => age(e) > RECENT_DAYS && age(e) <= HISTORY_DAYS);
  const alerts: MoneyAlert[] = [];
  for (const e of purchases) {
    if (age(e) > RECENT_DAYS || age(e) < 0) continue;
    const comparable = history.filter((h) => h.currency === e.currency);
    const here = e.unidentifiedMerchant ? [] : comparable
      .filter((h) => !h.unidentifiedMerchant && h.merchantKey === e.merchantKey)
      .map((h) => h.amount).sort((a, b) => a - b);
    const usual = here[Math.floor(here.length / 2)];
    const muchMore =
      here.length >= KNOWN_SHOP_CHARGES &&
      e.amount >= usual * KNOWN_SHOP_FACTOR &&
      e.amount - usual >= KNOWN_SHOP_EXTRA &&
      e.amount > here[here.length - 1];
    const bigAndNew =
      here.length === 0 &&
      e.amount >= NEW_SHOP_MIN &&
      comparable.length >= NEW_SHOP_HISTORY &&
      comparable.every((h) => h.amount < e.amount);
    if (!muchMore && !bigAndNew) continue;
    // Not the transaction id: a pending payment gets a new one when it is booked.
    // Keep the existing identity for bank-code labels so old alerts stay dismissed.
    const shop = e.unidentifiedMerchant ? merchantKey(e.merchant) : e.merchantKey;
    const identity = `${e.linkedAccountId}|${shop}|${Math.round(e.amount * 100)}`;
    alerts.push({
      kind: 'unusual-charge',
      key: `charge-${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`,
      message: e.unidentifiedMerchant
        ? 'You made an unusually large payment. Was it you?'
        : muchMore
        ? `A payment to ${e.merchant} is much larger than usual. Was it you?`
        : `You made an unusually large payment to ${e.merchant}. Was it you?`,
      path: `/bank?account=${e.linkedAccountId}&tx=${e.txId}`,
    });
  }
  return alerts.slice(0, MAX_CHARGE_ALERTS);
}

type AlertUser = Pick<User, 'id' | 'name' | 'email'>;

/** Everything worth telling this user now, limited to the kinds they turned on. */
export async function collectMoneyAlerts(
  userId: string, prefs: UserPreferences | null, now: Date, isCurrent = () => true,
): Promise<MoneyAlert[]> {
  const alerts: MoneyAlert[] = [];
  const attempt = async (label: string, work: () => Promise<MoneyAlert[]>) => {
    if (!isCurrent()) return;
    try {
      alerts.push(...(await work()));
    } catch (error) {
      console.error(`[money-alerts] ${label} check failed: ${error instanceof Error ? error.name : 'Unknown'}`);
    }
  };

  if (isMoneyAlertEnabled(prefs, 'connection')) {
    await attempt('connection', async () => {
      const connections = await getBankConnections(userId);
      if (!isCurrent()) return [];
      for (const c of connections) if (!isSyncFailing(c)) releaseAlert(userId, syncFailingKey(c.id));
      return connections.flatMap((c) => connectionAlerts(c, now));
    });
  }
  if (isMoneyAlertEnabled(prefs, 'below-zero')) {
    await attempt('below-zero', async () => {
      const month = getCurrentYearMonth();
      const found: MoneyAlert[] = [];
      for (const account of (await getAccounts(userId)).filter((a) => !a.isArchived)) {
        if (!isCurrent()) return [];
        const projection = await computeAccountProjection(userId, account.id, {
          filters: { endDate: addMonths(month, BELOW_ZERO_MONTHS_AHEAD) },
        });
        const alert = projection && belowZeroAlert(account, projection.monthly, month);
        if (alert) found.push(alert);
      }
      return found;
    });
  }
  if (isMoneyAlertEnabled(prefs, 'unusual-charge')) {
    await attempt('unusual-charge', async () => {
      const { entries } = await gatherSpending(userId, addMonths(getCurrentYearMonth(), -13));
      return unusualCharges(entries, format(now, 'yyyy-MM-dd'));
    });
  }
  return alerts;
}

/** Check one user and send what is new. Never throws. */
export async function runMoneyAlerts(user: AlertUser, now: Date = new Date()): Promise<number> {
  const config = getSplitNotifyConfig();
  if (!config) return 0;
  const run = beginMoneyAlertRun(user.id);
  if (!run) return 0;
  try {
    return await withoutCache(async () => {
      const state = readMoneyAlertDeliveryState(user.id);
      if (!state) return 0;
      pruneAlertLog(user.id, now);
      let sent = 0;
      for (const alert of await collectMoneyAlerts(user.id, state.prefs, now, run.isCurrent)) {
        // Keep the lifecycle check, live opt-in, claim and start of the POST in one turn.
        if (!run.isCurrent()) break;
        const current = readMoneyAlertDeliveryState(user.id);
        if (!current) break;
        if (!isMoneyAlertEnabled(current.prefs, alert.kind)) continue;
        if (!claimAlert(user.id, alert.key, now, run.token)) continue;
        const accepted = await postWebhook(config.webhookUrl, {
          event: `alert.${alert.kind}`,
          ts: now.toISOString(),
          message: alert.message,
          url: `${config.deepLinkBase}${alert.path}`,
          // The automation titles and groups notifications by `group`.
          group: { id: 'alerts', name: 'Sampolio', emoji: '💡', currency: 'EUR' },
          author: { id: 'sampolio', name: 'Sampolio' },
          recipients: [current.recipient],
        });
        if (accepted) sent += 1;
        else releaseAlertClaim(user.id, alert.key, run.token); // try again after the next sync
      }
      return sent;
    });
  } catch (error) {
    console.error(`[money-alerts] failed: ${error instanceof Error ? error.name : 'Unknown'}`);
    return 0;
  } finally {
    run.finish();
  }
}
