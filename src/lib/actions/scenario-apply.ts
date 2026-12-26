'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { CURRENCY_VALUES } from '@/lib/constants';
import { commitScenarioChange, ScenarioChangeError } from '@/lib/db/scenario-apply';
import type { ScenarioChangeReview } from '@/lib/scenario-utils';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import { scenarioModSchema } from '@/lib/schemas/scenario.schema';
import type { ApiResponse } from '@/types';

const reviewSchema = z.object({
  accountId: idSchema,
  currency: z.enum(CURRENCY_VALUES),
  month: yearMonthSchema,
  mod: scenarioModSchema,
  target: z.object({
    kind: z.enum(['recurring', 'planned']),
    updatedAt: z.iso.datetime({ offset: true }),
    name: z.string(),
    amount: z.number(),
    startMonth: yearMonthSchema,
    once: z.boolean(),
    salaryId: idSchema.optional(),
  }).optional(),
}).refine(({ mod, target }) => mod.type === 'add-income' || mod.type === 'add-expense'
  ? Boolean(mod.changeId) && !target
  : Boolean(target));

export async function applyScenarioChange(review: ScenarioChangeReview): Promise<ApiResponse<{ undoId: string | null }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };

    const parsed = reviewSchema.safeParse(review);
    if (!parsed.success) return { success: false, error: 'Run What If again to review this change.' };

    const { kind, undoId } = commitScenarioChange(session.user.id, parsed.data);
    updateTag(`user:${session.user.id}:account:${parsed.data.accountId}:${kind}`);
    return { success: true, data: { undoId } };
  } catch (error) {
    if (error instanceof ScenarioChangeError) return { success: false, error: error.message };
    console.error('Apply scenario change error:', error);
    return { success: false, error: 'Could not confirm the change. Check your plan or try again.' };
  }
}
