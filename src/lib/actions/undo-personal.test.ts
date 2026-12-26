import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb, getSqlite } from '@/lib/db/sqlite/client';
import { getDoc, putDoc } from '@/lib/db/sqlite/docs';
import { plannedItem, recurringItem, salaryConfig, taxedIncome } from '@/lib/db/sqlite/schema';
import { getTrashEntry, moveToTrash } from '@/lib/db/trash';
import { createSalaryConfig, deleteSalaryConfig } from '@/lib/db/salary-configs';
import { createTaxedIncome } from '@/lib/db/taxed-income';
import { undoDelete } from './undo';

const h = vi.hoisted(() => ({ tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: 'alex' } }) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));
vi.mock('./split-groups', () => ({ restoreSplitExpense: vi.fn() }));

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-undo-personal-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => h.tag.mockClear());

describe('personal Undo conflicts', () => {
  it('keeps the whole entry when a related row has been recreated by a backup', async () => {
    const rent = { userId: 'alex', accountId: 'cash', id: 'rent' };
    const change = { ...rent, id: 'change' };
    putDoc(recurringItem, rent, { name: 'Rent', amount: 800 });
    putDoc(plannedItem, change, { amount: 810 });
    const id = moveToTrash('alex', 'Rent', [
      { table: recurringItem, where: rent }, { table: plannedItem, where: change },
    ])!;
    putDoc(plannedItem, change, { amount: 850 });
    expect(await undoDelete(id)).toMatchObject({ success: false, error: expect.stringMatching(/already exists/) });
    expect(getDoc(recurringItem, rent)).toBeNull();
    expect(getDoc(plannedItem, change)).toEqual({ amount: 850 });
    expect(getTrashEntry('alex', id)?.rows).toHaveLength(2);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('protects another edit to the same month even when its id differs', async () => {
    const key = { userId: 'alex', accountId: 'bank', id: 'first' };
    const edit = { isRecurringOverride: true, scheduledDate: '2026-03', linkedRecurringItemId: 'rent' };
    putDoc(plannedItem, key, { ...edit, amount: 820 });
    const id = moveToTrash('alex', 'Cleanup batch', [{ table: plannedItem, where: key }])!;
    putDoc(plannedItem, { ...key, id: 'second' }, { ...edit, amount: 830 });
    expect((await undoDelete(id)).success).toBe(false);
    expect(getDoc(plannedItem, key)).toBeNull();
    expect(getTrashEntry('alex', id)).not.toBeNull();
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('rolls back the salary and preserves Undo when linked tax calculations cannot be saved', async () => {
    const accountId = 'salary';
    const salary = await createSalaryConfig('alex', {
      accountId, name: 'Pay', grossSalary: 3000, taxRate: 25, contributionsRate: 10,
      otherDeductions: 0, isActive: true, startDate: '2026-01', isLinkedToRecurring: false,
    });
    const linked = await createTaxedIncome('alex', accountId, {
      accountId, name: 'Bonus', grossAmount: 1000, useSalaryTaxSettings: true, kind: 'one-off', scheduledDate: '2026-06',
    });
    const id = (await deleteSalaryConfig('alex', accountId, salary.id))!;
    const incomeKey = { userId: 'alex', accountId, id: linked.id };
    putDoc(taxedIncome, incomeKey, { ...linked, netAmount: 600 });
    getSqlite().exec("CREATE TEMP TRIGGER fail_tax BEFORE UPDATE ON taxed_income BEGIN SELECT RAISE(ABORT, 'test'); END");
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await undoDelete(id)).success).toBe(false);
      expect(getDoc(salaryConfig, { userId: 'alex', accountId, id: salary.id })).toBeNull();
      expect(getTrashEntry('alex', id)).not.toBeNull();
      expect(h.tag).not.toHaveBeenCalled();
    } finally {
      getSqlite().exec('DROP TRIGGER fail_tax');
      log.mockRestore();
    }
    expect((await undoDelete(id)).success).toBe(true);
    expect(getDoc(taxedIncome, incomeKey)).toMatchObject({ netAmount: 650 });
    expect(getTrashEntry('alex', id)).toBeNull();
  });
});
