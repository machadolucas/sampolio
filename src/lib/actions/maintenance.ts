'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { previewExpiredOverrides, removeExpiredOverrides } from '@/lib/db/maintenance';
import type { ApiResponse, HistoryCompactionStats } from '@/types';

export type { HistoryCompactionStats } from '@/types';

export async function previewHistoryCompaction(): Promise<ApiResponse<HistoryCompactionStats>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Not authenticated' };
    return { success: true, data: previewExpiredOverrides(session.user.id) };
  } catch (error) {
    console.error('Preview history compaction error:', error);
    return { success: false, error: 'Could not load the cleanup preview. Please try again.' };
  }
}

const previewSchema = z.string().regex(/^[0-9a-f]{64}$/);

export async function compactHistory(
  previewId: string,
): Promise<ApiResponse<HistoryCompactionStats & { undoId: string }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Not authenticated' };
    const userId = session.user.id;
    const parsed = previewSchema.safeParse(previewId);
    if (!parsed.success) return { success: false, error: 'Preview the cleanup before confirming.' };
    const result = removeExpiredOverrides(userId, parsed.data);
    if (!result) return { success: false, error: 'The items changed. Nothing was removed. Preview again to review the current list.' };
    for (const { accountId } of result.accounts) {
      updateTag(`user:${userId}:account:${accountId}:planned`);
    }
    return { success: true, data: result };
  } catch (error) {
    console.error('Compact history error:', error);
    return { success: false, error: 'Could not complete the cleanup. Please check the preview and try again.' };
  }
}
