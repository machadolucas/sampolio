import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import {
  createBankConnection, getBankConnectionById, patchBankAccountLink,
  setConnectionLinkedAccounts, writeBankSessionSecret,
} from '@/lib/db/bank-connections';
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
