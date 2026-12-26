import { formatDateTime } from '@/lib/constants';
import type { BankAccountLink, BankConnection, BankSyncRun } from '@/types';

export const MISSING_BALANCE_MESSAGE = 'Some balances were unavailable. Check the balance fetch time for each account.';

export function missedBalance(run: Pick<BankSyncRun, 'perAccount'>): boolean {
  return run.perAccount.some(account => !account.skippedFresh && !account.balanceFetched);
}

export function isReferenceReviewRequired(error?: string | null): boolean {
  return error === 'TRANSACTION_REFERENCE_CHANGED';
}

export const REFERENCE_REVIEW_MESSAGE =
  'A bank transaction may have changed its reference. The affected account’s saved data was left unchanged to avoid duplicates. It needs review; reconnecting is not a repair for this warning.';

/** A balance fetch records when we read a bank balance, not its reference date. */
export function describeBankAccountSync(
  link: Pick<BankAccountLink, 'accountRole' | 'lastSyncedAt' | 'lastBalanceAt' | 'lastBalance' | 'outstanding' | 'availableCredit'>,
): string {
  // A credit limit can come from settings alone. The shared card fetch time
  // also cannot tell us when each individual card figure was refreshed.
  const hasBankBalance = Number.isFinite(link.lastBalance) || (link.accountRole === 'credit-card' && (
    Number.isFinite(link.outstanding) || (typeof link.availableCredit === 'number' && link.availableCredit >= 0)
  ));
  const syncTime = Date.parse(link.lastSyncedAt ?? '');
  const balanceTime = hasBankBalance ? Date.parse(link.lastBalanceAt ?? '') : NaN;

  const sync = Number.isFinite(syncTime)
    ? `Account last synced ${formatDateTime(new Date(syncTime))}`
    : 'Account not synced yet';
  if (syncTime === balanceTime) return `${sync} (balance fetched)`;

  const balance = Number.isFinite(balanceTime)
    ? `Balance last fetched ${formatDateTime(new Date(balanceTime))}`
    : hasBankBalance ? 'Balance fetch time unavailable' : 'Bank balance unavailable';
  return `${sync} · ${balance}`;
}

/** A non-successful run is an attempt, not evidence that this account synced. */
export function getLatestNonSuccessfulAttempt(
  connection: Pick<BankConnection, 'lastSyncAt' | 'lastSyncStatus'>,
): { at: string; status: 'partial' | 'error' } | null {
  if (!connection.lastSyncAt || !connection.lastSyncStatus || connection.lastSyncStatus === 'ok') {
    return null;
  }
  return { at: connection.lastSyncAt, status: connection.lastSyncStatus };
}
