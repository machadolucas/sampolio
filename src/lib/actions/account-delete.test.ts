import { stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb, getDb, getSqlite } from '@/lib/db/sqlite/client';
import { deleteRows, listDocs, listRows, putDoc } from '@/lib/db/sqlite/docs';
import {
  FINANCE_TABLES, mortgageActual, mortgageBalanceSnapshot, mortgageCost, mortgageExtraPayment, mortgageRate,
  session, splitGroup, splitGroupMemberIndex, splitGroupSummary, user,
} from '@/lib/db/sqlite/schema';
import { createAccount, getAccounts } from '@/lib/db/accounts';
import { getUserDir } from '@/lib/db/encryption';
import { createBankConnection, getBankConnections, writeBankSessionSecret } from '@/lib/db/bank-connections';
import {
  addExpense, addSplitGroupMember, createSplitGroup, getAllExpenses, getSplitGroupById,
  getSplitGroupsForUser, getSplitGroupSummary, removeSplitGroupMember, updateSplitGroup, updateSplitGroupMemberRole,
} from '@/lib/db/split-groups';
import { createMortgage, getMortgageById, getMortgagesForUser } from '@/lib/db/shared-mortgages';
import * as users from '@/lib/db/users';
import { withGroupLock } from '@/lib/split-group-lock';
import { beginMoneyAlertRun } from '@/lib/money-alert-lifecycle';
import { deleteMyAccount, getAccountDeletionPreflight } from './account';
import type { SplitExpenseItem } from '@/types';

const h = vi.hoisted(() => ({ auth: vi.fn(), age: vi.fn(), invalidate: vi.fn(), revoke: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth, getSessionAgeMs: h.age }));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: h.invalidate }));
vi.mock('@/lib/bank/client', () => ({ deleteSession: h.revoke, redactBankError: () => 'TRANSIENT' }));

const alex = { userId: 'alex', email: 'alex@example.com', name: 'Alex' };
const sam = { userId: 'sam', email: 'sam@example.com', name: 'Sam' };
const owner = { ...sam, role: 'owner' as const };
const split = { name: 'Household', currency: 'EUR' as const };
const children = [mortgageRate, mortgageCost, mortgageExtraPayment, mortgageBalanceSnapshot, mortgageActual];
const mortgage = {
  name: 'Home loan', currency: 'EUR' as const, housePrice: 120000, loans: [],
  creatorInitialPayment: 0, creatorLoanSharePercent: 0.5, creatorOwnershipTargetPercent: 0.5,
};
const partner = { ...owner, initialPayment: 0, loanSharePercent: 0.5, ownershipTargetPercent: 0.5 };
const expense = (groupId: string, netByUserId: Record<string, number> = {}): SplitExpenseItem => ({
  id: 'expense', kind: 'expense', groupId, amountCents: 500, date: '2026-01-02', currency: 'EUR',
  title: 'Food', category: 'Food', source: 'manual', createdByUserId: 'alex', createdAt: '', updatedAt: '', netByUserId,
});

let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-delete-');
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex', email: alex.email } });
  h.age.mockResolvedValue(60_000);
  h.revoke.mockResolvedValue(undefined);
  getDb().insert(user).values([alex, sam].map(({ userId, name, email }) => ({ id: userId, name, email }))).run();
  getDb().insert(session).values({
    id: 'session', userId: 'alex', token: 'synthetic', expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date(),
  }).run();
});
afterEach(() => { vi.restoreAllMocks(); closeDb(); tmp.cleanup(); });

async function review() {
  const { reviewedUserId, reviewId } = (await getAccountDeletionPreflight()).data!;
  return { reviewedUserId, reviewId, confirmationText: ' ALEX@example.com ' };
}

async function seed() {
  const shared = await createSplitGroup(alex, split, [owner]);
  const solo = await createSplitGroup(alex, { ...split, name: 'Solo' }, []);
  const house = await createMortgage(alex, mortgage, [partner]);
  const flat = await createMortgage(alex, { ...mortgage, name: 'Flat' }, []);
  for (const { id } of [shared, solo]) await addExpense(id, expense(id));
  for (const { id } of [house, flat]) {
    for (const table of children) putDoc(table, { mortgageId: id, id: 'row' }, { id: 'row' });
  }
  await createAccount('alex', {
    name: 'Cash', currency: 'EUR', startingBalance: 80, startingDate: '2026-03', planningHorizonMonths: 12,
  });
  const bank = await createBankConnection('alex', { aspspName: 'Bank', aspspCountry: 'FI', status: 'active' });
  await writeBankSessionSecret('alex', { connectionId: bank.id, sessionId: 'live', state: '', createdAt: '' });
  return { shared, solo, house, flat };
}

function snapshot() {
  return {
    finance: FINANCE_TABLES.map((table) => listRows(table)),
    users: getDb().select().from(user).all(), sessions: getDb().select().from(session).all(),
  };
}

describe('account deletion', () => {
  it('refuses malformed, unauthenticated, mismatched and stale account confirmations', async () => {
    const input = await review();
    h.auth.mockResolvedValueOnce(null);
    expect((await deleteMyAccount(input)).success).toBe(false);
    for (const patch of [{ confirmationText: null }, { confirmationText: sam.email }, { reviewedUserId: 'sam' }, { reviewId: '' }]) {
      expect((await deleteMyAccount({ ...input, ...patch } as typeof input)).success).toBe(false);
    }
    await users.updateUser('alex', { email: 'updated@example.com' });
    expect((await deleteMyAccount(input)).success).toBe(false);
    expect(await users.findUserById('alex')).toBeTruthy();
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('checks the live last admin, mortgage ownership and Split ownership before removing anything', async () => {
    const { shared, house } = await seed();
    const input = await review();
    await users.updateUser('alex', { role: 'admin' });
    await updateSplitGroupMemberRole(shared.id, 'sam', 'member');
    await createMortgage(alex, { ...mortgage, name: 'Second loan' }, [{ ...partner, role: 'member' }]);
    const before = snapshot();
    const response = await deleteMyAccount(input);
    expect(response.success).toBe(false);
    expect(response.error).toContain('Make another member an owner of "Household"');
    expect(response.error).toContain('Second loan');
    expect(response.error).toContain('only admin');
    expect(await getMortgageById(house.id)).toEqual(house);
    expect(snapshot()).toEqual(before);
    expect(h.revoke).not.toHaveBeenCalled();
  });

  it('checks archived or unindexed memberships and unsettled rows even with a missing summary', async () => {
    const group = await createSplitGroup(alex, split, [owner]);
    await updateSplitGroup(group.id, { isArchived: true }, 'alex');
    const input = await review();
    await addExpense(group.id, expense(group.id, { alex: -500, sam: 500 }));
    deleteRows(splitGroupMemberIndex, { userId: 'alex' });
    deleteRows(splitGroupSummary, { groupId: group.id });
    expect((await getAccountDeletionPreflight()).data?.blockers[0].message).toContain('Settle');
    expect((await deleteMyAccount(input)).error).toMatch(/Settle.*Household/);
    expect(await getAllExpenses(group.id)).toHaveLength(1);
    expect(await users.findUserById('alex')).toBeTruthy();
  });

  it('refuses a mismatched stored id without cascading into another group', async () => {
    const { shared, solo } = await seed();
    const input = await review();
    putDoc(splitGroup, { id: solo.id }, { ...solo, id: shared.id });
    const before = snapshot();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await getAccountDeletionPreflight()).success).toBe(false);
    expect((await deleteMyAccount(input)).success).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it('checks session age again when awarded the group locks', async () => {
    await seed();
    h.age.mockResolvedValueOnce(60_000).mockResolvedValueOnce(601_000);
    const before = snapshot();
    expect((await deleteMyAccount(await review())).success).toBe(false);
    expect(h.age).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual(before);
  });

  it('cleans up after queued avatar writes and rejects writes after deletion', async () => {
    const input = await review();
    const image = Buffer.from('synthetic');
    await users.setUserAvatar('alex', image);
    const writes = [users.setUserAvatar('alex', image), users.setUserAvatar('alex', image)];
    const result = await deleteMyAccount(input);
    expect(result.data?.avatarCleanupFailed).toBe(false);
    await Promise.all(writes);
    expect(await users.setUserAvatar('alex', image)).toBeNull();
    await expect(stat(getUserDir('alex'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a swap of which group is solo even if the displayed counts did not change', async () => {
    const { shared, solo } = await seed();
    const first = (await getAccountDeletionPreflight()).data!;
    const input = await review();
    await removeSplitGroupMember(shared.id, 'sam');
    await addSplitGroupMember(solo.id, owner);
    const second = (await getAccountDeletionPreflight()).data!;
    expect(second.summary).toEqual(first.summary);
    expect(second.reviewId).not.toEqual(first.reviewId);
    expect((await deleteMyAccount(input)).error).toMatch(/changed/);
    expect(await getAllExpenses(shared.id)).toHaveLength(1);
    expect(await getAllExpenses(solo.id)).toHaveLength(1);
  });

  it('discovers a new membership while waiting on a group lock and asks for a fresh review', async () => {
    const first = await createSplitGroup(alex, split, [owner]);
    const input = await review();
    const wait = Promise.withResolvers<void>();
    const locked = withGroupLock(first.id, () => wait.promise);
    const removal = deleteMyAccount(input);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await createSplitGroup(alex, { ...split, name: 'New' }, []);
    wait.resolve();
    await locked;
    expect((await removal).error).toMatch(/changed/);
    expect(await getSplitGroupsForUser('alex')).toHaveLength(2);
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('rolls back memberships, reverse indexes, child rows, bank and account when the final user delete fails', async () => {
    await seed();
    const input = await review();
    const before = snapshot();
    const run = beginMoneyAlertRun('alex')!;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSqlite().exec(`CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON user
      BEGIN SELECT RAISE(ABORT, 'private database detail'); END`);
    try {
      expect((await deleteMyAccount(input)).error).toContain('No changes were made');
      expect(snapshot()).toEqual(before);
      expect(run.isCurrent()).toBe(true);
      expect(h.invalidate).not.toHaveBeenCalled();
      expect(h.revoke).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('private database detail');
    } finally { run.finish(); }
  });

  it('keeps settled shared history, cascades solo data, and publishes before waiting for a bank', async () => {
    const { shared, solo, house, flat } = await seed();
    const input = await review();
    const summary = await getSplitGroupSummary(shared.id);
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    h.revoke.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const run = beginMoneyAlertRun('alex')!;
    const result = deleteMyAccount(input);
    await started.promise;
    expect(run.isCurrent()).toBe(false);
    expect(await users.findUserById('alex')).toBeNull();
    expect(getDb().select().from(session).where(eq(session.userId, 'alex')).all()).toEqual([]);
    expect(await getBankConnections('alex')).toEqual([]);
    expect(await getAccounts('alex')).toEqual([]);
    expect(await getSplitGroupsForUser('alex')).toEqual([]);
    expect(await getMortgagesForUser('alex')).toEqual([]);
    expect(await getSplitGroupById(solo.id)).toBeNull();
    expect(await getAllExpenses(solo.id)).toEqual([]);
    expect(await getMortgageById(flat.id)).toBeNull();
    for (const table of children) {
      expect(listDocs(table, { mortgageId: flat.id })).toEqual([]);
      expect(listDocs(table, { mortgageId: house.id })).toHaveLength(1);
    }
    expect((await getMortgagesForUser('sam'))[0].members).toEqual([partner]);
    expect((await getSplitGroupsForUser('sam'))[0].members).toEqual([owner]);
    expect(await getAllExpenses(shared.id)).toEqual([expense(shared.id)]);
    expect(await getSplitGroupSummary(shared.id)).toEqual(summary);
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(h.invalidate.mock.calls[0]).toEqual(expect.arrayContaining([
      'users', 'user:alex', 'user:sam:mortgages', 'user:sam:split-groups',
      `split-group:${solo.id}:expense-chunks`, `mortgage:${flat.id}:actuals`, `mortgage:${house.id}`,
    ]));
    expect((await deleteMyAccount(input)).success).toBe(false);
    expect(h.revoke).toHaveBeenCalledExactlyOnceWith('live');
    pending.resolve();
    expect(await result).toEqual({ success: true, data: { revokeUnconfirmed: false, avatarCleanupFailed: false } });
  });

  it('reports failed post-commit cleanup as a completed deletion with warnings', async () => {
    await seed();
    vi.spyOn(users, 'removeDeletedUserDirectory').mockRejectedValueOnce(new Error('private file path'));
    h.revoke.mockRejectedValueOnce(new Error('private bank detail'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await deleteMyAccount(await review())).toEqual({
      success: true, data: { revokeUnconfirmed: true, avatarCleanupFailed: true },
    });
    expect(await users.findUserById('alex')).toBeNull();
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private file path|private bank detail/);
  });
});
