import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createMockContribution, createMockDebt, createMockInvestment } from '@/test/mocks';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { DebtExtraPayment, DebtReferenceRate } from '@/types';
import { cachedGetDebtsWithDetails, cachedGetInvestmentsWithContributions, cachedGetWealthData } from './cached';
import { getDebts, getDebtsWithDetails, getExtraPayments, getReferenceRates } from './debts';
import { getContributions, getInvestmentAccounts, getInvestmentsWithContributions } from './investments';
import { closeDb } from './sqlite/client';
import { putDoc } from './sqlite/docs';
import { debt, debtExtraPayment, debtReferenceRate, investment, investmentContribution } from './sqlite/schema';

const { cacheTag } = vi.hoisted(() => ({ cacheTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag, cacheLife: vi.fn() }));

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { temp = useTempDataDir('sampolio-drawer-details-'); });
afterAll(() => { closeDb(); temp.cleanup(); });

const older = '2026-01-01T00:00:00.000Z';
const newer = '2026-02-01T00:00:00.000Z';

it('matches individual investment reads including archived accounts, inactive entries and sort ties', async () => {
  for (const [userId, id, createdAt, isArchived] of [
    ['alex', 'active-b', newer, false],
    ['alex', 'archived', older, true],
    ['alex', 'active-a', newer, false],
    ['sam', 'active-a', newer, false],
  ] as const) {
    putDoc(investment, { userId, id }, createMockInvestment({ userId, id, createdAt, isArchived }));
  }
  for (const [userId, investmentId, id, createdAt, isActive] of [
    ['alex', 'active-a', 'tied-b', newer, false],
    ['alex', 'active-a', 'older', older, true],
    ['alex', 'active-a', 'tied-a', newer, true],
    ['alex', 'archived', 'archived-child', older, true],
    ['alex', 'missing', 'orphan', newer, true],
    ['sam', 'active-a', 'other-owner', newer, true],
  ] as const) {
    putDoc(investmentContribution, { userId, investmentId, id }, createMockContribution({
      id, investmentAccountId: 'stale-parent', createdAt, isActive,
    }));
  }

  const rows = await getInvestmentsWithContributions('alex');
  expect(rows).toEqual(await Promise.all((await getInvestmentAccounts('alex')).map(async account => ({
    ...account, contributions: await getContributions('alex', account.id),
  }))));
  expect(rows.map(row => row.id)).toEqual(['active-a', 'active-b', 'archived']);
  expect(rows.map(row => row.contributions.map(child => child.id))).toEqual([
    ['tied-a', 'tied-b', 'older'], [], ['archived-child'],
  ]);
  expect(rows[0].contributions[1].isActive).toBe(false);
  expect(rows[2].isArchived).toBe(true);
  expect(await cachedGetInvestmentsWithContributions('alex')).toEqual(rows);
  expect(cacheTag).toHaveBeenLastCalledWith('all-data', 'user:alex', 'user:alex:investments');
  expect((await cachedGetWealthData('alex')).investments).toEqual(rows);
  expect((await getInvestmentsWithContributions('sam'))[0].contributions.map(child => child.id)).toEqual(['other-owner']);
});

it('matches individual debt detail reads including archived debts and sorted schedules', async () => {
  for (const [userId, id, createdAt, isArchived] of [
    ['alex', 'newest', newer, false],
    ['alex', 'active', older, false],
    ['alex', 'archived', older, true],
    ['sam', 'active', newer, false],
  ] as const) {
    putDoc(debt, { userId, id }, createMockDebt({ userId, id, createdAt, isArchived }));
  }
  for (const [userId, debtId, id, month] of [
    ['alex', 'active', 'a-later', '2026-03'],
    ['alex', 'active', 'tied-b', '2026-02'],
    ['alex', 'active', 'tied-a', '2026-02'],
    ['alex', 'archived', 'archived-child', '2026-01'],
    ['alex', 'missing', 'orphan', '2026-01'],
    ['sam', 'active', 'other-owner', '2026-01'],
  ] as const) {
    const keys = { userId, debtId, id };
    putDoc(debtReferenceRate, keys, {
      id, debtId: 'stale-parent', yearMonth: month, rate: 3, createdAt: older,
    } satisfies DebtReferenceRate);
    putDoc(debtExtraPayment, keys, {
      id, debtId: 'stale-parent', date: month, amount: 25, note: 'Extra payment', createdAt: older,
    } satisfies DebtExtraPayment);
  }

  const rows = await getDebtsWithDetails('alex');
  expect(rows).toEqual(await Promise.all((await getDebts('alex')).map(async item => ({
    ...item, referenceRates: await getReferenceRates('alex', item.id), extraPayments: await getExtraPayments('alex', item.id),
  }))));
  expect(rows.map(row => row.id)).toEqual(['newest', 'active', 'archived']);
  const childIds = [[], ['tied-a', 'tied-b', 'a-later'], ['archived-child']];
  expect(rows.map(row => row.referenceRates.map(child => child.id))).toEqual(childIds);
  expect(rows.map(row => row.extraPayments.map(child => child.id))).toEqual(childIds);
  expect(rows[2].isArchived).toBe(true);
  expect(await cachedGetDebtsWithDetails('alex')).toEqual(rows);
  expect(cacheTag).toHaveBeenLastCalledWith('all-data', 'user:alex', 'user:alex:debts');
  expect((await cachedGetWealthData('alex')).debts).toEqual(rows);

  const [other] = await getDebtsWithDetails('sam');
  expect(other.referenceRates.map(child => child.id)).toEqual(['other-owner']);
  expect(other.extraPayments.map(child => child.id)).toEqual(['other-owner']);
});
