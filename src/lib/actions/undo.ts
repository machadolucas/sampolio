'use server';

import { auth } from '@/lib/auth';
import { restoreSplitExpense } from '@/lib/actions/split-groups';
import { updateTag } from '@/lib/cache-tags';
import { trashEntryTags } from '@/lib/trash-tags';
import { undoPersonalDelete } from '@/lib/db/undo';
import { DebtRestoreConflict, listTrash, ShopRuleRestoreConflict, TRASH_RETENTION_MS } from '@/lib/db/trash';
import { idSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse } from '@/types';

/** Bring back something deleted in the last 24 hours, with everything that went with it. */
export async function undoDelete(undoId: string): Promise<ApiResponse<{ label: string }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = idSchema.safeParse(undoId);
    const entry = parsed.success ? undoPersonalDelete(session.user.id, parsed.data) : null;
    if (!entry) return { success: false, error: 'It can no longer be brought back' };
    if (entry === 'conflict') return { success: false, error: 'A matching item or monthly change already exists. Nothing was restored.' };

    if (entry.splitExpense) {
      const res = await restoreSplitExpense(undoId);
      return res.success ? { success: true, data: { label: entry.label } } : { success: false, error: res.error };
    }

    for (const tag of trashEntryTags(entry)) updateTag(tag);
    return { success: true, data: { label: entry.label } };
  } catch (error) {
    if (error instanceof DebtRestoreConflict || error instanceof ShopRuleRestoreConflict) {
      return { success: false, error: error.message };
    }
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
