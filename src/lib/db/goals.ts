import { v4 as uuidv4 } from 'uuid';
import type {
  FinancialAccount,
  Goal,
  GoalMilestone,
  CreateGoalRequest,
  UpdateGoalRequest,
} from '@/types';
import { isSafeId, isYearMonth } from '@/lib/safe-id';
import { assertSafeId } from './encryption';
import { getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { finAccount, goal as goalTable } from './sqlite/schema';

const goalKey = (userId: string, goalId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(goalId),
});

export class GoalValidationError extends Error {}

function assertTargetMonth(month: string | undefined): void {
  if (month !== undefined && !isYearMonth(month)) {
    throw new GoalValidationError('Choose a valid target month.');
  }
}

function validateActiveGoal(userId: string, goal: Goal): void {
  assertTargetMonth(goal.targetDate);
  if (goal.injectIntoCashflow && (
    goal.goalType !== 'spend' || goal.trackingMethod !== 'account-balance' || !goal.targetDate
  )) {
    throw new GoalValidationError('Injecting into cashflow requires a spend goal tracked against an account balance with a target date.');
  }
  if (goal.trackingMethod !== 'account-balance') return;

  if (!isSafeId(goal.linkedAccountId)) {
    throw new GoalValidationError('Choose an account for this goal.');
  }
  const account = getDoc<FinancialAccount>(finAccount, { userId, id: goal.linkedAccountId });
  if (!account) throw new GoalValidationError('Choose an account you own for this goal.');
  if (account.currency !== goal.currency) {
    throw new GoalValidationError('Choose an account in the goal’s currency or change the goal currency.');
  }
}

// ============================================================
// GOALS CRUD
// ============================================================

export async function getGoals(userId: string): Promise<Goal[]> {
  const goals = listDocs<Goal>(goalTable, { userId: assertSafeId(userId, 'userId') });

  return goals.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getGoalById(userId: string, goalId: string): Promise<Goal | null> {
  return getDoc<Goal>(goalTable, goalKey(userId, goalId));
}

export async function createGoal(userId: string, data: CreateGoalRequest): Promise<Goal> {
  const id = uuidv4();
  const now = new Date().toISOString();

  const goal: Goal = {
    id,
    userId,
    name: data.name,
    emoji: data.emoji,
    description: data.description,
    targetAmount: data.targetAmount,
    currency: data.currency,
    targetDate: data.targetDate,
    trackingMethod: data.trackingMethod,
    linkedAccountId: data.linkedAccountId,
    currentManualAmount: data.currentManualAmount,
    goalType: data.goalType,
    priority: data.priority,
    injectIntoCashflow: data.injectIntoCashflow,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  return inTx(() => {
    const key = goalKey(userId, id);
    validateActiveGoal(key.userId, goal);
    putDoc(goalTable, key, goal);
    return goal;
  });
}

export async function updateGoal(
  userId: string,
  goalId: string,
  updates: UpdateGoalRequest
): Promise<Goal | null> {
  return inTx(() => {
    const key = goalKey(userId, goalId);
    const goal = getDoc<Goal>(goalTable, key);
    if (!goal) {
      return null;
    }

    // A new target means new quarters to reach.
    const targetChanged = updates.targetAmount !== undefined && updates.targetAmount !== goal.targetAmount;
    const updatedGoal: Goal = {
      ...goal,
      ...updates,
      ...(targetChanged ? { celebratedMilestone: undefined } : {}),
      updatedAt: new Date().toISOString(),
    };

    // Let an invalid legacy goal be archived and repaired before reactivation.
    if (updatedGoal.isArchived) assertTargetMonth(updates.targetDate);
    else validateActiveGoal(key.userId, updatedGoal);
    putDoc(goalTable, key, updatedGoal);
    return updatedGoal;
  });
}

/** Add to (or take from) a manual goal's saved amount; never below zero. */
export async function addToGoal(userId: string, goalId: string, delta: number): Promise<Goal | null> {
  return inTx(() => {
    const goal = getDoc<Goal>(goalTable, goalKey(userId, goalId));
    if (!goal || goal.trackingMethod !== 'manual') return null;
    const updated: Goal = {
      ...goal,
      currentManualAmount: Math.max(0, Math.round(((goal.currentManualAmount ?? 0) + delta) * 100) / 100),
      updatedAt: new Date().toISOString(),
    };
    putDoc(goalTable, goalKey(userId, goalId), updated);
    return updated;
  });
}

/** Remember a celebrated quarter. Only ever moves up; returns whether it did. */
export async function recordGoalMilestone(userId: string, goalId: string, milestone: GoalMilestone): Promise<boolean> {
  return inTx(() => {
    const goal = getDoc<Goal>(goalTable, goalKey(userId, goalId));
    if (!goal || (goal.celebratedMilestone ?? -1) >= milestone) return false;
    putDoc(goalTable, goalKey(userId, goalId), { ...goal, celebratedMilestone: milestone });
    return true;
  });
}

export async function deleteGoal(userId: string, goalId: string): Promise<string | null> {
  return moveToTrash(userId, null, [
    { table: goalTable, where: goalKey(userId, goalId) },
  ]);
}
