'use server';

import { v4 as uuidv4 } from 'uuid';
import { runScenarioSchema } from '@/lib/schemas/scenario.schema';
import { auth } from '@/lib/auth';
import { readDataChangeState } from '@/lib/data-changes';
import { getDataChangeScopes } from '@/lib/db/data-changes';
import { cachedGetAccountById, cachedGetAccountProjectionData, cachedGetGoals } from '@/lib/db/cached';
import { computeGoalShifts, type GoalShift } from '@/lib/goal-impact';
import { calculateProjection, getCurrentYearMonth } from '@/lib/projection';
import { gatherProjectionInputs, computeCardBillTransfersForAccount, type ProjectionInputs } from '@/lib/projection-inputs';
import { applyScenarioModifications, type ScenarioChangeReview, type ScenarioModification } from '@/lib/scenario-utils';
import { idSchema } from '@/lib/schemas/id.schema';
import { gatherWealthInputs } from '@/lib/wealth-inputs';
import type { ApiResponse, Currency, MonthlyProjection, PlannedItem, RecurringItem } from '@/types';

function planRevision(userId: string): string {
  return readDataChangeState(getDataChangeScopes(userId)).revision;
}

export interface ScenarioItems {
  recurring: RecurringItem[];
  planned: PlannedItem[];
  /** Recurring item id → the salary it comes from; those change in the salary form. */
  salaryByItemId: Record<string, string>;
}

function eligibleItems(
  { recurringItems, plannedItems, salaryConfigs }: Pick<ProjectionInputs, 'recurringItems' | 'plannedItems' | 'salaryConfigs'>,
  month: string,
): ScenarioItems {
  return {
    recurring: recurringItems.filter((r) => r.isActive && (!r.endDate || r.endDate >= month)),
    planned: plannedItems.filter((p) => !p.isRecurringOverride &&
      (p.kind === 'repeating' ? !!p.firstOccurrence && (!p.endDate || p.endDate >= month) : (p.scheduledDate ?? '') >= month)),
    salaryByItemId: Object.fromEntries(
      salaryConfigs.flatMap((c) => (c.isLinkedToRecurring && c.linkedRecurringItemId ? [[c.linkedRecurringItemId, c.id]] : []))
    ),
  };
}

/** The plan items a scenario can cancel or change. */
export async function getScenarioItems(accountId: string): Promise<ApiResponse<ScenarioItems & { revision: string; month: string }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const parsed = idSchema.safeParse(accountId);
    const account = parsed.success && await cachedGetAccountById(session.user.id, accountId);
    if (!account || account.isArchived) return { success: false, error: 'Account not found' };
    const plan = await cachedGetAccountProjectionData(session.user.id, accountId);
    const month = getCurrentYearMonth();
    return { success: true, data: { ...eligibleItems(plan, month), revision: planRevision(session.user.id), month } };
  } catch (error) {
    console.error('Get scenario items error:', error);
    return { success: false, error: 'Failed to load your items' };
  }
}

/** Capture the actual terms used for a run. The picker may already have changed. */
function reviewChanges(
  inputs: ProjectionInputs, modifications: ScenarioModification[], month: string,
): { changes: ScenarioChangeReview[] } | { error: string } {
  const { account, recurringItems, plannedItems } = inputs;
  const items = eligibleItems(inputs, month);
  const changes: ScenarioChangeReview[] = [];
  const ids = new Set([...recurringItems, ...plannedItems].map((i) => i.id));
  for (const draft of modifications) {
    const mod = { ...draft, changeId: draft.changeId ?? uuidv4() };
    const review: ScenarioChangeReview = { accountId: account.id, currency: account.currency, month, mod };
    if (mod.itemId) {
      const recurring = items.recurring.find((i) => i.id === mod.itemId);
      const planned = items.planned.find((i) => i.id === mod.itemId);
      const item = recurring ?? planned;
      const once = planned?.kind === 'one-off';
      const startMonth = recurring?.startDate ?? (once ? planned?.scheduledDate : planned?.firstOccurrence);
      if (!item || !startMonth || (recurring && planned)) {
        return { error: 'An item is no longer available. Remove that change and choose the item again.' };
      }
      mod.name = item.name;
      review.target = {
        kind: recurring ? 'recurring' : 'planned', name: item.name, amount: item.amount,
        updatedAt: item.updatedAt, startMonth, once,
        salaryId: recurring && Object.hasOwn(items.salaryByItemId, item.id) ? items.salaryByItemId[item.id] : undefined,
      };
    } else {
      if (ids.has(mod.changeId)) return { error: 'This addition is already in your plan. Remove it from the scenario.' };
      mod.name ||= mod.type === 'add-income' ? 'New Income' : 'New Expense';
      if (!mod.isOneOff) mod.frequency ??= 'monthly';
    }
    changes.push(review);
  }
  return { changes };
}

/** Failed goal reads leave the cash comparison usable with an explicit notice. */
async function goalShifts(userId: string, inputs: ProjectionInputs, modified: MonthlyProjection[], month: string): Promise<GoalShift[] | null> {
  const { account } = inputs;
  try {
    const goals = await cachedGetGoals(userId);
    if (!goals.some((g) => !g.isArchived && g.currency === account.currency &&
      (g.trackingMethod === 'net-worth' || (g.trackingMethod === 'account-balance' && g.linkedAccountId === account.id)))) return [];
    return computeGoalShifts(goals, await gatherWealthInputs(userId), userId, account.id, modified, month);
  } catch (error) {
    console.error('Scenario goals failed:', error);
    return null;
  }
}

type Balance = Pick<MonthlyProjection, 'yearMonth' | 'endingBalance'>;
const balance = ({ yearMonth, endingBalance }: MonthlyProjection): Balance => ({ yearMonth, endingBalance });

export interface ScenarioResult {
  revision: string;
  accountId: string;
  accountName: string;
  currency: Currency;
  month: string;
  changes: ScenarioChangeReview[];
  current: Balance[];
  modified: Balance[];
  goalsFailed: boolean;
  /** A previously paid line is now forecast again by bank matching. */
  rematched: string[];
  /** Goals reached in a different month because of the changes. */
  goalShifts: GoalShift[];
  summary: {
    currentEndBalance: number;
    modifiedEndBalance: number;
    difference: number;
    monthsProjected: number;
  };
}

export async function runScenarioProjection(
  accountId: string,
  modifications: ScenarioModification[]
): Promise<ApiResponse<ScenarioResult>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }

    const parsed = runScenarioSchema.safeParse({ accountId, modifications });
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid scenario input' };
    }

    // Same inputs as the real cashflow projection (anchor snapshot + injected
    // mortgage/budget transfer lines), so Playground absolute balances match
    // the cashflow page.
    const revision = planRevision(session.user.id);
    let incomplete = false;
    const markIncomplete = () => { incomplete = true; };
    const inputs = await gatherProjectionInputs(session.user.id, accountId, markIncomplete);
    if (incomplete) return { success: false, error: 'Could not load all transfers and booked payments. Try again before comparing balances.' };
    if (!inputs || inputs.account.isArchived) {
      return { success: false, error: 'Account not found' };
    }
    const {
      account,
      recurringItems,
      plannedItems,
      taxedIncomes,
      latestSnapshot,
      mortgageTransfers,
      budgetTransfers,
      goalTransfers,
      tripTransfers,
      currentMonthActuals,
      bankData,
    } = inputs;

    const month = getCurrentYearMonth();
    const reviewed = reviewChanges(inputs, parsed.data.modifications, month);
    if ('error' in reviewed) return { success: false, error: reviewed.error };
    const { changes } = reviewed;

    // Both runs use the full lists for card billing and cashflow, as getProjection does.
    const baselineCardBills = await computeCardBillTransfersForAccount(
      session.user.id, accountId, account, recurringItems, plannedItems, bankData, undefined, markIncomplete
    );
    const current = calculateProjection(
      account, recurringItems, plannedItems, taxedIncomes,
      undefined, latestSnapshot, mortgageTransfers, budgetTransfers, baselineCardBills, currentMonthActuals,
      goalTransfers, tripTransfers
    );

    // Modified card expenses feed the recomputed bills and any pending reimbursement.
    const { recurring: modifiedRecurring, planned: modifiedPlanned } = applyScenarioModifications(
      recurringItems, plannedItems, changes.map((c) => c.mod), accountId, new Date().toISOString(), month
    );
    const modifiedCardBills = await computeCardBillTransfersForAccount(
      session.user.id, accountId, account, modifiedRecurring, modifiedPlanned, bankData, undefined, markIncomplete
    );

    if (incomplete) return { success: false, error: 'Could not load all card bills. Try again before comparing balances.' };

    // Same anchor and same injected transfers, so the delta is meaningful.
    // currentMonthActuals is also shared with the baseline run — the engine
    // re-matches it against each run's own (possibly modified) item lines.
    const modified = calculateProjection(
      account, modifiedRecurring, modifiedPlanned, taxedIncomes,
      undefined, latestSnapshot, mortgageTransfers, budgetTransfers, modifiedCardBills, currentMonthActuals,
      goalTransfers, tripTransfers
    );

    const before = current.filter((row) => row.yearMonth >= month).map(balance);
    const after = modified.filter((row) => row.yearMonth >= month).map(balance);
    const currentEnd = before.at(-1);
    const modifiedEnd = after.at(-1);
    if (!currentEnd || !modifiedEnd || before.length !== after.length ||
        before.some((row, i) => row.yearMonth !== after[i].yearMonth ||
          !Number.isFinite(row.endingBalance) || !Number.isFinite(after[i].endingBalance))) {
      return { success: false, error: 'No matching forecast is available. Check the planning period on this account.' };
    }
    if (changes.some(({ mod }) => mod.scheduledDate && !before.some((row) => row.yearMonth === mod.scheduledDate))) {
      return { success: false, error: 'Choose a one-off month within the remaining forecast for this account.' };
    }

    const lines = (rows: MonthlyProjection[]) => {
      const anchor = rows.find((r) => r.yearMonth === month && r.isActualized);
      return anchor ? [...anchor.incomeBreakdown, ...anchor.expenseBreakdown] : [];
    };
    const paid = new Set(lines(current).filter((l) => l.isPaid).map((l) => l.itemId));
    const rematched = lines(modified).filter((l) => paid.has(l.itemId) && !l.isPaid && (l.remainingAmount ?? l.amount) > 0).map((l) => l.name);
    const shifts = await goalShifts(session.user.id, inputs, modified, month);
    if (revision !== planRevision(session.user.id) || month !== getCurrentYearMonth()) {
      return { success: false, error: 'Your plan or the month changed during the calculation. Run it again to refresh the comparison.' };
    }
    return {
      success: true,
      data: {
        revision, accountId, accountName: account.name, currency: account.currency, month, changes,
        current: before, modified: after, rematched, goalShifts: shifts ?? [], goalsFailed: shifts === null,
        summary: {
          currentEndBalance: currentEnd.endingBalance,
          modifiedEndBalance: modifiedEnd.endingBalance,
          difference: modifiedEnd.endingBalance - currentEnd.endingBalance,
          monthsProjected: before.length,
        },
      },
    };
  } catch (error) {
    console.error('Scenario projection error:', error);
    return { success: false, error: 'Failed to run scenario' };
  }
}
