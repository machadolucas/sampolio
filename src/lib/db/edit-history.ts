import type { BalanceSnapshot, YearMonth } from '@/types';
import { isYearMonth } from '@/lib/safe-id';
import { listDocs } from './sqlite/docs';
import { balanceSnapshot } from './sqlite/schema';

export class EditHistoryConflictError extends Error {
  override name = 'EditHistoryConflictError';
}

interface BalanceHistoryEdit {
  currencyChanged: boolean;
  startMonth: YearMonth;
  nextStartMonth: YearMonth;
  balanceChanged?: boolean;
}

/** Use the validated entity key and check history inside the caller's write transaction. */
export function assertEditableBalanceHistory(
  key: { userId: string; id: string },
  entityType: 'cash-account' | 'debt' | 'investment',
  { currencyChanged, startMonth, nextStartMonth, balanceChanged = false }: BalanceHistoryEdit,
): void {
  const startMovedForward = nextStartMonth > startMonth;
  if (!currencyChanged && !startMovedForward && !balanceChanged) return;

  const snapshots = listDocs<BalanceSnapshot>(balanceSnapshot, { userId: key.userId })
    .filter(snapshot => snapshot.entityType === entityType && snapshot.entityId === key.id);
  if (currencyChanged && snapshots.length > 0) {
    throw new EditHistoryConflictError('Currency cannot change after recording a check-in or bank balance.');
  }

  const snapshotMonths = snapshots.map(snapshot => snapshot.yearMonth).filter(isYearMonth);
  if (startMovedForward && snapshotMonths.some(month => month >= startMonth && month < nextStartMonth)) {
    const label = entityType === 'investment' ? 'valuation month' : 'start month';
    throw new EditHistoryConflictError(`Choose a ${label} on or before the first recorded balance.`);
  }

  // Moving the start earlier can bring a previously ineligible opening into scope.
  const earliestStart = startMovedForward ? startMonth : nextStartMonth;
  if (balanceChanged && snapshotMonths.some(month => month >= earliestStart)) {
    const label = entityType === 'debt' ? 'principal' : 'balance';
    throw new EditHistoryConflictError(`A recorded opening already sets the ${label}. Update it in Monthly check-in.`);
  }
}
