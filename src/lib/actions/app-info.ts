'use server';

import packageJson from '../../../package.json';
import { getSplitNotifyConfig } from '@/lib/split-notify';
import type { ApiResponse, UserPreferences } from '@/types';
import { getUserPreferences } from './user-preferences';

type SettingsPreferences = Pick<UserPreferences,
  'customCategories' | 'removedDefaultCategories' | 'taxDefaults' |
  'checkInRemindersEnabled' | 'checkInNotificationsEnabled' | 'splitNotificationPrefs' | 'moneyAlertPrefs'>;

/** One authenticated Settings read. Only a boolean leaves the server for delivery. */
export async function getSettingsData(): Promise<ApiResponse<{
  preferences: SettingsPreferences;
  version: string;
  pushConfigured: boolean;
}>> {
  const result = await getUserPreferences();
  if (!result.success || !result.data) return { success: false, error: result.error };
  const prefs = result.data;
  return {
    success: true,
    data: {
      preferences: {
        customCategories: prefs.customCategories,
        removedDefaultCategories: prefs.removedDefaultCategories,
        taxDefaults: prefs.taxDefaults,
        checkInRemindersEnabled: prefs.checkInRemindersEnabled,
        checkInNotificationsEnabled: prefs.checkInNotificationsEnabled,
        splitNotificationPrefs: prefs.splitNotificationPrefs,
        moneyAlertPrefs: prefs.moneyAlertPrefs,
      },
      version: packageJson.version,
      pushConfigured: getSplitNotifyConfig() !== null,
    },
  };
}
