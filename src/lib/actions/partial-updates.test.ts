import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';

// Action-layer tests for partial ("patch") updates: a toggle-only patch must
// not clear unrelated optional fields, and `null` must still clear a field
// explicitly. Same harness as goals.test.ts — auth() and Next's cache APIs are
// mocked, the db writes to a temp DATA_DIR.
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('next/cache', () => ({
  updateTag: vi.fn(),
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}));
vi.mock('@/lib/db/cached', async () => {
  const accounts = await import('@/lib/db/accounts');
  const recurring = await import('@/lib/db/recurring-items');
  return {
    cachedGetAccountById: accounts.getAccountById,
    cachedGetRecurringItemById: recurring.getRecurringItemById,
  };
});

import { auth } from '@/lib/auth';
import { updateTag } from 'next/cache';
import { updateRecurringItem } from './recurring';
import { updatePlannedItem } from './planned';
import { createSalaryConfig, updateSalaryConfig, deleteSalaryConfig } from './salary';
import { createAccount as createAccountAction, updateAccount } from './accounts';
import { updateTaxedIncome } from './taxed-income';
import { createTaxedIncome } from '@/lib/db/taxed-income';
import { createAccount, getAccountById } from '@/lib/db/accounts';
import { createBankConnection, setConnectionLinkedAccounts } from '@/lib/db/bank-connections';
import { createRecurringItem, getRecurringItemById } from '@/lib/db/recurring-items';
import { createPlannedItem } from '@/lib/db/planned-items';

const mockAuth = vi.mocked(auth);
const userId = 'partial-update-test-user';

describe('partial update actions preserve fields that were not sent', () => {
  let dataDir: string;
  let accountId: string;

  beforeAll(async () => {
    dataDir = path.join(os.tmpdir(), `sampolio-partial-update-test-${process.pid}`);
    process.env.DATA_DIR = dataDir;
    const account = await createAccount(userId, {
      name: 'Alex main',
      currency: 'EUR',
      startingBalance: 1000,
      startingDate: '2026-01',
      planningHorizonMonths: -1,
      customEndDate: '2030-12',
    });
    accountId = account.id;
    const bank = await createBankConnection(userId, { aspspName: 'Test Bank', aspspCountry: 'FI' });
    await setConnectionLinkedAccounts(userId, bank.id, [{
      id: 'card-link-1', connectionId: bank.id, accountUid: 'card', currency: 'EUR', accountRole: 'credit-card',
      linkedFinancialAccountId: accountId, statementDay: 15, paymentDueDay: 25,
    }]);
  });

  afterAll(async () => {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockAuth.mockResolvedValue({ user: { id: userId } } as any);
  });

  it('recurring: an isActive toggle keeps endDate, category and the card link', async () => {
    const item = await createRecurringItem(userId, {
      accountId,
      type: 'expense',
      name: 'Gym',
      amount: 40,
      category: 'Sports',
      frequency: 'monthly',
      startDate: '2026-01',
      endDate: '2026-12',
      paidByCardLinkId: 'card-link-1',
      isActive: true,
    });

    const off = await updateRecurringItem(accountId, item.id, { isActive: false });
    expect(off.success).toBe(true);
    const on = await updateRecurringItem(accountId, item.id, { isActive: true });
    expect(on.success).toBe(true);

    const stored = await getRecurringItemById(userId, accountId, item.id);
    expect(stored).toMatchObject({
      isActive: true,
      endDate: '2026-12',
      category: 'Sports',
      paidByCardLinkId: 'card-link-1',
    });
  });

  it('recurring: an explicit null still clears only that field', async () => {
    const item = await createRecurringItem(userId, {
      accountId,
      type: 'expense',
      name: 'Streaming',
      amount: 12,
      category: 'Entertainment',
      frequency: 'monthly',
      startDate: '2026-01',
      endDate: '2026-06',
      paidByCardLinkId: 'card-link-1',
    });

    const res = await updateRecurringItem(accountId, item.id, { endDate: null, paidByCardLinkId: null });
    expect(res.success).toBe(true);
    const stored = await getRecurringItemById(userId, accountId, item.id);
    expect(stored?.endDate).toBeUndefined();
    expect(stored?.paidByCardLinkId).toBeUndefined();
    expect(stored?.category).toBe('Entertainment');
  });

  it('planned: an amount-only patch keeps category, endDate and the card link', async () => {
    const item = await createPlannedItem(userId, {
      accountId,
      type: 'expense',
      kind: 'repeating',
      name: 'Insurance',
      amount: 300,
      category: 'Insurance',
      frequency: 'yearly',
      firstOccurrence: '2026-03',
      endDate: '2029-03',
      paidByCardLinkId: 'card-link-1',
    });

    const res = await updatePlannedItem(accountId, item.id, { amount: 320 });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      amount: 320,
      category: 'Insurance',
      endDate: '2029-03',
      paidByCardLinkId: 'card-link-1',
    });
  });

  it('salary: an isActive toggle keeps the end date on the config and its linked recurring item', async () => {
    const created = await createSalaryConfig(accountId, {
      name: 'Alex job',
      grossSalary: 4000,
      taxRate: 20,
      contributionsRate: 8,
      startDate: '2026-01',
      endDate: '2027-06',
      isActive: true,
      isLinkedToRecurring: true,
    });
    expect(created.success).toBe(true);
    const config = created.data!;
    expect(config.linkedRecurringItemId).toBeDefined();
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:recurring`);

    vi.mocked(updateTag).mockClear();
    const res = await updateSalaryConfig(accountId, config.id, { isActive: false });
    expect(res.success).toBe(true);
    expect(res.data?.endDate).toBe('2027-06');
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:recurring`);

    const linked = await getRecurringItemById(userId, accountId, config.linkedRecurringItemId!);
    expect(linked).toMatchObject({ isActive: false, endDate: '2027-06' });

    vi.mocked(updateTag).mockClear();
    const del = await deleteSalaryConfig(accountId, config.id);
    expect(del.success).toBe(true);
    expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:recurring`);
  });

  it('account: archiving keeps the custom end date', async () => {
    const res = await updateAccount(accountId, { isArchived: true });
    expect(res.success).toBe(true);
    const stored = await getAccountById(userId, accountId);
    expect(stored).toMatchObject({ isArchived: true, customEndDate: '2030-12' });

    const cleared = await updateAccount(accountId, { isArchived: false, customEndDate: null });
    expect(cleared.success).toBe(true);
    expect(await getAccountById(userId, accountId)).toMatchObject({ isArchived: false, planningHorizonMonths: 36 });
    expect((await getAccountById(userId, accountId))?.customEndDate).toBeUndefined();
  });

  it('account: changes between rolling and custom horizons and preserves a legacy custom date on a partial edit', async () => {
    const created = await createAccountAction({
      name: 'Alex custom plan', currency: 'EUR', startingBalance: 1000, startingDate: '2026-03',
      planningHorizonMonths: -1, customEndDate: '2026-03',
    });
    expect(created.data).toMatchObject({ planningHorizonMonths: -1, customEndDate: '2026-03' });
    const id = created.data!.id;

    const withFallback = await updateAccount(id, { planningHorizonMonths: 24 });
    expect(withFallback.data).toMatchObject({ planningHorizonMonths: 24, customEndDate: '2026-03' });

    const rolling = await updateAccount(id, { planningHorizonMonths: 12, customEndDate: null });
    expect(rolling.data?.planningHorizonMonths).toBe(12);
    expect(rolling.data?.customEndDate).toBeUndefined();

    const custom = await updateAccount(id, { planningHorizonMonths: -1, customEndDate: '2026-09' });
    expect(custom.data).toMatchObject({ planningHorizonMonths: -1, customEndDate: '2026-09' });
  });

  it.each([
    { customEndDate: undefined },
    { customEndDate: '2026-13' },
    { customEndDate: '2025-12' },
    { customEndDate: '2076-01' },
    { startingDate: '2026-00' },
  ])('account: rejects an invalid custom projection range at creation (%j)', async (patch) => {
    const result = await createAccountAction({
      name: 'Alex invalid plan', currency: 'EUR', startingBalance: 0, startingDate: '2026-01',
      planningHorizonMonths: -1, customEndDate: '2026-03', ...patch,
    });
    expect(result.success).toBe(false);
    expect(updateTag).not.toHaveBeenCalled();
  });

  it('account: rejects a merged range with its end before the start without changing the stored row', async () => {
    const existing = await createAccount(userId, {
      name: 'Alex dated plan', currency: 'EUR', startingBalance: 0, startingDate: '2026-01',
      planningHorizonMonths: -1, customEndDate: '2026-03',
    });
    expect(await updateAccount(existing.id, { startingDate: '2026-04' })).toMatchObject({ success: false });
    expect(await updateAccount(existing.id, { customEndDate: '2025-12' })).toMatchObject({ success: false });
    expect(await updateAccount(existing.id, { planningHorizonMonths: -1, customEndDate: null })).toMatchObject({ success: false });
    expect(await getAccountById(userId, existing.id)).toEqual(existing);
    expect(updateTag).not.toHaveBeenCalled();
  });

  it('taxed income: a toggle keeps endDate/rates, null clears them and the net follows', async () => {
    const income = await createTaxedIncome(userId, accountId, {
      accountId,
      name: 'Quarterly bonus',
      grossAmount: 1000,
      useSalaryTaxSettings: false,
      customTaxRate: 30,
      customContributionsRate: 10,
      kind: 'recurring',
      frequency: 'quarterly',
      startDate: '2026-01',
      endDate: '2026-12',
      isActive: true,
    });
    expect(income.netAmount).toBeCloseTo(600, 6);

    const off = await updateTaxedIncome(accountId, income.id, { isActive: false });
    expect(off.success).toBe(true);
    expect(off.data?.endDate).toBe('2026-12');
    expect(off.data?.customTaxRate).toBe(30);

    const cleared = await updateTaxedIncome(accountId, income.id, { endDate: null, customTaxRate: null });
    expect(cleared.success).toBe(true);
    expect(cleared.data?.endDate).toBeUndefined();
    expect(cleared.data?.customTaxRate).toBeUndefined();
    expect(cleared.data?.customContributionsRate).toBe(10);
    // Net recomputed with the cleared tax rate (0 %), not the stored 30 %.
    expect(cleared.data?.netAmount).toBeCloseTo(900, 6);
  });
});
