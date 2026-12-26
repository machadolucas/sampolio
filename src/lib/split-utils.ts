// Pure logic for the Split feature (shared expense-splitting groups).
//
// MONEY IS INTEGER CENTS EVERYWHERE in this module. The canonical balance
// contribution of a row is `netByUserId` (cents, sums to 0 across members):
// net > 0 ⇒ the member is OWED, net < 0 ⇒ the member OWES. This matches the
// Splitwise CSV export sign convention, so an import is a direct copy.
//
// No I/O here — everything is deterministic and unit-tested in split-utils.test.ts.

import { matchKeywordRules, type KeywordRule } from './category-utils';
import {
  addDays, addMonths, addWeeks, addYears, differenceInCalendarDays, differenceInCalendarMonths,
  differenceInCalendarYears, format, isValid, parseISO,
} from 'date-fns';
import type {
  SplitExpense,
  SplitGroupMember,
  SplitInterval,
  SplitMemberBalance,
  SplitRecurrenceRule,
  SplitShare,
  SplitSpec,
} from '@/types';

// ---------- cents helpers ----------

/** Euros (a possibly-fractional number) → integer cents, drift-free. */
export function toCents(euros: number): number {
  return Math.round(euros * 100);
}

/** Integer cents → euros (number). */
export function fromCents(cents: number): number {
  return cents / 100;
}

// ---------- split resolution ----------

export interface ResolvedSplit {
  /** canonical per-member net, cents, sums to 0 (only nonzero members included) */
  netByUserId: Record<string, number>;
  paidBy: SplitShare[];
  owed: SplitShare[];
}

/**
 * Allocate `amountCents` across `ids` proportionally to `weights`, using the
 * largest-remainder method so the parts sum EXACTLY to amountCents.
 */
function allocateByWeights(amountCents: number, ids: string[], weights: number[]): Record<string, number> {
  const total = weights.reduce((a, b) => a + b, 0);
  if (ids.length === 0) return {};
  if (total <= 0) return allocateEqually(amountCents, ids);
  const parts = ids.map((id, i) => {
    const exact = (amountCents * weights[i]) / total;
    const floor = Math.floor(exact);
    return { id, val: floor, frac: exact - floor };
  });
  const leftover = amountCents - parts.reduce((a, p) => a + p.val, 0);
  // hand out the remaining cents to the largest fractional parts (stable on ties by index)
  const order = parts
    .map((p, i) => ({ p, i }))
    .sort((a, b) => b.p.frac - a.p.frac || a.i - b.i);
  for (let k = 0; k < leftover; k++) order[k % order.length].p.val += 1;
  const out: Record<string, number> = {};
  for (const p of parts) out[p.id] = p.val;
  return out;
}

/** Equal split with the remainder cents handed to the first ids in order (deterministic). */
function allocateEqually(amountCents: number, ids: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const n = ids.length;
  if (n === 0) return out;
  const base = Math.floor(amountCents / n);
  const rem = amountCents - base * n; // 0..n-1
  ids.forEach((id, i) => {
    out[id] = base + (i < rem ? 1 : 0);
  });
  return out;
}

/**
 * Reduce a {@link SplitSpec} + total to canonical paid/owed shares and net.
 * Single-payer model (the common case). Throws on any spec that cannot settle
 * to zero: an inconsistent exact split, a weighted split with no (member)
 * weights, negative allocations. Duplicate participant ids are collapsed
 * (they would otherwise overwrite each other's share and leave cents unowed).
 * The result is checked by {@link assertBalancedSplit} before it is returned.
 */
export function resolveSplit(
  memberIds: string[],
  amountCents: number,
  spec: SplitSpec,
): ResolvedSplit {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('Amount must be a positive whole number of cents');
  }
  const payer = spec.paidByUserId;
  if (!memberIds.includes(payer)) {
    throw new Error('Payer is not a member of the group');
  }
  const participants = [...new Set(spec.participantUserIds ?? memberIds)].filter((id) => memberIds.includes(id));
  const cfg = spec.splitConfig ?? {};
  for (const value of Object.values(cfg)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('Split values cannot be negative');
    }
  }

  let owedMap: Record<string, number>;
  switch (spec.splitMode) {
    case 'equal':
      owedMap = allocateEqually(amountCents, participants.length ? participants : memberIds);
      break;
    case 'full': {
      // Payer owes nothing; the other participants owe the whole amount.
      const others = (participants.length ? participants : memberIds).filter((id) => id !== payer);
      owedMap = allocateEqually(amountCents, others.length ? others : [payer]);
      break;
    }
    case 'exact': {
      owedMap = {};
      let sum = 0;
      for (const [id, c] of Object.entries(cfg)) {
        if (!memberIds.includes(id)) continue;
        owedMap[id] = Math.round(c);
        sum += Math.round(c);
      }
      if (sum !== amountCents) {
        throw new Error(`Exact split must sum to the total (${sum} ≠ ${amountCents})`);
      }
      break;
    }
    case 'percent':
    case 'shares': {
      const ids = Object.keys(cfg).filter((id) => memberIds.includes(id));
      const weights = ids.map((id) => cfg[id]);
      if (ids.length === 0 || weights.reduce((a, b) => a + b, 0) <= 0) {
        throw new Error('Choose how to split this expense between members');
      }
      owedMap = allocateByWeights(amountCents, ids, weights);
      break;
    }
    default:
      owedMap = allocateEqually(amountCents, memberIds);
  }

  const paidMap: Record<string, number> = { [payer]: amountCents };

  const netByUserId: Record<string, number> = {};
  const everyone = new Set<string>([...Object.keys(owedMap), ...Object.keys(paidMap)]);
  for (const id of everyone) {
    const net = (paidMap[id] ?? 0) - (owedMap[id] ?? 0);
    if (net !== 0) netByUserId[id] = net;
  }

  const paidBy: SplitShare[] = Object.entries(paidMap)
    .filter(([, c]) => c !== 0)
    .map(([userId, amountCents]) => ({ userId, amountCents }));
  const owed: SplitShare[] = Object.entries(owedMap)
    .filter(([, c]) => c !== 0)
    .map(([userId, amountCents]) => ({ userId, amountCents }));

  const resolved = { netByUserId, paidBy, owed };
  assertBalancedSplit(amountCents, resolved);
  return resolved;
}

/**
 * The zero-sum invariant every persisted expense must satisfy: paid shares and
 * owed shares each total the amount, no share is negative, and member nets sum
 * to zero. Throws otherwise (so nothing unsettleable reaches the chunk files).
 */
export function assertBalancedSplit(amountCents: number, resolved: ResolvedSplit): void {
  const sum = (shares: SplitShare[]) => shares.reduce((a, s) => a + s.amountCents, 0);
  const negative = [...resolved.paidBy, ...resolved.owed].some((s) => s.amountCents < 0);
  const netSum = Object.values(resolved.netByUserId).reduce((a, c) => a + c, 0);
  if (negative || sum(resolved.paidBy) !== amountCents || sum(resolved.owed) !== amountCents || netSum !== 0) {
    throw new Error('This split does not add up to the total');
  }
}

/** net contribution of a settle-up payment: from gains +amount, to loses it. */
export function paymentNet(fromUserId: string, toUserId: string, amountCents: number): Record<string, number> {
  if (fromUserId === toUserId) return {};
  return { [fromUserId]: amountCents, [toUserId]: -amountCents };
}

// ---------- balances ----------

/** Aggregate net per member across rows (sum of each row's netByUserId). */
export function computeMemberBalances(
  members: SplitGroupMember[],
  rows: SplitExpense[],
): SplitMemberBalance[] {
  const net = new Map<string, number>();
  for (const m of members) net.set(m.userId, 0);
  for (const row of rows) {
    for (const [userId, c] of Object.entries(row.netByUserId)) {
      net.set(userId, (net.get(userId) ?? 0) + c);
    }
  }
  return members.map((m) => ({ userId: m.userId, name: m.name, netCents: net.get(m.userId) ?? 0 }));
}

export interface SettleUpSuggestion {
  fromUserId: string;
  toUserId: string;
  amountCents: number;
}

/**
 * Greedy debt simplification: who should pay whom to zero out balances with the
 * fewest transfers. (Trivial for 2 members; general for n.)
 */
export function suggestSettleUp(balances: SplitMemberBalance[]): SettleUpSuggestion[] {
  const debtors = balances.filter((b) => b.netCents < 0).map((b) => ({ id: b.userId, amt: -b.netCents }));
  const creditors = balances.filter((b) => b.netCents > 0).map((b) => ({ id: b.userId, amt: b.netCents }));
  debtors.sort((a, b) => b.amt - a.amt);
  creditors.sort((a, b) => b.amt - a.amt);
  const out: SettleUpSuggestion[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].amt, creditors[j].amt);
    if (pay > 0) out.push({ fromUserId: debtors[i].id, toUserId: creditors[j].id, amountCents: pay });
    debtors[i].amt -= pay;
    creditors[j].amt -= pay;
    if (debtors[i].amt === 0) i++;
    if (creditors[j].amt === 0) j++;
  }
  return out;
}

/**
 * The suggested payments that involve one member. In a group of three or more a
 * member's net is not owed by (or to) any single person, so the UI must name the
 * people from here instead of guessing one from the member list.
 */
export function paymentsInvolving(balances: SplitMemberBalance[], userId: string): SettleUpSuggestion[] {
  return suggestSettleUp(balances).filter((s) => s.fromUserId === userId || s.toUserId === userId);
}

// ---------- recurrence (date-grained) ----------

/**
 * The n-th occurrence (n = 0 is the anchor) computed FROM THE ANCHOR, never by
 * chaining from the previous occurrence: date-fns clamps Jan 31 + 1 month to
 * Feb 28, and chaining would then keep every later month on the 28th.
 */
function occurrenceAt(anchor: Date, interval: SplitInterval, n: number): Date {
  switch (interval) {
    case 'daily':
      return addDays(anchor, n);
    case 'weekly':
      return addWeeks(anchor, n);
    case 'biweekly':
      return addWeeks(anchor, 2 * n);
    case 'monthly':
      return addMonths(anchor, n);
    case 'yearly':
      return addYears(anchor, n);
  }
}

type RuleSchedule = Pick<SplitRecurrenceRule, 'interval' | 'anchorDate' | 'endDate' | 'lastGeneratedThrough'>;

/** Jump to the cursor's period and check the clamped day in that period. */
function firstUnpostedIndex(rule: RuleSchedule, anchor: Date): number {
  if (!rule.lastGeneratedThrough) return 0;
  const last = parseISO(rule.lastGeneratedThrough);
  if (last < anchor) return 0;
  const n = rule.interval === 'monthly' ? differenceInCalendarMonths(last, anchor)
    : rule.interval === 'yearly' ? differenceInCalendarYears(last, anchor)
    : Math.floor(differenceInCalendarDays(last, anchor) /
      (rule.interval === 'daily' ? 1 : rule.interval === 'weekly' ? 7 : 14));
  return occurrenceAt(anchor, rule.interval, n) <= last ? n + 1 : n;
}

export function nextSplitOccurrence(rule: RuleSchedule): string | null {
  const anchor = parseISO(rule.anchorDate);
  const next = occurrenceAt(anchor, rule.interval, firstUnpostedIndex(rule, anchor));
  if (!isValid(next)) return null;
  const date = format(next, 'yyyy-MM-dd');
  return rule.endDate && date > rule.endDate ? null : date;
}

/** Validate the merged schedule as well as each submitted field. */
export function splitScheduleProblem(rule: Pick<SplitRecurrenceRule, 'anchorDate' | 'endDate'>): string | null {
  return !isValid(parseISO(rule.anchorDate)) || (rule.endDate !== undefined &&
    (!isValid(parseISO(rule.endDate)) || rule.endDate < rule.anchorDate)) ? 'Check the start and end dates.' : null;
}

/** Explicit participants and weights must remain valid even though the
 * low-level resolver filters ids. Also drives the rule editor's preview. */
export function ruleAllocation(split: SplitSpec, memberIds: string[], amountCents: number) {
  if (!memberIds.includes(split.paidByUserId)) {
    return { error: 'The payer is no longer in this group. Choose a current member to pay.' };
  }
  if (split.participantUserIds?.length === 0) {
    return { error: 'The saved split has no participants. Choose who to include.' };
  }
  if (split.participantUserIds?.some((id) => !memberIds.includes(id)) ||
      Object.entries(split.splitConfig ?? {}).some(([id, value]) => value > 0 && !memberIds.includes(id))) {
    return { error: 'The split includes a former member. Update the shares for the current members.' };
  }
  try {
    return { shares: resolveSplit(memberIds, amountCents, split) };
  } catch {
    return { error: split.splitMode === 'exact'
      ? 'The fixed shares must add up to the expense amount. Change the split to update them.'
      : 'The saved shares could not be calculated. Review the split.' };
  }
}

export function splitRuleProblem(rule: SplitRecurrenceRule, memberIds: string[]) {
  return splitScheduleProblem(rule) ?? ruleAllocation(rule.split, memberIds, rule.amountCents).error;
}

/**
 * The YYYY-MM-DD occurrence dates to materialize for a rule, from the first
 * not-yet-generated occurrence up to (and including) `upToInclusive`, bounded
 * by the rule's `endDate`. Returns [] when nothing is due. Idempotent: pass the
 * rule's `lastGeneratedThrough` to resume exactly after it. Month-end anchors
 * clamp per month (Jan 31 → Feb 28 → Mar 31) and Feb 29 clamps per year.
 */
export function generateOccurrenceDates(
  rule: RuleSchedule,
  upToInclusive: string,
): string[] {
  const upTo = parseISO(upToInclusive);
  const end = rule.endDate ? parseISO(rule.endDate) : null;
  const hardStop = end && end < upTo ? end : upTo;
  const anchor = parseISO(rule.anchorDate);

  let n = firstUnpostedIndex(rule, anchor);

  const dates: string[] = [];
  let guard = 0;
  while (guard < 10000) {
    const cursor = occurrenceAt(anchor, rule.interval, n);
    if (!(cursor <= hardStop)) break;
    dates.push(format(cursor, 'yyyy-MM-dd'));
    n++;
    guard++;
  }
  return dates;
}

/** Is any active rule due to generate at least one occurrence by `today`? */
export function isAnyRecurrenceDue(
  rules: { interval: SplitInterval; anchorDate: string; endDate?: string; lastGeneratedThrough?: string; isActive: boolean }[],
  today: string,
): boolean {
  return rules.some((r) => {
    if (!r.isActive) return false;
    const next = nextSplitOccurrence(r);
    return next !== null && next <= today;
  });
}

/**
 * Plan a recurrence-rule update: split the patch into the DB `updates` to apply
 * and a `pruneAfter` date (or null) telling the caller which generated tail to
 * delete because the end date moved back before already-materialized months.
 *
 * `endDate` is treated as a tri-state via key presence:
 *   - key absent  → leave the stored end date untouched (e.g. a pause toggle).
 *   - `null`      → clear the end date (recurrence becomes open-ended again).
 *   - a date      → set the end date.
 */
export function planRecurrenceRuleUpdate(
  prev: Pick<SplitRecurrenceRule, 'endDate' | 'lastGeneratedThrough'>,
  patch: Omit<Partial<SplitRecurrenceRule>, 'endDate'> & { endDate?: string | null },
): { updates: Partial<SplitRecurrenceRule>; pruneAfter: string | null } {
  const endDateProvided = 'endDate' in patch;

  // updates = patch minus the endDate key (handled explicitly below).
  const updates: Partial<SplitRecurrenceRule> = {};
  for (const [k, val] of Object.entries(patch)) {
    if (k === 'endDate') continue;
    (updates as Record<string, unknown>)[k] = val;
  }

  if (endDateProvided) {
    // An explicit `endDate: undefined` key clears the stored value: the DB layer
    // spreads it over the rule and JSON serialization drops the undefined key.
    updates.endDate = patch.endDate ?? undefined;
  }

  // A prior interrupted catch-up may have committed rows ahead of its
  // cursor. Inspect the tail on any actual shortening, never on a rename.
  const pruneAfter = patch.endDate && (!prev.endDate || patch.endDate < prev.endDate)
    ? patch.endDate : null;
  if (pruneAfter && prev.lastGeneratedThrough && prev.lastGeneratedThrough > pruneAfter) {
    updates.lastGeneratedThrough = pruneAfter;
  }
  return { updates, pruneAfter };
}

/** The original day of a generated expense, even after moving it in the ledger. */
export function splitOccurrenceDate(row: Pick<SplitExpense, 'occurrenceKey' | 'date'>): string {
  return row.occurrenceKey?.match(/:(\d{4}-\d{2}-\d{2})$/)?.[1] ?? row.date;
}

/**
 * The furthest-forward `createdAt` that can safely be marked "seen" for the
 * viewer, without ever marking a row that never appeared on screen. Candidates
 * are rows created after `snapshotISO` (the last-seen watermark), oldest first;
 * we walk the contiguous frontier and stop at the first row that is neither the
 * viewer's own nor confirmed viewed (via `viewedIds`). Returns the last passed
 * row's createdAt, or null if the frontier never advances.
 */
export function computeSeenWatermark(
  rows: SplitExpense[],
  snapshotISO: string | null,
  myUserId: string,
  viewedIds: Set<string>,
): string | null {
  const floor = snapshotISO ?? '';
  const candidates = rows
    .filter((r) => r.createdAt > floor)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let watermark: string | null = null;
  for (const row of candidates) {
    if (row.createdByUserId === myUserId || viewedIds.has(row.id)) {
      watermark = row.createdAt;
    } else {
      break; // gap — never mark a row the user hasn't actually seen
    }
  }
  return watermark;
}

// ---------- amount input parsing ----------

/**
 * Parse the text of a fi-FI formatted amount field ("1 234,50 €", "12,5",
 * "12.50") into euros, or null when it holds no number. Used where a keyboard
 * submit must read the live input text before the controlled field's commit
 * has reached the consumer's state.
 */
export function parseAmountInput(text: string | null | undefined): number | null {
  if (!text) return null;
  const cleaned = text.replace(/[^0-9,.-]/g, '').replace(',', '.');
  if (!/\d/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

// ---------- category auto-guess (quick-add convenience) ----------

const CATEGORY_RULES: readonly KeywordRule[] = [
  { category: 'Dining out', phrases: ['bolt food', 'uber eats', 'espresso house'], words: ['lunch', 'lounas', 'dinner', 'restaurant', 'cafe', 'café', 'coffee', 'sushi', 'wolt', 'foodora', 'subway'], stems: ['ravintol', 'pizz', 'burger', 'kebab', 'mcdonald', 'kahvil'] },
  { category: 'Groceries', words: ['market', 'aldi', 'lidl', 'prisma', 'alepa', 'sale', 'kauppa', 'ruokakauppa', 'food', 'ruoka'], stems: ['grocer'], endings: ['market'] },
  { category: 'Liquor', words: ['alko', 'wine', 'beer', 'liquor', 'olut', 'viini'] },
  { category: 'TV/Phone/Internet', words: ['internet', 'netflix', 'spotify', 'phone', 'mobile', 'icloud', 'subscription', 'broadband', 'dna', 'elisa', 'telia'] },
  { category: 'Electricity', words: ['electric', 'electricity', 'helen', 'fortum'], stems: ['sähkö'] },
  { category: 'Rent', words: ['rent', 'vuokra'] },
  { category: 'Transport', words: ['bus', 'train', 'hsl', 'vr', 'metro', 'tram'] },
  { category: 'Taxi', words: ['taxi', 'taksi', 'uber', 'bolt'] },
  { category: 'Fuel', words: ['fuel', 'gas', 'petrol', 'neste', 'abc', 'st1', 'teboil', 'shell'] },
  { category: 'Hotel', words: ['airbnb', 'hostel', 'booking'], stems: ['hotel'] },
  { category: 'Furniture', words: ['ikea', 'furniture', 'sofa', 'table', 'chair', 'lamp', 'jysk'] },
  { category: 'Clothing', phrases: ['h m'], words: ['clothes', 'clothing', 'zara', 'shoes'], stems: ['vaate'] },
  { category: 'Medical', words: ['pharmacy', 'doctor', 'dentist', 'medical', 'clinic'], stems: ['apteek', 'lääkär'] },
  { category: 'Gifts', words: ['gift', 'gifts', 'present', 'lahja'] },
  { category: 'Movies', words: ['cinema', 'movie', 'movies', 'kino', 'finnkino'], stems: ['elokuva'] },
];

/** Best-effort category from an expense title; falls back to "General". */
export function guessCategory(title: string): string {
  return matchKeywordRules(title, CATEGORY_RULES) ?? 'General';
}
