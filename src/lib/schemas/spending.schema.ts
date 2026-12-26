import { z } from 'zod';
import { idSchema } from './id.schema';

const categoryName = z.string().trim().min(1, 'Pick a category').max(100);

export const categorizeTransactionSchema = z.object({
  linkedAccountId: idSchema,
  txId: idSchema,
  /** null = back to automatic. */
  category: categoryName.nullable(),
  /** Also apply to every purchase from this shop, past and future. */
  applyToShop: z.boolean().default(false),
});

// Compare the saved values verbatim, including older rules with an empty key.
export const reviewedMerchantRuleSchema = z.object({
  merchantKey: z.string().max(200),
  category: z.string().max(100),
  updatedAt: z.string(),
});

export const spendingRangeSchema = z.number().int().min(1).max(24);
