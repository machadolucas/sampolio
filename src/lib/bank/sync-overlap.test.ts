import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BankSyncTrigger } from '@/types';
import {
  createBankConnection,
  getBankConnectionById,
  setConnectionLinkedAccounts,
  writeBankSessionSecret,
} from '@/lib/db/bank-connections';
import { getBankTransactions, writeBankTransactions } from '@/lib/db/bank-transactions';
import { closeDb } from '@/lib/db/sqlite/client';
import { getAllUsers } from '@/lib/db/users';
import { useTempDataDir } from '@/test/temp-data-dir';
import { BankApiError, getAccountBalances, getAccountTransactions } from './client';
import { runSync } from './sync';
import { teardownBankConnection } from './teardown';

vi.mock('./client', async (original) => ({
  ...(await original<object>()),
  getAccountTransactions: vi.fn(),
  getAccountBalances: vi.fn(),
  getSession: vi.fn(),
  getAspsps: vi.fn(),
  startAuthorization: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
}));
vi.mock('@/lib/db/users', () => ({ getAllUsers: vi.fn() }));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: vi.fn() }));

const olderTime = Date.parse('2026-09-09T10:00:00.000Z');
const newerTime = Date.parse('2026-09-09T10:01:00.000Z');
const bookingDate = '2026-09-09';
const hold = {
  entry_reference: 'joint-hold',
  transaction_amount: { amount: '24', currency: 'EUR' },
  credit_debit_indicator: 'DBIT',
  status: 'PDNG',
  booking_date: bookingDate,
};
const members = [
  { id: 'alex', name: 'Alex', email: 'alex@example.com' },
  { id: 'sam', name: 'Sam', email: 'sam@example.com' },
] as const;

let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-sync-overlap-');
  vi.resetAllMocks();
  const createdAt = new Date(olderTime).toISOString();
  vi.mocked(getAllUsers).mockResolvedValue(members.map((member) => ({
    ...member, role: 'user', isActive: true, createdAt, updatedAt: createdAt,
  })));
});

afterEach(() => {
  closeDb();
  tmp.cleanup();
});

async function connected(owner: 'alex' | 'sam') {
  const { id } = await createBankConnection(owner, { aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active' });
  const linkId = `${owner}-joint`;
  const uid = `uid-${owner}`;
  await setConnectionLinkedAccounts(owner, id, [{
    id: linkId,
    connectionId: id,
    accountUid: uid,
    accountRole: 'cash',
    currency: 'EUR',
    customName: `${owner}'s joint account`,
    identificationHash: 'synthetic-joint-account',
    identificationHashes: ['synthetic-joint-account'],
  }]);
  await writeBankSessionSecret(owner, { connectionId: id, sessionId: `session-${owner}`, createdAt: '', state: 'synthetic' });
  return { id, linkId, uid };
}

const scenarios: {
  name: string;
  newerHasHold: boolean;
  balanceFails?: boolean;
  sameTime?: boolean;
  newerTrigger?: BankSyncTrigger;
}[] = [
  { name: 'keeps a newer hold when the older pending response is empty', newerHasHold: true },
  { name: 'keeps a newer empty ledger when the older pending response still reports its hold', newerHasHold: false },
  { name: 'orders a scheduled refresh and a manual refresh with the same run timestamp', newerHasHold: true, sameTime: true, newerTrigger: 'scheduled' },
  { name: 'keeps the newer ledger when its balance fetch failed', newerHasHold: true, balanceFails: true },
];

it.each(scenarios)('$name', async ({ newerHasHold, balanceFails, sameTime, newerTrigger = 'manual' }) => {
  const alex = await connected('alex');
  const sam = await connected('sam');
  if (!newerHasHold) {
    const seen = new Date(olderTime).toISOString();
    await writeBankTransactions('sam', sam.linkId, [{
      id: 'sam-existing-hold', linkedAccountId: sam.linkId, dedupKey: hold.entry_reference,
      entryReference: hold.entry_reference, bookingDate, amount: -24, currency: 'EUR',
      status: 'pending', firstSeenAt: seen, lastSeenAt: seen,
    }]);
  }

  const alexBookedStarted = Promise.withResolvers<void>();
  const alexBooked = Promise.withResolvers<{ transactions: [] }>();
  vi.mocked(getAccountTransactions).mockImplementation(async (uid, query) => {
    if (query?.transactionStatus === 'PDNG') {
      const reportsHold = uid === sam.uid ? newerHasHold : !newerHasHold;
      return { transactions: reportsHold ? [hold] : [] };
    }
    if (uid === alex.uid) {
      alexBookedStarted.resolve();
      return alexBooked.promise;
    }
    return { transactions: [] };
  });
  vi.mocked(getAccountBalances).mockImplementation(async (uid) => {
    if (uid === sam.uid && balanceFails) throw new BankApiError('TRANSIENT', 'Synthetic balance failure');
    return { balances: [{
      balance_type: 'ITBD',
      balance_amount: { amount: uid === sam.uid ? '280.00' : '90.00', currency: 'EUR' },
    }] };
  });

  const olderRun = runSync('alex', alex.id, 'manual', { psuIp: '192.0.2.1' }, olderTime);
  const readSam = async () => ({
    rows: await getBankTransactions('sam', sam.linkId),
    link: (await getBankConnectionById('sam', sam.id))?.linkedAccounts[0],
  });
  let afterNewer: Awaited<ReturnType<typeof readSam>>;
  try {
    await alexBookedStarted.promise;
    const startedAt = sameTime ? olderTime : newerTime;
    const newerRun = await runSync('sam', sam.id, newerTrigger, {}, startedAt);
    expect(newerRun.status).toBe(balanceFails ? 'error' : 'ok');
    expect(newerRun.perAccount[0]).toMatchObject({
      pendingFetchOk: true, txAdded: newerHasHold ? 1 : 0, txRemoved: newerHasHold ? 0 : 1,
    });
    afterNewer = await readSam();
    if (newerHasHold) {
      expect(afterNewer.rows).toMatchObject([{ linkedAccountId: sam.linkId, dedupKey: hold.entry_reference, status: 'pending' }]);
    } else {
      expect(afterNewer.rows).toEqual([]);
    }
    if (balanceFails) {
      expect(afterNewer.link?.lastSyncedAt).toBeUndefined();
      expect(afterNewer.link?.syncCursor).toBeUndefined();
      expect(afterNewer.link?.lastBalance).toBeUndefined();
    } else {
      expect(afterNewer.link).toMatchObject({
        lastSyncedAt: new Date(startedAt).toISOString(),
        lastBalance: 280,
        syncCursor: { backfilledThrough: bookingDate, lastSeenEntryRefs: newerHasHold ? [hold.entry_reference] : [] },
      });
    }
  } finally {
    alexBooked.resolve({ transactions: [] });
    await olderRun;
  }

  expect((await olderRun).status).toBe('ok');
  expect(await getBankTransactions('alex', alex.linkId)).toHaveLength(newerHasHold ? 0 : 1);
  const afterOlder = await readSam();
  expect(afterOlder.rows).toEqual(afterNewer.rows);
  expect(afterOlder.link).toEqual(afterNewer.link);
});

it('does not forward a detached source to the other owner after a late balance response', async () => {
  const alex = await connected('alex');
  const sam = await connected('sam');
  const previous = await getBankConnectionById('sam', sam.id);
  vi.mocked(getAccountTransactions).mockImplementation(async (_, query) => ({
    transactions: query?.transactionStatus === 'PDNG' ? [hold] : [],
  }));
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  vi.mocked(getAccountBalances).mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });
  const refresh = runSync('alex', alex.id, 'manual', {}, olderTime);
  await started.promise;
  await teardownBankConnection('alex', (await getBankConnectionById('alex', alex.id))!);
  response.resolve({ balances: [{ balance_type: 'ITBD', balance_amount: { amount: '90', currency: 'EUR' } }] });
  expect((await refresh).status).toBe('error');
  expect(await getBankTransactions('sam', sam.linkId)).toEqual([]);
  expect(await getBankConnectionById('sam', sam.id)).toEqual(previous);
});
