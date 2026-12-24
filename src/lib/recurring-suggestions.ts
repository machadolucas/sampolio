/**
 * Regular bank transactions that the plan doesn't have yet (server-side plain
 * module — it takes a `userId`). Dismissing one is a per-device matter and
 * stays in the browser.
 */

import { cachedGetAccountProjectionData } from '@/lib/db/cached';
import { getCurrentYearMonth, getMonthsBetween } from '@/lib/projection';
import { getLinkedCashBankTransactions, getMortgageTransfersForAccount, type BankDataLoader } from '@/lib/projection-inputs';
import { detectRecurringCandidates, type ExistingItemLike, type RecurringSuggestion } from '@/lib/recurring-detection';
import type { Currency, FinancialAccount } from '@/types';

export interface AccountRecurringSuggestion extends RecurringSuggestion {
  accountId: string;
  currency: Currency;
}

export async function gatherRecurringSuggestions(
  userId: string,
  account: Pick<FinancialAccount, 'id' | 'currency'>,
  bankData: BankDataLoader
): Promise<AccountRecurringSuggestion[]> {
  const txs = await getLinkedCashBankTransactions(userId, account.id, bankData);
  if (txs.length === 0) return [];
  // The plan isn't only stored items: a shared mortgage paid from this account
  // adds a monthly line, so its transfer is covered too. The amount changes
  // with each Euribor reset; include every nearby month's.
  const [{ recurringItems }, mortgageTransfers] = await Promise.all([
    cachedGetAccountProjectionData(userId, account.id),
    getMortgageTransfersForAccount(userId, account.id),
  ]);
  const currentMonth = getCurrentYearMonth();
  const mortgageAmounts = new Set(
    mortgageTransfers
      .filter((t) => Math.abs(getMonthsBetween(currentMonth, t.yearMonth)) <= 12)
      .map((t) => Math.round(t.amount * 100) / 100)
  );
  const existing: ExistingItemLike[] = [
    ...recurringItems.map((r) => ({ name: r.name, amount: r.amount, type: r.type })),
    ...[...mortgageAmounts].map((amount) => ({ name: 'Mortgage payment', amount, type: 'expense' as const })),
  ];
  return detectRecurringCandidates(txs, existing, currentMonth).map((s) => ({
    ...s,
    accountId: account.id,
    currency: account.currency,
  }));
}
