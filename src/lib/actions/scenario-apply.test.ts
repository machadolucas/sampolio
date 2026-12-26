import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { archiveAccount, createAccount, deleteAccount, updateAccount } from '@/lib/db/accounts';
import { createPlannedItem, getPlannedItems, updatePlannedItem } from '@/lib/db/planned-items';
import { createRecurringItem, getRecurringItems, updateRecurringItem } from '@/lib/db/recurring-items';
import { createSalaryConfig } from '@/lib/db/salary-configs';
import { closeDb } from '@/lib/db/sqlite/client';
import { restoreFromTrash } from '@/lib/db/trash';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import type { ScenarioChangeReview } from '@/lib/scenario-utils';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { RecurringItem } from '@/types';
import { applyScenarioChange } from './scenario-apply';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));

const userId = 'alex';
const month = getCurrentYearMonth();
const nextMonth = addMonths(month, 1);
const lastMonth = addMonths(month, -1);
let temp: ReturnType<typeof useTempDataDir>;
let accountId: string;

function review(mod: ScenarioChangeReview['mod'], target?: ScenarioChangeReview['target']): ScenarioChangeReview {
  return { accountId, currency: 'EUR', month, mod, target };
}

function recurringReview(item: RecurringItem): ScenarioChangeReview {
  return review({ type: 'remove-item', itemId: item.id }, {
    kind: 'recurring', name: item.name, amount: item.amount, updatedAt: item.updatedAt, startMonth: item.startDate, once: false,
  });
}

function createBill(startDate = lastMonth) {
  return createRecurringItem(userId, {
    accountId, name: 'Monthly bill', type: 'expense', amount: 25, frequency: 'monthly', startDate,
  });
}

beforeAll(() => {
  closeDb();
  temp = useTempDataDir('sampolio-scenario-apply-');
});

afterAll(() => {
  closeDb();
  temp.cleanup();
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: userId, name: 'Alex', email: 'alex@example.com', role: 'user' } });
  const account = await createAccount(userId, {
    name: 'Everyday', currency: 'EUR', startingBalance: 0, startingDate: lastMonth, planningHorizonMonths: 12,
  });
  accountId = account.id;
});

it('retries an identical recurring addition without inserting a second row or overwriting conflicting terms', async () => {
  const changeId = uuidv4();
  const mod = { type: 'add-expense', changeId, name: 'Monthly fee', amount: 12 } as const;
  expect(await applyScenarioChange(review(mod))).toEqual({ success: true, data: { undoId: null } });
  expect(await applyScenarioChange(review(mod))).toEqual({ success: true, data: { undoId: null } });
  expect((await applyScenarioChange(review({ ...mod, amount: 15 }))).success).toBe(false);
  expect((await applyScenarioChange(review({ ...mod, isOneOff: true, scheduledDate: nextMonth }))).success).toBe(false);
  expect(await getRecurringItems(userId, accountId)).toEqual([
    expect.objectContaining({ id: changeId, name: 'Monthly fee', amount: 12, startDate: month }),
  ]);
  expect(await getPlannedItems(userId, accountId)).toEqual([]);
  expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:recurring`);
});

it('retries an identical one-off addition and gives Undo for a reviewed removal', async () => {
  const changeId = uuidv4();
  const addition = review({ type: 'add-expense', changeId, name: 'New sofa', amount: 200, isOneOff: true, scheduledDate: nextMonth });
  expect((await applyScenarioChange(addition)).success).toBe(true);
  expect((await applyScenarioChange(addition)).success).toBe(true);
  const items = await getPlannedItems(userId, accountId);
  expect(items).toHaveLength(1);
  const [item] = items;

  const result = await applyScenarioChange(review({ type: 'remove-item', itemId: item.id }, {
    kind: 'planned', name: item.name, amount: item.amount, updatedAt: item.updatedAt, startMonth: nextMonth, once: true,
  }));
  expect(result).toEqual({ success: true, data: { undoId: expect.any(String) } });
  expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:planned`);
  expect(await getPlannedItems(userId, accountId)).toEqual([]);
  restoreFromTrash(userId, result.data!.undoId!);
  expect(await getPlannedItems(userId, accountId)).toEqual([item]);
});

it('ends an ongoing series, deactivates a future recurring item and changes a reviewed base amount', async () => {
  const ongoing = await createBill();
  const later = await createBill(nextMonth);
  const adjusted = await createBill();
  expect((await applyScenarioChange(recurringReview(ongoing))).success).toBe(true);
  expect((await applyScenarioChange(recurringReview(later))).success).toBe(true);
  expect((await applyScenarioChange({
    ...recurringReview(adjusted), mod: { type: 'modify-amount', itemId: adjusted.id, newAmount: 34 },
  })).success).toBe(true);
  expect(await getRecurringItems(userId, accountId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: ongoing.id, endDate: month, isActive: true }),
    expect.objectContaining({ id: later.id, isActive: false }),
    expect.objectContaining({ id: adjusted.id, startDate: lastMonth, amount: 34 }),
  ]));
});

it('protects an edited amount and a rescheduled planned series from a stale review', async () => {
  const bill = await createBill();
  await updateRecurringItem(userId, accountId, bill.id, { amount: 70 });
  expect((await applyScenarioChange(recurringReview(bill))).error).toMatch(/has changed/);
  const series = await createPlannedItem(userId, {
    accountId, name: 'Gym', type: 'expense', amount: 35, kind: 'repeating', frequency: 'monthly', firstOccurrence: nextMonth,
  });
  const rescheduled = await updatePlannedItem(userId, accountId, series.id, { firstOccurrence: lastMonth });
  expect((await applyScenarioChange(review({ type: 'remove-item', itemId: series.id }, {
    kind: 'planned', name: series.name, amount: series.amount, updatedAt: series.updatedAt, startMonth: nextMonth, once: false,
  }))).error).toMatch(/has changed/);
  expect(await getRecurringItems(userId, accountId)).toEqual([expect.objectContaining({ id: bill.id, amount: 70 })]);
  expect(await getPlannedItems(userId, accountId)).toEqual([rescheduled]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('rejects a stale month, another owner, changed denomination, and archived or deleted parent', async () => {
  const bill = await createBill();
  const request = recurringReview(bill);
  vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'sam', name: 'Sam', email: 'sam@example.com', role: 'user' } });
  expect((await applyScenarioChange(request)).error).toMatch(/no longer active/);
  expect((await applyScenarioChange({ ...request, month: lastMonth })).error).toMatch(/month has changed/);
  await updateAccount(userId, accountId, { currency: 'USD' });
  expect((await applyScenarioChange(request)).error).toMatch(/currency has changed/);
  await archiveAccount(userId, accountId);
  expect((await applyScenarioChange({ ...request, currency: 'USD' })).error).toMatch(/no longer active/);
  await deleteAccount(userId, accountId);
  expect((await applyScenarioChange({ ...request, currency: 'USD' })).error).toMatch(/no longer active/);
  expect(await getRecurringItems(userId, accountId)).toEqual([bill]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('requires a valid change ID for additions and blocks linked salary edits from the ordinary item path', async () => {
  const request = review({ type: 'add-income', name: 'Raise', amount: 100 });
  expect((await applyScenarioChange(request)).success).toBe(false);
  expect((await applyScenarioChange({ ...request, mod: { ...request.mod, changeId: 'not-a-uuid' } })).success).toBe(false);
  vi.mocked(auth).mockResolvedValueOnce(null);
  expect((await applyScenarioChange(request)).error).toBe('Unauthorized');
  const salary = await createSalaryConfig(userId, {
    accountId, name: 'Salary', grossSalary: 3000, taxRate: 15, contributionsRate: 10, startDate: lastMonth, isLinkedToRecurring: true,
  });
  const [pay] = await getRecurringItems(userId, accountId);
  expect(pay.id).toBe(salary.linkedRecurringItemId);
  expect((await applyScenarioChange(recurringReview(pay))).error).toMatch(/salary form/);
  expect(await getRecurringItems(userId, accountId)).toEqual([pay]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('rejects inactive and ended series, overrides and past one-off events even when the review matches', async () => {
  const inactive = (await updateRecurringItem(userId, accountId, (await createBill()).id, { isActive: false }))!;
  const ended = (await updateRecurringItem(userId, accountId, (await createBill()).id, { endDate: lastMonth }))!;
  expect((await applyScenarioChange(recurringReview(inactive))).success).toBe(false);
  expect((await applyScenarioChange(recurringReview(ended))).success).toBe(false);

  const override = await createPlannedItem(userId, {
    accountId, name: 'Override', type: 'expense', amount: 9, kind: 'one-off', scheduledDate: nextMonth,
    isRecurringOverride: true, linkedRecurringItemId: ended.id,
  });
  expect((await applyScenarioChange(review({ type: 'remove-item', itemId: override.id }, {
    kind: 'planned', name: override.name, amount: override.amount, updatedAt: override.updatedAt, startMonth: nextMonth, once: true,
  }))).success).toBe(false);
  expect((await applyScenarioChange(review({
    type: 'add-income', name: 'Extra', amount: 55, changeId: uuidv4(), isOneOff: true, scheduledDate: lastMonth,
  }))).success).toBe(false);
  expect(await getPlannedItems(userId, accountId)).toEqual([override]);
  expect(updateTag).not.toHaveBeenCalled();
});
