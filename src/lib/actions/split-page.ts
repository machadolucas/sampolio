'use server';

/** Reads for the Split pages, one request each (see dashboard-data.ts for why). */

import { z } from 'zod';
import { format, subDays } from 'date-fns';
import { auth } from '@/lib/auth';
import {
  catchUpGroupRecurrences,
  getSplitEntry,
  getSplitExpenses,
  getSplitGroupView,
  getSplitInsights,
  type SplitGroupView,
} from '@/lib/actions/split-groups';
import { cachedGetSplitGroupsForUser, cachedGetUserPreferences } from '@/lib/db/cached';
import { chunkMonthSchema, idSchema } from '@/lib/schemas/id.schema';
import type { SplitInsights } from '@/lib/split-insights';
import type { ApiResponse, SplitExpense } from '@/types';

export interface SplitListData {
  /** Every group of the user, archived ones included. */
  views: SplitGroupView[];
  order?: string[];
  lastSeenAt: Record<string, string>;
  insights: SplitInsights[] | null;
}

const INSIGHT_MONTHS = 12;

export async function getSplitListData(): Promise<ApiResponse<SplitListData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const [groups, prefs, insights] = await Promise.all([
      cachedGetSplitGroupsForUser(session.user.id),
      cachedGetUserPreferences(session.user.id),
      getSplitInsights(INSIGHT_MONTHS),
    ]);
    const views = await Promise.all(groups.map((g) => getSplitGroupView(g.id)));
    if (views.some((view) => !view.success || !view.data)) {
      return { success: false, error: 'Could not load every group. Try again.' };
    }
    return {
      success: true,
      data: {
        views: views.map((view) => view.data!),
        order: prefs?.splitGroupOrder,
        lastSeenAt: prefs?.splitLastSeenAt ?? {},
        insights: insights.success && insights.data ? insights.data : null,
      },
    };
  } catch (error) {
    console.error('Get split list error:', error);
    return { success: false, error: 'Failed to load your groups' };
  }
}

export interface SplitGroupPageData extends SplitGroupView {
  /** The months `expenses` covers, newest first. */
  months: string[];
  expenses: SplitExpense[];
  /** Current 30-day window entries not already in the paginated ledger. */
  period: { through: string; extra: SplitExpense[] };
  /** The requested live entry, or null if absent. Omitted without an entry id. */
  linkedEntry?: SplitExpense | null;
  /** Up to when the user has seen this group; null on the very first visit. */
  lastSeenAt: string | null;
  /** Recurring expenses that were due have just been added. */
  caughtUp: boolean;
}

const pageSchema = z.object({
  groupId: idSchema,
  entryId: idSchema.optional(),
  /** How many of the newest months with entries to include. */
  monthCount: z.number().int().min(1).max(1200),
  /** Months that must be included even when they are older. */
  alsoMonths: z.array(chunkMonthSchema).max(1200).default([]),
  /** Add recurring expenses that are due first (when the page opens). */
  catchUp: z.boolean().default(false),
});

export async function getSplitGroupPage(input: z.input<typeof pageSchema>): Promise<ApiResponse<SplitGroupPageData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = pageSchema.safeParse(input);
    if (!parsed.success) {
      const invalidEntry = parsed.error.issues.some((issue) => issue.path[0] === 'entryId');
      return { success: false, error: invalidEntry ? 'Invalid entry id' : 'Group not found' };
    }
    const { groupId, entryId, monthCount, alsoMonths, catchUp } = parsed.data;

    // Both check membership; a failed catch-up must not keep the page away.
    const caught = catchUp ? await catchUpGroupRecurrences(groupId) : null;
    const [view, prefs] = await Promise.all([getSplitGroupView(groupId), cachedGetUserPreferences(session.user.id)]);
    if (!view.success || !view.data) return { success: false, error: view.error };
    const newestFirst = [...view.data.summary.monthsWithData].reverse();
    const count = alsoMonths.reduce((n, m) => Math.max(n, newestFirst.indexOf(m) + 1), monthCount);
    const months = newestFirst.slice(0, count);
    const now = new Date();
    const through = format(now, 'yyyy-MM-dd');
    const start = format(subDays(now, 29), 'yyyy-MM-dd');
    const missing = newestFirst.slice(count).filter((m) => m >= start.slice(0, 7) && m <= through.slice(0, 7));
    const [expenses, linkedEntry, extra] = await Promise.all([
      months.length > 0 ? getSplitExpenses(groupId, months) : { success: true, data: [] },
      entryId ? getSplitEntry(groupId, entryId) : undefined,
      missing.length ? getSplitExpenses(groupId, missing) : { success: true, data: [] },
    ]);
    if (!expenses.success || !expenses.data || !extra.success || !extra.data) {
      return { success: false, error: 'Failed to load the expenses' };
    }
    if (linkedEntry && !linkedEntry.success) return { success: false, error: linkedEntry.error };
    return {
      success: true,
      data: {
        ...view.data,
        months,
        expenses: expenses.data,
        period: { through, extra: extra.data.filter((row) => row.date >= start && row.date <= through) },
        ...(linkedEntry && { linkedEntry: linkedEntry.data ?? null }),
        lastSeenAt: prefs?.splitLastSeenAt?.[groupId] ?? null,
        caughtUp: !!caught?.success && !!caught.data?.changed,
      },
    };
  } catch (error) {
    console.error('Get split group page error:', error);
    return { success: false, error: 'Failed to load the group' };
  }
}
