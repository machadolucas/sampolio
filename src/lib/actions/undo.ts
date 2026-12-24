'use server';

import { auth } from '@/lib/auth';
import { restoreSplitExpense } from '@/lib/actions/split-groups';
import { updateTag } from '@/lib/cache-tags';
import { trashEntryTags } from '@/lib/trash-tags';
import { recomputeSalaryLinkedTaxedIncomes } from '@/lib/db/taxed-income';
import { getTrashEntry, listTrash, restoreFromTrash, TRASH_RETENTION_MS } from '@/lib/db/trash';
import { isSafeId } from '@/lib/safe-id';
import type { ApiResponse } from '@/types';

/** Bring back something deleted in the last 24 hours, with everything that went with it. */
export async function undoDelete(undoId: string): Promise<ApiResponse<{ label: string }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    const entry = isSafeId(undoId) ? getTrashEntry(userId, undoId) : null;
    if (!entry) return { success: false, error: 'It can no longer be brought back' };

    if (entry.splitExpense) {
      const res = await restoreSplitExpense(undoId);
      return res.success ? { success: true, data: { label: entry.label } } : { success: false, error: res.error };
    }

    restoreFromTrash(userId, undoId);
    for (const { table, keys } of entry.rows) {
      // A salary sets the tax of incomes that follow it.
      if (table === 'salary_config') await recomputeSalaryLinkedTaxedIncomes(userId, String(keys.accountId));
    }
    for (const tag of trashEntryTags(entry)) updateTag(tag);
    return { success: true, data: { label: entry.label } };
  } catch (error) {
    console.error('Undo delete error:', error);
    return { success: false, error: 'Failed to bring it back' };
  }
}

export interface RecentlyDeleted {
  undoId: string;
  label: string;
  /** ISO time after which it is gone for good. */
  until: string;
}

/** What the user deleted in the last 24 hours, newest first. */
export async function getRecentlyDeleted(): Promise<ApiResponse<RecentlyDeleted[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const now = Date.now();
    return {
      success: true,
      data: listTrash(session.user.id)
        .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
        .map((e) => ({ undoId: e.id, label: e.label, until: new Date(Date.parse(e.deletedAt) + TRASH_RETENTION_MS).toISOString() }))
        .filter((e) => Date.parse(e.until) > now),
    };
  } catch (error) {
    console.error('Get recently deleted error:', error);
    return { success: false, error: 'Failed to load deleted items' };
  }
}
