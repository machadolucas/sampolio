import type { BankAccountLink, BankConnection, FinancialAccount, PlannedItem, RecurringItem, YearMonth } from '@/types';

/** Whether this account can forecast new purchases on this card. An expired
 * consent can still have a usable local card, payment account and cycle. */
export function canBillCard(link: BankAccountLink, account: FinancialAccount | undefined): boolean {
  const validDay = (day?: number) => day !== undefined && Number.isInteger(day) && day >= 1 && day <= 31;
  return !!account && !account.isArchived && !link.isExcluded && link.accountRole === 'credit-card'
    && link.linkedFinancialAccountId === account.id && link.currency === account.currency
    && validDay(link.statementDay) && validDay(link.paymentDueDay);
}

export function cardOptionsFor(account: FinancialAccount, connections: BankConnection[]) {
  return connections.flatMap(connection => connection.linkedAccounts
    .filter(link => canBillCard(link, account))
    .map(link => ({ linkId: link.id, label: link.customName || link.name || connection.aspspName + ' card' })));
}

/** Report active assignments that need attention. Never silently reroute a
 * charge to cash, since a synced statement can already contain that charge. */
export function cardItemsToReview(
  account: FinancialAccount,
  connections: BankConnection[],
  recurring: RecurringItem[],
  planned: PlannedItem[],
  currentMonth: YearMonth,
) {
  const valid = new Set(cardOptionsFor(account, connections).map(card => card.linkId));
  const needsReview = (item: RecurringItem | PlannedItem) =>
    item.type === 'expense' && item.paidByCardLinkId && !valid.has(item.paidByCardLinkId)
    && (!item.endDate || item.endDate >= currentMonth);
  return [
    ...recurring.filter(item => item.isActive && needsReview(item))
      .map(item => ({ entityType: 'recurring' as const, id: item.id, name: item.name })),
    ...planned.filter(item => !item.isRecurringOverride && needsReview(item)
      && (item.kind !== 'one-off' || !!item.scheduledDate && item.scheduledDate >= currentMonth))
      .map(item => ({ entityType: 'planned' as const, id: item.id, name: item.name })),
  ];
}
