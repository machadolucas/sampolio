import type { BalanceSnapshot, FinancialAccount, PlannedItem, YearMonth } from '@/types';
import { addMonths, compareYearMonths, getCurrentYearMonth, resolveAnchor } from '@/lib/projection';
import { latestSnapshotsByEntity, snapshotEntityKey } from '@/lib/latest-snapshots';
import { isSafeId, isYearMonth } from '@/lib/safe-id';

export interface CompactionPlan {
  overrides: Array<{ accountId: string; itemId: string }>;
}

/** A cash account with its planned items, for the expired-override scan. */
export interface CompactionAccountInput {
  account: Pick<FinancialAccount, 'id' | 'startingDate' | 'startingBalance'>;
  plannedItems: PlannedItem[];
}

/**
 * Cutoff for the current anchor. The cash forecast ignores earlier overrides.
 * The current-month clamp also keeps the cutoff before the card forecast's
 * open cycle when the account anchor is dated in the future.
 */
export function expiredOverrideCutoff(anchorMonth: YearMonth, currentMonth: YearMonth = getCurrentYearMonth()): YearMonth {
  const base = compareYearMonths(anchorMonth, currentMonth) < 0 ? anchorMonth : currentMonth;
  return addMonths(base, -2);
}

/** Find expired occurrence overrides using snapshots only to locate the anchor. */
export function computeCompactionPlan(
  snapshots: BalanceSnapshot[],
  accounts: CompactionAccountInput[],
  currentMonth: YearMonth = getCurrentYearMonth()
): CompactionPlan {
  const overrides: CompactionPlan['overrides'] = [];
  if (!isYearMonth(currentMonth)) return { overrides };

  const cashSnapshots = snapshots.filter((snapshot) => snapshot.entityType === 'cash-account');
  const uncertainAnchors = new Set(
    cashSnapshots.filter((snapshot) => !isYearMonth(snapshot.yearMonth)).map((snapshot) => snapshot.entityId)
  );
  const latest = latestSnapshotsByEntity(cashSnapshots.filter((snapshot) => !uncertainAnchors.has(snapshot.entityId)));
  for (const { account, plannedItems } of accounts) {
    if (!isSafeId(account.id) || !isYearMonth(account.startingDate) || uncertainAnchors.has(account.id)) continue;
    const anchor = resolveAnchor(
      account.startingDate,
      account.startingBalance,
      latest[snapshotEntityKey('cash-account', account.id)]
    );
    const cutoff = expiredOverrideCutoff(anchor.startMonth, currentMonth);
    for (const item of plannedItems) {
      if (
        item.isRecurringOverride === true &&
        item.kind === 'one-off' &&
        item.accountId === account.id &&
        isSafeId(item.id) &&
        isSafeId(item.linkedRecurringItemId) &&
        isYearMonth(item.scheduledDate) &&
        (item.isReimbursable === undefined || item.isReimbursable === false) &&
        item.reimbursementStatus === undefined &&
        item.expectedReimbursementMonth === undefined &&
        item.paidByCardLinkId === undefined &&
        compareYearMonths(item.scheduledDate, cutoff) < 0
      ) {
        overrides.push({ accountId: account.id, itemId: item.id });
      }
    }
  }
  return { overrides };
}
