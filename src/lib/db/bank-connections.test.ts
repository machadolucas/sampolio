import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BankAccountLink } from '@/types';
import { cardStatementCloseOverrideSchema } from '@/lib/schemas/bank.schema';
import {
  createBankConnection,
  detachBankConnection,
  getBankConnectionById,
  getBankSessionSecret,
  setCardStatementCloseOverride,
  updateBankConnection,
  writeBankSessionSecret,
} from './bank-connections';
import { appendBankSyncRun, getBankSyncRuns } from './bank-sync-runs';
import { getBankTransactions, writeBankTransactions } from './bank-transactions';
import { getTransactionCategories, setTransactionCategory } from './spending';
import { closeDb, getSqlite } from './sqlite/client';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => {
  tmp = useTempDataDir('sampolio-bank-connections-');
  closeDb();
});
afterAll(() => {
  closeDb();
  tmp.cleanup();
});

describe('card statement closing dates', () => {
  it('validates the exact date and its statement month', () => {
    const valid = (month: string, closeDate: string | null) =>
      cardStatementCloseOverrideSchema.safeParse({ month, closeDate }).success;
    expect(valid('2028-02', '2028-02-29')).toBe(true);
    expect(valid('2026-02', '2026-02-29')).toBe(false);
    expect(valid('2026-03', '2026-02-28')).toBe(false);
    expect(valid('2026-13', null)).toBe(false);
    expect(valid('2026-02', null)).toBe(true);
  });

  it('protects per-month edits and clears against stale sync and re-consent writes', async () => {
    const userId = 'user-alex';
    const { id } = await createBankConnection(userId, { aspspName: 'Synthetic bank', aspspCountry: 'FI' });
    const card: BankAccountLink = {
      id: 'card-1', connectionId: id, accountUid: 'card-old', currency: 'EUR', accountRole: 'credit-card',
    };
    const cash: BankAccountLink = { ...card, id: 'cash-1', accountUid: 'cash-uid', accountRole: 'cash' };
    const initial = await updateBankConnection(userId, id, { linkedAccounts: [card, cash] });

    expect(await setCardStatementCloseOverride('user-sam', id, card.id, '2026-01', '2026-01-25')).toBeNull();
    expect(await setCardStatementCloseOverride(userId, id, cash.id, '2026-01', '2026-01-25')).toBeNull();

    await Promise.all([
      setCardStatementCloseOverride(userId, id, card.id, '2026-01', '2026-01-25'),
      setCardStatementCloseOverride(userId, id, card.id, '2026-02', '2026-02-24'),
    ]);
    const synced = await updateBankConnection(userId, id, {
      linkedAccounts: initial!.linkedAccounts.map((link) => ({ ...link, lastSyncedAt: '2026-02-27T08:00:00Z' })),
    });
    expect(synced?.linkedAccounts[0]).toMatchObject({
      lastSyncedAt: '2026-02-27T08:00:00Z',
      statementCloseOverrides: { '2026-01': '2026-01-25', '2026-02': '2026-02-24' },
    });

    await setCardStatementCloseOverride(userId, id, card.id, '2026-01', null);
    await updateBankConnection(userId, id, {
      linkedAccounts: [{ ...synced!.linkedAccounts[0], accountUid: 'card-new' }, cash],
    });
    const stored = await getBankConnectionById(userId, id);
    expect(stored?.linkedAccounts[0].accountUid).toBe('card-new');
    expect(stored?.linkedAccounts[0].statementCloseOverrides).toEqual({ '2026-02': '2026-02-24' });

    await setCardStatementCloseOverride(userId, id, card.id, '2026-02', null);
    expect((await getBankConnectionById(userId, id))?.linkedAccounts[0]).not.toHaveProperty('statementCloseOverrides');
  });
});

describe('disconnect', () => {
  it('rolls back every local delete when deleting the connection fails', async () => {
    const userId = 'sam';
    const { id } = await createBankConnection(userId, { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
    const link: BankAccountLink = {
      id: 'daily', connectionId: id, accountUid: 'checking', accountRole: 'cash', currency: 'EUR',
    };
    const connection = await updateBankConnection(userId, id, { linkedAccounts: [link] });
    const secret = { connectionId: id, sessionId: 'session', state: 'state', createdAt: '' };
    await writeBankSessionSecret(userId, secret);
    const row = {
      id: 'tx', linkedAccountId: link.id, dedupKey: 'ref', bookingDate: '2026-12-01', amount: -5,
      currency: 'EUR' as const, status: 'booked' as const, firstSeenAt: '', lastSeenAt: '',
    };
    await writeBankTransactions(userId, link.id, [row]);
    const category = await setTransactionCategory(userId, link.id, row.id, 'Pets');
    const run = await appendBankSyncRun(userId, id, {
      id: 'run', connectionId: id, startedAt: '', trigger: 'manual', status: 'ok', perAccount: [], psuPresent: false,
    });

    getSqlite().exec(`CREATE TEMP TRIGGER fail_bank_detach BEFORE DELETE ON bank_connection
      BEGIN SELECT RAISE(ABORT, 'test disconnect failure'); END`);
    try {
      expect(() => detachBankConnection(userId, id)).toThrow('test disconnect failure');
    } finally {
      getSqlite().exec('DROP TRIGGER fail_bank_detach');
    }

    expect(await getBankConnectionById(userId, id)).toEqual(connection);
    expect(await getBankSessionSecret(userId, id)).toEqual(secret);
    expect(await getBankTransactions(userId, link.id)).toEqual([row]);
    expect(await getTransactionCategories(userId)).toEqual([category]);
    expect(await getBankSyncRuns(userId, id)).toEqual([run]);
  });

  it('rejects a late session write or a write for another owner', async () => {
    const { id } = await createBankConnection('alex', { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
    const secret = { connectionId: id, sessionId: 'session', state: 'state', createdAt: '' };
    await expect(writeBankSessionSecret('sam', secret)).rejects.toThrow('Bank connection no longer exists');
    detachBankConnection('alex', id);
    await expect(writeBankSessionSecret('alex', secret)).rejects.toThrow('Bank connection no longer exists');
    expect(await getBankSessionSecret('alex', id)).toBeNull();
    expect(await getBankSessionSecret('sam', id)).toBeNull();
  });
});
