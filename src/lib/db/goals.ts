import { v4 as uuidv4 } from 'uuid';
import type {
  Goal,
  GoalMilestone,
  CreateGoalRequest,
  UpdateGoalRequest,
} from '@/types';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { goal as goalTable } from './sqlite/schema';

const goalKey = (userId: string, goalId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(goalId),
});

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

  putDoc(goalTable, goalKey(userId, id), goal);

  return goal;
}

export async function updateGoal(
  userId: string,
  goalId: string,
  updates: UpdateGoalRequest
): Promise<Goal | null> {
  return inTx(() => {
    const goal = getDoc<Goal>(goalTable, goalKey(userId, goalId));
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

    putDoc(goalTable, goalKey(userId, goalId), updatedGoal);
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
