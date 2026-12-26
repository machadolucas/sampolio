import { beforeEach, expect, it, vi } from 'vitest';
import packageJson from '../../../package.json';
import { getSettingsData } from './app-info';

const h = vi.hoisted(() => ({ read: vi.fn(), config: vi.fn() }));
vi.mock('./user-preferences', () => ({ getUserPreferences: h.read }));
vi.mock('@/lib/split-notify', () => ({ getSplitNotifyConfig: h.config }));
beforeEach(() => vi.resetAllMocks());

it('skips delivery configuration when the account read fails', async () => {
  h.read.mockResolvedValue({ success: false, error: 'Unauthorized' });
  expect(await getSettingsData()).toEqual({ success: false, error: 'Unauthorized' });
  expect(h.config).not.toHaveBeenCalled();
});

it.each([true, false])('only passes settings fields and delivery availability (configured %s)', async configured => {
  h.config.mockReturnValue(configured ? { webhookUrl: 'synthetic-only' } : null);
  const values = {
    customCategories: ['Snacks'], removedDefaultCategories: ['Housing'],
    taxDefaults: { taxRate: 20, contributionsRate: 8, otherDeductions: 0 },
    checkInRemindersEnabled: false, checkInNotificationsEnabled: true,
    moneyAlertPrefs: { connection: true }, splitNotificationPrefs: { 'expense.created': false },
  };
  h.read.mockResolvedValue({ success: true, data: { ...values, bankAccountOrder: ['bank'], splitLastSeenAt: {} } });
  expect(await getSettingsData()).toEqual({
    success: true,
    data: { preferences: values, version: packageJson.version, pushConfigured: configured },
  });
  expect(h.read).toHaveBeenCalledOnce();
});
