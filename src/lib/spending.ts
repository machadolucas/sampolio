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
import { bookedCardPaymentCredits, matchCardPaymentsWithFingerprints, type CardPaymentSource, type CashDebitInput } from '@/lib/bank/card-payment-match';
import { groupKeyFor } from '@/lib/retrospective';
import type { BankAccountLink, BankTransaction, Currency, MerchantRule, TransactionCategory, YearMonth } from '@/types';

export function mostUsedCurrency(entries: readonly SpendingEntry[]): Currency {
  const counts = new Map<Currency, number>();
  for (const e of entries) counts.set(e.currency, (counts.get(e.currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'EUR';
}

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
  'id' | 'linkedAccountId' | 'counterpartyName' | 'remittanceInfo' | 'bankTransactionCode' | 'merchantCategoryCode'
>;

/** A bank code is a display fallback shared by unrelated purchases. A
 * reference number or punctuation alone cannot identify a shop either. */
export function shopRuleKey(tx: Pick<BankTransaction, 'counterpartyName' | 'remittanceInfo'>): string | null {
  const label = tx.counterpartyName?.trim() || tx.remittanceInfo?.split('\n')[0]?.trim();
  if (!label) return null;
  const key = merchantKey(label);
  return /\p{L}/u.test(key) && key !== 'other' ? key : null;
}

export type Categorize = (tx: CategorizableTransaction) => { category: string | null; source: CategorySource };

/** The one place that decides a transaction's spending category. */
export function createCategorizer(rules: readonly MerchantRule[], choices: readonly TransactionCategory[]): Categorize {
  const byTx = new Map(choices.map((c) => [`${c.linkedAccountId}:${c.txId}`, c.category]));
  const byMerchant = new Map(rules.map((r) => [r.merchantKey, r.category]));
  return (tx) => {
    const choice = byTx.get(`${tx.linkedAccountId}:${tx.id}`);
    if (choice) return { category: choice, source: 'choice' };
    const name = groupKeyFor(tx as BankTransaction);
    const key = byMerchant.size ? shopRuleKey(tx) : null;
    const rule = key && byMerchant.get(key);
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
  /** This row can be categorized individually, but it has no usable shop name. */
  unidentifiedMerchant?: true;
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

interface TransferSide {
  id: string;
  linkId: string;
  iban: string | null;
  other: string | null;
  date: Date;
  amountKey: string;
  credit: boolean;
}

/** Only infer a transfer when each side has the other as its unique best match. */
function pairCashTransfers(rows: TransferSide[], internal: Set<string>) {
  const credits = new Map<string, TransferSide[]>();
  const best = new Map<string, { score: number; match: string | null }>();
  const consider = (id: string, match: string, score: number) => {
    const current = best.get(id);
    if (!current || score < current.score) best.set(id, { score, match });
    else if (current.score === score && current.match !== match) current.match = null;
  };
  for (const row of rows) {
    if (!row.credit) continue;
    const bucket = credits.get(row.amountKey);
    if (bucket) bucket.push(row);
    else credits.set(row.amountKey, [row]);
  }
  for (const debit of rows) {
    if (debit.credit || (internal.has(debit.id) && !debit.other)) continue;
    for (const credit of credits.get(debit.amountKey) ?? []) {
      if (credit.linkId === debit.linkId || (debit.iban && debit.iban === credit.iban)) continue;
      if ((debit.other && debit.other !== credit.iban) || (credit.other && credit.other !== debit.iban)) continue;
      const days = Math.abs(differenceInCalendarDays(credit.date, debit.date));
      if (!Number.isFinite(days) || days > TRANSFER_DAYS) continue;
      // Explicit account numbers outrank proximity. Keep known transfers in
      // the pairing so a credit cannot also swallow an unrelated purchase.
      const score = days + (Number(!debit.other) + Number(!credit.other)) * (TRANSFER_DAYS + 1);
      consider(debit.id, credit.id, score);
      consider(credit.id, debit.id, score);
    }
  }
  for (const [id, { match }] of best) {
    if (match && best.get(match)?.match === id) internal.add(id);
  }
}

/** Ids of transactions that only move money between the user's own accounts. */
export function findOwnTransfers(ledgers: readonly SpendingLedger[]): Set<string> {
  const internal = new Set<string>();
  const ownIbans = new Set(ledgers.map((l) => normalizeIban(l.link.iban)).filter((i): i is string => i !== null));
  const cash = ledgers.filter((l) => l.link.accountRole !== 'credit-card');
  const cards = ledgers.filter((l) => l.link.accountRole === 'credit-card');
  const cashRows: TransferSide[] = [];
  const billCandidates: CashDebitInput[] = [];
  for (const { link, transactions } of cash) {
    const iban = normalizeIban(link.iban);
    for (const tx of transactions) {
      // The bank mapper can report this ledger's own IBAN when the other
      // party's number was absent. It provides no evidence of a transfer.
      const reported = normalizeIban(tx.counterpartyAccount);
      const other = reported === iban ? null : reported;
      const knownTransfer = !!other && ownIbans.has(other);
      if (knownTransfer) internal.add(tx.id);
      if (tx.status !== 'booked' || tx.amount === 0 || tx.merchantCategoryCode) continue;
      if (cards.length && tx.amount < 0) {
        if (!knownTransfer) billCandidates.push(tx);
        else {
          // Reserve the settlement even though the debit is already hidden.
          const destinationCardIds = cards.filter((c) => normalizeIban(c.link.iban) === other).map((c) => c.link.id);
          if (destinationCardIds.length) billCandidates.push({ ...tx, destinationCardIds });
        }
      }
      if (cash.length < 2 || (other && !knownTransfer)) continue;
      cashRows.push({
        id: tx.id, linkId: link.id, iban, other, credit: tx.amount > 0,
        amountKey: `${tx.currency}:${cents(tx.amount)}`, date: parseISO(tx.bookingDate.slice(0, 10)),
      });
    }
  }

  const sources: CardPaymentSource[] = cards.map(({ link, label, transactions }) => ({
    linkId: link.id,
    cardName: label,
    credits: bookedCardPaymentCredits(transactions),
  }));
  for (const id of matchCardPaymentsWithFingerprints(billCandidates, sources).keys()) internal.add(id);
  for (const { transactions } of cards) {
    for (const tx of transactions) if (isCardPayment(toCardTxn(tx))) internal.add(tx.id);
  }

  pairCashTransfers(cashRows, internal);
  return internal;
}

/** A generic transaction code or "Other" label cannot identify a refund. */
function refundKey(tx: BankTransaction): string | null {
  const key = shopRuleKey(tx);
  return key ? `${tx.currency}:${key}` : null;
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
  // Cash credits need a purchase at the same merchant in the same currency.
  const paidMerchants = new Set<string>();
  for (const { transactions } of active) {
    for (const tx of transactions) {
      if (tx.amount >= 0 || tx.status === 'other' || internal.has(tx.id)) continue;
      const key = refundKey(tx);
      if (key) paidMerchants.add(key);
    }
  }

  const entries: SpendingEntry[] = [];
  for (const { link, label, transactions } of active) {
    for (const tx of transactions) {
      if (tx.amount === 0 || internal.has(tx.id) || tx.status === 'other') continue;
      if (tx.amount > 0 && link.accountRole !== 'credit-card') {
        const refund = refundKey(tx);
        if (!refund || !paidMerchants.has(refund)) continue;
      }
      const merchant = groupKeyFor(tx);
      const key = shopRuleKey(tx);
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
        merchantKey: key ?? `unknown:${merchantKey(merchant)}`,
        ...(key ? {} : { unidentifiedMerchant: true as const }),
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
