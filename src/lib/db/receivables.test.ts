import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { calculateReceivableProjection } from '@/lib/wealth-projection';
import { closeDb } from './sqlite/client';
import { restoreFromTrash } from './trash';
import { readUserDataForExport, writeUserDataFromExport } from './data-transfer';
import { deleteBalanceSnapshot, getLatestSnapshot, saveMonthlyCheckIn } from './reconciliation';
import {
  createReceivable, createRepayment, deleteReceivable, deleteRepayment, getReceivableById, getReceivables,
  getReceivableDetails, getRepayments, ReceivableConflictError, updateReceivable,
} from './receivables';
import {
  createRepayment as recordPayment, getReceivableDetails as drawer, updateReceivable as edit,
} from '@/lib/actions/receivables';
import { cachedGetReceivableIdentities, cachedGetWealthData } from './cached';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), tag: vi.fn(), cacheTag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: mocks.tag }));
vi.mock('next/cache', () => ({ cacheTag: mocks.cacheTag, cacheLife: vi.fn() }));

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { temp = useTempDataDir('sampolio-receivable-'); });
afterAll(() => { closeDb(); temp.cleanup(); });

const month = getCurrentYearMonth();
const previous = addMonths(month, -1);
const start = addMonths(month, -4);
const loan = { name: 'Loan to Sam', currency: 'EUR' as const, initialPrincipal: 1000, startDate: start, expectedMonthlyRepayment: 50 };

describe('posted receivable balances', () => {
  it('agrees across check-in, Overview, drawer, edit, forecast, backup, restore and Undo', async () => {
    const uid = 'alex';
    mocks.auth.mockResolvedValue({ user: { id: uid } });
    const { id } = await createReceivable(uid, loan);
    await createRepayment(uid, id, { date: start, amount: 100 });
    const checkIn = (date: string, actualBalance: number) => saveMonthlyCheckIn(uid, date, [{
      entityType: 'receivable', entityId: id, currency: 'EUR', expectedBalance: 900, actualBalance,
    }]);
    await checkIn(previous, 720);
    await createRepayment(uid, id, { date: previous, amount: 30 });
    const posted = await createRepayment(uid, id, { date: previous, amount: 20 });
    const result = await recordPayment(id, { date: month, amount: 40, currency: 'EUR', description: 'Final transfer' });
    expect(result.success).toBe(true);
    expect(mocks.tag.mock.calls.flat()).toEqual([`user:alex:receivable:${id}:repayments`, 'user:alex:receivables']);
    expect((await getReceivables(uid))[0].currentBalance).toBe(630);
    expect((await getReceivableById(uid, id, previous))?.currentBalance).toBe(670);
    expect((await drawer()).data?.[0]).toMatchObject({ currentBalance: 630, openingMonth: previous, hasCheckIns: true });
    const [item] = (await cachedGetWealthData(uid)).receivables;
    expect(item.currentBalance).toBe(630);
    expect(item.repayments.at(-1)?.description).toBe('Final transfer');
    expect(item.repayments.at(-1)).not.toHaveProperty('currency');
    for (const call of mocks.cacheTag.mock.calls) {
      expect(call).toEqual(expect.arrayContaining(['user:alex:reconciliation', 'user:alex:receivables']));
    }
    const opening = await getLatestSnapshot(uid, 'receivable', id);
    expect(calculateReceivableProjection(item, item.repayments, month, month, opening)[0]).toMatchObject({
      startingBalance: 670, endingBalance: 630, repayments: 40,
    });
    expect((await updateReceivable(uid, id, { initialPrincipal: 1100 }))?.currentBalance).toBe(630);
    const entities = await readUserDataForExport(uid);
    expect(entities.receivables[0]).toMatchObject({ currentBalance: 630, repayments: item.repayments });
    expect(entities.receivables[0]).not.toHaveProperty('openingMonth');
    await writeUserDataFromExport('sam', {
      format: 'sampolio-export', version: 3, userId: uid, exportedAt: new Date().toISOString(), entities, notIncluded: [],
    }, 'replace');
    expect((await getReceivableById('sam', id))?.currentBalance).toBe(630);
    const undoId = await deleteRepayment(uid, id, posted.id);
    expect((await getReceivableById(uid, id))?.currentBalance).toBe(650);
    restoreFromTrash(uid, undoId!);
    expect((await getReceivableById(uid, id))?.currentBalance).toBe(630);
    await checkIn(previous, 700);
    await checkIn(start, 850);
    expect((await getReceivableById(uid, id))?.currentBalance).toBe(610);
    await deleteBalanceSnapshot(uid, opening!.id);
    expect((await getReceivableById(uid, id))?.currentBalance).toBe(660);
    expect((await getReceivableById('sam', id))?.currentBalance).toBe(630);
  });

  it('does not lend money before the start month or apply forecast payments to actuals', async () => {
    const uid = 'future';
    const future = addMonths(month, 1);
    const { id, currentBalance } = await createReceivable(uid, { ...loan, startDate: future });
    expect(currentBalance).toBe(0);
    expect((await getReceivables(uid))[0].currentBalance).toBe(0);
    expect((await getReceivableById(uid, id, future))?.currentBalance).toBe(1000);
  });

  it('rejects invalid and stale submissions before writing and keeps history attached to its terms', async () => {
    const uid = 'terms';
    const { id } = await createReceivable(uid, loan);
    const payment = { date: month, amount: 50 };
    for (const date of ['2025-13', addMonths(start, -1), addMonths(month, 1)]) {
      await expect(createRepayment(uid, id, { ...payment, date })).rejects.toThrow(ReceivableConflictError);
    }
    await expect(createRepayment('other', id, payment)).rejects.toThrow(ReceivableConflictError);
    await expect(createRepayment(uid, id, { ...payment, currency: 'USD' })).rejects.toThrow(ReceivableConflictError);
    await updateReceivable(uid, id, { isArchived: true });
    await expect(createRepayment(uid, id, payment)).rejects.toThrow(ReceivableConflictError);
    expect(await getRepayments(uid, id)).toEqual([]);
    await updateReceivable(uid, id, { isArchived: false });
    await createRepayment(uid, id, { ...payment, date: previous });
    await expect(updateReceivable(uid, id, { currency: 'USD' })).rejects.toThrow(ReceivableConflictError);
    await expect(updateReceivable(uid, id, { startDate: month })).rejects.toThrow(ReceivableConflictError);
    await deleteReceivable(uid, id);
    await expect(createRepayment(uid, id, payment)).rejects.toThrow(ReceivableConflictError);
    expect(await getRepayments(uid, id)).toEqual([]);
  });

  it('keeps archive patches partial and accepts explicit clears through the authenticated action', async () => {
    const uid = 'edits';
    const { id } = await createReceivable(uid, {
      ...loan, note: 'Old note', description: 'Old description', hasInterest: true, annualInterestRate: 7,
    });
    mocks.auth.mockResolvedValue(null);
    expect((await drawer()).success).toBe(false);
    expect((await edit(id, { isArchived: true })).success).toBe(false);
    mocks.auth.mockResolvedValue({ user: { id: uid } });
    expect((await edit(id, { startDate: '2026-00' })).success).toBe(false);
    expect((await edit(id, { isArchived: true })).data).toMatchObject({ expectedMonthlyRepayment: 50, note: 'Old note' });
    expect((await recordPayment(id, { date: month, amount: 5 })).error).toMatch(/reopen/i);
    const cleared = await edit(id, { isArchived: false, note: '', description: '', hasInterest: false, expectedMonthlyRepayment: 0 });
    expect(cleared.success).toBe(true);
    const [item] = await getReceivableDetails(uid);
    for (const field of ['note', 'description', 'annualInterestRate', 'expectedMonthlyRepayment']) {
      expect(item).not.toHaveProperty(field);
    }
    expect(calculateReceivableProjection(item, [], month, month)[0].endingBalance).toBe(1000);
  });
});

it('keeps the name-only search read scoped to the owner and the receivables cache tag', async () => {
  const { id } = await createReceivable('search-owner', loan);
  await createReceivable('search-other', { ...loan, name: 'Other loan' });
  await createRepayment('search-owner', id, { date: start, amount: 125 });
  mocks.cacheTag.mockClear();
  expect(await cachedGetReceivableIdentities('search-owner')).toEqual([
    { id, name: loan.name, isArchived: false },
  ]);
  expect(mocks.cacheTag).toHaveBeenCalledWith('all-data', 'user:search-owner', 'user:search-owner:receivables');
});
