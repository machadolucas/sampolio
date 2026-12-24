import { describe, expect, it } from 'vitest';
import {
  buildSpendingEntries, categoryForMerchantCode, createCategorizer, findOwnTransfers, merchantKey, onlyMyShare,
  totalsByCategory, totalsByMerchant, typicalByCategory, UNCATEGORIZED, type SpendingLedger,
} from './spending';
import { ITEM_CATEGORIES } from './constants';
import type { BankTransaction, MerchantRule } from '@/types';

let n = 0;
const tx = (amount: number, counterpartyName: string | undefined, over: Partial<BankTransaction> = {}): BankTransaction => ({
  id: over.id ?? `tx-${++n}`, linkedAccountId: 'cash', dedupKey: `d-${n}`, bookingDate: '2026-05-10', amount,
  currency: 'EUR', status: 'booked', counterpartyName, firstSeenAt: '', lastSeenAt: '', ...over,
});
const ledger = (id: string, transactions: BankTransaction[], over: Partial<SpendingLedger['link']> = {}): SpendingLedger => ({
  link: { id, accountRole: 'cash', currency: 'EUR', ...over }, label: id, transactions,
});
const rule = (name: string, category: string): MerchantRule => ({
  id: name, userId: 'alex', merchantKey: merchantKey(name), merchantName: name, category, createdAt: '', updatedAt: '',
});
const guessOnly = createCategorizer([], []);

describe('merchantKey', () => {
  it('ignores case, store numbers and company forms', () => {
    expect(merchantKey('PRISMA SATUMAA 1234')).toBe(merchantKey('Prisma Satumaa'));
    expect(merchantKey('Verkkokauppa.com Oyj')).toBe('verkkokauppa');
    expect(merchantKey('Prisma Satumaa')).not.toBe(merchantKey('Prisma Mallila'));
    expect(merchantKey('112')).toBe('112'); // never empty
  });
});

describe('createCategorizer', () => {
  const pharmacyCode = { merchantCategoryCode: '5912' };

  it('prefers the choice, then the shop rule, the card code and the guess', () => {
    const shop = tx(-10, 'Prisma Mallila', { id: 'a', ...pharmacyCode });
    expect(guessOnly(tx(-10, 'Prisma Mallila'))).toEqual({ category: 'Food & Groceries', source: 'guess' });
    expect(guessOnly(shop)).toEqual({ category: 'Healthcare', source: 'merchant-code' });
    const withRule = createCategorizer([rule('Prisma Mallila', 'Shopping')], []);
    expect(withRule(shop)).toEqual({ category: 'Shopping', source: 'rule' });
    const withChoice = createCategorizer([rule('Prisma Mallila', 'Shopping')], [{ txId: 'a', linkedAccountId: 'cash', category: 'Pets', updatedAt: '' }]);
    expect(withChoice(shop)).toEqual({ category: 'Pets', source: 'choice' });
  });

  it('says when it does not know', () => {
    expect(guessOnly(tx(-10, 'Xyzzy Ltd'))).toEqual({ category: null, source: 'none' });
  });

  it('maps merchant codes only to real categories', () => {
    for (const code of ['5411', '5812', '5541', '3001', '7011', '5311', '6300', '8011', '8220', '9311', '4900', '7832']) {
      expect(ITEM_CATEGORIES, code).toContain(categoryForMerchantCode(code));
    }
    expect(categoryForMerchantCode('0001')).toBeNull();
    expect(categoryForMerchantCode(undefined)).toBeNull();
  });
});

describe('findOwnTransfers', () => {
  it('leaves out transfers to an own account number', () => {
    const out = tx(-500, 'Savings', { counterpartyAccount: 'FI00 1111 2222' });
    expect(findOwnTransfers([ledger('cash', [out]), ledger('savings', [], { iban: 'FI0011112222', accountRole: 'savings' })])).toEqual(new Set([out.id]));
  });

  it('pairs an equal debit and credit between two own accounts within days, once', () => {
    const out = tx(-200, 'Own transfer');
    const other = tx(-200, 'Some shop', { bookingDate: '2026-05-09' });
    const into = tx(200, 'Own transfer', { bookingDate: '2026-05-10' });
    const found = findOwnTransfers([ledger('cash', [out, other]), ledger('savings', [into], { accountRole: 'savings' })]);
    expect(found).toEqual(new Set([out.id, into.id]));
    const late = { ...into, bookingDate: '2026-05-20' };
    expect(findOwnTransfers([ledger('cash', [out]), ledger('savings', [late])]).size).toBe(0);
  });

  it('never pairs a card purchase, which carries a merchant code', () => {
    const purchase = tx(-20, 'Shop', { merchantCategoryCode: '5411' });
    expect(findOwnTransfers([ledger('cash', [purchase]), ledger('savings', [tx(20, 'Sam')])]).size).toBe(0);
  });
});

describe('buildSpendingEntries', () => {
  it("counts a card's purchases once and leaves the bill payment out", () => {
    const purchases = [tx(-60, 'Prisma', { bookingDate: '2026-05-02' }), tx(-40, 'Neste', { bookingDate: '2026-05-03' })];
    const entries = buildSpendingEntries(
      [
        ledger('cash', [tx(-100, 'Example Bank', { bookingDate: '2026-05-20' })]),
        ledger('card', [...purchases, tx(100, undefined, { bookingDate: '2026-05-21' })], { accountRole: 'credit-card' }),
      ],
      guessOnly
    );
    expect(entries.map((e) => [e.merchant, e.amount])).toEqual([['Neste', 40], ['Prisma', 60]]);
  });

  it('nets refunds from a shop but ignores salary and other income', () => {
    const entries = buildSpendingEntries([ledger('cash', [tx(-80, 'Zalando'), tx(30, 'ZALANDO 77'), tx(3000, 'Employer Oy')])], guessOnly);
    expect(totalsByCategory(entries)).toEqual([{ category: 'Shopping', total: 50, count: 2 }]);
  });

  it('uses the purchase date, marks pending rows and skips excluded accounts', () => {
    const row = tx(-5, 'Cafe', { bookingDate: '2026-06-01', transactionDate: '2026-05-31', status: 'pending' });
    const entries = buildSpendingEntries([ledger('cash', [row]), ledger('old', [tx(-9, 'Cafe')], { isExcluded: true })], guessOnly);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ date: '2026-05-31', month: '2026-05', isPending: true });
  });

  it("can count only the viewer's share of split purchases", () => {
    const shared = tx(-50, 'Prisma', { id: 'shared' });
    const theirs = tx(-20, 'Prisma', { id: 'theirs' });
    const entries = buildSpendingEntries([ledger('cash', [shared, theirs])], guessOnly, new Map([['shared', 2500], ['theirs', 0]]));
    expect(entries.map((e) => [e.txId, e.amount])).toEqual([['shared', 50], ['theirs', 20]]);
    expect(onlyMyShare(entries).map((e) => [e.txId, e.amount])).toEqual([['shared', 25]]);
  });

  it('files unknown shops as uncategorized rather than hiding them', () => {
    expect(buildSpendingEntries([ledger('cash', [tx(-7, 'Xyzzy')])], guessOnly)[0]).toMatchObject({ category: UNCATEGORIZED, source: 'none' });
  });
});

describe('summaries', () => {
  const entries = buildSpendingEntries(
    [ledger('cash', [
      tx(-10, 'Prisma Mallila', { bookingDate: '2026-03-05' }), tx(-30, 'Prisma Mallila', { bookingDate: '2026-04-05' }),
      tx(-50, 'PRISMA MALLILA 12', { bookingDate: '2026-05-05' }), tx(-400, 'Gigantti', { bookingDate: '2026-05-06' }),
    ])],
    guessOnly
  );

  it('totals by shop, joining spelling variants', () => {
    expect(totalsByMerchant(entries)).toEqual([
      { merchant: 'Gigantti', merchantKey: 'gigantti', total: 400, count: 1 },
      expect.objectContaining({ merchantKey: 'prisma mallila', total: 90, count: 3 }),
    ]);
  });

  it('calls a one-off month untypical by using the median, zeros included', () => {
    const typical = typicalByCategory(entries, ['2026-03', '2026-04', '2026-05']);
    expect(typical.get('Food & Groceries')).toBe(30);
    expect(typical.get('Shopping')).toBe(0);
    expect(typicalByCategory(entries, []).size).toBe(0);
  });
});
