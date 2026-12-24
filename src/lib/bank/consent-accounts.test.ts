import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ createSession: vi.fn() }));
vi.mock('next/cache', () => ({ updateTag: vi.fn() }));
vi.mock('./client', async (original) => ({ ...(await original<object>()), createSession: h.createSession }));
vi.mock('./sync', () => ({ runSync: vi.fn() }));

import { closeDb } from '@/lib/db/sqlite/client';
import { createBankConnection, getBankConnectionById, setCardStatementCloseOverride, updateBankConnection, writeBankSessionSecret } from '@/lib/db/bank-connections';
import { getBankTransactions, writeBankTransactions } from '@/lib/db/bank-transactions';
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

it('continues an account that a renewal left out when a later one includes it again', async () => {
  const { id } = await createBankConnection('sam', { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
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

  // Disconnecting clears what was kept, too.
  await teardownBankConnection('sam', await consent('daily'));
  for (const account of [daily, savings, card]) expect(await getBankTransactions('sam', account.id)).toEqual([]);
});
