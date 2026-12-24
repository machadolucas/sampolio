/**
 * Spending categories the user chose: rules per shop and single-transaction
 * choices. The transactions themselves are never changed, so a bank sync can't
 * undo a choice. The logic that applies these is pure (`src/lib/spending.ts`).
 */

import { v4 as uuidv4 } from 'uuid';
import type { MerchantRule, TransactionCategory } from '@/types';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { merchantRule, transactionCategory } from './sqlite/schema';

const user = (userId: string) => ({ userId: assertSafeId(userId, 'userId') });

export async function getMerchantRules(userId: string): Promise<MerchantRule[]> {
  return listDocs<MerchantRule>(merchantRule, user(userId)).sort((a, b) => a.merchantName.localeCompare(b.merchantName));
}

/** One rule per shop: a second one for the same merchant replaces its category. */
export async function setMerchantRule(
  userId: string,
  data: Pick<MerchantRule, 'merchantKey' | 'merchantName' | 'category'>
): Promise<MerchantRule> {
  return inTx(() => {
    const now = new Date().toISOString();
    const existing = listDocs<MerchantRule>(merchantRule, user(userId)).find((r) => r.merchantKey === data.merchantKey);
    const rule: MerchantRule = existing
      ? { ...existing, ...data, updatedAt: now }
      : { id: uuidv4(), userId, ...data, createdAt: now, updatedAt: now };
    putDoc(merchantRule, { ...user(userId), id: rule.id }, rule);
    return rule;
  });
}

export async function deleteMerchantRule(userId: string, ruleId: string): Promise<boolean> {
  return deleteRows(merchantRule, { ...user(userId), id: assertSafeId(ruleId) }) > 0;
}

const categoryKey = (userId: string, linkedAccountId: string, txId: string) => ({
  ...user(userId),
  linkedAccountId: assertSafeId(linkedAccountId, 'linkedAccountId'),
  id: assertSafeId(txId),
});

export async function getTransactionCategories(userId: string): Promise<TransactionCategory[]> {
  return listDocs<TransactionCategory>(transactionCategory, user(userId));
}

/** `null` removes the choice, so the shop's rule or the guess applies again. */
export async function setTransactionCategory(
  userId: string,
  linkedAccountId: string,
  txId: string,
  category: string | null
): Promise<TransactionCategory | null> {
  const key = categoryKey(userId, linkedAccountId, txId);
  if (category === null) {
    deleteRows(transactionCategory, key);
    return null;
  }
  const row: TransactionCategory = { txId, linkedAccountId, category, updatedAt: new Date().toISOString() };
  putDoc(transactionCategory, key, row);
  return row;
}

export async function getTransactionCategory(
  userId: string,
  linkedAccountId: string,
  txId: string
): Promise<TransactionCategory | null> {
  return getDoc<TransactionCategory>(transactionCategory, categoryKey(userId, linkedAccountId, txId));
}

export async function deleteTransactionCategoriesForAccount(userId: string, linkedAccountId: string): Promise<void> {
  deleteRows(transactionCategory, { ...user(userId), linkedAccountId: assertSafeId(linkedAccountId, 'linkedAccountId') });
}
