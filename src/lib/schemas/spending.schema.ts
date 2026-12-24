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

export const spendingRangeSchema = z.number().int().min(1).max(24);
