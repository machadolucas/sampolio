import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { getContributionById, getContributions, getInvestmentAccountById } from '@/lib/db/investments';
import { closeDb } from '@/lib/db/sqlite/client';
import { putDoc } from '@/lib/db/sqlite/docs';
import { investmentContribution } from '@/lib/db/sqlite/schema';
import { calculateInvestmentProjection } from '@/lib/wealth-projection';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { InvestmentAccount, InvestmentContribution } from '@/types';
import {
  createContribution,
  createInvestmentAccount,
  deleteInvestmentAccount,
  updateContribution,
  updateInvestmentAccount,
} from './investments';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('@/lib/db/cached', () => ({}));

const userId = 'alex';
const customContribution = {
  type: 'contribution',
  amount: 50,
  description: 'Index fund deposit',
  kind: 'recurring',
  frequency: 'custom',
  customIntervalMonths: 2,
  startDate: '2027-01',
  endDate: '2027-03',
} as const;

describe('investment actions', () => {
  let investment: InvestmentAccount;
  let cleanup: () => void;

  beforeAll(() => {
    ({ cleanup } = useTempDataDir());
  });

  afterAll(() => {
    closeDb();
    cleanup();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as NonNullable<Awaited<ReturnType<typeof auth>>>);
    const result = await createInvestmentAccount({
      name: 'Alex index fund',
      description: 'Old investment description',
      currency: 'EUR',
      startingValuation: 100,
      valuationDate: '2027-01',
      annualGrowthRate: 0,
    });
    if (!result.data) throw new Error(result.error);
    investment = result.data;
  });

  async function addRecurringContribution(): Promise<InvestmentContribution> {
    const result = await createContribution(investment.id, customContribution);
    if (!result.data) throw new Error(result.error);
    return result.data;
  }

  function fundedMonths(contribution: InvestmentContribution | null | undefined): string[] {
    if (!contribution) throw new Error('Expected a saved contribution');
    return calculateInvestmentProjection(investment, [contribution], '2027-01', '2027-06')
      .filter(row => row.contributions > 0)
      .map(row => row.yearMonth);
  }

  it('clears an investment description without changing its zero growth rate', async () => {
    expect(await updateInvestmentAccount(investment.id, { description: null })).toMatchObject({ success: true });
    const stored = await getInvestmentAccountById(userId, investment.id);
    expect(stored?.description).toBeUndefined();
    expect(stored?.annualGrowthRate).toBe(0);
  });

  it('persists descriptions and projects a custom schedule beyond its cleared end month', async () => {
    const contribution = await addRecurringContribution();
    const original = await getContributionById(userId, investment.id, contribution.id);
    expect(original?.description).toBe(customContribution.description);
    expect(fundedMonths(original)).toEqual(['2027-01', '2027-03']);

    vi.mocked(updateTag).mockClear();
    expect(await updateContribution(investment.id, contribution.id, { endDate: null, description: null }))
      .toMatchObject({ success: true });
    const updated = await getContributionById(userId, investment.id, contribution.id);
    expect(updated?.description).toBeUndefined();
    expect(updated?.endDate).toBeUndefined();
    expect(fundedMonths(updated)).toEqual(['2027-01', '2027-03', '2027-05']);
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:investment:${investment.id}:contributions`);
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:investments`);
  });

  it('preserves a schedule on toggles and replaces it on a switch to one-off', async () => {
    const contribution = await addRecurringContribution();
    const off = await updateContribution(investment.id, contribution.id, { isActive: false });
    expect(off.data).toMatchObject({ ...customContribution, isActive: false });
    expect(fundedMonths(off.data)).toEqual([]);
    const on = await updateContribution(investment.id, contribution.id, { isActive: true });
    expect(fundedMonths(on.data)).toEqual(['2027-01', '2027-03']);

    expect(await updateContribution(investment.id, contribution.id, { kind: 'one-off' }))
      .toMatchObject({ success: false });
    const oneOff = await updateContribution(investment.id, contribution.id, {
      kind: 'one-off', scheduledDate: '2027-06',
    });
    expect(oneOff.success).toBe(true);
    const stored = await getContributionById(userId, investment.id, contribution.id);
    expect(stored).toMatchObject({ kind: 'one-off', scheduledDate: '2027-06', description: customContribution.description });
    expect(stored?.frequency).toBeUndefined();
    expect(stored?.customIntervalMonths).toBeUndefined();
    expect(stored?.startDate).toBeUndefined();
    expect(stored?.endDate).toBeUndefined();
    expect(fundedMonths(stored)).toEqual(['2027-06']);
    expect(await updateContribution(investment.id, contribution.id, { scheduledDate: null }))
      .toMatchObject({ success: false });

    const recurring = await updateContribution(investment.id, contribution.id, {
      kind: 'recurring', scheduledDate: null, frequency: 'monthly', customIntervalMonths: null, startDate: '2027-05',
    });
    expect(recurring.success).toBe(true);
    expect(recurring.data?.scheduledDate).toBeUndefined();
    expect(fundedMonths(recurring.data)).toEqual(['2027-05', '2027-06']);
  });

  it.each([
    { startDate: '2027-00' },
    { endDate: '2026-12' },
    { frequency: undefined },
    { customIntervalMonths: undefined },
    { customIntervalMonths: 0.5 },
    { customIntervalMonths: 1201 },
  ])('rejects a new invalid recurring schedule (%j)', async (patch) => {
    expect(await createContribution(investment.id, { ...customContribution, ...patch }))
      .toMatchObject({ success: false });
    expect(await getContributions(userId, investment.id)).toEqual([]);
  });

  it('validates a schedule against the stored dates and leaves it intact on failure', async () => {
    const contribution = await addRecurringContribution();
    expect(await updateContribution(investment.id, contribution.id, { startDate: '2027-04' }))
      .toMatchObject({ success: false });
    expect(await updateContribution(investment.id, contribution.id, { customIntervalMonths: null }))
      .toMatchObject({ success: false });
    expect(await getContributionById(userId, investment.id, contribution.id)).toMatchObject(customContribution);
  });

  it('preserves the monthly fallback for a legacy custom schedule when toggled', async () => {
    const contribution = await addRecurringContribution();
    putDoc(investmentContribution, { userId, investmentId: investment.id, id: contribution.id },
      { ...contribution, customIntervalMonths: undefined });
    expect(await updateContribution(investment.id, contribution.id, { isActive: false }))
      .toMatchObject({ success: true });
    const on = await updateContribution(investment.id, contribution.id, { isActive: true });
    expect(on.success).toBe(true);
    expect(on.data?.customIntervalMonths).toBeUndefined();
    expect(fundedMonths(on.data)).toEqual(['2027-01', '2027-02', '2027-03']);
  });

  it('rejects writes to unavailable parents without creating orphan contributions', async () => {
    const contribution = await addRecurringContribution();
    expect(await createContribution('missing-investment', customContribution)).toMatchObject({ success: false });
    expect(await getContributions(userId, 'missing-investment')).toEqual([]);

    expect(await updateInvestmentAccount(investment.id, { isArchived: true })).toMatchObject({ success: true });
    expect(await createContribution(investment.id, customContribution)).toMatchObject({ success: false });
    expect(await updateContribution(investment.id, contribution.id, { amount: 25 })).toMatchObject({ success: false });
    expect(await getContributionById(userId, investment.id, contribution.id)).toMatchObject({ amount: 50 });

    expect(await deleteInvestmentAccount(investment.id)).toMatchObject({ success: true });
    expect(await createContribution(investment.id, customContribution)).toMatchObject({ success: false });
    expect(await updateContribution(investment.id, contribution.id, { amount: 25 })).toMatchObject({ success: false });
    expect(await getContributions(userId, investment.id)).toEqual([]);
  });
});
