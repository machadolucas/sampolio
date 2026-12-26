import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BankAccountLink, BankTransaction } from '@/types';
import { createBankConnection, detachBankConnection, updateBankConnection } from './bank-connections';
import { writeBankTransactions } from './bank-transactions';
import {
  deleteReviewedMerchantRule, getMerchantRules, getTransactionCategories, saveBankTransactionCategory,
  setMerchantRule, setTransactionCategory,
} from './spending';
import { closeDb, getSqlite } from './sqlite/client';
import { putDoc } from './sqlite/docs';
import { merchantRule } from './sqlite/schema';
import { restoreFromTrash } from './trash';
import { deleteUserDataGroups } from './user-data';

let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-category-save-');
});
afterEach(() => {
  closeDb();
  tmp.cleanup();
});

const userId = 'alex';
const purchase = { linkedAccountId: 'visa', txId: 'tx-1', category: 'Pets', applyToShop: false };

async function seedLedger(details: Partial<BankTransaction> = {}) {
  const { id } = await createBankConnection(userId, { aspspName: 'Synthetic Bank', aspspCountry: 'FI' });
  const link: BankAccountLink = {
    id: purchase.linkedAccountId, connectionId: id, accountUid: 'card-uid', currency: 'EUR', accountRole: 'credit-card',
  };
  await updateBankConnection(userId, id, { linkedAccounts: [link] });
  await writeBankTransactions(userId, link.id, [{
    id: purchase.txId, linkedAccountId: link.id, dedupKey: 'card-purchase',
    bookingDate: '2026-12-01', amount: -5, currency: 'EUR', status: 'booked',
    firstSeenAt: '', lastSeenAt: '', counterpartyName: 'Zoo 123', ...details,
  }]);
  return { id, link };
}

describe('bank transaction categories', () => {
  it('stores and clears individual choices, then replaces an individual choice with a shop rule', async () => {
    await seedLedger();
    expect(saveBankTransactionCategory(userId, purchase)).toEqual({ status: 'saved', merchantName: 'Zoo 123' });
    expect(await getTransactionCategories(userId)).toMatchObject([{ txId: purchase.txId, category: 'Pets' }]);
    expect(saveBankTransactionCategory(userId, { ...purchase, category: null }).status).toBe('saved');
    expect(await getTransactionCategories(userId)).toEqual([]);

    await setTransactionCategory(userId, purchase.linkedAccountId, purchase.txId, 'Travel');
    expect(saveBankTransactionCategory(userId, { ...purchase, applyToShop: true }).status).toBe('saved');
    expect(await getMerchantRules(userId)).toMatchObject([{ merchantKey: 'zoo', merchantName: 'Zoo 123', category: 'Pets' }]);
    expect(await getTransactionCategories(userId)).toEqual([]);
  });

  it.each(['disconnect', 'reset'] as const)('rejects late choice and rule writes after %s', async (operation) => {
    const { id } = await seedLedger();
    if (operation === 'disconnect') detachBankConnection(userId, id);
    else deleteUserDataGroups(userId, ['bank', 'spendingRules']);

    expect(saveBankTransactionCategory(userId, purchase)).toEqual({ status: 'account-missing' });
    expect(saveBankTransactionCategory(userId, { ...purchase, applyToShop: true })).toEqual({ status: 'account-missing' });
    expect(await getMerchantRules(userId)).toEqual([]);
    expect(await getTransactionCategories(userId)).toEqual([]);
  });

  it('requires a current visible link owned by the caller and the exact ledger row', async () => {
    const { id, link } = await seedLedger();
    expect(saveBankTransactionCategory('sam', purchase)).toEqual({ status: 'account-missing' });
    expect(saveBankTransactionCategory(userId, { ...purchase, txId: 'missing' })).toEqual({ status: 'transaction-missing' });
    await updateBankConnection(userId, id, { linkedAccounts: [{ ...link, isExcluded: true }] });
    expect(saveBankTransactionCategory(userId, purchase)).toEqual({ status: 'account-missing' });
    await updateBankConnection(userId, id, { linkedAccounts: [], formerAccounts: [link] });
    expect(saveBankTransactionCategory(userId, purchase)).toEqual({ status: 'account-missing' });
    expect(await getTransactionCategories(userId)).toEqual([]);
  });

  it('rolls back a shop rule when clearing the individual choice fails', async () => {
    await seedLedger();
    const choice = await setTransactionCategory(userId, purchase.linkedAccountId, purchase.txId, 'Travel');
    getSqlite().exec(`CREATE TEMP TRIGGER fail_category_clear BEFORE DELETE ON transaction_category
      BEGIN SELECT RAISE(ABORT, 'test category clear failure'); END`);
    try {
      expect(() => saveBankTransactionCategory(userId, { ...purchase, applyToShop: true })).toThrow('test category clear failure');
    } finally {
      getSqlite().exec('DROP TRIGGER fail_category_clear');
    }
    expect(await getMerchantRules(userId)).toEqual([]);
    expect(await getTransactionCategories(userId)).toEqual([choice]);
  });

  it.each([undefined, '...'])('permits an individual choice with an unusable shop name (%s)', async (counterpartyName) => {
    await seedLedger({ counterpartyName, bankTransactionCode: 'Card purchase' });
    expect(saveBankTransactionCategory(userId, { ...purchase, applyToShop: true })).toEqual({ status: 'shop-unavailable' });
    expect(await getMerchantRules(userId)).toEqual([]);
    expect(saveBankTransactionCategory(userId, purchase).status).toBe('saved');
  });

  it('refuses to edit an ambiguous legacy shop without changing either rule or the individual choice', async () => {
    await seedLedger();
    const rule = await setMerchantRule(userId, { merchantKey: 'zoo', merchantName: 'Zoo', category: 'Shopping' });
    const duplicate = { ...rule, id: 'legacy-rule', category: 'Food & Groceries' };
    putDoc(merchantRule, { userId, id: duplicate.id }, duplicate);
    const choice = await setTransactionCategory(userId, purchase.linkedAccountId, purchase.txId, 'Travel');

    expect(saveBankTransactionCategory(userId, { ...purchase, applyToShop: true })).toEqual({ status: 'duplicate-rules' });
    expect(await getMerchantRules(userId)).toEqual(expect.arrayContaining([rule, duplicate]));
    expect(await getTransactionCategories(userId)).toEqual([choice]);
  });
});

describe('removing reviewed shop rules', () => {
  it('can undo removal of a legacy duplicate while the other rule is unchanged', async () => {
    const rule = await setMerchantRule(userId, { merchantKey: 'zoo', merchantName: 'Zoo', category: 'Shopping' });
    const duplicate = { ...rule, id: 'legacy', category: 'Pets', updatedAt: undefined };
    putDoc(merchantRule, { userId, id: duplicate.id }, duplicate);
    const before = await getMerchantRules(userId);
    const result = deleteReviewedMerchantRule(userId, duplicate.id, { ...duplicate, updatedAt: '' });
    if (typeof result === 'string') throw new Error(result);
    expect(await getMerchantRules(userId)).toEqual([rule]);
    expect(restoreFromTrash(userId, result.undoId)).toHaveLength(1);
    expect(await getMerchantRules(userId)).toEqual(before);
  });

  it('protects another user and a newer rule under the same id', async () => {
    const original = await setMerchantRule(userId, { merchantKey: 'zoo', merchantName: 'Zoo', category: 'Shopping' });
    const changed = await setMerchantRule(userId, { merchantKey: 'zoo', merchantName: 'Zoo', category: 'Pets' });
    expect(changed.id).toBe(original.id);
    expect(deleteReviewedMerchantRule(userId, original.id, original)).toBe('changed');
    expect(deleteReviewedMerchantRule('sam', original.id, changed)).toBe('missing');
    expect(await getMerchantRules(userId)).toEqual([changed]);
    expect(deleteReviewedMerchantRule(userId, original.id, changed)).toEqual({ undoId: expect.any(String) });
    expect(await getMerchantRules(userId)).toEqual([]);
  });
});
