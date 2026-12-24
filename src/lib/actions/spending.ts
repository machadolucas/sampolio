'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { format } from 'date-fns';
import {
  cachedGetAccountProjectionData, cachedGetAccounts, cachedGetBankConnections, cachedGetBankTransactions,
  cachedGetMerchantRules, cachedGetUserPreferences,
} from '@/lib/db/cached';
import { deleteMerchantRule as dbDeleteMerchantRule, setMerchantRule, setTransactionCategory } from '@/lib/db/spending';
import { updateTag } from '@/lib/cache-tags';
import { nameWords, resolveItemCategories } from '@/lib/category-utils';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { groupKeyFor } from '@/lib/retrospective';
import { idSchema } from '@/lib/schemas/id.schema';
import { categorizeTransactionSchema, spendingRangeSchema } from '@/lib/schemas/spending.schema';
import { merchantKey, type SpendingEntry } from '@/lib/spending';
import { gatherSpending } from '@/lib/spending-inputs';
import { detectSubscriptions, type Subscription } from '@/lib/subscriptions';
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

export interface SubscriptionRow extends Subscription {
  /** The recurring item in the plan that covers this charge, if any. */
  planItem: { accountId: string; itemId: string } | null;
  /** The cash account it comes out of, directly or through the card's bill. */
  cashAccountId: string | null;
  /** Set when it is charged to a credit card. */
  cardLinkId: string | null;
}

/** Two years and a bit, so that yearly charges show up twice. */
const SUBSCRIPTION_MONTHS_BACK = 25;

/** Regular charges found in the last two years, on every account and card. */
export async function getSubscriptions(): Promise<ApiResponse<{ subscriptions: SubscriptionRow[]; hasBank: boolean }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    const currentMonth = getCurrentYearMonth();
    const [{ entries, hasBank }, accounts, connections] = await Promise.all([
      gatherSpending(userId, addMonths(currentMonth, -SUBSCRIPTION_MONTHS_BACK)),
      cachedGetAccounts(userId),
      cachedGetBankConnections(userId),
    ]);
    const links = new Map(connections.flatMap((c) => c.linkedAccounts).map((l) => [l.id, l]));
    const plan = (
      await Promise.all(
        accounts
          .filter((a) => !a.isArchived)
          .map(async (a) =>
            (await cachedGetAccountProjectionData(userId, a.id)).recurringItems
              .filter((i) => i.type === 'expense' && i.isActive && (!i.endDate || i.endDate >= currentMonth))
              .map((i) => ({ accountId: a.id, itemId: i.id, words: nameWords(i.name) }))
          )
      )
    ).flat();
    // Same thing when one name's words all appear in the other ("Netflix" / "NETFLIX.COM Amsterdam").
    const covers = (a: string[], b: string[]) => a.some((w) => w.length > 2) && a.every((w) => b.includes(w));
    const subscriptions = detectSubscriptions(entries, format(new Date(), 'yyyy-MM-dd')).map((s): SubscriptionRow => {
      const words = nameWords(s.merchant);
      const item = plan.find((i) => covers(i.words, words) || covers(s.merchantKey.split(' '), i.words));
      const link = links.get(s.linkedAccountId);
      return {
        ...s,
        planItem: item ? { accountId: item.accountId, itemId: item.itemId } : null,
        cashAccountId: link?.linkedFinancialAccountId ?? null,
        cardLinkId: link?.accountRole === 'credit-card' ? link.id : null,
      };
    });
    return { success: true, data: { subscriptions, hasBank } };
  } catch (error) {
    console.error('Get subscriptions error:', error);
    return { success: false, error: 'Failed to look for subscriptions' };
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
