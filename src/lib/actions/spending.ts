'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import {
  cachedGetBankConnections, cachedGetBankTransactions, cachedGetMerchantRules, cachedGetUserPreferences,
} from '@/lib/db/cached';
import { deleteMerchantRule as dbDeleteMerchantRule, setMerchantRule, setTransactionCategory } from '@/lib/db/spending';
import { updateTag } from '@/lib/cache-tags';
import { resolveItemCategories } from '@/lib/category-utils';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { groupKeyFor } from '@/lib/retrospective';
import { idSchema } from '@/lib/schemas/id.schema';
import { categorizeTransactionSchema, spendingRangeSchema } from '@/lib/schemas/spending.schema';
import { merchantKey, type SpendingEntry } from '@/lib/spending';
import { gatherSpending } from '@/lib/spending-inputs';
import type { ApiResponse, MerchantRule } from '@/types';

export interface SpendingData {
  entries: SpendingEntry[];
  rules: MerchantRule[];
  /** Categories to pick from, the user's own included. */
  categories: string[];
  /** False when no bank account is linked, so there is nothing to show yet. */
  hasBank: boolean;
}

/** Categorized purchases of the last `monthsBack` months, this month included. */
export async function getSpendingData(monthsBack = 13): Promise<ApiResponse<SpendingData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const range = spendingRangeSchema.safeParse(monthsBack);
    if (!range.success) return { success: false, error: 'Invalid range' };
    const userId = session.user.id;
    const [{ entries, hasBank }, rules, prefs] = await Promise.all([
      gatherSpending(userId, addMonths(getCurrentYearMonth(), 1 - range.data)),
      cachedGetMerchantRules(userId),
      cachedGetUserPreferences(userId),
    ]);
    return { success: true, data: { entries, rules, categories: resolveItemCategories(prefs), hasBank } };
  } catch (error) {
    console.error('Get spending error:', error);
    return { success: false, error: 'Failed to load spending' };
  }
}

/** Choose a category for one purchase, or for every purchase from its shop. */
export async function categorizeTransaction(
  data: z.input<typeof categorizeTransactionSchema>
): Promise<ApiResponse<{ merchantName: string }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    const { linkedAccountId, txId, category, applyToShop } = categorizeTransactionSchema.parse(data);

    // The shop's name comes from the user's own ledger, never from the caller.
    const connections = await cachedGetBankConnections(userId);
    if (!connections.some((c) => c.linkedAccounts.some((l) => l.id === linkedAccountId))) {
      return { success: false, error: 'Account not found' };
    }
    const tx = (await cachedGetBankTransactions(userId, linkedAccountId)).find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Transaction not found' };
    const merchantName = groupKeyFor(tx);

    if (applyToShop && category) {
      await setMerchantRule(userId, { merchantKey: merchantKey(merchantName), merchantName, category });
      // The rule covers this purchase too; an older single choice would hide it.
      await setTransactionCategory(userId, linkedAccountId, txId, null);
    } else {
      await setTransactionCategory(userId, linkedAccountId, txId, category);
    }
    updateTag(`user:${userId}:spending`);
    return { success: true, data: { merchantName } };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Categorize transaction error:', error);
    return { success: false, error: 'Failed to save the category' };
  }
}

export async function removeMerchantRule(ruleId: string): Promise<ApiResponse<void>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const id = idSchema.parse(ruleId);
    if (!(await dbDeleteMerchantRule(session.user.id, id))) return { success: false, error: 'Rule not found' };
    updateTag(`user:${session.user.id}:spending`);
    return { success: true };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: 'Invalid rule' };
    console.error('Remove merchant rule error:', error);
    return { success: false, error: 'Failed to remove the rule' };
  }
}
