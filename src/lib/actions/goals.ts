'use server';

import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { auth } from '@/lib/auth';
import {
  createGoal as dbCreateGoal,
  updateGoal as dbUpdateGoal,
  deleteGoal as dbDeleteGoal,
  addToGoal as dbAddToGoal,
  recordGoalMilestone as dbRecordGoalMilestone,
} from '@/lib/db/goals';
import {
  cachedGetGoals,
  cachedGetGoalById,
} from '@/lib/db/cached';
import { updateTag } from '@/lib/cache-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import { idSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, Goal, GoalMilestone, Deleted } from '@/types';

// Server-side defense mirroring the client's `goalSchema` (`src/lib/schemas/goal.schema.ts`):
// injectIntoCashflow requires a spend goal, an account-balance target, and a target date.
function refineInjectIntoCashflow(
  data: { goalType?: 'reserve' | 'spend'; targetDate?: string; trackingMethod?: 'account-balance' | 'net-worth' | 'manual'; injectIntoCashflow?: boolean },
  ctx: z.RefinementCtx
) {
  if (data.injectIntoCashflow) {
    if ((data.goalType ?? 'reserve') !== 'spend' || !data.targetDate || data.trackingMethod !== 'account-balance') {
      ctx.addIssue({
        code: 'custom',
        path: ['injectIntoCashflow'],
        message: 'Injecting into cashflow requires a spend goal tracked against an account balance with a target date',
      });
    }
  }
}

const createGoalObjectSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  emoji: z.string().max(16).optional(),
  targetAmount: z.number().positive('Target amount must be positive'),
  currency: z.enum(CURRENCY_VALUES),
  targetDate: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  trackingMethod: z.enum(['account-balance', 'net-worth', 'manual']),
  linkedAccountId: z.string().optional(),
  description: z.string().optional(),
  currentManualAmount: z.number().min(0).optional(),
  goalType: z.enum(['reserve', 'spend']).optional(),
  priority: z.number().int().min(1).max(999).nullable().optional(),
  injectIntoCashflow: z.boolean().optional(),
});

const createGoalSchema = createGoalObjectSchema.superRefine(refineInjectIntoCashflow);

// `null` clears an optional field (React drops `undefined` on the way here).
const updateGoalSchema = createGoalObjectSchema.partial().extend({
  isArchived: z.boolean().optional(),
  emoji: z.string().max(16).nullable().optional(),
  description: z.string().nullable().optional(),
  targetDate: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional(),
}).superRefine((data, ctx) => refineInjectIntoCashflow({ ...data, targetDate: data.targetDate ?? undefined }, ctx));

// ============================================================
// GOALS ACTIONS
// ============================================================

export async function getGoals(): Promise<ApiResponse<Goal[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const goals = await cachedGetGoals(session.user.id);
    return { success: true, data: goals };
  } catch (error) {
    console.error('Get goals error:', error);
    return { success: false, error: 'Failed to fetch goals' };
  }
}

export async function getGoalById(goalId: string): Promise<ApiResponse<Goal>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const goal = await cachedGetGoalById(session.user.id, goalId);
    if (!goal) {
      return { success: false, error: 'Goal not found' };
    }

    return { success: true, data: goal };
  } catch (error) {
    console.error('Get goal error:', error);
    return { success: false, error: 'Failed to fetch goal' };
  }
}

export async function createGoal(
  data: z.infer<typeof createGoalSchema>
): Promise<ApiResponse<Goal>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const validated = createGoalSchema.parse(data);
    const goal = await dbCreateGoal(session.user.id, validated);

    updateTag(`user:${session.user.id}:goals`);
    return { success: true, data: goal };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    console.error('Create goal error:', error);
    return { success: false, error: 'Failed to create goal' };
  }
}

export async function updateGoal(
  goalId: string,
  data: z.infer<typeof updateGoalSchema>
): Promise<ApiResponse<Goal>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const validated = clearNullsInPatch(updateGoalSchema.parse(data), ['emoji', 'description', 'targetDate']);
    const goal = await dbUpdateGoal(session.user.id, goalId, validated);

    if (!goal) {
      return { success: false, error: 'Goal not found' };
    }

    updateTag(`user:${session.user.id}:goals`);
    return { success: true, data: goal };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    console.error('Update goal error:', error);
    return { success: false, error: 'Failed to update goal' };
  }
}

export async function deleteGoal(goalId: string): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const undoId = await dbDeleteGoal(session.user.id, goalId);
    updateTag(`user:${session.user.id}:goals`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete goal error:', error);
    return { success: false, error: 'Failed to delete goal' };
  }
}

const addToGoalSchema = z.object({
  goalId: idSchema,
  amount: z.number().refine((n) => Number.isFinite(n) && n !== 0, 'Enter an amount').refine((n) => Math.abs(n) <= 1_000_000_000, 'Amount is too large'),
});

/** "+ Add money" on a manual goal; a negative amount takes money out. */
export async function addToGoal(goalId: string, amount: number): Promise<ApiResponse<Goal>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const data = addToGoalSchema.parse({ goalId, amount });
    const goal = await dbAddToGoal(session.user.id, data.goalId, data.amount);
    if (!goal) return { success: false, error: 'Only goals you update yourself can take money' };
    updateTag(`user:${session.user.id}:goals`);
    return { success: true, data: goal };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Add to goal error:', error);
    return { success: false, error: 'Failed to add money' };
  }
}

const milestoneSchema = z.union([z.literal(0), z.literal(25), z.literal(50), z.literal(75), z.literal(100)]);

/** Store that a quarter was reached. `recorded` is true for the one caller that may celebrate. */
export async function recordGoalMilestone(
  goalId: string,
  milestone: GoalMilestone
): Promise<ApiResponse<{ recorded: boolean }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const recorded = await dbRecordGoalMilestone(session.user.id, idSchema.parse(goalId), milestoneSchema.parse(milestone));
    if (recorded) updateTag(`user:${session.user.id}:goals`);
    return { success: true, data: { recorded } };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: 'Invalid milestone' };
    console.error('Record goal milestone error:', error);
    return { success: false, error: 'Failed to record the milestone' };
  }
}
