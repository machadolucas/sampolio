import type { MoneyAlertKind, SplitNotifyEvent, UserPreferences } from '@/types';
import { assertSafeId } from './encryption';
import { getDoc, inTx, putDoc } from './sqlite/docs';
import { userPreferences } from './sqlite/schema';

const DEFAULT_PREFERENCES: UserPreferences = {
  hasCompletedOnboarding: false,
  updatedAt: new Date().toISOString(),
};

function readPreferences(userId: string): UserPreferences {
  const prefs = getDoc<UserPreferences>(userPreferences, { userId: assertSafeId(userId, 'userId') });
  return prefs ?? { ...DEFAULT_PREFERENCES, updatedAt: new Date().toISOString() };
}

export async function getUserPreferences(userId: string): Promise<UserPreferences> {
  return readPreferences(userId);
}

function writePreferences(
  userId: string,
  current: UserPreferences,
  updates: Partial<Omit<UserPreferences, 'updatedAt'>>,
): UserPreferences {
  const updated = { ...current, ...updates, updatedAt: new Date().toISOString() };
  putDoc(userPreferences, { userId }, updated);
  return updated;
}

export async function updateUserPreferences(
  userId: string,
  updates: Partial<Omit<UserPreferences, 'updatedAt'>>,
): Promise<UserPreferences> {
  return inTx(() => writePreferences(userId, readPreferences(userId), updates));
}

export async function setSplitNotificationPref(userId: string, event: SplitNotifyEvent, enabled: boolean): Promise<UserPreferences> {
  return inTx(() => {
    const current = readPreferences(userId);
    return writePreferences(userId, current, {
      splitNotificationPrefs: { ...current.splitNotificationPrefs, [event]: enabled },
    });
  });
}

export async function setMoneyAlertPref(userId: string, kind: MoneyAlertKind, enabled: boolean): Promise<UserPreferences> {
  return inTx(() => {
    const current = readPreferences(userId);
    return writePreferences(userId, current, {
      moneyAlertPrefs: { ...current.moneyAlertPrefs, [kind]: enabled },
    });
  });
}

export async function advanceSplitGroupSeen(userId: string, groupId: string, seenAt: number): Promise<boolean> {
  assertSafeId(groupId, 'groupId');
  return inTx(() => {
    const current = readPreferences(userId);
    const existing = current.splitLastSeenAt?.[groupId];
    if (existing && Date.parse(existing) >= seenAt) return false;

    writePreferences(userId, current, {
      splitLastSeenAt: { ...current.splitLastSeenAt, [groupId]: new Date(seenAt).toISOString() },
    });
    return true;
  });
}
