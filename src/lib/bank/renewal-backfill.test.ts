import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import {
  createBankConnection,
  findConnectionByState,
  getBankConnectionById,
  getBankSessionSecret,
  updateBankConnection,
  writeBankSessionSecret,
} from '@/lib/db/bank-connections';
import { getBankSyncRuns } from '@/lib/db/bank-sync-runs';
import { getBankTransactions } from '@/lib/db/bank-transactions';
import { createSession, getAccountBalances, getAccountTransactions } from './client';
import { completeConnection } from './connect';
import { runSync } from './sync';

vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  createSession: vi.fn(),
  getAccountTransactions: vi.fn(),
  getAccountBalances: vi.fn(),
  getSession: vi.fn(),
  deleteSession: vi.fn(),
  getAspsps: vi.fn(),
  startAuthorization: vi.fn(),
}));
vi.mock('@/lib/db/users', () => ({ getAllUsers: vi.fn(async () => []) }));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: vi.fn() }));

const now = new Date('2026-12-27T12:00:00.000Z');
const oldPsu = { psuIp: '203.0.113.1', psuUserAgent: 'Old refresh browser' };
const callbackPsu = { psuIp: '203.0.113.2', psuUserAgent: 'Consent callback browser' };
const joiningPsu = { psuIp: '203.0.113.3', psuUserAgent: 'Another refresh browser' };

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-renewal-backfill-');
});
afterAll(() => {
  closeDb();
  tmp.cleanup();
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.setSystemTime(now);
  vi.mocked(createSession).mockResolvedValue({
    session_id: 'fresh-session',
    accounts: [{ uid: 'fresh-uid', identification_hash: 'stable-account', currency: 'EUR' }],
  });
  vi.mocked(getAccountBalances).mockResolvedValue({
    balances: [{ balance_type: 'ITBD', balance_amount: { amount: '450.00', currency: 'EUR' } }],
  });
});
afterEach(() => vi.useRealTimers());

function booked(entryReference: string, bookingDate: string) {
  return {
    transactions: [{
      entry_reference: entryReference,
      booking_date: bookingDate,
      transaction_amount: { amount: '21', currency: 'EUR' },
      credit_debit_indicator: 'DBIT',
      status: 'BOOK',
    }],
  };
}

it.each([
  { trigger: 'manual', userId: 'alex', opts: oldPsu },
  { trigger: 'scheduled', userId: 'sam', opts: {} },
] as const)('runs exactly one fresh-consent backfill behind an old $trigger refresh', async ({ trigger, userId, opts }) => {
  const { id } = await createBankConnection(userId, {
    aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active',
  });
  await updateBankConnection(userId, id, {
    consentGrantedAt: '2026-08-01T00:00:00.000Z',
    nextSyncDueAt: '2026-12-27T10:00:00.000Z',
    linkedAccounts: [{
      id: 'daily', connectionId: id, accountUid: 'old-uid', accountRole: 'cash', currency: 'EUR',
      identificationHash: 'stable-account', identificationHashes: ['stable-account'],
      syncCursor: { backfilledThrough: '2026-08-01', lastBookingDate: '2026-12-25' },
      lastSyncedAt: '2026-12-27T01:00:00.000Z',
    }],
  });
  await writeBankSessionSecret(userId, {
    connectionId: id, sessionId: 'old-session', state: 'pending-renewal',
    authorizationId: 'synthetic-authorization', createdAt: '2026-12-27T11:00:00.000Z',
  });

  const oldStarted = Promise.withResolvers<void>();
  const releaseOld = Promise.withResolvers<unknown>();
  vi.mocked(getAccountTransactions).mockImplementation((uid, query) => {
    if (query?.transactionStatus === 'PDNG') return Promise.resolve({ transactions: [] });
    if (uid === 'old-uid') {
      oldStarted.resolve();
      return releaseOld.promise;
    }
    return Promise.resolve(booked('fresh-history', '2025-03-04'));
  });

  const oldRefresh = runSync(userId, id, trigger, opts, now.getTime() - 60_000);
  let completion: ReturnType<typeof completeConnection> | undefined;
  let joiningManual: ReturnType<typeof runSync> | undefined;
  let joiningScheduled: ReturnType<typeof runSync> | undefined;
  try {
    await oldStarted.promise;
    completion = completeConnection(userId, 'synthetic-code', 'pending-renewal', callbackPsu);
    await vi.waitFor(async () => {
      const active = await getBankConnectionById(userId, id);
      expect(active?.linkedAccounts).toMatchObject([{ id: 'daily', accountUid: 'fresh-uid' }]);
      expect(active?.linkedAccounts[0].syncCursor?.backfilledThrough).toBeUndefined();
    });
    expect(await getBankSessionSecret(userId, id)).toMatchObject({ sessionId: 'fresh-session' });
    expect(await findConnectionByState(userId, 'pending-renewal')).toBeNull();

    joiningManual = runSync(userId, id, 'manual', joiningPsu);
    joiningScheduled = runSync(userId, id, 'scheduled');
    expect(getAccountTransactions).toHaveBeenCalledTimes(1);
  } finally {
    releaseOld.resolve(booked('stale-delivery', '2026-12-26'));
    await Promise.allSettled([oldRefresh, completion, joiningManual, joiningScheduled]);
  }

  expect(createSession).toHaveBeenCalledExactlyOnceWith('synthetic-code');
  expect(await oldRefresh).toMatchObject({ trigger, status: 'error', error: 'ACCOUNT_CHANGED' });
  expect(await completion).toMatchObject({ connection: { id, status: 'active' } });

  const freshContext = { ip: callbackPsu.psuIp, userAgent: callbackPsu.psuUserAgent };
  const transactionCalls = vi.mocked(getAccountTransactions).mock.calls.filter(([uid]) => uid === 'fresh-uid');
  expect(transactionCalls).toEqual([
    ['fresh-uid', expect.objectContaining({ dateFrom: '2024-12-27', dateTo: '2026-12-27', strategy: 'longest' }), freshContext],
    ['fresh-uid', expect.objectContaining({ dateFrom: '2024-12-27', dateTo: '2026-12-27', strategy: 'default', transactionStatus: 'PDNG' }), freshContext],
  ]);
  expect(getAccountBalances).toHaveBeenCalledExactlyOnceWith('fresh-uid', freshContext);

  const runs = await getBankSyncRuns(userId, id);
  expect(runs).toMatchObject([{
    trigger: 'callback-backfill', status: 'ok', psuPresent: true,
    perAccount: [{ linkedAccountId: 'daily', txAdded: 1, balanceFetched: true }],
  }]);
  expect(await joiningManual).toEqual(runs[0]);
  expect(await joiningScheduled).toEqual(runs[0]);
  expect(await getBankTransactions(userId, 'daily')).toMatchObject([{ entryReference: 'fresh-history' }]);
  const connection = await getBankConnectionById(userId, id);
  expect(connection?.linkedAccounts).toMatchObject([{
    id: 'daily', accountUid: 'fresh-uid', lastBalance: 450,
    syncCursor: { backfilledThrough: '2026-12-27', lastBookingDate: '2025-03-04' },
  }]);
});
