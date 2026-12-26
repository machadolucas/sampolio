import { isYearMonth } from '@/lib/safe-id';
import type { BalanceSnapshot, Receivable, ReceivableRepayment, YearMonth } from '@/types';

type ReceivableOpening = Pick<Receivable, 'id' | 'startDate'>;

/** Manual check-ins (including older source-less rows) record opening balances. */
export function receivableOpeningBalance(receivable: ReceivableOpening, snapshot: BalanceSnapshot): number | null {
  if (
    snapshot.entityType !== 'receivable' || snapshot.entityId !== receivable.id ||
    snapshot.source === 'bank-sync' || !isYearMonth(receivable.startDate) ||
    !isYearMonth(snapshot.yearMonth) || snapshot.yearMonth < receivable.startDate ||
    !Number.isFinite(snapshot.actualBalance)
  ) return null;

  return Math.max(0, Math.round(snapshot.actualBalance * 100)) / 100;
}

/** Outstanding balance after posted repayments through the requested month. */
export function receivableBalanceAt(
  receivable: Pick<Receivable, 'id' | 'startDate' | 'initialPrincipal'>,
  repayments: readonly ReceivableRepayment[],
  snapshots: readonly BalanceSnapshot[],
  asOf: YearMonth,
): { currentBalance: number; openingMonth: YearMonth | null } {
  if (!isYearMonth(receivable.startDate) || !isYearMonth(asOf) || asOf < receivable.startDate) {
    return { currentBalance: 0, openingMonth: null };
  }

  let openingMonth: YearMonth | null = null;
  let openingBalance = Number.isFinite(receivable.initialPrincipal) ? receivable.initialPrincipal : 0;
  for (const snapshot of snapshots) {
    if (snapshot.yearMonth > asOf || (openingMonth && snapshot.yearMonth < openingMonth)) continue;
    const confirmed = receivableOpeningBalance(receivable, snapshot);
    if (confirmed === null) continue;
    openingMonth = snapshot.yearMonth;
    openingBalance = confirmed;
  }

  const firstRepaymentMonth = openingMonth ?? receivable.startDate;
  let remainingCents = Math.round(openingBalance * 100);
  for (const repayment of repayments) {
    if (
      repayment.receivableId === receivable.id && isYearMonth(repayment.date) &&
      repayment.date >= firstRepaymentMonth && repayment.date <= asOf &&
      Number.isFinite(repayment.amount) && repayment.amount > 0
    ) remainingCents -= Math.round(repayment.amount * 100);
  }

  return { currentBalance: Math.max(0, remainingCents) / 100, openingMonth };
}
