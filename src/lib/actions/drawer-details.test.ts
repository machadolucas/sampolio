import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMockAccount, createMockContribution, createMockDebt, createMockInvestment, createMockSnapshot } from '@/test/mocks';
import { getCashAccountDetails } from './accounts';
import { getDebtDetails } from './debts';
import { getInvestmentDetails } from './investments';

const h = vi.hoisted(() => ({
  auth: vi.fn(), accounts: vi.fn(), latest: vi.fn(), investments: vi.fn(), debts: vi.fn(), snapshots: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccounts: h.accounts,
  cachedGetLatestSnapshotsByEntity: h.latest,
  cachedGetInvestmentsWithContributions: h.investments,
  cachedGetDebtsWithDetails: h.debts,
  cachedGetBalanceSnapshots: h.snapshots,
}));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
});
afterEach(() => vi.restoreAllMocks());

it.each([getCashAccountDetails, getInvestmentDetails, getDebtDetails])('checks authentication and rejects supplied scope before reading', async read => {
  h.auth.mockResolvedValueOnce(null);
  expect(await read()).toMatchObject({ success: false, error: 'Unauthorized' });
  expect(await read('sam')).toMatchObject({ success: false, error: 'Invalid request' });
  for (const fetch of [h.accounts, h.latest, h.investments, h.debts, h.snapshots]) expect(fetch).not.toHaveBeenCalled();
});

it('returns active and archived cash rows with their actual balance provenance', async () => {
  const account = createMockAccount({ id: 'cash', startingBalance: 520 });
  const archived = createMockAccount({ id: 'old', isArchived: true, startingBalance: 42 });
  h.accounts.mockResolvedValue([account, archived]);
  h.latest.mockResolvedValue({
    'cash-account:cash': createMockSnapshot({ yearMonth: '2026-02', actualBalance: 0, source: 'bank-sync', balanceAsOf: '2026-02-04' }),
    'debt:old': createMockSnapshot({ entityType: 'debt', actualBalance: -820 }),
  });
  expect(await getCashAccountDetails()).toEqual({ success: true, data: [
    { ...account, latestSnapshotMonth: '2026-02', balance: { amount: 0, source: 'bank', asOf: '2026-02-04' } },
    { ...archived, latestSnapshotMonth: null, balance: { amount: 42, source: 'starting', asOf: archived.startingDate } },
  ] });
  expect(h.auth).toHaveBeenCalledOnce();
  expect(h.accounts).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.latest).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.snapshots).not.toHaveBeenCalled();
});

it('reads investments including inactive contributions without unrelated data', async () => {
  const rows = [
    { ...createMockInvestment({ id: 'fund', currentValuation: 0 }), contributions: [createMockContribution({ isActive: false })] },
    { ...createMockInvestment({ id: 'archived', isArchived: true }), contributions: [] },
  ];
  h.investments.mockResolvedValue(rows);
  h.latest.mockResolvedValue({
    'investment:fund': createMockSnapshot({ entityType: 'investment', yearMonth: '2026-04', actualBalance: 0 }),
    'debt:archived': createMockSnapshot({ entityType: 'debt', actualBalance: -820 }),
  });
  expect(await getInvestmentDetails()).toEqual({ success: true, data: [
    { ...rows[0], latestOpening: { yearMonth: '2026-04', actualBalance: 0 } },
    { ...rows[1], latestOpening: null },
  ] });
  expect(h.latest).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.auth).toHaveBeenCalledOnce();
  expect(h.investments).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.debts).not.toHaveBeenCalled();
  expect(h.snapshots).not.toHaveBeenCalled();
});

it('keeps the last tied debt anchor and the largest historic principal without sending history', async () => {
  const debts = ['first', 'second'].map(id => ({
    ...createMockDebt({ id, initialPrincipal: 200 }), referenceRates: [], extraPayments: [],
  }));
  const snapshot = createMockSnapshot({
    entityType: 'debt', entityId: 'first', yearMonth: '2026-04', actualBalance: -100, expectedBalance: -210,
  });
  const last = { ...snapshot, id: 'tie', actualBalance: 0 };
  h.debts.mockResolvedValue(debts);
  h.snapshots.mockResolvedValue([
    snapshot, last, { ...snapshot, id: 'old', yearMonth: '2026-01', expectedBalance: -900 },
    { ...snapshot, entityType: 'investment', yearMonth: '2026-05', actualBalance: 2000 },
    { ...snapshot, entityId: 'removed', actualBalance: -3000 },
  ]);
  expect(await getDebtDetails()).toEqual({ success: true, data: [
    { ...debts[0], latestSnapshot: last, principalBase: 900 },
    { ...debts[1], latestSnapshot: null, principalBase: 200 },
  ] });
  expect(h.auth).toHaveBeenCalledOnce();
  expect(h.debts).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.snapshots).toHaveBeenCalledExactlyOnceWith('alex');
  expect(h.investments).not.toHaveBeenCalled();
});

it('never returns partial lists on a failed dependency', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.accounts.mockResolvedValue([createMockAccount()]);
  h.debts.mockResolvedValue([]);
  h.latest.mockRejectedValue(new Error('unavailable'));
  h.investments.mockRejectedValue(new Error('unavailable'));
  h.snapshots.mockRejectedValue(new Error('unavailable'));
  for (const read of [getCashAccountDetails, getInvestmentDetails, getDebtDetails]) {
    const result = await read();
    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
  }
});
