import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ createSession: vi.fn(), deleteSession: vi.fn() }));
vi.mock('next/cache', () => ({ updateTag: vi.fn() }));
vi.mock('./client', async (original) => ({
  ...(await original<object>()),
  createSession: h.createSession,
  deleteSession: h.deleteSession,
}));
vi.mock('./sync', () => ({ runSync: vi.fn(async () => ({ status: 'ok', perAccount: [] })) }));

import { closeDb } from '@/lib/db/sqlite/client';
import { createBankConnection, getBankConnectionById, getBankSessionSecret, setCardStatementCloseOverride, updateBankConnection, writeBankSessionSecret } from '@/lib/db/bank-connections';
import { appendBankSyncRun, getBankSyncRuns } from '@/lib/db/bank-sync-runs';
import { getBankTransactions, writeBankTransactions } from '@/lib/db/bank-transactions';
import { createBalanceSnapshot, getBalanceSnapshots } from '@/lib/db/reconciliation';
import { getMerchantRules, getTransactionCategories, setMerchantRule, setTransactionCategory } from '@/lib/db/spending';
import { completeConnection } from './connect';
import { teardownBankConnection } from './teardown';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-consent-accounts-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });

/** The bank names every account after Sam, so all three share a name-based hash. */
const atBank = {
  daily: { identification_hash: 'iban-1', account_id: { iban: 'FI01' }, cash_account_type: 'CACC' },
  savings: { identification_hash: 'iban-2', account_id: { iban: 'FI02' }, cash_account_type: 'CACC' },
  card: { identification_hash: 'number-3', cash_account_type: 'CARD' },
};
type Name = keyof typeof atBank;

it('retains accounts between renewals and removes them on disconnect even if revoke fails', async () => {
  const initial = await createBankConnection('sam', { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
  const { id } = initial;
  let session = 0;
  const consent = async (...names: Name[]) => {
    session += 1;
    await writeBankSessionSecret('sam', { connectionId: id, state: `state-${session}`, createdAt: '' });
    h.createSession.mockResolvedValueOnce({
      session_id: `session-${session}`,
      accounts: names.map((name) => ({ ...atBank[name], identification_hashes: ['holder-name'], uid: `${name}-${session}`, name: 'SAM EXAMPLE', currency: 'EUR' })),
    });
    await completeConnection('sam', 'code', `state-${session}`);
    return (await getBankConnectionById('sam', id))!;
  };
  const row = (linkedAccountId: string) => ({
    id: `tx-${linkedAccountId}`, linkedAccountId, dedupKey: 'ref', bookingDate: '2026-12-01', amount: -5, currency: 'EUR' as const,
    status: 'booked' as const, firstSeenAt: '', lastSeenAt: '',
  });

  const [daily, savings, card] = (await consent('daily', 'savings', 'card')).linkedAccounts;
  await updateBankConnection('sam', id, { linkedAccounts: [daily, savings, { ...card, customName: 'Visa', statementDay: 21 }] });
  await setCardStatementCloseOverride('sam', id, card.id, '2026-02', '2026-02-24');
  for (const account of [daily, savings, card]) await writeBankTransactions('sam', account.id, [row(account.id)]);

  const fewer = await consent('daily');
  expect(fewer.linkedAccounts.map((l) => l.id)).toEqual([daily.id]);
  expect(fewer.formerAccounts?.map((l) => l.id)).toEqual([savings.id, card.id]);
  // Another renewal without them doesn't forget them either.
  expect((await consent('daily')).formerAccounts).toHaveLength(2);

  const all = await consent('card', 'savings', 'daily');
  expect(all.linkedAccounts.map((l) => l.id)).toEqual([card.id, savings.id, daily.id]);
  expect(all.linkedAccounts[0]).toMatchObject({ customName: 'Visa', statementDay: 21, statementCloseOverrides: { '2026-02': '2026-02-24' } });
  expect(all.formerAccounts).toBeUndefined();
  expect(await getBankTransactions('sam', savings.id)).toHaveLength(1);

  const finalConsent = await consent('daily');
  const alex = await createBankConnection('alex', { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
  await updateBankConnection('alex', alex.id, { linkedAccounts: [{ ...daily, connectionId: alex.id }] });
  await writeBankTransactions('alex', daily.id, [row(daily.id)]);
  await setTransactionCategory('alex', daily.id, row(daily.id).id, 'Pets');
  const second = await createBankConnection('sam', { aspspName: 'Other Bank', aspspCountry: 'FI' });
  await updateBankConnection('sam', second.id, { linkedAccounts: [{ ...daily, id: 'other-link', connectionId: second.id }] });
  await writeBankTransactions('sam', 'other-link', [row('other-link')]);
  for (const account of [daily, savings, card]) {
    await setTransactionCategory('sam', account.id, row(account.id).id, 'Pets');
  }
  await setMerchantRule('sam', { merchantKey: 'shop', merchantName: 'Shop', category: 'Pets' });
  const snapshot = await createBalanceSnapshot('sam', 'cash-account', 'cash', '2026-12', 100, 100, 'bank-sync');
  await appendBankSyncRun('sam', id, {
    id: 'run', connectionId: id, startedAt: '', trigger: 'manual', status: 'ok', perAccount: [], psuPresent: false,
  }, finalConsent.consentGrantedAt);
  expect(await getBankSyncRuns('sam', id)).toHaveLength(1);

  const revoke = Promise.withResolvers<void>();
  h.deleteSession.mockReturnValueOnce(revoke.promise);
  // Pass the older snapshot to verify teardown uses the latest stored links and session.
  const disconnect = teardownBankConnection('sam', initial);
  expect(h.deleteSession).toHaveBeenCalledWith(`session-${session}`);
  expect(await getBankConnectionById('sam', id)).toBeNull();
  expect(await getBankSessionSecret('sam', id)).toBeNull();
  expect(await getBankSyncRuns('sam', id)).toEqual([]);
  expect(await getTransactionCategories('sam')).toEqual([]);
  for (const account of [daily, savings, card]) expect(await getBankTransactions('sam', account.id)).toEqual([]);
  expect(await getBankConnectionById('alex', alex.id)).toBeTruthy();
  expect(await getBankTransactions('alex', daily.id)).toEqual([row(daily.id)]);
  expect(await getTransactionCategories('alex')).toHaveLength(1);
  expect(await getBankConnectionById('sam', second.id)).toBeTruthy();
  expect(await getBankTransactions('sam', 'other-link')).toEqual([row('other-link')]);
  expect(await getMerchantRules('sam')).toHaveLength(1);
  expect(await getBalanceSnapshots('sam')).toEqual([snapshot]);
  revoke.reject(new Error('Synthetic revoke failure'));
  const { linkIds, revokeFailed } = await disconnect;
  expect(new Set(linkIds)).toEqual(new Set([daily.id, savings.id, card.id]));
  expect(revokeFailed).toBe(true);
  expect(await getBankConnectionById('sam', id)).toBeNull();
});
