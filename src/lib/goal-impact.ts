/**
 * How a "What If?" scenario moves goals (pure, unit-tested): the same joint
 * plan the Goals page shows, computed with and without the change.
 */

import { planGoals } from '@/lib/goal-plan';
import type { WealthInputs } from '@/lib/wealth-assembly';
import type { Goal, MonthlyProjection, YearMonth } from '@/types';

export interface GoalShift {
  goalId: string;
  name: string;
  emoji?: string;
  /** Month the goal is reached; null = not within the forecast. */
  before: YearMonth | null;
  after: YearMonth | null;
}

export function computeGoalShifts(
  goals: readonly Goal[],
  wealth: WealthInputs,
  userId: string,
  accountId: string,
  modified: MonthlyProjection[],
  currentMonth: YearMonth
): GoalShift[] {
  // A manual goal only moves when the user adds money to it.
  const account = wealth.accounts.find((a) => a.id === accountId);
  if (!account) return [];
  const active = goals.filter((g) => !g.isArchived && g.trackingMethod !== 'manual' && g.currency === account.currency);
  if (active.length === 0) return [];
  const reachedIn = (inputs: WealthInputs) => {
    const plan = planGoals(active, inputs, userId, currentMonth);
    return new Map(plan.entries.filter((e) => !e.warning).map((e) => [e.goal.id, e.progress.projectedDate]));
  };
  const before = reachedIn(wealth);
  const after = reachedIn({
    ...wealth,
    cashProjections: { ...wealth.cashProjections, [accountId]: { ...wealth.cashProjections[accountId], monthly: modified } },
  });
  return active
    .map((g) => ({ goalId: g.id, name: g.name, emoji: g.emoji, before: before.get(g.id) ?? null, after: after.get(g.id) ?? null }))
    .filter((s) => s.before !== s.after);
}
