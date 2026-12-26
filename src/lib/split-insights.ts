// Pure engine for the /split "Across all groups" summary + insights charts.
//
// MONEY IS INTEGER CENTS EVERYWHERE (same convention as split-utils.ts). No I/O,
// no server imports — deterministic and unit-tested in split-insights.test.ts.
//
import { endOfMonth, format, parseISO, startOfMonth, subMonths } from 'date-fns';
import { suggestSettleUp } from './split-utils';
import type { Currency, SplitExpense, SplitExpenseItem, SplitGroup, SplitMemberBalance } from '@/types';

/** The viewer's aggregated pairwise position with one other person.
 * `netCents > 0` ⇒ they owe the viewer, `< 0` ⇒ the viewer owes them. */
export interface PersonNet {
  userId: string;
  name: string;
  currency: Currency;
  netCents: number;
}

/**
 * Aggregate the viewer's pairwise position across groups. Per group we run the
 * same `suggestSettleUp` used by each group's settle-up screen, keep only the
 * suggestions that involve the viewer, and sum them per (counterparty, currency)
 * — so the summary always agrees with what each group would tell you to pay.
 */
export function aggregatePairwiseNets(
  viewerId: string,
  groups: { group: Pick<SplitGroup, 'members' | 'currency'>; balances: SplitMemberBalance[] }[],
): { people: PersonNet[]; totalByCurrency: Record<string, number> } {
  const map = new Map<string, PersonNet>(); // key = `${userId}|${currency}`
  for (const { group, balances } of groups) {
    const nameOf = (id: string) => group.members.find((m) => m.userId === id)?.name ?? 'Member';
    for (const s of suggestSettleUp(balances)) {
      let counterparty: string | null = null;
      let delta = 0;
      if (s.toUserId === viewerId) {
        counterparty = s.fromUserId; // they pay the viewer ⇒ they owe the viewer
        delta = s.amountCents;
      } else if (s.fromUserId === viewerId) {
        counterparty = s.toUserId; // the viewer pays them ⇒ the viewer owes them
        delta = -s.amountCents;
      } else {
        continue;
      }
      const key = `${counterparty}|${group.currency}`;
      const existing = map.get(key);
      if (existing) existing.netCents += delta;
      else map.set(key, { userId: counterparty, name: nameOf(counterparty), currency: group.currency, netCents: delta });
    }
  }
  const people = [...map.values()]
    .filter((p) => p.netCents !== 0)
    .sort((a, b) => b.netCents - a.netCents);
  const totalByCurrency: Record<string, number> = {};
  for (const p of people) totalByCurrency[p.currency] = (totalByCurrency[p.currency] ?? 0) + p.netCents;
  return { people, totalByCurrency };
}

/** The last `monthsBack` YYYY-MM strings, oldest → newest, ending this month. */
export function monthsWindow(monthsBack: number, now: Date = new Date()): string[] {
  const out: string[] = [];
  const base = startOfMonth(now);
  for (let i = monthsBack - 1; i >= 0; i--) out.push(format(subMonths(base, i), 'yyyy-MM'));
  return out;
}

export interface SplitInsightsGroupInput {
  group: Pick<SplitGroup, 'id' | 'name' | 'emoji' | 'currency' | 'members'>;
  /** All rows from the first report month through the supplied net’s cutoff, including later days of the final month. */
  rows: SplitExpense[];
  /** All-ledger net, or the net after subtracting later months excluded from rows. */
  totalNetByUserId: Record<string, number>;
}

export interface SplitInsights {
  /** Group ledgers contain later entries outside the report cutoff. */
  hasLaterEntries?: boolean;
  months: string[];
  groups: { id: string; name: string; emoji?: string; currency: Currency }[];
  /** Union of every group's members, the viewer first. */
  members: { userId: string; name: string }[];
  currency: Currency;
  /** Inclusive last day of the report (YYYY-MM-DD). */
  through: string;
  /** month → groupId → cents (expenses only; payments excluded). */
  spendByGroup: Record<string, Record<string, number>>;
  /** month → current group member → exactly attributable payer cents. */
  paidByMember: Record<string, Record<string, number>>;
  unknownPaidByMonth: Record<string, number>;
  formerPaidByMonth: Record<string, number>;
  /** Month → category/cents entries. Tuples preserve arbitrary category names over Flight. */
  spendByCategory: Record<string, [category: string, cents: number][]>;
  /** Every category seen in the window, ranked desc by window total. */
  categories: string[];
  /** month-END running net for the viewer, summed across groups. */
  viewerNetByMonth: Record<string, number>;
  /** The viewer's net just BEFORE the window began, summed across groups.
   * Charts need it as the baseline for the first month's delta (without it the
   * first bar would wrongly show the whole cumulative position as one month's
   * change). */
  viewerNetBaseline: number;
}

/** Payer amounts are usable only when the full expense can be attributed. */
function exactPayerShares(row: SplitExpenseItem) {
  const shares = row.paidBy;
  if (!shares?.length || shares.some((s) => !s.userId || !Number.isSafeInteger(s.amountCents) || s.amountCents <= 0)) {
    return null;
  }
  return shares.reduce((sum, s) => sum + s.amountCents, 0) === row.amountCents ? shares : null;
}

function addCents(totals: Map<string, number>, key: string, cents: number) {
  totals.set(key, (totals.get(key) ?? 0) + cents);
}

/** Rewind the all-ledger net to the start of the report, then replay each
 * month through the inclusive cutoff. Spend and payer series exclude payments. */
export function computeSplitInsights(
  viewerId: string,
  inputs: SplitInsightsGroupInput[],
  months: string[],
  through = months.length ? format(endOfMonth(parseISO(months[months.length - 1])), 'yyyy-MM-dd') : '',
): SplitInsights {
  const currency = inputs[0]?.group.currency ?? 'EUR';
  if (inputs.some(({ group }) => group.currency !== currency)) {
    throw new Error('Split insights require one currency');
  }
  const monthIndex = new Map<string, number>();
  months.forEach((m, i) => monthIndex.set(m, i));

  const byGroup = months.map(() => new Map<string, number>());
  const byMember = months.map(() => new Map<string, number>());
  const byCategory = months.map(() => new Map<string, number>());
  const unknownPaid = months.map(() => 0);
  const formerPaid = months.map(() => 0);
  const categoryTotals = new Map<string, number>();
  const viewerDelta = months.map(() => 0);
  let baselineSum = 0;

  const groupsOut: SplitInsights['groups'] = [];
  const memberOrder: { userId: string; name: string }[] = [];
  const seenMembers = new Set<string>();

  for (const { group, rows, totalNetByUserId } of inputs) {
    groupsOut.push({ id: group.id, name: group.name, emoji: group.emoji, currency: group.currency });
    const currentMembers = new Set(group.members.map((member) => member.userId));
    for (const m of group.members) {
      if (!seenMembers.has(m.userId)) {
        seenMembers.add(m.userId);
        memberOrder.push({ userId: m.userId, name: m.name });
      }
    }

    baselineSum += totalNetByUserId[viewerId] ?? 0;
    for (const row of rows) {
      const month = row.date.slice(0, 7);
      if (months.length === 0 || month < months[0]) continue;
      const viewerNet = row.netByUserId[viewerId] ?? 0;
      baselineSum -= viewerNet;

      const idx = monthIndex.get(month);
      if (idx === undefined || row.date > through) continue;
      viewerDelta[idx] += viewerNet;

      if (row.kind !== 'expense') continue;

      addCents(byGroup[idx], group.id, row.amountCents);

      const category = normalizeCategory(row.category);
      addCents(byCategory[idx], category, row.amountCents);
      addCents(categoryTotals, category, row.amountCents);

      const shares = exactPayerShares(row);
      if (!shares) {
        unknownPaid[idx] += row.amountCents;
        continue;
      }
      for (const share of shares) {
        if (currentMembers.has(share.userId)) addCents(byMember[idx], share.userId, share.amountCents);
        else formerPaid[idx] += share.amountCents;
      }
    }
  }

  const viewerNetByMonth: Record<string, number> = {};
  let running = baselineSum;
  months.forEach((m, i) => {
    running += viewerDelta[i];
    viewerNetByMonth[m] = running;
  });

  // Viewer first in the member union.
  const members = memberOrder.filter((m) => m.userId === viewerId).concat(memberOrder.filter((m) => m.userId !== viewerId));

  return {
    months: [...months],
    groups: groupsOut,
    members,
    currency,
    through,
    spendByGroup: Object.fromEntries(months.map((month, i) => [month, Object.fromEntries(byGroup[i])])),
    paidByMember: Object.fromEntries(months.map((month, i) => [month, Object.fromEntries(byMember[i])])),
    unknownPaidByMonth: Object.fromEntries(months.map((month, i) => [month, unknownPaid[i]])),
    formerPaidByMonth: Object.fromEntries(months.map((month, i) => [month, formerPaid[i]])),
    spendByCategory: Object.fromEntries(months.map((month, i) => [month, [...byCategory[i]]])),
    categories: rankKeys(categoryTotals),
    viewerNetByMonth,
    viewerNetBaseline: baselineSum,
  };
}

export function computeSplitInsightsByCurrency(
  viewerId: string,
  inputs: SplitInsightsGroupInput[],
  months: string[],
  through: string,
): SplitInsights[] {
  const byCurrency = new Map<Currency, SplitInsightsGroupInput[]>();
  for (const input of inputs) {
    const currency = input.group.currency;
    const matching = byCurrency.get(currency);
    if (matching) matching.push(input);
    else byCurrency.set(currency, [input]);
  }
  return [...byCurrency.values()].map((matching) => computeSplitInsights(viewerId, matching, months, through));
}

/** The bucket label used for blank categories and the bucketed long tail. */
const OTHER_CATEGORY = 'Other';

/** Blank/whitespace-only categories collapse into a single 'Other' bucket. */
function normalizeCategory(category: string | undefined): string {
  const trimmed = (category ?? '').trim();
  return trimmed.length > 0 ? trimmed : OTHER_CATEGORY;
}

/** Keys of a totals map, ranked desc by total (name-ascending on ties). */
function rankKeys(totals: Map<string, number>): string[] {
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);
}

/**
 * Collapse a category spend map to at most `limit` real categories plus one
 * aggregated 'Other' bucket, so a stacked chart stays legible.
 *
 * Ranking is by window total (desc). When the window has at most `limit + 1`
 * distinct categories nothing needs bucketing and the data passes through
 * unchanged (an existing 'Other' category simply stays a category of its own).
 * Otherwise the top `limit` categories are kept and EVERYTHING else — including
 * any pre-existing 'Other' — is summed into a trailing 'Other' series.
 */
export function bucketSpendByCategory(
  insights: Pick<SplitInsights, 'months' | 'spendByCategory'>,
  limit = 8,
): { months: string[]; categories: string[]; spend: Record<string, Record<string, number>> } {
  const months = [...insights.months];

  const totals = new Map<string, number>();
  for (const m of months) {
    for (const [category, cents] of insights.spendByCategory[m] ?? []) {
      addCents(totals, category, cents);
    }
  }
  const ranked = rankKeys(totals);

  // Nothing to bucket: at most limit + 1 series is already legible.
  if (ranked.length <= limit + 1) {
    const spend: Record<string, Record<string, number>> = {};
    for (const m of months) spend[m] = Object.fromEntries(insights.spendByCategory[m] ?? []);
    return { months, categories: ranked, spend };
  }

  const kept = ranked.filter((c) => c !== OTHER_CATEGORY).slice(0, limit);
  const keptSet = new Set(kept);
  const spend: Record<string, Record<string, number>> = {};
  for (const m of months) {
    const row = new Map<string, number>();
    for (const [category, cents] of insights.spendByCategory[m] ?? []) {
      const key = keptSet.has(category) ? category : OTHER_CATEGORY;
      addCents(row, key, cents);
    }
    spend[m] = Object.fromEntries(row);
  }
  return { months, categories: [...kept, OTHER_CATEGORY], spend };
}

export interface SplitSpendSeries {
  key: string;
  label: string;
  values: number[];
  kind: 'category' | 'group' | 'member' | 'unknown' | 'former';
}

/** Match chart and text breakdowns, including unique legend labels. */
export function splitSpendSeries(
  insights: SplitInsights,
  mode: 'category' | 'member' | 'group',
): SplitSpendSeries[] {
  const { months } = insights;
  function series(kind: SplitSpendSeries['kind'], key: string, label: string, matrix: Record<string, Record<string, number>>): SplitSpendSeries {
    return {
      kind,
      key,
      label,
      values: months.map((month) => {
        const row = matrix[month];
        return row && Object.hasOwn(row, key) ? row[key] : 0;
      }),
    };
  }

  if (mode === 'category') {
    const { categories, spend } = bucketSpendByCategory(insights);
    return categories.map((category) => series('category', category, category, spend))
      .filter(({ values }) => values.some((value) => value > 0));
  }
  const data = mode === 'group'
    ? insights.groups.map(({ id, name }) => series('group', id, name, insights.spendByGroup))
    : insights.members.map(({ userId, name }) => series('member', userId, name, insights.paidByMember));
  const visible = data.filter(({ values }) => values.some((value) => value > 0));
  const payerBuckets: SplitSpendSeries[] = [
    { key: 'unknown', label: 'Payer unknown', kind: 'unknown', values: months.map((month) => insights.unknownPaidByMonth[month] ?? 0) },
    { key: 'former', label: 'Former members', kind: 'former', values: months.map((month) => insights.formerPaidByMonth[month] ?? 0) },
  ];
  const neutral = mode === 'member' ? payerBuckets.filter(({ values }) => values.some((value) => value > 0)) : [];

  const used = new Set(neutral.map(({ label }) => label));
  const reserved = new Set(visible.map(({ label }) => label));
  for (const entry of visible) {
    const name = entry.label;
    let suffix = 2;
    while (used.has(entry.label) || (entry.label !== name && reserved.has(entry.label))) {
      entry.label = `${name} (${suffix++})`;
    }
    used.add(entry.label);
  }
  return [...visible, ...neutral];
}

// ---------------------------------------------------------------------------
// One group, one recent period (the /split/[id] "Last 30 days" card)
// ---------------------------------------------------------------------------

export interface GroupPeriodInsights {
  /** Total expense value in the window (payments excluded). */
  totalSpendCents: number;
  expenseCount: number;
  /** Payments recorded in the window (never counted as spend). */
  settledCents: number;
  /** Current members who fronted money, descending by cents.
   * `pct` is a fraction of all spend, including unknown and former payers. */
  paidByMember: { userId: string; name: string; cents: number; pct: number }[];
  unknownPaidCents: number;
  formerPaidCents: number;
  /** Every in-window category, descending by cents. */
  topCategories: { category: string; cents: number; count: number }[];
  /** The three largest single expenses in the window, desc by cents. */
  topExpenses: { id: string; title: string; category: string; cents: number; date: string }[];
}

/**
 * Summarize ONE group's rows over an inclusive `[fromDate, toDate]` day window
 * ('YYYY-MM-DD', compared lexicographically — the format sorts correctly).
 *
 * Payments contribute to `settledCents` only.
 */
export function computeGroupPeriodInsights(
  members: { userId: string; name: string }[],
  rows: SplitExpense[],
  fromDate: string,
  toDate: string,
): GroupPeriodInsights {
  const memberNames = new Map(members.map(({ userId, name }) => [userId, name]));

  let totalSpendCents = 0;
  let expenseCount = 0;
  let settledCents = 0;
  let unknownPaidCents = 0;
  let formerPaidCents = 0;
  const paidCents = new Map<string, number>();
  const categoryCents = new Map<string, number>();
  const categoryCount = new Map<string, number>();
  const expenseRows: { id: string; title: string; category: string; cents: number; date: string }[] = [];

  for (const row of rows) {
    if (row.date < fromDate || row.date > toDate) continue;

    if (row.kind !== 'expense') {
      settledCents += row.amountCents;
      continue;
    }

    totalSpendCents += row.amountCents;
    expenseCount++;

    const category = normalizeCategory(row.category);
    addCents(categoryCents, category, row.amountCents);
    addCents(categoryCount, category, 1);
    expenseRows.push({ id: row.id, title: row.title, category, cents: row.amountCents, date: row.date });

    const shares = exactPayerShares(row);
    if (!shares) {
      unknownPaidCents += row.amountCents;
      continue;
    }
    for (const share of shares) {
      if (memberNames.has(share.userId)) addCents(paidCents, share.userId, share.amountCents);
      else formerPaidCents += share.amountCents;
    }
  }

  const paidByMember = [...paidCents.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([userId, cents]) => ({ userId, name: memberNames.get(userId) ?? 'Member', cents, pct: totalSpendCents > 0 ? cents / totalSpendCents : 0 }));

  const topCategories = [...categoryCents.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([category, cents]) => ({ category, cents, count: categoryCount.get(category) ?? 0 }));

  const topExpenses = expenseRows
    .sort((a, b) => b.cents - a.cents || (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id)))
    .slice(0, 3);

  return { totalSpendCents, expenseCount, settledCents, paidByMember, unknownPaidCents, formerPaidCents, topCategories, topExpenses };
}
