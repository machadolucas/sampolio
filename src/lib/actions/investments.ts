'use server';

import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { auth } from '@/lib/auth';
import {
  createInvestmentAccount as dbCreateInvestmentAccount,
  updateInvestmentAccount as dbUpdateInvestmentAccount,
  deleteInvestmentAccount as dbDeleteInvestmentAccount,
  createContribution as dbCreateContribution,
  updateContribution as dbUpdateContribution,
  deleteContribution as dbDeleteContribution,
  InvestmentContributionError,
} from '@/lib/db/investments';
import {
  cachedGetInvestmentsWithContributions,
  cachedGetInvestmentAccountById,
  cachedGetLatestSnapshotsByEntity,
} from '@/lib/db/cached';
import { EditHistoryConflictError } from '@/lib/db/edit-history';
import { snapshotEntityKey } from '@/lib/latest-snapshots';
import { updateTag } from '@/lib/cache-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, InvestmentAccount, InvestmentDetail, InvestmentContribution, Deleted } from '@/types';

const createInvestmentSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  description: z.string().optional(),
  currency: z.enum(CURRENCY_VALUES),
  startingValuation: z.number().min(0, 'Starting valuation must be non-negative'),
  valuationDate: yearMonthSchema,
  annualGrowthRate: z.number().min(-100).max(1000, 'Growth rate must be reasonable'),
});

const updateInvestmentSchema = createInvestmentSchema.partial().extend({
  description: z.string().optional().nullable(),
  isArchived: z.boolean().optional(),
});

const contributionFrequency = z.enum(['monthly', 'quarterly', 'yearly', 'custom']);
const contributionInterval = z.number().int().min(1).max(1200);
const createContributionSchema = z.object({
  type: z.enum(['contribution', 'withdrawal']),
  kind: z.enum(['one-off', 'recurring']),
  amount: z.number().positive('Amount must be positive'),
  description: z.string().optional(),
  scheduledDate: yearMonthSchema.optional(),
  frequency: contributionFrequency.optional(),
  customIntervalMonths: contributionInterval.optional(),
  startDate: yearMonthSchema.optional(),
  endDate: yearMonthSchema.optional(),
  isActive: z.boolean().optional(),
});

const updateContributionSchema = createContributionSchema.partial().extend({
  description: z.string().optional().nullable(),
  scheduledDate: yearMonthSchema.optional().nullable(),
  frequency: contributionFrequency.optional().nullable(),
  customIntervalMonths: contributionInterval.optional().nullable(),
  startDate: yearMonthSchema.optional().nullable(),
  endDate: yearMonthSchema.optional().nullable(),
});

const contributionClearableFields = [
  'description', 'scheduledDate', 'frequency', 'customIntervalMonths', 'startDate', 'endDate',
] as const;

// ============================================================
// INVESTMENT ACCOUNTS ACTIONS
// ============================================================

export async function getInvestmentDetails(...args: unknown[]): Promise<ApiResponse<InvestmentDetail[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!z.tuple([]).safeParse(args).success) return { success: false, error: 'Invalid request' };
    const [investments, snapshots] = await Promise.all([
      cachedGetInvestmentsWithContributions(session.user.id),
      cachedGetLatestSnapshotsByEntity(session.user.id),
    ]);
    return { success: true, data: investments.map(investment => {
      const latest = snapshots[snapshotEntityKey('investment', investment.id)];
      const latestOpening = latest ? { yearMonth: latest.yearMonth, actualBalance: latest.actualBalance } : null;
      return { ...investment, latestOpening };
    }) };
  } catch (error) {
    console.error('Get investment details error:', error);
    return { success: false, error: 'Failed to load investments and contributions.' };
  }
}

export async function getInvestmentAccountById(
  investmentId: string
): Promise<ApiResponse<InvestmentAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const investment = await cachedGetInvestmentAccountById(session.user.id, investmentId);
    if (!investment) {
      return { success: false, error: 'Investment account not found' };
    }

    return { success: true, data: investment };
  } catch (error) {
    console.error('Get investment account error:', error);
    return { success: false, error: 'Failed to fetch investment account' };
  }
}

export async function createInvestmentAccount(
  data: z.infer<typeof createInvestmentSchema>
): Promise<ApiResponse<InvestmentAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const validated = createInvestmentSchema.parse(data);
    const investment = await dbCreateInvestmentAccount(session.user.id, validated);

    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: investment };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    console.error('Create investment account error:', error);
    return { success: false, error: 'Failed to create investment account' };
  }
}

export async function updateInvestmentAccount(
  investmentId: string,
  data: z.infer<typeof updateInvestmentSchema>
): Promise<ApiResponse<InvestmentAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    idSchema.parse(investmentId);
    const validated = clearNullsInPatch(updateInvestmentSchema.parse(data), ['description']);
    const investment = await dbUpdateInvestmentAccount(session.user.id, investmentId, validated);

    if (!investment) {
      return { success: false, error: 'Investment account not found' };
    }

    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: investment };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof EditHistoryConflictError) return { success: false, error: error.message };
    console.error('Update investment account error:', error);
    return { success: false, error: 'Failed to update investment account' };
  }
}

export async function deleteInvestmentAccount(investmentId: string): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const undoId = await dbDeleteInvestmentAccount(session.user.id, investmentId);
    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete investment account error:', error);
    return { success: false, error: 'Failed to delete investment account' };
  }
}

// ============================================================
// CONTRIBUTIONS ACTIONS
// ============================================================

export async function createContribution(
  investmentId: string,
  data: z.infer<typeof createContributionSchema>
): Promise<ApiResponse<InvestmentContribution>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    idSchema.parse(investmentId);
    const validated = createContributionSchema.parse(data);
    const contribution = await dbCreateContribution(session.user.id, investmentId, validated);

    updateTag(`user:${session.user.id}:investment:${investmentId}:contributions`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: contribution };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof InvestmentContributionError) return { success: false, error: error.message };
    console.error('Create contribution error:', error);
    return { success: false, error: 'Failed to create contribution' };
  }
}

export async function updateContribution(
  investmentId: string,
  contributionId: string,
  data: z.infer<typeof updateContributionSchema>
): Promise<ApiResponse<InvestmentContribution>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    idSchema.parse(investmentId);
    idSchema.parse(contributionId);
    const validated = clearNullsInPatch(updateContributionSchema.parse(data), contributionClearableFields);
    const contribution = await dbUpdateContribution(
      session.user.id,
      investmentId,
      contributionId,
      validated
    );

    if (!contribution) {
      return { success: false, error: 'Contribution not found' };
    }

    updateTag(`user:${session.user.id}:investment:${investmentId}:contributions`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: contribution };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof InvestmentContributionError) return { success: false, error: error.message };
    console.error('Update contribution error:', error);
    return { success: false, error: 'Failed to update contribution' };
  }
}

export async function deleteContribution(
  investmentId: string,
  contributionId: string
): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const undoId = await dbDeleteContribution(session.user.id, investmentId, contributionId);
    updateTag(`user:${session.user.id}:investment:${investmentId}:contributions`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:investments`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete contribution error:', error);
    return { success: false, error: 'Failed to delete contribution' };
  }
}
