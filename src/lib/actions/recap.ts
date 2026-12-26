'use server';

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { getSplitInsights } from '@/lib/actions/split-groups';
import { cachedGetGoals } from '@/lib/db/cached';
import { planGoals } from '@/lib/goal-plan';
import type { RecapInput } from '@/lib/monthly-recap';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { yearMonthSchema } from '@/lib/schemas/id.schema';
import { mostUsedCurrency, onlyMyShare } from '@/lib/spending';
import { gatherSpending } from '@/lib/spending-inputs';
import { getWealthCurrencies } from '@/lib/wealth-assembly';
import { gatherWealthWithHistory, WealthInputError } from '@/lib/wealth-inputs';
import type { ApiResponse, YearMonth } from '@/types';

const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('month'), month: yearMonthSchema }),
  z.object({ kind: z.literal('year'), year: z.number().int().min(2000).max(2200) }),
]);

/**
 * The figures behind a recap. Sentences are built in the browser
 * (`src/lib/monthly-recap.ts`), because Demo mode masks amounts only there.
 */
export interface RecapData extends Omit<RecapInput, 'money'> {
  /** Last month the recap covers. */
  through: YearMonth;
}

const MONTHS_TO_COMPARE = 6;

export async function getRecapData(request: z.infer<typeof requestSchema>): Promise<ApiResponse<RecapData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) return { success: false, error: 'Invalid period' };
    const userId = session.user.id;
    const current = getCurrentYearMonth();
    const lastMonth = addMonths(current, -1);
    // A month still running has no story yet; the current year runs to last month.
    const wanted = parsed.data.kind === 'month' ? parsed.data.month : `${parsed.data.year}-12`;
    const through = wanted < lastMonth ? wanted : lastMonth;
    if (parsed.data.kind === 'year' ? through < `${parsed.data.year}-01` : through !== wanted) {
      return { success: false, error: 'That period is not finished yet' };
    }
    const from = parsed.data.kind === 'month' ? addMonths(through, -MONTHS_TO_COMPARE) : `${parsed.data.year}-01`;

    const [{ wealth, historyByCurrency }, spending, goals, insights] = await Promise.all([
      gatherWealthWithHistory(userId),
      gatherSpending(userId, from),
      cachedGetGoals(userId),
      parsed.data.kind === 'month' ? getSplitInsights(1, through) : null,
    ]);
    if (insights && (!insights.success || !insights.data)) return { success: false, error: 'Could not load shared expenses. Try again.' };

    const worthCurrency = getWealthCurrencies(wealth)[0];
    const history = historyByCurrency[worthCurrency] ?? [];
    const plan = planGoals(goals.filter((g) => !g.isArchived), wealth, userId, current);
    // Pick a reporting currency from purchases in this period, so comparison
    // months cannot outvote the month being described.
    const all = onlyMyShare(spending.entries).filter((e) => e.month >= from && e.month <= through);
    const period = parsed.data.kind === 'month' ? all.filter((e) => e.month === through) : all;
    const currency = period.length ? mostUsedCurrency(period) : worthCurrency;
    const entries = all.filter((e) => e.currency === currency);
    const split = insights?.data?.map((report) => ({
      currency: report.currency,
      spentCents: Object.values(report.spendByGroup[through] ?? {}).reduce((sum, c) => sum + c, 0),
      paidByMeCents: report.paidByMember[through]?.[userId] ?? 0,
      unknownPaidCents: report.unknownPaidByMonth[through] ?? 0,
      netCents: report.viewerNetByMonth[through] ?? 0,
    })) ?? null;

    return {
      success: true,
      data: {
        through,
        currency,
        worthCurrency,
        otherCurrencyCount: period.filter((e) => e.currency !== currency).length,
        history: history.map(({ yearMonth, netWorth, estimated }) => ({ yearMonth, netWorth, estimated })),
        entries,
        split,
        goals: plan.entries.filter((e) => !e.warning)
          .map(({ goal, progress }) => ({ name: goal.name, emoji: goal.emoji, percentComplete: progress.percentComplete })),
      },
    };
  } catch (error) {
    console.error('Get recap error:', error);
    return {
      success: false,
      error: error instanceof WealthInputError ? `Couldn't load your ${error.part}. Try again.` : 'Failed to load the recap',
    };
  }
}
