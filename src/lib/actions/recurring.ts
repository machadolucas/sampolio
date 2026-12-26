'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { CardAssignmentError } from '@/lib/db/card-assignment';
import { idSchema } from '@/lib/schemas/id.schema';
import { cachedGetAccountById } from '@/lib/db/cached';
import {
  createRecurringItem as dbCreateRecurringItem,
  updateRecurringItem as dbUpdateRecurringItem,
  deleteRecurringItem as dbDeleteRecurringItem,
} from '@/lib/db/recurring-items';
import { cachedGetRecurringItems, cachedGetRecurringItemById } from '@/lib/db/cached';
import { updateTag } from '@/lib/cache-tags';
import { getTrashEntry } from '@/lib/db/trash';
import { trashEntryTags } from '@/lib/trash-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import type { ApiResponse, RecurringItem, Deleted } from '@/types';

const dueDaySchema = z.number().int().min(1).max(31);

const createRecurringItemSchema = z.object({
  type: z.enum(['income', 'expense']),
  name: z.string().min(1, 'Name is required'),
  amount: z.number().positive('Amount must be positive'),
  category: z.string().optional(),
  frequency: z.enum(['monthly', 'quarterly', 'yearly', 'custom']),
  customIntervalMonths: z.number().min(1).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}$/, 'Invalid date format (YYYY-MM)'),
  endDate: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  paidByCardLinkId: idSchema.optional(),
  isFixedAmount: z.boolean().optional(),
  dueDay: dueDaySchema.optional(),
  isActive: z.boolean().optional(),
});

const updateRecurringItemSchema = z.object({
  type: z.enum(['income', 'expense']).optional(),
  name: z.string().min(1).optional(),
  amount: z.number().positive().optional(),
  category: z.string().optional().nullable(),
  frequency: z.enum(['monthly', 'quarterly', 'yearly', 'custom']).optional(),
  customIntervalMonths: z.number().min(1).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}$/).optional().nullable(),
  paidByCardLinkId: idSchema.optional().nullable(),
  isFixedAmount: z.boolean().optional(),
  dueDay: dueDaySchema.nullable().optional(),
  isActive: z.boolean().optional(),
});

export async function getRecurringItems(accountId: string): Promise<ApiResponse<RecurringItem[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const account = await cachedGetAccountById(session.user.id, accountId);
    if (!account) {
      return { success: false, error: 'Account not found' };
    }

    const items = await cachedGetRecurringItems(session.user.id, accountId);
    return { success: true, data: items };
  } catch (error) {
    console.error('Get recurring items error:', error);
    return { success: false, error: 'Failed to fetch recurring items' };
  }
}

export async function getRecurringItemById(
  accountId: string,
  itemId: string
): Promise<ApiResponse<RecurringItem>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const account = await cachedGetAccountById(session.user.id, accountId);
    if (!account) {
      return { success: false, error: 'Account not found' };
    }

    const item = await cachedGetRecurringItemById(session.user.id, accountId, itemId);
    if (!item) {
      return { success: false, error: 'Item not found' };
    }

    return { success: true, data: item };
  } catch (error) {
    console.error('Get recurring item error:', error);
    return { success: false, error: 'Failed to fetch recurring item' };
  }
}

export async function createRecurringItem(
  accountId: string,
  data: z.infer<typeof createRecurringItemSchema>
): Promise<ApiResponse<RecurringItem>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const account = await cachedGetAccountById(session.user.id, accountId);
    if (!account) {
      return { success: false, error: 'Account not found' };
    }

    const parsed = createRecurringItemSchema.parse(data);
    const item = await dbCreateRecurringItem(session.user.id, {
      ...parsed,
      accountId,
    });

    updateTag(`user:${session.user.id}:account:${accountId}:recurring`);
    return { success: true, data: item };
  } catch (error) {
    if (error instanceof CardAssignmentError) return { success: false, error: error.message };
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    console.error('Create recurring item error:', error);
    return { success: false, error: 'Failed to create recurring item' };
  }
}

export async function updateRecurringItem(
  accountId: string,
  itemId: string,
  data: z.infer<typeof updateRecurringItemSchema>
): Promise<ApiResponse<RecurringItem>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const parsedData = updateRecurringItemSchema.parse(data);
    // Only keys the caller sent are touched; `null` clears the field.
    const updateData = clearNullsInPatch(parsedData, ['category', 'endDate', 'paidByCardLinkId', 'dueDay']);

    const item = await dbUpdateRecurringItem(session.user.id, accountId, itemId, updateData);
    if (!item) {
      return { success: false, error: 'Item not found' };
    }

    updateTag(`user:${session.user.id}:account:${accountId}:recurring`);
    return { success: true, data: item };
  } catch (error) {
    if (error instanceof CardAssignmentError) return { success: false, error: error.message };
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    }
    console.error('Update recurring item error:', error);
    return { success: false, error: 'Failed to update recurring item' };
  }
}

export async function deleteRecurringItem(
  accountId: string,
  itemId: string
): Promise<ApiResponse<Deleted>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const undoId = await dbDeleteRecurringItem(session.user.id, accountId, itemId);
    // Its changed or skipped months are planned items and went with it.
    const entry = undoId ? getTrashEntry(session.user.id, undoId) : null;
    for (const tag of entry ? trashEntryTags(entry) : []) updateTag(tag);
    return { success: true, data: { undoId } };
  } catch (error) {
    console.error('Delete recurring item error:', error);
    return { success: false, error: 'Failed to delete recurring item' };
  }
}
