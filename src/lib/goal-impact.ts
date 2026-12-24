/**
 * How a "What If?" scenario moves goals (pure, unit-tested): the same joint
 * plan the Goals page shows, computed with and without the change.
 */

import { computeGoalPlan } from '@/lib/goal-utils';
import { assembleWealthProjection, type WealthInputs } from '@/lib/wealth-assembly';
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
  const active = goals.filter((g) => !g.isArchived && g.trackingMethod !== 'manual');
  if (active.length === 0) return [];
  const reachedIn = (inputs: WealthInputs) => {
    const cash = new Map(Object.entries(inputs.cashProjections).map(([id, p]) => [id, p.monthly]));
    const months = assembleWealthProjection(inputs, userId, currentMonth).months;
    return new Map(computeGoalPlan(active, cash, months).entries.map((e) => [e.goal.id, e.progress.projectedDate]));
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
