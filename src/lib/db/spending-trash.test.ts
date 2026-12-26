import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from './sqlite/client';
import { goal, plannedItem, recurringItem } from './sqlite/schema';
import { claimAlert, pruneAlertLog, releaseAlert } from './alert-log';
import { createGoal, getGoals } from './goals';
import { createPlannedItem, getPlannedItems } from './planned-items';
import { createRecurringItem, getRecurringItems } from './recurring-items';
import {
  deleteMerchantRule, deleteTransactionCategoriesForAccount, getMerchantRules, getTransactionCategories,
  setMerchantRule, setTransactionCategory,
} from './spending';
import { getTrashEntry, listTrash, moveToTrash, pruneTrash, restoreFromTrash, TRASH_RETENTION_MS } from './trash';
import { deleteAllUserData, deleteUserDataGroups } from './user-data';
import { readUserDataForExport, writeUserDataFromExport } from './data-transfer';
import type { DataExport } from '@/lib/schemas/data-transfer.schema';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-spending-test-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });

describe('spending choices', () => {
  it('keeps one rule per shop and per user', async () => {
    const first = await setMerchantRule('alex', { merchantKey: 'prisma', merchantName: 'Prisma', category: 'Shopping' });
    const second = await setMerchantRule('alex', { merchantKey: 'prisma', merchantName: 'Prisma', category: 'Food & Groceries' });
    expect(second.id).toBe(first.id);
    expect((await getMerchantRules('alex')).map((r) => r.category)).toEqual(['Food & Groceries']);
    expect(await getMerchantRules('sam')).toEqual([]);
    expect(await deleteMerchantRule('sam', first.id)).toBe(false);
    expect(await deleteMerchantRule('alex', first.id)).toBe(true);
  });

  it('stores, replaces and clears the category of one transaction', async () => {
    await setTransactionCategory('alex', 'link-1', 'tx-1', 'Pets');
    await setTransactionCategory('alex', 'link-1', 'tx-1', 'Travel');
    await setTransactionCategory('alex', 'link-2', 'tx-2', 'Pets');
    expect((await getTransactionCategories('alex')).map((c) => [c.txId, c.category])).toEqual([['tx-1', 'Travel'], ['tx-2', 'Pets']]);
    await setTransactionCategory('alex', 'link-1', 'tx-1', null);
    await deleteTransactionCategoriesForAccount('alex', 'link-2');
    expect(await getTransactionCategories('alex')).toEqual([]);
  });

  it('travels in a backup, and an older backup leaves the rules alone', async () => {
    await setMerchantRule('backup', { merchantKey: 'alepa', merchantName: 'Alepa', category: 'Food & Groceries' });
    const entities = await readUserDataForExport('backup');
    expect(entities.merchantRules).toHaveLength(1);
    const file = (over: Partial<DataExport['entities']>): DataExport => ({
      format: 'sampolio-export', version: 3, exportedAt: '', userId: 'backup', notIncluded: [], entities: { ...entities, ...over },
    });
    await writeUserDataFromExport('restored', file({}), 'replace');
    expect((await getMerchantRules('restored'))[0]).toMatchObject({ merchantKey: 'alepa', userId: 'restored' });
    await writeUserDataFromExport('restored', file({ merchantRules: undefined }), 'replace');
    expect(await getMerchantRules('restored')).toHaveLength(1);
    await writeUserDataFromExport('restored', file({ merchantRules: [] }), 'replace');
    expect(await getMerchantRules('restored')).toEqual([]);
  });
});

describe('alert log', () => {
  it('lets each alert through once until it is released or expires', () => {
    const now = new Date('2026-12-24T10:00:00Z');
    expect(claimAlert('alex', 'consent-1', now)).toBe(true);
    expect(claimAlert('alex', 'consent-1', now)).toBe(false);
    expect(claimAlert('sam', 'consent-1', now)).toBe(true);
    releaseAlert('alex', 'consent-1');
    expect(claimAlert('alex', 'consent-1', now)).toBe(true);
    expect(pruneAlertLog('alex', new Date('2027-01-24T10:00:00Z'))).toBe(0);
    expect(pruneAlertLog('alex', new Date('2028-03-24T10:00:00Z'))).toBe(1);
  });
});

describe('trash', () => {
  const userId = 'undo-user';
  const accountId = 'account-1';

  it('puts back every related row exactly as it was', async () => {
    const rent = await createRecurringItem(userId, { accountId, type: 'expense', name: 'Rent', amount: 900, frequency: 'monthly', startDate: '2026-01' });
    const change = await createPlannedItem(userId, { accountId, type: 'expense', kind: 'one-off', name: 'Rent', amount: 950, scheduledDate: '2026-05' });
    const id = moveToTrash(userId, 'Rent', [
      { table: recurringItem, where: { accountId, id: rent.id } },
      { table: plannedItem, where: { accountId, id: change.id } },
    ])!;
    expect(await getRecurringItems(userId, accountId)).toEqual([]);
    expect(await getPlannedItems(userId, accountId)).toEqual([]);

    expect(restoreFromTrash(userId, id)?.sort()).toEqual(['planned_item', 'recurring_item']);
    expect(await getRecurringItems(userId, accountId)).toEqual([rent]);
    expect(await getPlannedItems(userId, accountId)).toEqual([change]);
    expect(restoreFromTrash(userId, id)).toBeNull(); // once
  });

  it("never touches or restores another user's data", async () => {
    const mine = await createGoal(userId, { name: 'Mine', targetAmount: 1, currency: 'EUR', trackingMethod: 'manual' });
    expect(moveToTrash('intruder', 'x', [{ table: goal, where: { id: mine.id } }])).toBeNull();
    expect(moveToTrash('intruder', 'x', [{ table: goal, where: { userId, id: mine.id } }])).toBeNull();
    expect(await getGoals(userId)).toHaveLength(1);
    const id = moveToTrash(userId, 'Mine', [{ table: goal, where: { id: mine.id } }])!;
    expect(restoreFromTrash('intruder', id)).toBeNull();
    expect(getTrashEntry(userId, id)?.label).toBe('Mine');
  });

  it('expires after a day and is pruned', async () => {
    const [entry] = listTrash(userId);
    const later = new Date(Date.parse(entry.deletedAt) + TRASH_RETENTION_MS);
    expect(getTrashEntry(userId, entry.id, new Date(later.getTime() - 1))).not.toBeNull();
    expect(restoreFromTrash(userId, entry.id, later)).toBeNull();
    expect(pruneTrash()).toBe(0);
    expect(pruneTrash(later)).toBeGreaterThan(0);
    expect(listTrash(userId)).toEqual([]);
  });
});

it('"Start fresh" and account deletion remove the new tables too', async () => {
  const fill = async (id: string) => {
    await setMerchantRule(id, { merchantKey: 'k', merchantName: 'K', category: 'Pets' });
    await setTransactionCategory(id, 'link', 'tx', 'Pets');
    claimAlert(id, 'a');
    const g = await createGoal(id, { name: 'G', targetAmount: 1, currency: 'EUR', trackingMethod: 'manual' });
    moveToTrash(id, 'G', [{ table: goal, where: { id: g.id } }]);
  };
  const isEmpty = async (id: string) =>
    (await getMerchantRules(id)).length + (await getTransactionCategories(id)).length + listTrash(id).length === 0 && claimAlert(id, 'a');
  await fill('fresh');
  deleteUserDataGroups('fresh', ['bank', 'spendingRules', 'housekeeping']);
  expect(await isEmpty('fresh')).toBe(true);
  await fill('gone');
  deleteAllUserData('gone');
  expect(await isEmpty('gone')).toBe(true);
});
