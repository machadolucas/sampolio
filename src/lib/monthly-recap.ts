/**
 * The monthly recap and the year in review (pure, unit-tested): turns what is
 * already stored into at most five short cards. A card without real data is
 * left out; `null` means there isn't enough to tell a story.
 */

import { formatCents, formatCurrency, formatYearMonth } from '@/lib/constants';
import { addMonths } from '@/lib/projection';
import { totalsByCategory, totalsByMerchant, typicalByCategory, UNCATEGORIZED, type SpendingEntry } from '@/lib/spending';
import type { Currency, YearMonth } from '@/types';

export type RecapCardKind = 'net-worth' | 'top-category' | 'surprise' | 'split' | 'goals' | 'favourite' | 'biggest';

export interface RecapCard {
  kind: RecapCardKind;
  emoji: string;
  title: string;
  /** The one number, already formatted. */
  headline: string;
  detail: string;
  currencyRows?: { currency: Currency; spent: string; detail: string }[];
  tone: 'good' | 'bad' | 'neutral';
}

export interface Recap {
  period: { kind: 'month'; month: YearMonth } | { kind: 'year'; year: number };
  title: string;
  cards: RecapCard[];
}

export interface RecapInput {
  /** Personal purchases and the primary account's net worth can use different currencies. */
  currency: Currency;
  worthCurrency: Currency;
  otherCurrencyCount: number;
  /** Month-end net worth, any order. */
  history: readonly { yearMonth: YearMonth; netWorth: number; estimated: boolean }[];
  /** Purchases, covering the period and the months to compare with. */
  entries: readonly SpendingEntry[];
  split: readonly { currency: Currency; spentCents: number; paidByMeCents: number; unknownPaidCents: number; netCents: number }[] | null;
  goals: readonly { name: string; emoji?: string; percentComplete: number }[];
  money: (amount: number) => string;
}

const MIN_CARDS = 2;
const SURPRISE_MIN_AMOUNT = 20;
const SURPRISE_MIN_SHARE = 0.25;
/** Categories compared with their usual month need at least this much history. */
const TYPICAL_MONTHS = 6;

const pct = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`;

function netWorthCard(input: RecapInput, from: YearMonth, to: YearMonth, span: string): RecapCard | null {
  const at = (month: YearMonth) => input.history.find((h) => h.yearMonth === month && !h.estimated);
  const start = at(from);
  const end = at(to);
  if (!start || !end) return null;
  const money = input.worthCurrency === input.currency ? input.money : (n: number) => formatCurrency(n, input.worthCurrency);
  const change = end.netWorth - start.netWorth;
  const flat = Math.abs(change) < 1;
  return {
    kind: 'net-worth',
    emoji: flat ? '⚖️' : change > 0 ? '📈' : '📉',
    title: `Net worth · ${input.worthCurrency}`,
    headline: flat ? 'No change' : `${change > 0 ? '+' : ''}${money(change)}`,
    detail: `You ended ${span} with ${money(end.netWorth)}.`,
    tone: flat ? 'neutral' : change > 0 ? 'good' : 'bad',
  };
}

function goalsCard(input: RecapInput): RecapCard | null {
  const reached = input.goals.filter((g) => g.percentComplete >= 100);
  const open = input.goals.filter((g) => g.percentComplete < 100 && g.percentComplete > 0)
    .sort((a, b) => b.percentComplete - a.percentComplete);
  if (reached.length > 0) {
    return {
      kind: 'goals', emoji: '🎉', title: 'Goals now',
      headline: reached.length === 1 ? `${reached[0].name}: reached!` : `${reached.length} goals reached`,
      detail: open[0] ? `Next up: ${open[0].name}, ${Math.floor(open[0].percentComplete)}% there.` : 'Time to set a new one?',
      tone: 'good',
    };
  }
  if (!open[0]) return null;
  return {
    kind: 'goals', emoji: open[0].emoji || '🎯', title: 'Goals now',
    headline: `${open[0].name}: ${Math.floor(open[0].percentComplete)}%`,
    detail: open.length > 1 ? `Your closest of ${open.length} goals.` : 'Every bit counts.',
    tone: 'neutral',
  };
}

function splitCard(input: RecapInput): RecapCard | null {
  const rows = input.split?.filter((s) => s.spentCents > 0 || s.netCents !== 0).map((s) => {
    const money = (cents: number) => formatCents(cents, s.currency);
    const position = s.netCents < 0 ? `At month end you owed ${money(-s.netCents)} net.`
      : s.netCents > 0 ? `At month end you were owed ${money(s.netCents)} net.`
        : 'Your month-end net was zero.';
    if (!s.spentCents) return { currency: s.currency, spent: 'No new expenses', detail: position };
    const paid = s.unknownPaidCents > 0
      ? `Recorded as paid by you ${money(s.paidByMeCents)}. Payer unknown for ${money(s.unknownPaidCents)}.`
      : `You paid ${pct(s.paidByMeCents, s.spentCents)} of it.`;
    return {
      currency: s.currency, spent: money(s.spentCents),
      detail: `${paid} ${position}`,
    };
  });
  if (!rows?.length) return null;
  return {
    kind: 'split', emoji: '🤝',
    title: rows.length === 1 ? `Shared expenses · ${rows[0].currency}` : 'Shared expenses',
    headline: rows.length === 1 ? rows[0].spent : `${rows.length} currencies`,
    detail: rows.length === 1 ? rows[0].detail : 'Shown separately without conversion.',
    ...(rows.length > 1 && { currencyRows: rows }),
    tone: 'neutral',
  };
}

const known = (entries: readonly SpendingEntry[]) => entries.filter((e) => e.category !== UNCATEGORIZED);

function finish(period: Recap['period'], title: string, cards: (RecapCard | null)[]): Recap | null {
  const present = cards.filter((c): c is RecapCard => c !== null);
  return present.length >= MIN_CARDS ? { period, title, cards: present } : null;
}

export function buildMonthlyRecap(month: YearMonth, input: RecapInput): Recap | null {
  const { money } = input;
  const mine = known(input.entries.filter((e) => e.month === month));
  const totals = totalsByCategory(mine).filter((t) => t.total > 0);
  const spent = totals.reduce((sum, t) => sum + t.total, 0);

  const recorded = new Set(input.entries.map((e) => e.month));
  const before = Array.from({ length: TYPICAL_MONTHS }, (_, i) => addMonths(month, -1 - i)).filter((m) => recorded.has(m));
  const typical = before.length >= 3 ? typicalByCategory(input.entries, before) : new Map<string, number>();

  const top = totals[0];
  const usualTop = top && typical.get(top.category);
  const topCard: RecapCard | null = top
    ? {
        kind: 'top-category', emoji: '🛒', title: 'Biggest category',
        headline: `${top.category}: ${money(top.total)}`,
        detail: `${pct(top.total, spent)} of categorized ${input.currency} purchases.${usualTop ? ` Usually it's about ${money(usualTop)}.` : ''}`,
        tone: 'neutral',
      }
    : null;

  // What differed most from a usual month, categories that went quiet included.
  const surprise = [...new Set([...totals.map((t) => t.category), ...typical.keys()])]
    .filter((c) => c !== UNCATEGORIZED && typical.has(c))
    .map((category) => {
      const usual = typical.get(category) ?? 0;
      const now = totals.find((t) => t.category === category)?.total ?? 0;
      return { category, usual, now, diff: now - usual };
    })
    .filter(({ diff, usual }) => Math.abs(diff) >= SURPRISE_MIN_AMOUNT && Math.abs(diff) >= usual * SURPRISE_MIN_SHARE)
    .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0];
  const surpriseCard: RecapCard | null =
    typical.size === 0
      ? null
      : surprise
        ? {
            kind: 'surprise', emoji: surprise.diff > 0 ? '👀' : '🍃', title: 'Biggest surprise',
            headline: `${surprise.category}: ${money(Math.abs(surprise.diff))} ${surprise.diff > 0 ? 'more' : 'less'}`,
            detail: `${money(surprise.now)} instead of the usual ${money(surprise.usual)}.`,
            tone: surprise.diff > 0 ? 'bad' : 'good',
          }
        : {
            kind: 'surprise', emoji: '😌', title: 'Surprises', headline: 'None',
            detail: 'Every category was close to a usual month.', tone: 'good',
          };

  return finish({ kind: 'month', month }, formatYearMonth(month), [
    netWorthCard(input, addMonths(month, -1), month, formatYearMonth(month)),
    topCard,
    surpriseCard,
    splitCard(input),
    goalsCard(input),
  ]);
}

/** `through` = the last month to include (this year isn't over in December). */
export function buildYearRecap(year: number, through: YearMonth, input: RecapInput): Recap | null {
  const { money } = input;
  const mine = known(input.entries.filter((e) => e.month.startsWith(`${year}-`) && e.month <= through));
  const totals = totalsByCategory(mine).filter((t) => t.total > 0);
  const spent = totals.reduce((sum, t) => sum + t.total, 0);
  const visits = totalsByMerchant(mine.filter((e) => e.amount > 0)).sort((a, b) => b.count - a.count || b.total - a.total)[0];
  const biggest = mine.reduce<SpendingEntry | null>((max, e) => (e.amount > 0 && (!max || e.amount > max.amount) ? e : max), null);
  const isWhole = through === `${year}-12`;

  return finish({ kind: 'year', year }, isWhole ? `${year} in review` : `${year} so far`, [
    netWorthCard(input, `${year - 1}-12`, through, isWhole ? String(year) : formatYearMonth(through)),
    totals[0]
      ? {
          kind: 'top-category', emoji: '🛒', title: 'Biggest category',
          headline: `${totals[0].category}: ${money(totals[0].total)}`,
          detail: `${pct(totals[0].total, spent)} of ${money(spent)} in categorized ${input.currency} purchases.`, tone: 'neutral',
        }
      : null,
    visits && visits.count >= 3
      ? {
          kind: 'favourite', emoji: '🏆', title: 'Your regular', headline: visits.merchant,
          detail: `${visits.count} visits, ${money(visits.total)} in total.`, tone: 'neutral',
        }
      : null,
    biggest
      ? {
          kind: 'biggest', emoji: '💸', title: 'Biggest purchase', headline: money(biggest.amount),
          detail: `${biggest.merchant}, in ${formatYearMonth(biggest.month)}.`, tone: 'neutral',
        }
      : null,
    goalsCard(input) ?? splitCard(input),
  ]);
}

export type RecapRequest = { kind: 'month'; month: YearMonth } | { kind: 'year'; year: number };

/**
 * Which recap to offer on Home today ('YYYY-MM-DD'): the year in review from
 * 15 December through January, else last month's during the first ten days.
 */
export function recapToOffer(today: string): RecapRequest | null {
  const [year, month, day] = today.split('-').map(Number);
  if (month === 12 && day >= 15) return { kind: 'year', year };
  if (month === 1) return { kind: 'year', year: year - 1 };
  return day <= 10 ? { kind: 'month', month: addMonths(today.slice(0, 7), -1) } : null;
}

export const recapId = (r: RecapRequest) => (r.kind === 'year' ? `year-${r.year}` : r.month);
export const recapTitle = (r: RecapRequest) => (r.kind === 'year' ? `${r.year} in review` : `${formatYearMonth(r.month)} recap`);
