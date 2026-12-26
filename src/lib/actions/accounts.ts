'use server';

import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { auth } from '@/lib/auth';
import {
  AccountHorizonError,
  MAX_ACCOUNT_HORIZON_MONTHS,
  createAccount as dbCreateAccount,
  updateAccount as dbUpdateAccount,
  deleteAccount as dbDeleteAccount,
} from '@/lib/db/accounts';
import { cachedGetAccounts, cachedGetAccountById, cachedGetLatestSnapshotsByEntity } from '@/lib/db/cached';
import { describeCashBalance } from '@/lib/wealth-assembly';
import { updateTag } from '@/lib/cache-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import { snapshotEntityKey } from '@/lib/latest-snapshots';
import { EditHistoryConflictError } from '@/lib/db/edit-history';
import type { ApiResponse, CashAccountDetail, FinancialAccount, Deleted } from '@/types';

const accountHorizonSchema = z.union([
  z.literal(-1),
  z.number().int().min(1).max(MAX_ACCOUNT_HORIZON_MONTHS),
]);

const createAccountSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  currency: z.enum(CURRENCY_VALUES),
  startingBalance: z.number(),
  startingDate: yearMonthSchema,
  planningHorizonMonths: accountHorizonSchema,
  customEndDate: yearMonthSchema.optional(),
});

const updateAccountSchema = z.object({
  name: z.string().min(1).optional(),
  currency: z.enum(CURRENCY_VALUES).optional(),
  startingBalance: z.number().optional(),
  startingDate: yearMonthSchema.optional(),
  planningHorizonMonths: accountHorizonSchema.optional(),
  customEndDate: yearMonthSchema.nullish(),
  isArchived: z.boolean().optional(),
});

export async function getAccounts(): Promise<ApiResponse<FinancialAccount[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const accounts = await cachedGetAccounts(session.user.id);
    return { success: true, data: accounts };
  } catch (error) {
    console.error('Get accounts error:', error);
    return { success: false, error: 'Failed to fetch accounts' };
  }
}

/** The list and the balance behind each row are returned together. */
export async function getCashAccountDetails(...args: unknown[]): Promise<ApiResponse<CashAccountDetail[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }
    if (!z.tuple([]).safeParse(args).success) return { success: false, error: 'Invalid request' };
    const [accounts, snapshots] = await Promise.all([
      cachedGetAccounts(session.user.id),
      cachedGetLatestSnapshotsByEntity(session.user.id),
    ]);
    return { success: true, data: accounts.map(a => ({
      ...a,
      balance: describeCashBalance(a, snapshots),
      latestSnapshotMonth: snapshots[snapshotEntityKey('cash-account', a.id)]?.yearMonth ?? null,
    })) };
  } catch (error) {
    console.error('Get cash balances error:', error);
    return { success: false, error: 'Failed to fetch balances' };
  }
}

export async function getAccountById(accountId: string): Promise<ApiResponse<FinancialAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const account = await cachedGetAccountById(session.user.id, accountId);
    if (!account) {
      return { success: false, error: 'Account not found' };
    }

    return { success: true, data: account };
  } catch (error) {
    console.error('Get account error:', error);
    return { success: false, error: 'Failed to fetch account' };
  }
}

export async function createAccount(
  data: z.infer<typeof createAccountSchema>
): Promise<ApiResponse<FinancialAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const parsed = createAccountSchema.parse(data);
    const account = await dbCreateAccount(session.user.id, parsed);
    updateTag(`user:${session.user.id}:accounts`);
    return { success: true, data: account };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof AccountHorizonError) return { success: false, error: error.message };
    console.error('Create account error:', error);
    return { success: false, error: 'Failed to create account' };
  }
}

export async function updateAccount(
  accountId: string,
  data: z.infer<typeof updateAccountSchema>
): Promise<ApiResponse<FinancialAccount>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    idSchema.parse(accountId);
    const parsedData = updateAccountSchema.parse(data);
    // Only keys the caller sent are touched; `null` clears the custom end date.
    const updateData = clearNullsInPatch(parsedData, ['customEndDate']);

    const account = await dbUpdateAccount(session.user.id, accountId, updateData);
    if (!account) {
      return { success: false, error: 'Account not found' };
    }

    updateTag(`user:${session.user.id}:accounts`);
    return { success: true, data: account };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    if (error instanceof AccountHorizonError) return { success: false, error: error.message };
    if (error instanceof EditHistoryConflictError) return { success: false, error: error.message };
    console.error('Update account error:', error);
    return { success: false, error: 'Failed to update account' };
  }
}

export async function deleteAccount(accountId: string): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const undoId = await dbDeleteAccount(session.user.id, accountId);
    updateTag(`user:${session.user.id}:accounts`);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete account error:', error);
    return { success: false, error: 'Failed to delete account' };
  }
}
