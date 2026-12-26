import { canBillCard } from '@/lib/bank/card-assignment';
import type { BankConnection, FinancialAccount, ItemType } from '@/types';
import { assertSafeId } from './encryption';
import { getDoc, listDocs } from './sqlite/docs';
import { bankConnection, finAccount } from './sqlite/schema';

export class CardAssignmentError extends Error {}

type Payment = { type: ItemType; paidByCardLinkId?: string };

/** Inside the item transaction. Reads the current mapping even if Settings
 * changed since the form opened. Keep old links editable and clearable. */
export function checkCardAssignment(userId: string, accountId: string, next: Payment, previous?: Payment) {
  if (!next.paidByCardLinkId) return;
  if (previous?.paidByCardLinkId === next.paidByCardLinkId && previous.type === next.type) return;
  if (next.type !== 'expense') throw new CardAssignmentError('Only expenses can be charged to a card.');
  const user = { userId: assertSafeId(userId, 'userId') };
  const account = getDoc<FinancialAccount>(finAccount, { ...user, id: assertSafeId(accountId, 'accountId') });
  const linkId = assertSafeId(next.paidByCardLinkId, 'cardLinkId');
  if (!account || !listDocs<BankConnection>(bankConnection, user).some(connection =>
    connection.linkedAccounts.some(link => link.id === linkId && canBillCard(link, account))
  )) {
    throw new CardAssignmentError('This card cannot bill this account. Check the payment account, currency and billing dates in Accounts & Banking.');
  }
}
