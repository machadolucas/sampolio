/**
 * What the money was spent on (pure, unit-tested): turns the synced ledgers of
 * all linked accounts into categorized spending.
 *
 * A transaction's category comes from the first of:
 *  1. the user's choice for that transaction,
 *  2. the user's rule for that shop,
 *  3. the card network's merchant category code,
 *  4. a guess from the shop's name.
 *
 * Money that only moves between the user's own accounts is not spending:
 * transfers to an own account and payments of a linked card's bill are left out
 * (the card's own purchases count instead). Refunds reduce their category.
 */

import { differenceInCalendarDays, parseISO } from 'date-fns';
import { guessItemCategory, nameWords } from '@/lib/category-utils';
import { txDisplayDate } from '@/lib/bank-utils';
import { isCardPayment, toCardTxn } from '@/lib/bank/card-billing';
import { matchCardPaymentsWithFingerprints, type CardPaymentSource } from '@/lib/bank/card-payment-match';
import { groupKeyFor } from '@/lib/retrospective';
import type { BankAccountLink, BankTransaction, Currency, MerchantRule, TransactionCategory, YearMonth } from '@/types';

export const UNCATEGORIZED = 'Uncategorized';

export type CategorySource = 'choice' | 'rule' | 'merchant-code' | 'guess' | 'none';

const COMPANY_FORMS = new Set(['oy', 'oyj', 'ab', 'ky', 'tmi', 'ltd', 'inc', 'gmbh', 'com', 'fi']);

/**
 * One shop, however the bank spells it: lowercase words without numbers (store
 * and receipt numbers change) or company forms. Falls back to the whole name.
 */
export function merchantKey(name: string): string {
  const words = nameWords(name);
  const kept = words.filter((w) => !/^\d+$/.test(w) && !COMPANY_FORMS.has(w));
  return (kept.length > 0 ? kept : words).join(' ').slice(0, 200);
}

// ISO 18245 merchant category codes, as [from, to, category].
const MERCHANT_CODES: [number, number, string][] = [
  [3000, 3999, 'Travel'], // airlines, car rental and hotel chains
  [4011, 4011, 'Transportation'], [4111, 4131, 'Transportation'], [4411, 4411, 'Travel'], [4511, 4582, 'Travel'],
  [4722, 4723, 'Travel'], [4784, 4789, 'Transportation'], [4812, 4816, 'Utilities'], [4899, 4900, 'Utilities'],
  [5411, 5411, 'Food & Groceries'], [5422, 5499, 'Food & Groceries'], [5541, 5542, 'Transportation'], [5552, 5552, 'Transportation'],
  [5811, 5814, 'Food & Groceries'], [5815, 5818, 'Entertainment'], [5912, 5912, 'Healthcare'], [5921, 5921, 'Food & Groceries'],
  [5200, 5399, 'Shopping'], [5611, 5699, 'Shopping'], [5712, 5735, 'Shopping'], [5931, 5999, 'Shopping'],
  [6300, 6399, 'Insurance'], [7011, 7033, 'Travel'], [7512, 7523, 'Transportation'], [7832, 7999, 'Entertainment'],
  [8011, 8099, 'Healthcare'], [8211, 8299, 'Education'], [9311, 9311, 'Taxes'],
];

export function categoryForMerchantCode(code: string | undefined): string | null {
  const value = Number(code);
  if (!code || !Number.isInteger(value)) return null;
  return MERCHANT_CODES.find(([from, to]) => value >= from && value <= to)?.[2] ?? null;
}

type CategorizableTransaction = Pick<
  BankTransaction,
  'id' | 'counterpartyName' | 'remittanceInfo' | 'bankTransactionCode' | 'merchantCategoryCode'
>;

export type Categorize = (tx: CategorizableTransaction) => { category: string | null; source: CategorySource };

/** The one place that decides a transaction's spending category. */
export function createCategorizer(rules: readonly MerchantRule[], choices: readonly TransactionCategory[]): Categorize {
  const byTx = new Map(choices.map((c) => [c.txId, c.category]));
  const byMerchant = new Map(rules.map((r) => [r.merchantKey, r.category]));
  return (tx) => {
    const choice = byTx.get(tx.id);
    if (choice) return { category: choice, source: 'choice' };
    const name = groupKeyFor(tx as BankTransaction);
    const rule = byMerchant.get(merchantKey(name));
    if (rule) return { category: rule, source: 'rule' };
    const coded = categoryForMerchantCode(tx.merchantCategoryCode);
    if (coded) return { category: coded, source: 'merchant-code' };
    const guess = guessItemCategory(name, 'expense');
    return guess ? { category: guess, source: 'guess' } : { category: null, source: 'none' };
  };
}

export interface SpendingLedger {
  link: Pick<BankAccountLink, 'id' | 'accountRole' | 'iban' | 'currency' | 'isExcluded'>;
  /** What the account is called in the UI. */
  label: string;
  transactions: BankTransaction[];
}

export interface SpendingEntry {
  txId: string;
  linkedAccountId: string;
  accountLabel: string;
  date: string; // purchase date, 'YYYY-MM-DD'
  month: YearMonth;
  merchant: string;
  merchantKey: string;
  /** Positive = spent, negative = refunded. */
  amount: number;
  /** The viewer's own part of a purchase shared in Split; absent = all of it. */
  myShare?: number;
  currency: Currency;
  category: string;
  source: CategorySource;
  isPending: boolean;
}

const normalizeIban = (value: string | undefined) => value?.replace(/\s/g, '').toUpperCase() || null;
const cents = (amount: number) => Math.round(Math.abs(amount) * 100);
const TRANSFER_DAYS = 3;

/** Ids of transactions that only move money between the user's own accounts. */
export function findOwnTransfers(ledgers: readonly SpendingLedger[]): Set<string> {
  const internal = new Set<string>();
  const ownIbans = new Set(ledgers.map((l) => normalizeIban(l.link.iban)).filter((i): i is string => i !== null));
  const cash = ledgers.filter((l) => l.link.accountRole !== 'credit-card');
  const cards = ledgers.filter((l) => l.link.accountRole === 'credit-card');

  for (const { transactions } of cash) {
    for (const tx of transactions) {
      const other = normalizeIban(tx.counterpartyAccount);
      if (other && ownIbans.has(other)) internal.add(tx.id);
    }
  }

  // Paying a card bill: the debit on the cash side, the credit on the card side.
  const sources: CardPaymentSource[] = cards.map(({ link, label, transactions }) => ({
    linkId: link.id,
    cardName: label,
    credits: transactions
      .filter((t) => isCardPayment(toCardTxn(t)))
      .map((t) => ({ date: t.bookingDate.slice(0, 10), amount: Math.abs(t.amount) })),
  }));
  for (const id of matchCardPaymentsWithFingerprints(cash.flatMap((l) => l.transactions), sources).keys()) internal.add(id);
  for (const { transactions } of cards) {
    for (const tx of transactions) if (isCardPayment(toCardTxn(tx))) internal.add(tx.id);
  }

  // The same amount leaving one own account and reaching another within days,
  // for banks that don't report the other account's number.
  const open = (sign: 1 | -1) =>
    cash.flatMap(({ link, transactions }) =>
      transactions
        .filter((t) => Math.sign(t.amount) === sign && !internal.has(t.id) && !t.merchantCategoryCode)
        .map((t) => ({ id: t.id, linkId: link.id, cents: cents(t.amount), date: parseISO(t.bookingDate.slice(0, 10)) }))
    );
  const credits = new Map<number, ReturnType<typeof open>>();
  for (const credit of open(1)) credits.set(credit.cents, [...(credits.get(credit.cents) ?? []), credit]);
  for (const debit of open(-1)) {
    const match = (credits.get(debit.cents) ?? [])
      .filter((c) => c.linkId !== debit.linkId && !internal.has(c.id))
      .map((c) => ({ c, days: Math.abs(differenceInCalendarDays(c.date, debit.date)) }))
      .filter(({ days }) => days <= TRANSFER_DAYS)
      .sort((a, b) => a.days - b.days || a.c.id.localeCompare(b.c.id))[0];
    if (!match) continue;
    internal.add(debit.id);
    internal.add(match.c.id);
  }
  return internal;
}

/**
 * Every purchase and refund across the ledgers, newest first. `myShareCents` is
 * transaction id → the viewer's part of the Split expense made from it.
 */
export function buildSpendingEntries(
  ledgers: readonly SpendingLedger[],
  categorize: Categorize,
  myShareCents?: ReadonlyMap<string, number>
): SpendingEntry[] {
  const active = ledgers.filter((l) => !l.link.isExcluded);
  const internal = findOwnTransfers(active);
  // Money coming in only counts when it comes back from a shop money went to;
  // salary and other income never lowers spending.
  const paidMerchants = new Set<string>();
  for (const { transactions } of active) {
    for (const tx of transactions) if (tx.amount < 0 && !internal.has(tx.id)) paidMerchants.add(merchantKey(groupKeyFor(tx)));
  }

  const entries: SpendingEntry[] = [];
  for (const { link, label, transactions } of active) {
    for (const tx of transactions) {
      if (tx.amount === 0 || internal.has(tx.id) || tx.status === 'other') continue;
      const merchant = groupKeyFor(tx);
      const key = merchantKey(merchant);
      if (tx.amount > 0 && link.accountRole !== 'credit-card' && !paidMerchants.has(key)) continue;
      const { category, source } = categorize(tx);
      const share = tx.amount < 0 ? myShareCents?.get(tx.id) : undefined;
      const date = txDisplayDate(tx).slice(0, 10);
      entries.push({
        txId: tx.id,
        linkedAccountId: link.id,
        accountLabel: label,
        date,
        month: date.slice(0, 7),
        merchant,
        merchantKey: key,
        amount: -tx.amount,
        ...(share !== undefined ? { myShare: Math.min(share / 100, -tx.amount) } : {}),
        currency: tx.currency,
        category: category ?? UNCATEGORIZED,
        source,
        isPending: tx.status === 'pending',
      });
    }
  }
  return entries.sort((a, b) => b.date.localeCompare(a.date) || a.txId.localeCompare(b.txId));
}

/** The same entries counting only the viewer's part of shared purchases. */
export function onlyMyShare(entries: readonly SpendingEntry[]): SpendingEntry[] {
  return entries.flatMap((e) => (e.myShare === undefined ? [e] : e.myShare === 0 ? [] : [{ ...e, amount: e.myShare }]));
}

export interface CategoryTotal {
  category: string;
  total: number;
  count: number;
}

/** Totals per category, biggest first; a category that only got refunds sorts last. */
export function totalsByCategory(entries: readonly SpendingEntry[]): CategoryTotal[] {
  const totals = new Map<string, CategoryTotal>();
  for (const e of entries) {
    const row = totals.get(e.category) ?? { category: e.category, total: 0, count: 0 };
    row.total += e.amount;
    row.count += 1;
    totals.set(e.category, row);
  }
  return [...totals.values()]
    .map((t) => ({ ...t, total: Math.round(t.total * 100) / 100 }))
    .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));
}

export interface MerchantTotal {
  merchant: string;
  merchantKey: string;
  total: number;
  count: number;
}

export function totalsByMerchant(entries: readonly SpendingEntry[]): MerchantTotal[] {
  const totals = new Map<string, MerchantTotal>();
  for (const e of entries) {
    const row = totals.get(e.merchantKey) ?? { merchant: e.merchant, merchantKey: e.merchantKey, total: 0, count: 0 };
    row.total += e.amount;
    row.count += 1;
    totals.set(e.merchantKey, row);
  }
  return [...totals.values()]
    .map((t) => ({ ...t, total: Math.round(t.total * 100) / 100 }))
    .sort((a, b) => b.total - a.total || a.merchant.localeCompare(b.merchant));
}

/**
 * The usual monthly spend per category: the median of the given full months,
 * months without any spending in the category included.
 */
export function typicalByCategory(entries: readonly SpendingEntry[], months: readonly YearMonth[]): Map<string, number> {
  const byCategory = new Map<string, Map<YearMonth, number>>();
  const wanted = new Set(months);
  for (const e of entries) {
    if (!wanted.has(e.month)) continue;
    const perMonth = byCategory.get(e.category) ?? new Map<YearMonth, number>();
    perMonth.set(e.month, (perMonth.get(e.month) ?? 0) + e.amount);
    byCategory.set(e.category, perMonth);
  }
  const out = new Map<string, number>();
  if (months.length === 0) return out;
  for (const [category, perMonth] of byCategory) {
    const values = months.map((m) => perMonth.get(m) ?? 0).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    out.set(category, Math.round(median * 100) / 100);
  }
  return out;
}
