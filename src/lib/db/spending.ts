/**
 * Spending categories the user chose: rules per shop and single-transaction
 * choices. The transactions themselves are never changed, so a bank sync can't
 * undo a choice. The logic that applies these is pure (`src/lib/spending.ts`).
 */

import { v4 as uuidv4 } from 'uuid';
import type { BankConnection, BankTransaction, MerchantRule, TransactionCategory } from '@/types';
import { groupKeyFor } from '@/lib/retrospective';
import { shopRuleKey } from '@/lib/spending';
import { assertSafeId } from './encryption';
import { getSqlite } from './sqlite/client';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { bankConnection, merchantRule, transactionCategory } from './sqlite/schema';
import { moveToTrash } from './trash';

const user = (userId: string) => ({ userId: assertSafeId(userId, 'userId') });

export async function getMerchantRules(userId: string): Promise<MerchantRule[]> {
  return listDocs<MerchantRule>(merchantRule, user(userId))
    // Earlier imports could omit display names.
    .map((rule) => ({
      ...rule,
      merchantName: typeof rule.merchantName === 'string' && rule.merchantName.trim() ? rule.merchantName : rule.merchantKey,
    }))
    .sort((a, b) => a.merchantName.localeCompare(b.merchantName));
}

type MerchantRuleFields = Pick<MerchantRule, 'merchantKey' | 'merchantName' | 'category'>;

function upsertMerchantRule(userId: string, data: MerchantRuleFields): MerchantRule | null {
  const scope = user(userId);
  const matches = listDocs<MerchantRule>(merchantRule, scope).filter((r) => r.merchantKey === data.merchantKey);
  if (matches.length > 1) return null;
  const [existing] = matches;
  const now = new Date().toISOString();
  const rule: MerchantRule = existing
    ? { ...existing, ...data, updatedAt: now }
    : { id: uuidv4(), userId, ...data, createdAt: now, updatedAt: now };
  putDoc(merchantRule, { ...scope, id: assertSafeId(rule.id, 'ruleId') }, rule);
  return rule;
}

/** One rule per shop: a second one for the same merchant replaces its category. */
export async function setMerchantRule(userId: string, data: MerchantRuleFields): Promise<MerchantRule> {
  return inTx(() => {
    const rule = upsertMerchantRule(userId, data);
    if (!rule) throw new Error('More than one rule for this shop');
    return rule;
  });
}

export async function deleteMerchantRule(userId: string, ruleId: string): Promise<boolean> {
  return deleteRows(merchantRule, { ...user(userId), id: assertSafeId(ruleId) }) > 0;
}

export function deleteReviewedMerchantRule(
  userId: string,
  ruleId: string,
  expected: Pick<MerchantRule, 'merchantKey' | 'category' | 'updatedAt'>
): { undoId: string } | 'missing' | 'changed' {
  const key = { ...user(userId), id: assertSafeId(ruleId, 'ruleId') };
  return inTx(() => {
    const rule = getDoc<MerchantRule>(merchantRule, key);
    if (!rule) return 'missing';
    if (rule.merchantKey !== expected.merchantKey || rule.category !== expected.category || (rule.updatedAt ?? '') !== expected.updatedAt) {
      return 'changed';
    }
    const undoId = moveToTrash(userId, `Shop rule for ${rule.merchantName || rule.merchantKey}`, [{ table: merchantRule, where: key }]);
    return undoId ? { undoId } : 'missing';
  });
}

const categoryKey = (userId: string, linkedAccountId: string, txId: string) => ({
  ...user(userId),
  linkedAccountId: assertSafeId(linkedAccountId, 'linkedAccountId'),
  id: assertSafeId(txId),
});

export async function getTransactionCategories(userId: string): Promise<TransactionCategory[]> {
  return listDocs<TransactionCategory>(transactionCategory, user(userId));
}

function writeTransactionCategory(key: ReturnType<typeof categoryKey>, category: string | null): TransactionCategory | null {
  if (category === null) {
    deleteRows(transactionCategory, key);
    return null;
  }
  const row: TransactionCategory = { txId: key.id, linkedAccountId: key.linkedAccountId, category, updatedAt: new Date().toISOString() };
  putDoc(transactionCategory, key, row);
  return row;
}

/** `null` removes the choice, so the shop's rule or the guess applies again. */
export async function setTransactionCategory(
  userId: string,
  linkedAccountId: string,
  txId: string,
  category: string | null
): Promise<TransactionCategory | null> {
  return writeTransactionCategory(categoryKey(userId, linkedAccountId, txId), category);
}

type CategorySaveResult =
  | { status: 'saved'; merchantName: string }
  | { status: 'account-missing' | 'transaction-missing' | 'shop-unavailable' | 'duplicate-rules' };

/** Resolve the live ledger row and commit the category change together. */
export function saveBankTransactionCategory(
  userId: string,
  { linkedAccountId, txId, category, applyToShop }: {
    linkedAccountId: string;
    txId: string;
    category: string | null;
    applyToShop: boolean;
  }
): CategorySaveResult {
  const key = categoryKey(userId, linkedAccountId, txId);
  return inTx(() => {
    const connections = listDocs<BankConnection>(bankConnection, { userId: key.userId });
    const hasLink = connections.some((connection) =>
      connection.linkedAccounts.some((link) => link.id === key.linkedAccountId && !link.isExcluded)
    );
    if (!hasLink) return { status: 'account-missing' };
    const row = getSqlite().prepare(
      `SELECT "data" FROM "bank_transaction"
       WHERE "userId" = ? AND "linkedAccountId" = ? AND json_extract("data", '$.id') = ? LIMIT 1`
    ).get(key.userId, key.linkedAccountId, key.id) as { data: string } | undefined;
    if (!row) return { status: 'transaction-missing' };
    const transaction = JSON.parse(row.data) as BankTransaction;
    const merchantName = groupKeyFor(transaction);

    if (applyToShop && category !== null) {
      const merchantKey = shopRuleKey(transaction);
      if (!merchantKey) return { status: 'shop-unavailable' };
      if (!upsertMerchantRule(key.userId, { merchantKey, merchantName, category })) return { status: 'duplicate-rules' };
      // The selected purchase uses the new rule even if it had a prior choice.
      writeTransactionCategory(key, null);
    } else {
      writeTransactionCategory(key, category);
    }
    return { status: 'saved', merchantName };
  });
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
