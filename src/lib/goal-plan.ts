import { calculateGoalProgress, compareGoalsForPlan, computeGoalPlan, type GoalPlanEntry, type GoalProgress } from './goal-utils';
import { assembleWealthProjection, selectWealthCurrency, type WealthInputs } from './wealth-assembly';
import type { Currency, FinancialAccount, Goal, WealthProjectionMonth, YearMonth } from '@/types';

export type GoalStatus = { goal: Goal; progress: GoalProgress; warning?: string };
export type GoalPlan = { entries: (GoalPlanEntry & GoalStatus)[]; archived: GoalStatus[] };

/** The Goals page, scenarios and recaps must allocate the same money. A
 * reservation against an archived account still affects its other goals, but
 * cannot reserve a second time against active net worth. */
export function planGoals(
  goals: readonly Goal[],
  wealth: WealthInputs | null,
  userId: string,
  current: YearMonth,
  accounts: readonly FinancialAccount[] = wealth?.accounts ?? [],
): GoalPlan {
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const cash = new Map(Object.entries(wealth?.cashProjections ?? {}).map(([id, p]) => [id, p.monthly]));
  const projections = new Map<Currency, WealthProjectionMonth[]>();
  const entries: GoalPlan['entries'] = [];
  const archived: GoalStatus[] = [];
  const pools = new Map<string, Goal[]>();
  const months = (currency: Currency) => {
    if (!wealth) return [];
    if (!projections.has(currency)) {
      const inputs = selectWealthCurrency(wealth, currency);
      projections.set(currency, assembleWealthProjection(inputs, userId, current).months);
    }
    return projections.get(currency)!;
  };

  for (const goal of goals) {
    const linked = goal.trackingMethod === 'account-balance';
    const account = linked && goal.linkedAccountId ? accountById.get(goal.linkedAccountId) : undefined;
    let warning: string | undefined;
    if (linked && !account) warning = 'The linked account is unavailable. Edit the goal to pick another.';
    else if (account && goal.currency !== account.currency) {
      warning = `This goal uses ${goal.currency} and ${account.name} uses ${account.currency}. Review the target and account to resume tracking.`;
    } else if (goal.isArchived && ((account && !cash.has(account.id)) || (goal.trackingMethod === 'net-worth' && !wealth))) {
      warning = 'Progress is unavailable for this archived goal.';
    }

    if (goal.isArchived) {
      const projection = goal.trackingMethod === 'net-worth' ? months(goal.currency) : [];
      archived.push({ goal, progress: calculateGoalProgress(goal, warning ? undefined : cash, projection), warning });
    } else if (warning) {
      // Keep the card editable. No projected money, priority claim or milestone.
      entries.push({
        goal, warning, progress: calculateGoalProgress(goal), planIndex: 0,
        competingGoalIds: [], claimedAheadNow: 0, requiredMonthlySaving: null, targetDatePassed: false, injects: false,
      });
    } else {
      const key = account?.isArchived ? `archived:${account.id}` : goal.currency;
      const pool = pools.get(key) ?? [];
      pool.push(goal);
      pools.set(key, pool);
    }
  }

  for (const pool of pools.values()) {
    const projection = pool.some((g) => g.trackingMethod === 'net-worth') ? months(pool[0].currency) : [];
    entries.push(...computeGoalPlan(pool, cash, projection).entries);
  }
  entries.sort((a, b) => compareGoalsForPlan(a.goal, b.goal));
  entries.forEach((entry, index) => { entry.planIndex = index; });
  return { entries, archived };
}
