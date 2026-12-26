import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const viewer = vi.hoisted(() => ({ id: 'alex' }));
vi.mock('@/lib/auth', () => ({ auth: async () => viewer.id ? { user: { id: viewer.id } } : null }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/wealth-inputs', () => ({
  gatherWealthWithHistory: async () => ({ wealth: { accounts: [{ currency: 'EUR' }], cashProjections: {} }, historyByCurrency: {} }),
  WealthInputError: class extends Error {},
}));
vi.mock('@/lib/wealth-assembly', () => ({ getWealthCurrencies: () => ['EUR'], assembleWealthProjection: () => ({ months: [] }) }));
vi.mock('@/lib/spending-inputs', () => ({ gatherSpending: vi.fn(async () => ({ entries: [] })) }));
vi.mock('@/lib/db/split-groups', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/split-groups')>();
  return { ...actual, getSplitReportWindow: vi.fn(actual.getSplitReportWindow) };
});
vi.mock('@/lib/db/cached', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/cached')>();
  return {
    ...actual,
    cachedGetSplitGroupsForUser: vi.fn(actual.cachedGetSplitGroupsForUser),
    cachedGetSplitGroupById: vi.fn(actual.cachedGetSplitGroupById),
  };
});

import { cachedGetSplitGroupsForUser, cachedGetSplitGroupById } from '@/lib/db/cached';
import { closeDb } from '@/lib/db/sqlite/client';
import { addExpense, createSplitGroup, updateSplitGroup, getSplitNetAfterMonth, getSplitReportWindow } from '@/lib/db/split-groups';
import { getMySplitGroups, getSplitActivity, getSplitInsights } from './split-groups';
import { getSplitGroupPage, getSplitListData } from './split-page';
import { getRecapData } from './recap';
import { gatherSpending } from '@/lib/spending-inputs';
import type { Currency, SplitGroup } from '@/types';

let tmp: ReturnType<typeof useTempDataDir>;
let euro: SplitGroup;
let dollar: SplitGroup;
const create = (currency: Currency) => createSplitGroup(
  { userId: 'alex', email: 'alex@example.com', name: 'Alex' }, { name: currency, currency },
  [{ userId: 'sam', email: 'sam@example.com', name: 'Sam', role: 'member' }],
);
async function add(group: SplitGroup, date: string, net: number) {
  const stamp = date + 'T12:00:00.000Z';
  await addExpense(group.id, {
    id: 'expense-' + date, groupId: group.id, kind: 'expense', title: 'Market', category: 'Groceries',
    date, currency: group.currency, amountCents: Math.abs(net * 2), netByUserId: { alex: net, sam: -net },
    source: 'manual', createdByUserId: 'alex', createdAt: stamp, updatedAt: stamp,
    paidBy: [{ userId: net > 0 ? 'alex' : 'sam', amountCents: Math.abs(net * 2) }],
  });
}

beforeAll(async () => {
  closeDb();
  tmp = useTempDataDir('sampolio-split-reports-');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 2, 1, 12));
  euro = await create('EUR');
  dollar = await create('USD');
  await add(euro, '2022-01-03', 500);
  await add(euro, '2026-01-31', 300);
  await add(euro, '2026-02-14', 400);
  await add(euro, '2026-03-01', 100);
  await add(euro, '2026-03-02', 900);
  for (const month of ['04', '05', '06']) await add(euro, `2026-${month}-01`, -1000);
  await add(dollar, '2026-03-01', -1300);
  await updateSplitGroup(dollar.id, { isArchived: true }, 'alex');
});
beforeEach(() => {
  vi.clearAllMocks();
  viewer.id = 'alex';
});
afterAll(() => { vi.useRealTimers(); closeDb(); tmp.cleanup(); });

describe('period and currency boundaries in Split reports', () => {
  it('keeps future dates out of every point and includes an archived group in its own currency', async () => {
    const { data } = await getSplitInsights(3);
    const eur = data!.find((d) => d.currency === 'EUR')!;
    const usd = data!.find((d) => d.currency === 'USD')!;
    expect(eur.through).toBe('2026-03-01');
    expect(eur.hasLaterEntries).toBe(true);
    expect(usd.hasLaterEntries).toBe(false);
    expect(eur.viewerNetBaseline).toBe(500);
    expect(eur.viewerNetByMonth).toEqual({ '2026-01': 800, '2026-02': 1200, '2026-03': 1300 });
    expect(eur.spendByGroup['2026-03']).toEqual({ [euro.id]: 200 });
    expect(usd.viewerNetByMonth['2026-03']).toBe(-1300);
    expect(getSplitNetAfterMonth(euro.id, 'alex', '2026-03')).toBe(-3000);
    expect(getSplitNetAfterMonth(euro.id, 'sam', '2026-03')).toBe(3000);
    expect(getSplitNetAfterMonth(euro.id, 'missing', '2026-03')).toBe(0);
    expect(vi.mocked(getSplitReportWindow)).toHaveBeenCalledWith(euro.id, 'alex', '2026-01', '2026-03');
    expect((await getMySplitGroups()).data?.map((g) => g.id)).toEqual([euro.id]);
    expect((await getSplitActivity(20)).data?.some((event) => event.groupId === dollar.id)).toBe(false);
    expect((await getSplitActivity(20, dollar.id)).data).toHaveLength(1);
  });

  it('loads the last 30 days independently of future pages and handles three calendar months', async () => {
    const { data } = await getSplitGroupPage({ groupId: euro.id, monthCount: 3 });
    expect(data?.months).toEqual(['2026-06', '2026-05', '2026-04']);
    expect(data?.expenses).toHaveLength(3);
    expect(data?.period.through).toBe('2026-03-01');
    expect(data?.period.extra.map((e) => e.date)).toEqual(['2026-03-01', '2026-02-14', '2026-01-31']);
    const expanded = await getSplitGroupPage({ groupId: euro.id, monthCount: 5 });
    expect(expanded.data?.period.extra.map((e) => e.date)).toEqual(['2026-01-31']);
  });

  it('requests only the closed month even for old recaps and skips Split chart reads for annual recaps', async () => {
    const result = await getRecapData({ kind: 'month', month: '2022-01' });
    expect(result.data?.split?.find((row) => row.currency === 'EUR')).toEqual({
      currency: 'EUR', spentCents: 1000, paidByMeCents: 1000, netCents: 500, unknownPaidCents: 0,
    });
    expect(vi.mocked(getSplitReportWindow).mock.calls).toEqual([
      [euro.id, 'alex', '2022-01', '2022-01'], [dollar.id, 'alex', '2022-01', '2022-01'],
    ]);
    vi.clearAllMocks();
    expect((await getRecapData({ kind: 'year', year: 2025 })).data?.split).toBeNull();
    expect(cachedGetSplitGroupsForUser).not.toHaveBeenCalled();
  });

  it('compares only purchases in the period’s most frequent currency across all baseline months', async () => {
    const purchase = (currency: Currency, month: string, amount: number) => ({ currency, month, amount, category: 'Dining out' });
    vi.mocked(gatherSpending).mockResolvedValueOnce({
      entries: [
        purchase('USD', '2026-02', 20), purchase('EUR', '2026-02', 500), purchase('USD', '2026-02', 15),
        purchase('USD', '2026-01', 10), ...Array.from({ length: 5 }, () => purchase('EUR', '2026-01', 900)),
      ],
    } as Awaited<ReturnType<typeof gatherSpending>>);
    const { data } = await getRecapData({ kind: 'month', month: '2026-02' });
    expect(data).toMatchObject({ currency: 'USD', worthCurrency: 'EUR', otherCurrencyCount: 1 });
    expect(data?.entries.map((e) => e.amount)).toEqual([20, 15, 10]);
  });

  it('returns a retryable chart failure or a failed group list without publishing partial figures', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(getSplitReportWindow).mockImplementationOnce(() => { throw new Error('Read failed'); });
      const result = await getSplitListData();
      expect(result.data?.views).toHaveLength(2);
      expect(result.data?.insights).toBeNull();
      vi.mocked(cachedGetSplitGroupById).mockResolvedValueOnce(null);
      expect((await getSplitListData()).success).toBe(false);
    } finally { errors.mockRestore(); }
  });

  it('requires membership and rejects invalid periods before looking up expenses', async () => {
    for (const range of [0, -1, 2.5, 37]) expect((await getSplitInsights(range)).success).toBe(false);
    for (const month of ['2026-04', '2025-13']) expect((await getSplitInsights(1, month)).success).toBe(false);
    viewer.id = 'outsider';
    expect((await getSplitInsights()).data).toEqual([]);
    expect((await getSplitGroupPage({ groupId: euro.id, monthCount: 3 })).success).toBe(false);
    expect((await getSplitActivity(20, dollar.id)).data).toEqual([]);
    viewer.id = '';
    expect((await getSplitInsights()).success).toBe(false);
    expect(getSplitReportWindow).not.toHaveBeenCalled();
  });
});
