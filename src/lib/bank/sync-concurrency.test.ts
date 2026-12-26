import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import {
  createBankConnection, getBankConnectionById, patchBankAccountLink,
  setConnectionLinkedAccounts, updateBankConnection, writeBankSessionSecret,
} from '@/lib/db/bank-connections';
import { getBankTransactions } from '@/lib/db/bank-transactions';
import { getBankSyncRuns } from '@/lib/db/bank-sync-runs';
import { deleteUserDataGroups } from '@/lib/db/user-data';
import { teardownBankConnection } from './teardown';
import { getBalanceSnapshots } from '@/lib/db/reconciliation';
import { createAccount } from '@/lib/db/accounts';
import { getCurrentYearMonth } from '@/lib/projection';
import { getAccountBalances, getAccountTransactions } from './client';
import { runSync } from './sync';

vi.mock('./client', async (original) => ({
  ...(await original<object>()),
  getAccountTransactions: vi.fn(), getAccountBalances: vi.fn(), getSession: vi.fn(), deleteSession: vi.fn(),
}));
vi.mock('@/lib/db/users', () => ({ getAllUsers: vi.fn(async () => []) }));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: vi.fn() }));

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-sync-concurrency-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAccountTransactions).mockResolvedValue({ transactions: [] });
});

async function connected(owner: string) {
  const account = await createAccount(owner, {
    name: 'Cash', currency: 'EUR', startingBalance: 0, startingDate: getCurrentYearMonth(), planningHorizonMonths: 12,
  });
  const { id } = await createBankConnection(owner, { aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active' });
  await setConnectionLinkedAccounts(owner, id, [{
    id: 'daily', connectionId: id, accountUid: 'checking', accountRole: 'cash', currency: 'EUR',
    identificationHash: 'synthetic', identificationHashes: ['synthetic'], linkedFinancialAccountId: account.id,
  }]);
  await writeBankSessionSecret(owner, { connectionId: id, sessionId: 'synthetic', createdAt: '', state: 'synthetic' });
  return { id, account };
}

const balance = { balances: [{ balance_type: 'ITBD', balance_amount: { amount: '450.00', currency: 'EUR' } }] };

it.each(['rename', 'unlink', 'exclude'] as const)('keeps a concurrent %s during a bank refresh', async (change) => {
  const { id, account } = await connected(change);
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  vi.mocked(getAccountBalances).mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });
  const refresh = runSync(change, id, 'manual');
  await started.promise;
  const patch = change === 'rename' ? { customName: 'New name' }
    : change === 'unlink' ? { linkedFinancialAccountId: null } : { isExcluded: true };
  await patchBankAccountLink(change, id, 'daily', patch);
  response.resolve(balance);
  await refresh;

  const stored = await getBankConnectionById(change, id);
  const link = stored!.linkedAccounts[0];
  const snapshots = await getBalanceSnapshots(change);
  if (change === 'rename') {
    expect(link).toMatchObject({ customName: 'New name', lastBalance: 450 });
    expect(snapshots).toMatchObject([{ entityId: account.id, actualBalance: 450, source: 'bank-sync' }]);
  } else {
    expect(snapshots).toEqual([]);
    if (change === 'unlink') {
      expect(link.linkedFinancialAccountId).toBeUndefined();
      expect(link.lastBalance).toBe(450);
    } else {
      expect(link.isExcluded).toBe(true);
      expect(link.lastBalance).toBeUndefined();
    }
  }
});

const booked = { transactions: [{
  entry_reference: 'payment', transaction_amount: { amount: '21', currency: 'EUR' },
  credit_debit_indicator: 'DBIT', status: 'BOOK', booking_date: '2026-09-01',
}] };

it.each(['disconnect', 'reset', 'exclude', 'renew', 'retire'] as const)(
  'discards transactions returning after %s', async (owner) => {
    const { id } = await connected(owner);
    const connection = (await getBankConnectionById(owner, id))!;
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    vi.mocked(getAccountTransactions).mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    vi.mocked(getAccountBalances).mockResolvedValue(balance);
    const refresh = runSync(owner, id, 'manual');
    await started.promise;
    if (owner === 'disconnect') await teardownBankConnection(owner, connection);
    if (owner === 'reset') deleteUserDataGroups(owner, ['bank']);
    if (owner === 'exclude') await patchBankAccountLink(owner, id, 'daily', { isExcluded: true });
    if (owner === 'renew') await updateBankConnection(owner, id, { consentGrantedAt: new Date().toISOString() });
    if (owner === 'retire') await updateBankConnection(owner, id, { linkedAccounts: [], formerAccounts: connection.linkedAccounts });
    response.resolve(booked);
    expect((await refresh).status).toBe('error');
    expect(getAccountBalances).not.toHaveBeenCalled();
    expect(await getBankTransactions(owner, 'daily')).toEqual([]);
    expect(await getBalanceSnapshots(owner)).toEqual([]);
    if (owner !== 'exclude' && owner !== 'retire') expect(await getBankSyncRuns(owner, id)).toEqual([]);
  },
);

it.each(['disconnect-late', 'renew-late'] as const)(
  'rejects a balance and history from the previous consent (%s)', async (owner) => {
    const { id } = await connected(owner);
    const connection = (await getBankConnectionById(owner, id))!;
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    vi.mocked(getAccountTransactions).mockResolvedValueOnce(booked);
    vi.mocked(getAccountBalances).mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const refresh = runSync(owner, id, 'manual');
    await started.promise;
    expect(await getBankTransactions(owner, 'daily')).toHaveLength(1);
    if (owner === 'disconnect-late') await teardownBankConnection(owner, connection);
    else await updateBankConnection(owner, id, { consentGrantedAt: new Date().toISOString() });
    response.resolve(balance);
    expect(await refresh).toMatchObject({ status: 'error', error: 'ACCOUNT_CHANGED' });
    expect(await getBalanceSnapshots(owner)).toEqual([]);
    expect(await getBankSyncRuns(owner, id)).toEqual([]);
    expect(await getBankTransactions(owner, 'daily')).toHaveLength(owner === 'disconnect-late' ? 0 : 1);
  },
);
