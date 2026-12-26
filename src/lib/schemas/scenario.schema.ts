import { z } from 'zod';
import { idSchema, yearMonthSchema } from './id.schema';

/** A saved change and the projection use the same validated terms. */
export const scenarioModSchema = z.object({
  changeId: z.uuidv4().optional(),
  type: z.enum(['add-income', 'add-expense', 'remove-item', 'modify-amount']),
  name: z.string().trim().optional(),
  amount: z.number().positive().optional(),
  frequency: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
  itemId: idSchema.optional(),
  newAmount: z.number().positive().optional(),
  isOneOff: z.boolean().optional(),
  scheduledDate: yearMonthSchema.optional(),
}).superRefine((mod, ctx) => {
  const add = mod.type === 'add-income' || mod.type === 'add-expense';
  const valid = add
    ? !!mod.amount && !mod.itemId && mod.newAmount === undefined &&
      (mod.isOneOff ? !!mod.scheduledDate && !mod.frequency : !mod.scheduledDate)
    : !!mod.itemId && (mod.type === 'modify-amount') === (mod.newAmount !== undefined) &&
      mod.amount === undefined && !mod.isOneOff && !mod.frequency && !mod.scheduledDate;
  if (!valid) ctx.addIssue({ code: 'custom', message: 'Check the item, amount and timing of this change.' });
});

export const runScenarioSchema = z.object({
  accountId: idSchema,
  modifications: z.array(scenarioModSchema).min(1),
}).superRefine(({ modifications }, ctx) => {
  const itemIds = new Set<string>();
  const changes = new Set<string>();
  for (const { itemId, changeId } of modifications) {
    if ((itemId && itemIds.has(itemId)) || (changeId && changes.has(changeId))) {
      ctx.addIssue({ code: 'custom', message: 'Keep one change per item. Remove the earlier change and try again.' });
      return;
    }
    if (itemId) itemIds.add(itemId);
    if (changeId) changes.add(changeId);
  }
});
