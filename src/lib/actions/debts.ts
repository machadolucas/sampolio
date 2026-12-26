'use server';

import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { auth } from '@/lib/auth';
import {
  createDebt as dbCreateDebt,
  DebtScheduleError,
  updateDebt as dbUpdateDebt,
  deleteDebt as dbDeleteDebt,
  setReferenceRate as dbSetReferenceRate,
  deleteReferenceRate as dbDeleteReferenceRate,
  createExtraPayment as dbCreateExtraPayment,
  deleteExtraPayment as dbDeleteExtraPayment,
} from '@/lib/db/debts';
import {
  cachedGetDebtsWithDetails,
  cachedGetDebtById,
  cachedGetBalanceSnapshots,
} from '@/lib/db/cached';
import { getDebtOriginalPrincipal } from '@/lib/debt-utils';
import { latestSnapshotsByEntity, snapshotEntityKey } from '@/lib/latest-snapshots';
import { updateTag } from '@/lib/cache-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import { EditHistoryConflictError } from '@/lib/db/edit-history';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, Debt, DebtDetail, DebtReferenceRate, DebtExtraPayment, Deleted } from '@/types';

const createDebtSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  description: z.string().optional(),
  currency: z.enum(CURRENCY_VALUES),
  debtType: z.enum(['amortized', 'fixed-installment']),
  initialPrincipal: z.number().positive('Initial principal must be positive'),
  startDate: yearMonthSchema,
  // Amortized loan fields
  interestModelType: z.enum(['none', 'fixed', 'variable']).optional(),
  fixedInterestRate: z.number().min(0).max(100).optional(),
  referenceRateMargin: z.number().min(0).max(100).optional(),
  rateResetFrequency: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
  monthlyPayment: z.number().positive().optional(),
  // Fixed-installment fields
  installmentAmount: z.number().positive().optional(),
  totalInstallments: z.number().positive().int().optional(),
  // Link to cash account
  linkedAccountId: z.string().optional(),
});

const updateDebtSchema = createDebtSchema.partial().extend({
  description: z.string().nullish(),
  isArchived: z.boolean().optional(),
  remainingInstallments: z.number().int().min(0).optional(),
});

// ============================================================
// DEBTS ACTIONS
// ============================================================

export async function getDebtDetails(...args: unknown[]): Promise<ApiResponse<DebtDetail[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!z.tuple([]).safeParse(args).success) return { success: false, error: 'Invalid request' };

    const [debts, snapshots] = await Promise.all([
      cachedGetDebtsWithDetails(session.user.id),
      cachedGetBalanceSnapshots(session.user.id),
    ]);
    // Keep historical openings on the server. Progress needs the latest anchor
    // and the best known principal, which may come from an older check-in.
    const history = snapshots.filter(s => s.entityType === 'debt');
    const latest = latestSnapshotsByEntity(history);
    const byDebt = Map.groupBy(history, s => s.entityId);
    return { success: true, data: debts.map(debt => ({
      ...debt,
      latestSnapshot: latest[snapshotEntityKey('debt', debt.id)] ?? null,
      principalBase: getDebtOriginalPrincipal(debt, byDebt.get(debt.id)),
    })) };
  } catch (error) {
    console.error('Get debt details error:', error);
    return { success: false, error: 'Failed to load debts and payments.' };
  }
}

export async function getDebtById(debtId: string): Promise<ApiResponse<Debt>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const debt = await cachedGetDebtById(session.user.id, debtId);
    if (!debt) {
      return { success: false, error: 'Debt not found' };
    }

    return { success: true, data: debt };
  } catch (error) {
    console.error('Get debt error:', error);
    return { success: false, error: 'Failed to fetch debt' };
  }
}

export async function createDebt(
  data: z.infer<typeof createDebtSchema>
): Promise<ApiResponse<Debt>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const validated = createDebtSchema.parse(data);
    const debt = await dbCreateDebt(session.user.id, validated);

    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: debt };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof DebtScheduleError) return { success: false, error: error.message };
    console.error('Create debt error:', error);
    return { success: false, error: 'Failed to create debt' };
  }
}

export async function updateDebt(
  debtId: string,
  data: z.infer<typeof updateDebtSchema>
): Promise<ApiResponse<Debt>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    idSchema.parse(debtId);
    const validated = clearNullsInPatch(updateDebtSchema.parse(data), ['description']);
    const debt = await dbUpdateDebt(session.user.id, debtId, validated);

    if (!debt) {
      return { success: false, error: 'Debt not found' };
    }

    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: debt };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof EditHistoryConflictError || error instanceof DebtScheduleError) return { success: false, error: error.message };
    console.error('Update debt error:', error);
    return { success: false, error: 'Failed to update debt' };
  }
}

export async function deleteDebt(debtId: string): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    if (!idSchema.safeParse(debtId).success) return { success: false, error: 'Invalid debt.' };
    const undoId = await dbDeleteDebt(session.user.id, debtId);
    if (!undoId) return { success: false, error: 'Debt not found.' };
    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete debt error:', error);
    return { success: false, error: 'Failed to delete debt' };
  }
}

// ============================================================
// REFERENCE RATES ACTIONS
// ============================================================

const reviewedRateSchema = z.object({ id: idSchema, rate: z.number() }).nullable();

export async function setReferenceRate(
  debtId: string,
  yearMonth: string,
  rate: number,
  reviewed: z.infer<typeof reviewedRateSchema> = null,
): Promise<ApiResponse<DebtReferenceRate>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const referenceRate = await dbSetReferenceRate(
      session.user.id, idSchema.parse(debtId), yearMonthSchema.parse(yearMonth), z.number().parse(rate), reviewedRateSchema.parse(reviewed),
    );
    updateTag(`user:${session.user.id}:debt:${debtId}:rates`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: referenceRate };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: 'Check the loan, month and reference rate.' };
    if (error instanceof EditHistoryConflictError) return { success: false, error: error.message };
    console.error('Set reference rate error:', error);
    return { success: false, error: 'Failed to set reference rate' };
  }
}

export async function deleteReferenceRate(
  debtId: string,
  rateId: string
): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    if (!idSchema.safeParse(debtId).success || !idSchema.safeParse(rateId).success) return { success: false, error: 'Invalid reference rate.' };
    const undoId = await dbDeleteReferenceRate(session.user.id, debtId, rateId);
    if (!undoId) return { success: false, error: 'Reference rate not found.' };
    updateTag(`user:${session.user.id}:debt:${debtId}:rates`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete reference rate error:', error);
    return { success: false, error: 'Failed to delete reference rate' };
  }
}

// ============================================================
// EXTRA PAYMENTS ACTIONS
// ============================================================

const extraPaymentSchema = z.object({
  date: yearMonthSchema,
  amount: z.number().positive(),
  currency: z.enum(CURRENCY_VALUES),
  description: z.string().optional(),
  note: z.string().optional(),
});

export async function createExtraPayment(
  debtId: string,
  data: z.infer<typeof extraPaymentSchema>,
): Promise<ApiResponse<DebtExtraPayment>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const { date, amount, description, note, currency } = extraPaymentSchema.parse(data);
    const payment = await dbCreateExtraPayment(session.user.id, idSchema.parse(debtId), date, amount, description || note, currency);
    updateTag(`user:${session.user.id}:debt:${debtId}:payments`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: payment };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: 'Check the payment month, currency and amount.' };
    if (error instanceof EditHistoryConflictError) return { success: false, error: error.message };
    console.error('Create extra payment error:', error);
    return { success: false, error: 'Failed to create extra payment' };
  }
}

export async function deleteExtraPayment(
  debtId: string,
  paymentId: string
): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    if (!idSchema.safeParse(debtId).success || !idSchema.safeParse(paymentId).success) return { success: false, error: 'Invalid payment.' };
    const undoId = await dbDeleteExtraPayment(session.user.id, debtId, paymentId);
    if (!undoId) return { success: false, error: 'Payment not found.' };
    updateTag(`user:${session.user.id}:debt:${debtId}:payments`);
    // Parent tag too: aggregate reads (cachedGetWealthData → backups) embed these rows.
    updateTag(`user:${session.user.id}:debts`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete extra payment error:', error);
    return { success: false, error: 'Failed to delete extra payment' };
  }
}
