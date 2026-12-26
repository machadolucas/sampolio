/**
 * Regular charges across all accounts and cards (pure, unit-tested): monthly,
 * quarterly and yearly payments, what they cost a year and whether the price
 * changed. Stricter than a guess: the dates must keep the rhythm, and the
 * latest charge must be recent, so a cancelled subscription drops out.
 */

import { addMonths, differenceInCalendarDays, format, parseISO } from 'date-fns';
import type { SpendingEntry } from '@/lib/spending';
import type { Currency } from '@/types';

export type ChargeInterval = 'monthly' | 'quarterly' | 'yearly';

export interface Subscription {
  merchantKey: string;
  merchant: string;
  category: string;
  linkedAccountId: string;
  accountLabel: string;
  currency: Currency;
  interval: ChargeInterval;
  /** Latest charge. */
  amount: number;
  yearlyCost: number;
  lastDate: string;
  nextDate: string;
  /** Set when the latest price differs from the one before it. */
  priceChange: { from: number; since: string } | null;
}

const RHYTHMS: { interval: ChargeInterval; months: number; days: number; slack: number; minCharges: number }[] = [
  { interval: 'monthly', months: 1, days: 30.4, slack: 6, minCharges: 3 },
  { interval: 'quarterly', months: 3, days: 91.3, slack: 12, minCharges: 3 },
  { interval: 'yearly', months: 12, days: 365.25, slack: 20, minCharges: 2 },
];
/** A regular charge may drift or be raised, but not double from one to the next. */
const MAX_STEP = 0.35;

const isNewPrice = (a: number, b: number) => Math.abs(a - b) > Math.max(0.5, b * 0.03);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The latest unbroken run of charges that keeps one rhythm, or null. */
function latestRun(charges: SpendingEntry[], today: Date) {
  for (const rhythm of RHYTHMS) {
    const run = [charges[charges.length - 1]];
    for (let i = charges.length - 2; i >= 0; i--) {
      const newer = run[0];
      const gap = differenceInCalendarDays(parseISO(newer.date), parseISO(charges[i].date));
      if (Math.abs(gap - rhythm.days) > rhythm.slack) break;
      if (Math.abs(newer.amount - charges[i].amount) > Math.max(1, charges[i].amount * MAX_STEP)) break;
      run.unshift(charges[i]);
    }
    if (run.length < rhythm.minCharges) continue;
    const sinceLast = differenceInCalendarDays(today, parseISO(run[run.length - 1].date));
    if (sinceLast > rhythm.days + rhythm.slack * 2) continue; // stopped
    return { rhythm, run };
  }
  return null;
}

export function detectSubscriptions(entries: readonly SpendingEntry[], today: string): Subscription[] {
  const byShop = new Map<string, SpendingEntry[]>();
  for (const e of entries) {
    if (e.amount <= 0 || e.unidentifiedMerchant) continue;
    // Two plans at one company on different cards are two subscriptions.
    const key = `${e.merchantKey}|${e.linkedAccountId}|${e.currency}`;
    const charges = byShop.get(key);
    if (charges) charges.push(e);
    else byShop.set(key, [e]);
  }

  const now = parseISO(today);
  const found: Subscription[] = [];
  for (const rows of byShop.values()) {
    const charges = [...rows].sort((a, b) => a.date.localeCompare(b.date));
    if (charges.length < 2) continue;
    const match = latestRun(charges, now);
    if (!match) continue;
    const { rhythm, run } = match;
    // A shop visited in between as well is a habit, not a subscription.
    const inBetween = charges.filter((c) => c.date >= run[0].date).length - run.length;
    if (inBetween > 0) continue;

    const last = run[run.length - 1];
    let priceChange: Subscription['priceChange'] = null;
    for (let i = run.length - 1; i > 0; i--) {
      if (isNewPrice(run[i].amount, run[i - 1].amount)) {
        // Only a settled new price: bills that vary every time have no "price".
        const varies = run.slice(1, i).some((c, j) => isNewPrice(c.amount, run[j].amount));
        if (!varies) priceChange = { from: round2(run[i - 1].amount), since: run[i].date };
        break;
      }
    }
    found.push({
      merchantKey: last.merchantKey,
      merchant: last.merchant,
      category: last.category,
      linkedAccountId: last.linkedAccountId,
      accountLabel: last.accountLabel,
      currency: last.currency,
      interval: rhythm.interval,
      amount: round2(last.amount),
      yearlyCost: round2(last.amount * (12 / rhythm.months)),
      lastDate: last.date,
      nextDate: format(addMonths(parseISO(last.date), rhythm.months), 'yyyy-MM-dd'),
      priceChange,
    });
  }
  return found.sort((a, b) => b.yearlyCost - a.yearlyCost || a.merchant.localeCompare(b.merchant));
}

/** Household bills are regular too, but nobody "cancels" them on a whim. */
const BILL_CATEGORIES = new Set(['Housing', 'Utilities', 'Insurance', 'Debt Payment', 'Taxes', 'Savings', 'Healthcare', 'Education']);
export const isHouseholdBill = (s: Pick<Subscription, 'category'>) => BILL_CATEGORIES.has(s.category);
