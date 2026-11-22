import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BankAccountLink } from '@/types';
import { cardStatementCloseOverrideSchema } from '@/lib/schemas/bank.schema';
import {
  createBankConnection,
  getBankConnectionById,
  setCardStatementCloseOverride,
  updateBankConnection,
} from './bank-connections';
import { closeDb } from './sqlite/client';

describe('card statement closing dates', () => {
  let tmp: ReturnType<typeof useTempDataDir>;

  beforeAll(() => {
    tmp = useTempDataDir('sampolio-card-closes-');
    closeDb();
  });
  afterAll(() => {
    closeDb();
    tmp.cleanup();
  });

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
