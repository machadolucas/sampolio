import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import { archiveAccount, createAccount, getAccountById } from '@/lib/db/accounts';
import {
  createBankConnection, getBankConnectionById, setConnectionLinkedAccounts, updateBankConnection,
} from '@/lib/db/bank-connections';
import { updateBankAccountLink } from './bank';
import type { BankAccountLink, Currency } from '@/types';

const h = vi.hoisted(() => ({ auth: vi.fn(), tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));
vi.mock('@/lib/db/cached', () => ({}));

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-bank-link-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
});

async function bank() {
  const { id } = await createBankConnection('alex', { aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active' });
  const link: BankAccountLink = { id: 'daily', connectionId: id, accountUid: 'checking', accountRole: 'cash', currency: 'EUR' };
  return (await setConnectionLinkedAccounts('alex', id, [
    link, { ...link, id: 'card', accountUid: 'card', accountRole: 'credit-card' },
  ]))!;
}
const cash = (currency: Currency, owner = 'alex') => createAccount(owner, {
  name: 'Cash', currency, startingBalance: 0, startingDate: '2026-01', planningHorizonMonths: 12,
});

it('checks owned, active targets and currency before changing either account', async () => {
  const connection = await bank();
  const { id } = connection;
  const foreign = await cash('USD');
  const archived = await cash('EUR');
  const other = await cash('EUR', 'sam');
  await archiveAccount('alex', archived.id);
  for (const target of [foreign.id, other.id, archived.id, 'missing']) {
    for (const link of ['daily', 'card']) {
      const result = await updateBankAccountLink(id, link, { linkedFinancialAccountId: target, customName: 'Rejected' });
      expect(result.error).toMatch(/active cash account in EUR/);
    }
  }
  expect(h.tag).not.toHaveBeenCalled();
  expect(await getBankConnectionById('alex', id)).toEqual(connection);
  expect((await getAccountById('alex', foreign.id))?.bankSyncEnabled).toBeUndefined();
  const own = await cash('EUR');
  const saved = await updateBankAccountLink(id, 'daily', { linkedFinancialAccountId: own.id, customName: ' Daily ' });
  expect(saved.data?.linkedAccounts[0]).toMatchObject({ customName: 'Daily', linkedFinancialAccountId: own.id });
  expect((await getAccountById('alex', own.id))?.bankSyncEnabled).toBe(true);
  expect(h.tag.mock.calls.flat()).toEqual(['user:alex:accounts', 'user:alex:bank-connections', `user:alex:bank-connection:${id}`]);
  await archiveAccount('alex', own.id);
  expect((await updateBankAccountLink(id, 'daily', { isExcluded: true })).success).toBe(true);
  expect((await updateBankAccountLink(id, 'daily', { isExcluded: false })).success).toBe(false);
  const cleared = await updateBankAccountLink(id, 'daily', { linkedFinancialAccountId: null, isExcluded: false });
  expect(cleared.data?.linkedAccounts[0].linkedFinancialAccountId).toBeUndefined();
});

it('keeps independent edits from other tabs and applies the closing-day suggestion only to an empty field', async () => {
  const { id } = await bank();
  const first = await updateBankAccountLink(id, 'card', { paymentDueDay: 1 });
  expect(first.data?.linkedAccounts[1]).toMatchObject({ statementDay: 13, paymentDueDay: 1 });
  const changes = await Promise.all([
    updateBankAccountLink(id, 'card', { statementDay: 25 }),
    updateBankAccountLink(id, 'daily', { customName: 'Shared' }),
    updateBankAccountLink(id, 'card', { paymentDueDay: 4 }),
    updateBankAccountLink(id, 'card', { manualCreditLimit: 700, expectedMonthlySpend: 0 }),
  ]);
  expect(changes.every(res => res.success)).toBe(true);
  const stored = await getBankConnectionById('alex', id);
  expect(stored?.linkedAccounts).toMatchObject([
    { customName: 'Shared' },
    { statementDay: 25, paymentDueDay: 4, manualCreditLimit: 700, expectedMonthlySpend: 0 },
  ]);
  const clear = await updateBankAccountLink(id, 'card', { statementDay: null, paymentDueDay: 1, manualCreditLimit: null });
  expect(clear.data?.linkedAccounts[1].statementDay).toBeUndefined();
  expect(clear.data?.linkedAccounts[1].manualCreditLimit).toBeUndefined();
  expect((await updateBankAccountLink(id, 'card', { accountRole: 'savings' })).success).toBe(true);
  expect((await updateBankAccountLink(id, 'card', { paymentDueDay: 9 })).error).toMatch(/type/);
});

it('preserves settings through stale sync writes while saving a fresh balance and protecting review warnings', async () => {
  const before = await bank();
  const { id } = before;
  await updateBankAccountLink(id, 'daily', { customName: 'Household' });
  await updateBankAccountLink(id, 'card', { isExcluded: true });
  await updateBankConnection('alex', id, { lastError: 'TRANSACTION_REFERENCE_CHANGED' });
  const now = new Date().toISOString();
  const refreshed = await updateBankConnection('alex', id, {
    linkedAccounts: before.linkedAccounts.map(link => ({ ...link, lastBalance: 900, lastBalanceAt: now, lastSyncedAt: now })),
    lastError: undefined,
  }, before);
  expect(refreshed?.linkedAccounts[0]).toMatchObject({ customName: 'Household', lastBalance: 900 });
  expect(refreshed?.linkedAccounts[1].isExcluded).toBe(true);
  expect(refreshed?.linkedAccounts[1].lastBalance).toBeUndefined();
  expect(refreshed?.lastError).toBe('TRANSACTION_REFERENCE_CHANGED');
  const renewed = await updateBankConnection('alex', id, { consentGrantedAt: now, linkedAccounts: [refreshed!.linkedAccounts[0]] });
  const stale = await updateBankConnection('alex', id, { linkedAccounts: before.linkedAccounts, status: 'expired' }, before);
  expect(stale).toBeNull();
  expect(await getBankConnectionById('alex', id)).toEqual(renewed);
});

it('rejects invalid input and unavailable links without publishing changes', async () => {
  const connection = await bank();
  const { id } = connection;
  h.auth.mockResolvedValueOnce(null).mockResolvedValueOnce({ user: { id: 'sam' } });
  expect((await updateBankAccountLink(id, 'daily', { customName: 'New' })).error).toBe('Unauthorized');
  expect((await updateBankAccountLink(id, 'daily', { customName: 'New' })).success).toBe(false);
  expect((await updateBankAccountLink('bad.id', 'daily', { isExcluded: true })).success).toBe(false);
  expect((await updateBankAccountLink(id, 'missing', { isExcluded: true })).success).toBe(false);
  expect((await updateBankAccountLink(id, 'daily', { linkedFinancialAccountId: 'bad.id' })).success).toBe(false);
  expect((await updateBankAccountLink(id, 'card', { paymentDueDay: 32 })).success).toBe(false);
  expect(await getBankConnectionById('alex', id)).toEqual(connection);
  expect(h.tag).not.toHaveBeenCalled();
});
