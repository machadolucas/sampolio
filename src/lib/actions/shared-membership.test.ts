import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb, getDb } from '@/lib/db/sqlite/client';
import { user } from '@/lib/db/sqlite/schema';
import * as splitDb from '@/lib/db/split-groups';
import * as mortgageDb from '@/lib/db/shared-mortgages';
import { findUserByEmail } from '@/lib/db/users';
import { updateTag } from '@/lib/cache-tags';
import { withGroupLock } from '@/lib/split-group-lock';
import * as splitActions from './split-groups';
import * as mortgageActions from './shared-mortgages';

const alex = { userId: 'alex', email: 'alex@example.com', name: 'Alex' };
const sam = { userId: 'sam', email: 'sam@example.com', name: 'Sam' };
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: alex.userId, email: alex.email, name: alex.name } })),
}));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', () => ({ notifySplitActivity: vi.fn() }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetSplitGroupById: splitDb.getSplitGroupById,
  cachedGetMortgageById: mortgageDb.getMortgageById,
}));
vi.mock('@/lib/db/users', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/users')>();
  return { ...actual, findUserByEmail: vi.fn(actual.findUserByEmail) };
});

const mortgageShare = { initialPayment: 0, loanSharePercent: 0.5, ownershipTargetPercent: 0.5 };
const mortgage = {
  name: 'Home loan',
  currency: 'EUR',
  housePrice: 120000,
  loans: [{
    label: 'Loan', kind: 'regular', initialPrincipal: 120000,
    startDate: '2026-01', originalTermMonths: 120, margin: 0.5,
  }],
  creatorInitialPayment: 0,
  creatorLoanSharePercent: 0.5,
  creatorOwnershipTargetPercent: 0.5,
} as const;
const mortgageInput = { ...mortgage, loans: [...mortgage.loans] };
const split = { name: 'Household', currency: 'EUR' } as const;

let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-shared-membership-');
  vi.clearAllMocks();
  getDb().insert(user).values(
    [alex, sam].map(({ userId, email, name }) => ({ id: userId, email, name })),
  ).run();
});
afterEach(() => {
  closeDb();
  tmp.cleanup();
});

/** Leave the action holding a real lookup result from before a concurrent change. */
async function changeAfterInviteLookup(change: () => void | Promise<void>) {
  const { findUserByEmail: lookup } = await vi.importActual<typeof import('@/lib/db/users')>('@/lib/db/users');
  vi.mocked(findUserByEmail).mockImplementationOnce(async (email) => {
    const snapshot = await lookup(email);
    await change();
    return snapshot;
  });
}

describe.each([
  {
    name: 'Split',
    create: () => splitActions.createSplitGroup({ ...split, members: [{ email: sam.email }] }),
    memberships: splitDb.getSplitGroupIdsForUser,
  },
  {
    name: 'mortgage',
    create: () => mortgageActions.createMortgage({
      ...mortgageInput, members: [{ email: sam.email, ...mortgageShare }],
    }),
    memberships: mortgageDb.getMortgageIdsForUser,
  },
])('$name creation', ({ create, memberships }) => {
  it('refuses a previously resolved invitee who was removed', async () => {
    await changeAfterInviteLookup(() => {
      getDb().delete(user).where(eq(user.id, sam.userId)).run();
    });
    expect(await create()).toMatchObject({ success: false });
    expect(await memberships(alex.userId)).toEqual([]);
    expect(await memberships(sam.userId)).toEqual([]);
    expect(updateTag).not.toHaveBeenCalled();
  });

  it('refuses a creator who was disabled after signing in', async () => {
    await changeAfterInviteLookup(() => {
      getDb().update(user).set({ isActive: false }).where(eq(user.id, alex.userId)).run();
    });
    expect(await create()).toEqual({ success: false, error: 'Unauthorized' });
    expect(await memberships(alex.userId)).toEqual([]);
    expect(await memberships(sam.userId)).toEqual([]);
    expect(updateTag).not.toHaveBeenCalled();
  });

  it('creates both memberships for active accounts', async () => {
    const result = await create();
    expect(result.success).toBe(true);
    expect(await memberships(alex.userId)).toEqual([result.data?.id]);
    expect(await memberships(sam.userId)).toEqual([result.data?.id]);
  });
});

it('rechecks the Split owner when the queued invitation acquires the lock', async () => {
  const group = await splitDb.createSplitGroup(alex, split, []);
  const lookupFinished = Promise.withResolvers<void>();
  const ownerChanged = withGroupLock(group.id, async () => {
    await lookupFinished.promise;
    await splitDb.updateSplitGroupMemberRole(group.id, alex.userId, 'member');
  });
  await changeAfterInviteLookup(() => lookupFinished.resolve());
  const invitation = splitActions.addSplitGroupMember(group.id, { email: sam.email });
  await ownerChanged;
  expect(await invitation).toEqual({ success: false, error: 'Only an owner can do that' });
  expect(await splitDb.getSplitGroupIdsForUser(sam.userId)).toEqual([]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('refuses a Split invitation after the account changes its email', async () => {
  const group = await splitDb.createSplitGroup(alex, split, []);
  await changeAfterInviteLookup(() => {
    getDb().update(user).set({ email: 'new-sam@example.com' }).where(eq(user.id, sam.userId)).run();
  });
  expect(await splitActions.addSplitGroupMember(group.id, { email: sam.email })).toMatchObject({ success: false });
  expect(await splitDb.getSplitGroupIdsForUser(sam.userId)).toEqual([]);
});

it('rechecks the mortgage owner after resolving the invitee', async () => {
  const shared = await mortgageDb.createMortgage(alex, mortgageInput, []);
  await changeAfterInviteLookup(async () => {
    await mortgageDb.updateMortgageMember(shared.id, alex.userId, { role: 'member' });
  });
  const result = await mortgageActions.addMortgageMemberByEmail(shared.id, { email: sam.email, ...mortgageShare });
  expect(result).toEqual({ success: false, error: 'Only an owner can do that' });
  expect(await mortgageDb.getMortgageIdsForUser(sam.userId)).toEqual([]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('refuses a mortgage invitation if the invitee was removed after lookup', async () => {
  const shared = await mortgageDb.createMortgage(alex, mortgageInput, []);
  await changeAfterInviteLookup(() => {
    getDb().delete(user).where(eq(user.id, sam.userId)).run();
  });
  const result = await mortgageActions.addMortgageMemberByEmail(shared.id, { email: sam.email, ...mortgageShare });
  expect(result).toEqual({ success: false, error: 'No active Sampolio account uses that email yet' });
  expect(await mortgageDb.getMortgageIdsForUser(sam.userId)).toEqual([]);
  expect(updateTag).not.toHaveBeenCalled();
});

it('adds an active invitee to both the shared record and the reverse index', async () => {
  const group = await splitDb.createSplitGroup(alex, split, []);
  const shared = await mortgageDb.createMortgage(alex, mortgageInput, []);
  const splitResult = await splitActions.addSplitGroupMember(group.id, { email: sam.email });
  const mortgageResult = await mortgageActions.addMortgageMemberByEmail(shared.id, { email: sam.email, ...mortgageShare });
  for (const result of [splitResult, mortgageResult]) {
    expect(result.success).toBe(true);
    expect(result.data?.members.map((member) => member.userId)).toEqual([alex.userId, sam.userId]);
  }
  expect(await splitDb.getSplitGroupIdsForUser(sam.userId)).toEqual([group.id]);
  expect(await mortgageDb.getMortgageIdsForUser(sam.userId)).toEqual([shared.id]);
});
