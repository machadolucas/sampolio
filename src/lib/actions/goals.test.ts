import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

// Action-layer tests: exercise the real auth-guard → Zod → db → updateTag
// pipeline with auth() and Next's cache APIs mocked (there is no request
// scope under vitest), and the db writing to a temp DATA_DIR.
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('next/cache', () => ({
  updateTag: vi.fn(),
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}));
// The cached wrappers use the 'use cache' directive, which needs the Next
// runtime — route them straight to the underlying db functions instead.
vi.mock('@/lib/db/cached', async () => {
  const goals = await import('@/lib/db/goals');
  const accounts = await import('@/lib/db/accounts');
  return {
    cachedGetGoals: goals.getGoals,
    cachedGetGoalById: goals.getGoalById,
    cachedGetAccountById: accounts.getAccountById,
  };
});

import { auth } from '@/lib/auth';
import { updateTag } from 'next/cache';
import { getGoals, createGoal, updateGoal, deleteGoal, addToGoal, recordGoalMilestone } from './goals';
import { createPlannedItem } from './planned';
import { archiveAccount, createAccount } from '@/lib/db/accounts';
import { getGoalById } from '@/lib/db/goals';
import { closeDb } from '@/lib/db/sqlite/client';
import { putDoc } from '@/lib/db/sqlite/docs';
import { goal as goalTable } from '@/lib/db/sqlite/schema';
import { getPlannedItems } from '@/lib/db/planned-items';
import type { CreateGoalRequest, Goal } from '@/types';

const mockAuth = vi.mocked(auth);
const userId = 'alex';

describe('server actions: auth guard + validation + persistence', () => {
  let temp: ReturnType<typeof useTempDataDir>;
  let accountId: string;
  const accountSetup = {
    name: 'Test account',
    currency: 'EUR' as const,
    startingBalance: 1000,
    startingDate: '2026-01',
    planningHorizonMonths: 12,
  };

  beforeAll(async () => {
    closeDb();
    temp = useTempDataDir('sampolio-goal-actions-');
    const account = await createAccount(userId, accountSetup);
    accountId = account.id;
  });

  afterAll(() => {
    closeDb();
    temp.cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockAuth.mockResolvedValue({ user: { id: userId } } as any);
  });

  describe('goals actions', () => {
    function accountGoal(overrides: Partial<CreateGoalRequest> = {}): CreateGoalRequest {
      return {
        name: 'New sofa',
        targetAmount: 1200,
        currency: 'EUR',
        trackingMethod: 'account-balance',
        linkedAccountId: accountId,
        ...overrides,
      };
    }

    it('rejects every operation without a session', async () => {
      mockAuth.mockResolvedValue(null as never);
      expect((await getGoals()).error).toBe('Unauthorized');
      expect((await createGoal({ name: 'X', targetAmount: 1, currency: 'EUR', trackingMethod: 'manual' })).error).toBe('Unauthorized');
      expect((await updateGoal('some-id', { name: 'Y' })).error).toBe('Unauthorized');
      expect((await deleteGoal('some-id')).error).toBe('Unauthorized');
      expect(updateTag).not.toHaveBeenCalled();
    });

    it('creates, updates, lists and deletes a goal, invalidating the goals tag', async () => {
      const created = await createGoal({
        name: 'Emergency fund',
        targetAmount: 10000,
        currency: 'EUR',
        trackingMethod: 'manual',
        currentManualAmount: 100,
      });
      expect(created.success).toBe(true);
      expect(updateTag).toHaveBeenCalledWith(`user:${userId}:goals`);

      const updated = await updateGoal(created.data!.id, { isArchived: true });
      expect(updated.data?.isArchived).toBe(true);

      const list = await getGoals();
      expect(list.data?.map((g) => g.id)).toContain(created.data!.id);

      const deleted = await deleteGoal(created.data!.id);
      expect(deleted.success).toBe(true);
      expect((await getGoals()).data).toHaveLength(0);
    });

    it('rejects invalid input via the Zod schema', async () => {
      const res = await createGoal({
        name: '',
        targetAmount: -5,
        currency: 'EUR',
        trackingMethod: 'manual',
      });
      expect(res.success).toBe(false);
      expect(res.error).toBeTruthy();
      expect(updateTag).not.toHaveBeenCalled();
    });

    it('accepts and persists goalType, priority, and injectIntoCashflow', async () => {
      const created = await createGoal({
        name: 'New sofa',
        targetAmount: 1200,
        currency: 'EUR',
        trackingMethod: 'account-balance',
        linkedAccountId: accountId,
        targetDate: '2026-12',
        goalType: 'spend',
        priority: 3,
        injectIntoCashflow: true,
      });
      expect(created.success).toBe(true);
      expect(created.data?.goalType).toBe('spend');
      expect(created.data?.priority).toBe(3);
      expect(created.data?.injectIntoCashflow).toBe(true);
    });

    it('rejects injectIntoCashflow without the required combo (goalType=spend + account-balance + targetDate)', async () => {
      const missingGoalType = await createGoal({
        name: 'Bad goal', targetAmount: 1000, currency: 'EUR',
        trackingMethod: 'account-balance', linkedAccountId: accountId, targetDate: '2026-12',
        injectIntoCashflow: true, // goalType defaults to 'reserve'
      });
      expect(missingGoalType.success).toBe(false);

      const missingTargetDate = await createGoal({
        name: 'Bad goal', targetAmount: 1000, currency: 'EUR',
        trackingMethod: 'account-balance', linkedAccountId: accountId,
        goalType: 'spend', injectIntoCashflow: true,
      });
      expect(missingTargetDate.success).toBe(false);

      const wrongTrackingMethod = await createGoal({
        name: 'Bad goal', targetAmount: 1000, currency: 'EUR',
        trackingMethod: 'net-worth', targetDate: '2026-12',
        goalType: 'spend', injectIntoCashflow: true,
      });
      expect(wrongTrackingMethod.success).toBe(false);
    });

    it('updates a legacy goal (no goalType stored) fine, without forcing a migration', async () => {
      const created = await createGoal({
        name: 'Legacy goal', targetAmount: 5000, currency: 'EUR', trackingMethod: 'manual', currentManualAmount: 100,
      });
      expect(created.success).toBe(true);
      expect(created.data?.goalType).toBeUndefined();

      const updated = await updateGoal(created.data!.id, { name: 'Legacy goal renamed' });
      expect(updated.success).toBe(true);
      expect(updated.data?.name).toBe('Legacy goal renamed');
      expect(updated.data?.goalType).toBeUndefined();
    });

    it('requires an owned same-currency account and a valid target month', async () => {
      const foreign = await createAccount('sam', accountSetup);
      for (const linkedAccountId of [undefined, '../account', 'missing-account', foreign.id]) {
        expect((await createGoal(accountGoal({ linkedAccountId }))).success).toBe(false);
      }
      const mismatched = await createGoal(accountGoal({ currency: 'USD' }));
      expect(mismatched.error).toMatch(/goal’s currency/);
      expect((await createGoal(accountGoal({ targetDate: '2026-13' }))).error).toMatch(/invalid month/i);
      expect(updateTag).not.toHaveBeenCalled();

      const { data: saved } = await createGoal(accountGoal());
      const goalId = saved!.id;
      vi.clearAllMocks();
      expect((await updateGoal(goalId, { currency: 'USD' })).success).toBe(false);
      expect((await updateGoal(goalId, { linkedAccountId: foreign.id })).success).toBe(false);
      expect((await updateGoal(goalId, { targetDate: '2026-00' })).success).toBe(false);
      expect(updateTag).not.toHaveBeenCalled();
      expect(await getGoalById(userId, goalId)).toEqual(saved);
    });

    it('validates injection against the full saved goal when a single field changes', async () => {
      const { data: saved } = await createGoal(accountGoal({ goalType: 'spend', targetDate: '2026-12' }));
      const goalId = saved!.id;
      const enabled = await updateGoal(goalId, { injectIntoCashflow: true });
      expect(enabled.data?.injectIntoCashflow).toBe(true);

      vi.clearAllMocks();
      expect((await updateGoal(goalId, { goalType: 'reserve' })).error).toMatch(/requires a spend goal/);
      expect((await updateGoal(goalId, { targetDate: null })).success).toBe(false);
      expect((await updateGoal(goalId, { trackingMethod: 'net-worth' })).success).toBe(false);
      expect(updateTag).not.toHaveBeenCalled();
      expect(await getGoalById(userId, goalId)).toEqual(enabled.data);
      const disabled = await updateGoal(goalId, { injectIntoCashflow: false, targetDate: null });
      expect(disabled.success).toBe(true);
      expect(disabled.data?.targetDate).toBeUndefined();
    });

    it('keeps already-linked archived accounts and ignores irrelevant links for other tracking methods', async () => {
      const account = await createAccount(userId, accountSetup);
      const { data: saved } = await createGoal(accountGoal({ linkedAccountId: account.id }));
      await archiveAccount(userId, account.id);
      expect((await updateGoal(saved!.id, { name: 'Archived account linked' })).success).toBe(true);

      for (const trackingMethod of ['manual', 'net-worth'] as const) {
        const result = await createGoal(accountGoal({ trackingMethod, linkedAccountId: 'missing-account' }));
        expect(result.success).toBe(true);
      }
    });

    it('lets invalid legacy records be archived, repaired, reactivated, or deleted', async () => {
      const legacy: Goal = {
        ...accountGoal({ currency: 'USD', linkedAccountId: 'missing-account', targetDate: '2026-13' }),
        id: 'legacy',
        userId,
        isArchived: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      putDoc(goalTable, { userId, id: legacy.id }, legacy);
      expect((await updateGoal(legacy.id, { isArchived: true })).data?.isArchived).toBe(true);
      expect((await updateGoal(legacy.id, { isArchived: false })).success).toBe(false);
      const repaired = await updateGoal(legacy.id, { isArchived: false, currency: 'EUR', linkedAccountId: accountId, targetDate: null });
      expect(repaired.data).toMatchObject({ isArchived: false, currency: 'EUR', linkedAccountId: accountId });
      expect(repaired.data?.targetDate).toBeUndefined();

      putDoc(goalTable, { userId, id: legacy.id }, legacy);
      expect((await deleteGoal(legacy.id)).success).toBe(true);
      expect(await getGoalById(userId, legacy.id)).toBeNull();
    });
  });

  describe('goal money and milestones', () => {
    const manual = { name: 'Trip', targetAmount: 1000, currency: 'EUR' as const, trackingMethod: 'manual' as const, currentManualAmount: 100 };

    it('adds and takes out money, never below zero, on manual goals only', async () => {
      const { data: goal } = await createGoal(manual);
      expect((await addToGoal(goal!.id, 50.5)).data?.currentManualAmount).toBe(150.5);
      expect((await addToGoal(goal!.id, -500)).data?.currentManualAmount).toBe(0);
      expect((await addToGoal(goal!.id, 0)).success).toBe(false);
      const { data: tracked } = await createGoal({ ...manual, trackingMethod: 'net-worth', currentManualAmount: undefined });
      expect((await addToGoal(tracked!.id, 10)).success).toBe(false);
    });

    it('lets one caller celebrate a quarter, and starts over for a new target', async () => {
      const { data: goal } = await createGoal(manual);
      expect((await recordGoalMilestone(goal!.id, 25)).data?.recorded).toBe(true);
      expect((await recordGoalMilestone(goal!.id, 25)).data?.recorded).toBe(false);
      expect((await recordGoalMilestone(goal!.id, 0)).data?.recorded).toBe(false);
      await updateGoal(goal!.id, { name: 'Long trip' });
      expect((await recordGoalMilestone(goal!.id, 25)).data?.recorded).toBe(false);
      expect((await updateGoal(goal!.id, { targetAmount: 2000 })).data?.celebratedMilestone).toBeUndefined();
      expect((await recordGoalMilestone(goal!.id, 25)).data?.recorded).toBe(true);
    });

    it('really clears an emptied date, description and emoji', async () => {
      const { data: goal } = await createGoal({ ...manual, targetDate: '2027-06', description: 'Lapland', emoji: '🎯' });
      const kept = await updateGoal(goal!.id, { name: 'Renamed' });
      expect(kept.data).toMatchObject({ targetDate: '2027-06', description: 'Lapland', emoji: '🎯' });
      const cleared = (await updateGoal(goal!.id, { targetDate: null, description: null, emoji: null })).data!;
      expect([cleared.targetDate, cleared.description, cleared.emoji]).toEqual([undefined, undefined, undefined]);
    });
  });

  describe('planned-item action (reimbursement chain)', () => {
    it('rejects a reimbursable item without an expected month', async () => {
      const res = await createPlannedItem(accountId, {
        type: 'expense',
        kind: 'one-off',
        name: 'Conference trip',
        amount: 500,
        scheduledDate: '2026-08',
        isReimbursable: true,
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/reimburs/i);
    });

    it('persists reimbursement fields end-to-end and defaults status to pending', async () => {
      const res = await createPlannedItem(accountId, {
        type: 'expense',
        kind: 'one-off',
        name: 'Conference trip',
        amount: 500,
        scheduledDate: '2026-08',
        isReimbursable: true,
        expectedReimbursementMonth: '2026-10',
      });
      expect(res.success).toBe(true);
      expect(updateTag).toHaveBeenCalledWith(`user:${userId}:account:${accountId}:planned`);

      const stored = (await getPlannedItems(userId, accountId)).find((i) => i.id === res.data!.id);
      expect(stored?.isReimbursable).toBe(true);
      expect(stored?.reimbursementStatus).toBe('pending');
      expect(stored?.expectedReimbursementMonth).toBe('2026-10');
    });

    it('returns Account not found for an account the user does not own', async () => {
      const res = await createPlannedItem('not-an-account', {
        type: 'expense',
        kind: 'one-off',
        name: 'X',
        amount: 1,
        scheduledDate: '2026-08',
      });
      expect(res.success).toBe(false);
      expect(res.error).toBe('Account not found');
    });
  });
});
