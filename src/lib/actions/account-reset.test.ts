import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb, getSqlite } from '@/lib/db/sqlite/client';
import { getDoc, listDocs, putDoc } from '@/lib/db/sqlite/docs';
import {
  alertLog, bankSessionSecret, mortgage, splitGroup, trash, USER_SCOPED_TABLES, userPreferences,
} from '@/lib/db/sqlite/schema';
import { createAccount, getAccounts } from '@/lib/db/accounts';
import { createBankConnection, getBankConnections, getBankSessionSecret, writeBankSessionSecret } from '@/lib/db/bank-connections';
import { setMerchantRule } from '@/lib/db/spending';
import { updateUserPreferences } from '@/lib/db/user-preferences';
import { USER_DATA_GROUPS } from '@/lib/db/user-data';
import { beginMoneyAlertRun } from '@/lib/money-alert-lifecycle';
import { resetMyData } from './account';

const h = vi.hoisted(() => ({ auth: vi.fn(), age: vi.fn(), invalidate: vi.fn(), revoke: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth, getSessionAgeMs: h.age }));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: h.invalidate }));
vi.mock('@/lib/bank/client', () => ({ deleteSession: h.revoke, redactBankError: () => 'TRANSIENT' }));
vi.mock('@/lib/db/cached', () => ({ cachedGetBankConnections: () => { throw new Error('stale read'); } }));

let tmp: ReturnType<typeof useTempDataDir>;
const alex = { reviewedUserId: 'alex' };
const owned = { userId: 'alex' };
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-reset-');
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
  h.revoke.mockResolvedValue(undefined);
  h.age.mockResolvedValue(1_000);
});
afterEach(() => { vi.restoreAllMocks(); closeDb(); tmp.cleanup(); });

async function connect(userId: string, sessionId?: string) {
  const { id } = await createBankConnection(userId, {
    aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: sessionId ? 'active' : 'pending',
  });
  await writeBankSessionSecret(userId, { connectionId: id, sessionId, state: 'request', createdAt: '' });
  return id;
}

async function seed() {
  const account = await createAccount('alex', {
    name: 'Cash', currency: 'EUR', startingBalance: 80, startingDate: '2026-03', planningHorizonMonths: 12,
  });
  await setMerchantRule('alex', { merchantKey: 'bookshop', merchantName: 'Bookshop', category: 'Education' });
  putDoc(trash, { ...owned, id: 'undo' }, { id: 'undo' });
  putDoc(alertLog, { ...owned, id: 'alert' }, { key: 'alert' });
  const preferences = await updateUserPreferences('alex', { hasCompletedOnboarding: true });
  const first = await connect('alex', 'first');
  const second = await connect('alex', 'second');
  return { account, preferences, first, second };
}

it('uses only the authenticated account and refuses a stale confirmation before any changes', async () => {
  await seed();
  h.auth.mockResolvedValueOnce(null);
  expect((await resetMyData(alex)).success).toBe(false);
  for (const reviewedUserId of ['sam', '', 'bad.id']) {
    expect((await resetMyData({ reviewedUserId })).error).toMatch(/signed-in account changed/);
  }
  expect(await getBankConnections('alex')).toHaveLength(2);
  expect(h.revoke).not.toHaveBeenCalled();
  expect(h.invalidate).not.toHaveBeenCalled();
});

it.each([null, Number.NaN, -100, 601_000])('requires a valid recent session age (%s)', async (age) => {
  h.age.mockResolvedValueOnce(age);
  await connect('alex', 'live');
  expect((await resetMyData(alex)).success).toBe(false);
  expect(await getBankConnections('alex')).toHaveLength(1);
  expect(h.revoke).not.toHaveBeenCalled();
  expect(h.invalidate).not.toHaveBeenCalled();
});

it('rolls back both banks and all personal data before any external request if a late delete fails', async () => {
  const { account, first, second } = await seed();
  const run = beginMoneyAlertRun('alex')!;
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  getSqlite().exec(`CREATE TEMP TRIGGER fail_reset BEFORE DELETE ON alert_log
    BEGIN SELECT RAISE(ABORT, 'private database detail'); END`);
  try {
    expect(await resetMyData(alex)).toMatchObject({ success: false, error: expect.stringContaining('No changes') });
    expect(run.isCurrent()).toBe(true);
    expect(await getAccounts('alex')).toEqual([account]);
    expect(await getBankConnections('alex')).toHaveLength(2);
    expect((await getBankSessionSecret('alex', first))?.sessionId).toBe('first');
    expect((await getBankSessionSecret('alex', second))?.sessionId).toBe('second');
    expect(listDocs(trash, owned)).toHaveLength(1);
    expect(h.revoke).not.toHaveBeenCalled();
    expect(h.invalidate).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private database detail');
  } finally { run.finish(); }
});

it('publishes one atomic wipe before bounded revocation, keeping preferences, other users and shared data', async () => {
  const { preferences } = await seed();
  await connect('alex', 'first');
  await connect('sam', 'unrelated');
  const key = { id: 'shared' };
  const shared = { members: [{ userId: 'alex' }, { userId: 'sam' }] };
  for (const table of [mortgage, splitGroup]) putDoc(table, key, shared);
  putDoc(bankSessionSecret, { ...owned, connectionId: 'orphan' }, { connectionId: 'orphan', sessionId: 'orphan' });
  const run = beginMoneyAlertRun('alex')!;
  const started = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  h.revoke.mockImplementationOnce(() => { started.resolve(); return waiting.promise; });
  const result = resetMyData(alex);
  await started.promise;
  expect(run.isCurrent()).toBe(false);
  expect(h.invalidate).toHaveBeenCalledExactlyOnceWith('user:alex');
  expect(h.invalidate.mock.invocationCallOrder[0]).toBeLessThan(h.revoke.mock.invocationCallOrder[0]);
  expect(h.revoke.mock.calls.flat().sort()).toEqual(['first', 'orphan', 'second']);
  const wiped = Object.values(USER_DATA_GROUPS).flat();
  expect(new Set([...wiped, userPreferences])).toEqual(new Set(USER_SCOPED_TABLES));
  for (const table of wiped) expect(listDocs(table, owned)).toEqual([]);
  expect(getDoc(userPreferences, owned)).toEqual(preferences);
  expect(await getBankConnections('sam')).toHaveLength(1);
  for (const table of [mortgage, splitGroup]) expect(getDoc(table, key)).toEqual(shared);

  const newer = await connect('alex', 'new');
  expect((await resetMyData(alex)).error).toMatch(/already in progress/);
  waiting.resolve();
  expect(await result).toEqual({ success: true, data: { revokeUnconfirmed: false } });
  expect((await getBankSessionSecret('alex', newer))?.sessionId).toBe('new');
});

it.each(['pending', 'renewing', 'failed'])('reports %s consent without exposing private data or undoing the reset', async (condition) => {
  const id = await connect('alex', 'live');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  if (condition === 'pending') await connect('alex');
  if (condition === 'renewing') await writeBankSessionSecret('alex', {
    connectionId: id, authorizationId: 'renewal', state: 'pending', sessionId: 'live', createdAt: new Date().toISOString(),
  });
  if (condition === 'failed') h.revoke.mockRejectedValueOnce(new Error('private bank detail'));
  expect(await resetMyData(alex)).toEqual({ success: true, data: { revokeUnconfirmed: true } });
  expect(h.revoke).toHaveBeenCalledExactlyOnceWith('live');
  expect(h.invalidate).toHaveBeenCalledExactlyOnceWith('user:alex');
  expect(await getBankConnections('alex')).toEqual([]);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private bank detail');
});
