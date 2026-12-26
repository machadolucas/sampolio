'use server';

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { endOfMonth, format, parseISO } from 'date-fns';
import { isSafeId } from '@/lib/safe-id';
import { v4 as uuidv4 } from 'uuid';
import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { clearNullsInPatch } from '@/lib/patch-utils';
import { findUserByEmail } from '@/lib/db/users';
import { SharedMembershipError } from '@/lib/db/shared-membership';
import { chunkMonthSchema, idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import { advanceSplitGroupSeen, updateUserPreferences as dbUpdateUserPreferences } from '@/lib/db/user-preferences';
import {
  createSplitGroup as dbCreateSplitGroup,
  updateSplitGroup as dbUpdateSplitGroup,
  deleteSplitGroup as dbDeleteSplitGroup,
  addSplitGroupMember as dbAddMember,
  removeSplitGroupMember as dbRemoveMember,
  updateSplitGroupMemberRole as dbUpdateMemberRole,
  addExpense as dbAddExpense,
  updateExpense as dbUpdateExpense,
  getExpenseById as dbGetExpenseById,
  locateExpense as dbLocateExpense,
  replaceLocatedExpense as dbReplaceLocatedExpense,
  deleteLocatedExpenseToTrash as dbDeleteLocatedExpenseToTrash,
  restoreTrashedSplitExpense as dbRestoreTrashedSplitExpense,
  getSplitGroupById as dbGetSplitGroupById,
  getSplitGroupSummary as dbGetSplitGroupSummary,
  getAllExpenses as dbGetAllExpenses,
  getRecentExpenses as dbGetRecentExpenses,
  getBankLinkedSplitRows as dbGetBankLinkedSplitRows,
  upsertExpenseByOccurrence as dbUpsertOccurrence,
  bulkImportExpenses as dbBulkImport,
  addRecurrenceRule as dbAddRule,
  updateRecurrenceRule as dbUpdateRule,
  deleteRecurrenceRule as dbDeleteRule,
  getMovedSplitOccurrences,
  getGeneratedSplitExpenses,
  getSplitReportWindow,
  hasUnsettledSplitBalance,
  SplitBalanceError,
  saveBankRepayment as dbSaveBankRepayment,
  getSplitPaymentsBetween as dbGetSplitPaymentsBetween,
} from '@/lib/db/split-groups';
import {
  cachedGetSplitGroupsForUser,
  cachedGetSplitGroupById,
  cachedGetSplitGroupSummary,
  cachedGetSplitExpensesForMonths,
} from '@/lib/db/cached';
import { getBankTransactions } from '@/lib/db/bank-transactions';
import { getBankConnections } from '@/lib/db/bank-connections';
import { getTrashEntry } from '@/lib/db/trash';
import { createLedgerCopies, idsInEveryCopy } from '@/lib/bank/ledger-copies';
import { ALL_ACCOUNTS_ID, txDisplayDate } from '@/lib/bank-utils';
import {
  resolveSplit,
  paymentNet,
  suggestSettleUp,
  generateOccurrenceDates,
  nextSplitOccurrence,
  planRecurrenceRuleUpdate,
  splitOccurrenceDate,
  splitRuleProblem,
  splitScheduleProblem,
  guessCategory,
  toCents,
} from '@/lib/split-utils';
import { monthsWindow, computeSplitInsightsByCurrency, type SplitInsights, type SplitInsightsGroupInput } from '@/lib/split-insights';
import { notifySplitActivity } from '@/lib/split-notify';
import { withGroupLock } from '@/lib/split-group-lock';
import { splitExpenseToActivityEvent } from '@/lib/split-ui-state';
import { buildNetByUserId, paymentParties } from '@/lib/split-csv';
import { findSplitDuplicateCandidates, getBankRepaymentCandidate, splitCandidateFromExpense, type BankTxForMatch } from '@/lib/bank-split-match';
import {
  createSplitGroupSchema,
  updateSplitGroupSchema,
  addSplitMemberSchema,
  splitGroupMemberRoleSchema,
  createSplitExpenseSchema,
  updateSplitExpenseSchema,
  quickAddSplitExpenseSchema,
  settleUpSchema,
  createSplitRecurrenceRuleSchema,
  updateSplitRecurrenceRuleSchema,
  markSplitGroupSeenSchema,
  importSplitwiseSchema,
  confirmSplitBankLinkSchema,
  reviewBankRepaymentSchema,
  recordBankRepaymentSchema,
} from '@/lib/schemas/split.schema';
import type {
  ApiResponse,
  SplitGroup,
  SplitGroupMember,
  SplitGroupMemberRole,
  SplitGroupSummary,
  SplitExpense,
  SplitExpenseItem,
  SplitPayment,
  SplitRecurrenceRule,
  SplitRecurrenceResponse,
  SplitMemberBalance,
  SplitActivityEvent,
  SplitSpec,
  SplitExpenseBankLink,
  SplitLinkCandidate,
  SplitCreateResponse,
  BankTransaction,
  SplitPaymentBankLink,
  BankRepaymentReview,
  Deleted,
} from '@/types';

/** Today in the server's local time zone (the app runs on Helsinki time), not UTC. */
const todayISO = (): string => format(new Date(), 'yyyy-MM-dd');

/** One wording for every failed email lookup — unknown, inactive or otherwise —
 * so adding a member never reveals whether an address has an account. */
const MEMBER_LOOKUP_ERROR = "Couldn't add that email. Check it belongs to an active Sampolio account.";

const ymOf = (date: string): string => date.slice(0, 7);

// ============================================================
// ACCESS CONTROL + INVALIDATION
// ============================================================

type LoadResult =
  | { ok: true; group: SplitGroup; userId: string }
  | { ok: false; error: string };

type AccessOptions = { requireOwner?: boolean; adding?: boolean };

async function loadGroupForMember(groupId: string, opts?: AccessOptions): Promise<LoadResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Unauthorized' };
  if (!isSafeId(groupId)) return { ok: false, error: 'Group not found' };
  return checkAccess(await cachedGetSplitGroupById(groupId), session.user.id, opts);
}

function checkAccess(group: SplitGroup | null, userId: string, opts?: AccessOptions): LoadResult {
  if (!group) return { ok: false, error: 'Group not found' };
  const me = group.members.find((m) => m.userId === userId);
  if (!me) return { ok: false, error: 'You do not have access to this group' };
  if (opts?.requireOwner && me.role !== 'owner') return { ok: false, error: 'Only an owner can do that' };
  if (opts?.adding && group.isArchived) return { ok: false, error: 'This group is archived. Bring it back to add to it.' };
  return { ok: true, group, userId };
}

const changedSplit = 'The group members changed. Review who pays and how the amount is split before saving again.';
class SplitReviewError extends Error {}

/** Cached membership gets a caller to the queue. Only the current record can
 * authorize a write. Keep notifications and tag fan-out on that same record. */
async function withCurrentGroup<T>(
  groupId: string,
  loaded: Extract<LoadResult, { ok: true }>,
  opts: AccessOptions & { reviewedMemberIds?: readonly string[] },
  save: (group: SplitGroup) => Promise<T>,
): Promise<{ ok: true; group: SplitGroup; value: T } | { ok: false; error: string }> {
  return withGroupLock(groupId, async () => {
    const current = await dbGetSplitGroupById(groupId);
    if (!current || current.id !== groupId) return { ok: false, error: 'Group not found' };
    const access = checkAccess(current, loaded.userId, opts);
    if (!access.ok) return access;
    const ids = opts.reviewedMemberIds;
    if (ids && (ids.length !== current.members.length || current.members.some((m, i) => ids[i] !== m.userId))) {
      return { ok: false, error: changedSplit };
    }
    try {
      return { ok: true, group: current, value: await save(current) };
    } catch (error) {
      if (error instanceof SplitReviewError || error instanceof SplitBalanceError) {
        return { ok: false, error: error.message };
      }
      throw error;
    }
  });
}

function reviewedMembers(group: SplitGroup, ids?: string[]) {
  return ids ?? group.members.map((member) => member.userId);
}

function checkAllocation(group: SplitGroup, split: SplitSpec): void {
  const members = new Set(group.members.map((member) => member.userId));
  if (split.participantUserIds?.some((id) => !members.has(id)) ||
    Object.entries(split.splitConfig ?? {}).some(([id, value]) => value > 0 && !members.has(id))) {
    throw new SplitReviewError(changedSplit);
  }
}

/**
 * One invalidation reaches every member (group/summary/expense tags + each
 * member's list). Expense chunks are cached per month: pass the `months` a
 * write touched, or `allMonths` for bulk writes (import, prune, group delete).
 */
function invalidateGroup(group: SplitGroup, touched?: { months?: Iterable<string>; allMonths?: boolean }): void {
  updateTag(`split-group:${group.id}`);
  updateTag(`split-group:${group.id}:summary`);
  updateTag(`split-group:${group.id}:expenses`);
  if (touched?.allMonths) updateTag(`split-group:${group.id}:expense-chunks`);
  for (const ym of new Set(touched?.months ?? [])) updateTag(`split-group:${group.id}:expenses:${ym}`);
  for (const m of group.members) updateTag(`user:${m.userId}:split-groups`);
}

// Per-group in-process mutex: `withGroupLock` (src/lib/split-group-lock.ts),
// shared with account deletion.

// ============================================================
// BUILDERS
// ============================================================

function buildExpenseRow(
  group: SplitGroup,
  input: { title: string; category: string; amountCents: number; date: string; note?: string; split: SplitSpec },
  createdByUserId: string,
  source: SplitExpenseItem['source'],
  extra?: {
    id?: string;
    createdAt?: string;
    generatedFromRuleId?: string;
    occurrenceKey?: string;
    bankLink?: SplitExpenseBankLink;
  },
): SplitExpenseItem {
  const memberIds = group.members.map((m) => m.userId);
  const { netByUserId, paidBy, owed } = resolveSplit(memberIds, input.amountCents, input.split);
  const now = new Date().toISOString();
  return {
    kind: 'expense',
    id: extra?.id ?? uuidv4(),
    groupId: group.id,
    date: input.date,
    currency: group.currency,
    note: input.note,
    netByUserId,
    source,
    generatedFromRuleId: extra?.generatedFromRuleId,
    occurrenceKey: extra?.occurrenceKey,
    createdByUserId,
    createdAt: extra?.createdAt ?? now,
    updatedAt: now,
    title: input.title,
    category: input.category,
    amountCents: input.amountCents,
    paidBy,
    owed,
    splitMode: input.split.splitMode,
    bankLink: extra?.bankLink,
  };
}

function buildPaymentRow(
  group: SplitGroup,
  input: z.infer<typeof settleUpSchema>,
  createdByUserId: string,
): SplitPayment {
  const now = new Date().toISOString();
  return {
    kind: 'payment', id: uuidv4(), groupId: group.id, date: input.date ?? todayISO(), currency: group.currency,
    note: input.note, netByUserId: paymentNet(input.fromUserId, input.toUserId, input.amountCents),
    source: 'manual', createdByUserId, createdAt: now, updatedAt: now,
    fromUserId: input.fromUserId, toUserId: input.toUserId, amountCents: input.amountCents,
  };
}

// ============================================================
// READS
// ============================================================

export async function getMySplitGroups(): Promise<ApiResponse<SplitGroup[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const groups = (await cachedGetSplitGroupsForUser(session.user.id)).filter((g) => !g.isArchived);
    return { success: true, data: groups };
  } catch (error) {
    console.error('Get split groups error:', error);
    return { success: false, error: 'Failed to fetch groups' };
  }
}

export interface SplitGroupView {
  group: SplitGroup;
  summary: SplitGroupSummary;
  balances: SplitMemberBalance[];
}

export async function getSplitGroupView(groupId: string): Promise<ApiResponse<SplitGroupView>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const summary = await cachedGetSplitGroupSummary(groupId);
  const balances = loaded.group.members.map((m) => ({
    userId: m.userId,
    name: m.name,
    netCents: summary.netByUserId[m.userId] ?? 0,
  }));
  return { success: true, data: { group: loaded.group, summary, balances } };
}

/** Expenses for the given months (defaults to every month in the group's summary). */
export async function getSplitExpenses(groupId: string, months?: string[]): Promise<ApiResponse<SplitExpense[]>> {
  // Months become chunk file names — reject anything but YYYY-MM before any I/O.
  if (months !== undefined && !z.array(chunkMonthSchema).max(1200).safeParse(months).success) {
    return { success: false, error: 'Invalid months' };
  }
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const summary = await cachedGetSplitGroupSummary(groupId);
  const target = months ?? summary.monthsWithData;
  const rows = await cachedGetSplitExpensesForMonths(groupId, target);
  return { success: true, data: rows };
}

/** Load the live expense or payment by id, regardless of its current month. */
export async function getSplitEntry(groupId: string, expenseId: string): Promise<ApiResponse<SplitExpense | null>> {
  try {
    const loaded = await loadGroupForMember(groupId);
    if (!loaded.ok) return { success: false, error: loaded.error };
    const parsedId = idSchema.safeParse(expenseId);
    if (!parsedId.success) return { success: false, error: 'Invalid entry id' };
    return { success: true, data: await dbGetExpenseById(groupId, parsedId.data) };
  } catch {
    return { success: false, error: 'Could not load the entry' };
  }
}

/** Confirm presence without treating a failed check as proof of deletion. */
export async function getSplitExpenseExists(groupId: string, expenseId: string): Promise<ApiResponse<boolean>> {
  const result = await getSplitEntry(groupId, expenseId);
  if (!result.success) return { success: false, error: 'Could not check expense' };
  return { success: true, data: Boolean(result.data) };
}

/** Recent activity for the Home feed (cross-group) or, with `groupId`, for one
 * group's Activity section. Uses a bounded query ordered by creation time, so
 * newly entered expenses in backdated or previously empty months are included. */
export async function getSplitActivity(limit = 20, groupId?: string): Promise<ApiResponse<SplitActivityEvent[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    // Scoping to the user's own groups doubles as the access check when a
    // single groupId is requested.
    const groups = (await cachedGetSplitGroupsForUser(userId)).filter(
      (g) => groupId ? g.id === groupId : !g.isArchived
    );
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const events: SplitActivityEvent[] = [];
    for (const g of groups) {
      // The top N rows from each group are sufficient for the global top N;
      // this avoids loading full histories while remaining exact across groups.
      const rows = await dbGetRecentExpenses(g.id, safeLimit);
      for (const r of rows) events.push(splitExpenseToActivityEvent(r, g, userId));
    }
    events.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { success: true, data: events.slice(0, safeLimit) };
  } catch (error) {
    console.error('Get split activity error:', error);
    return { success: false, error: 'Failed to fetch activity' };
  }
}

/** Logged-in user's net split balance across all groups, in cents (for Overview KPIs). */
export async function getMySplitNetBalance(): Promise<ApiResponse<{ netCents: number }>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    // Archiving hides a group; it doesn't forgive what is still owed in it.
    const groups = await cachedGetSplitGroupsForUser(userId);
    let netCents = 0;
    for (const g of groups) {
      const summary = await cachedGetSplitGroupSummary(g.id);
      netCents += summary.netByUserId[userId] ?? 0;
    }
    return { success: true, data: { netCents } };
  } catch (error) {
    console.error('Get split net balance error:', error);
    return { success: false, error: 'Failed to compute split balance' };
  }
}

/** How the viewer would name whoever added an entry; undefined once that person left the group. */
function addedByFor(row: SplitExpense, group: SplitGroup, viewerId: string): string | undefined {
  if (row.createdByUserId === viewerId) return 'you';
  return group.members.find((m) => m.userId === row.createdByUserId)?.name.trim().split(/\s+/)[0];
}

function shiftYearMonth(value: string, delta: number): string {
  const [year, month] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * What the Bank ledger compares its rows with to show "already split"
 * (`matchTransactionsToSplits` in `src/lib/bank-split-match.ts`), for one of the
 * viewer's accounts or for all of them. Read-only.
 *
 * Entries made from a bank transaction come from any month and from archived
 * groups too, because the purchase stays split. Their links are put in the
 * viewer's own terms: on a shared account another member's entry names a row in
 * that member's copy (`createLedgerCopies`). Unlinked entries only feed guesses,
 * so they come from active groups, in `months` and the months next to them; a
 * group without any of those never has a chunk read.
 */
export async function getMySplitLinkCandidates(
  months: string[],
  linkedAccountId: string = ALL_ACCOUNTS_ID,
): Promise<ApiResponse<SplitLinkCandidate[]>> {
  try {
    if (!z.array(chunkMonthSchema).max(1200).safeParse(months).success) {
      return { success: false, error: 'Invalid months (expected YYYY-MM)' };
    }
    if (!isSafeId(linkedAccountId)) return { success: false, error: 'Invalid account' };
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (months.length === 0) return { success: true, data: [] };
    const userId = session.user.id;
    const requested = new Set(months.flatMap((m) => [shiftYearMonth(m, -1), m, shiftYearMonth(m, 1)]));

    const groups = new Map((await cachedGetSplitGroupsForUser(userId)).map((group) => [group.id, group]));
    const candidates: SplitLinkCandidate[] = [];

    const linkedRows = await dbGetBankLinkedSplitRows(userId);
    const copies = createLedgerCopies(userId, linkedAccountId === ALL_ACCOUNTS_ID ? undefined : linkedAccountId);
    for (const row of linkedRows) {
      const group = groups.get(row.groupId);
      if (!group) continue;
      const projected = splitCandidateFromExpense(row, group);
      if (!projected?.bankLink) continue;
      const candidate = { ...projected, addedBy: addedByFor(row, group, userId) };
      const own = await copies.find(row.bankLink);
      if (own) {
        candidates.push({
          ...candidate,
          ...(row.kind === 'payment' && row.toUserId !== userId && { receivedByOther: true as const }),
          bankLink: {
            ...projected.bankLink,
            ownerUserId: userId,
            linkedAccountId: own.linkedAccountId,
            txId: own.txId ?? projected.bankLink.txId,
          },
        });
      } else if (row.kind === 'expense' && !group.isArchived && requested.has(ymOf(row.date))) {
        // Made from another account: never this purchase, but it still counts for the duplicate warning.
        candidates.push(candidate);
      }
    }

    const linkedIds = new Set(linkedRows.map((row) => row.id));
    for (const group of groups.values()) {
      if (group.isArchived) continue;
      const summary = await cachedGetSplitGroupSummary(group.id);
      const overlap = summary.monthsWithData.filter((m) => requested.has(m));
      if (overlap.length === 0) continue; // no chunk read needed
      for (const row of await cachedGetSplitExpensesForMonths(group.id, overlap)) {
        if (row.kind !== 'expense' || linkedIds.has(row.id)) continue;
        const candidate = splitCandidateFromExpense(row, group);
        if (candidate) candidates.push({ ...candidate, addedBy: addedByFor(row, group, userId) });
      }
    }
    return { success: true, data: candidates };
  } catch (error) {
    console.error('Get split link candidates error:', error);
    return { success: false, error: 'Failed to fetch split link candidates' };
  }
}

/**
 * Where the viewer can see the bank transaction behind an entry: in their own
 * copy of its account. Null when they have none, e.g. for another member's
 * private account or a bank that was disconnected.
 */
export async function findMyBankTransaction(
  groupId: string,
  expenseId: string,
): Promise<ApiResponse<{ linkedAccountId: string; txId: string } | null>> {
  try {
    const loaded = await loadGroupForMember(groupId);
    if (!loaded.ok) return { success: false, error: loaded.error };
    const link = isSafeId(expenseId) ? (await dbGetExpenseById(groupId, expenseId))?.bankLink : undefined;
    const own = link && (await createLedgerCopies(loaded.userId).find(link));
    return {
      success: true,
      data: own?.linkedAccountId && own.txId ? { linkedAccountId: own.linkedAccountId, txId: own.txId } : null,
    };
  } catch (error) {
    console.error('Find bank transaction error:', error);
    return { success: false, error: 'Could not look for the bank transaction' };
  }
}

/** Split reports include archived groups. The current month stops today,
 * and a closed month ends on its last day. Read a coherent summary and
 * window per group, even when a write was already waiting for its lock. */
export async function getSplitInsights(monthsBack = 12, throughMonth?: string): Promise<ApiResponse<SplitInsights[]>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    const today = todayISO();
    const parsed = z.object({
      count: z.number().int().min(1).max(36),
      last: yearMonthSchema.refine((m) => m <= ymOf(today)),
    }).safeParse({ count: monthsBack, last: throughMonth ?? ymOf(today) });
    if (!parsed.success) return { success: false, error: 'Invalid range' };
    const { count, last } = parsed.data;
    const end = endOfMonth(parseISO(last + '-01'));
    const through = last === ymOf(today) ? today : format(end, 'yyyy-MM-dd');
    const months = monthsWindow(count, end);
    const groups = await cachedGetSplitGroupsForUser(userId);
    const inputs: SplitInsightsGroupInput[] = [];
    const laterCurrencies = new Set<string>();
    for (const { id } of groups) {
      const input = await withGroupLock(id, async () => {
        const access = checkAccess(await dbGetSplitGroupById(id), userId);
        if (!access.ok) return null;
        const { rows, hasLaterMonths, netThroughMonth } = getSplitReportWindow(id, userId, months[0], last);
        if (hasLaterMonths || rows.some((row) => row.date > through)) laterCurrencies.add(access.group.currency);
        return { group: access.group, rows, totalNetByUserId: { [userId]: netThroughMonth } };
      });
      if (!input) return { success: false, error: 'Your groups changed. Refresh to see the latest totals.' };
      inputs.push(input);
    }
    const reports = computeSplitInsightsByCurrency(userId, inputs, months, through);
    return { success: true, data: reports.map((r) => ({ ...r, hasLaterEntries: laterCurrencies.has(r.currency) })) };
  } catch (error) {
    console.error('Get split insights error:', error);
    return { success: false, error: 'Failed to compute insights' };
  }
}

export async function getSettleUpSuggestions(groupId: string): Promise<ApiResponse<ReturnType<typeof suggestSettleUp>>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const summary = await cachedGetSplitGroupSummary(groupId);
  const balances = loaded.group.members.map((m) => ({
    userId: m.userId,
    name: m.name,
    netCents: summary.netByUserId[m.userId] ?? 0,
  }));
  return { success: true, data: suggestSettleUp(balances) };
}

// ============================================================
// GROUP MUTATIONS
// ============================================================

export async function createSplitGroup(
  data: z.infer<typeof createSplitGroupSchema>,
): Promise<ApiResponse<SplitGroup>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const validated = createSplitGroupSchema.parse(data);

    const resolved: SplitGroupMember[] = [];
    for (const m of validated.members ?? []) {
      const user = await findUserByEmail(m.email);
      if (!user || !user.isActive) return { success: false, error: `${m.email}: ${MEMBER_LOOKUP_ERROR}` };
      if (user.id === session.user.id) continue;
      resolved.push({ userId: user.id, email: user.email, name: user.name, role: m.role ?? 'member' });
    }

    const group = await dbCreateSplitGroup(
      { userId: session.user.id, email: session.user.email ?? '', name: session.user.name ?? 'You' },
      validated,
      resolved,
      { requireActiveAccounts: true },
    );
    invalidateGroup(group);
    return { success: true, data: group };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    if (error instanceof SharedMembershipError) {
      return { success: false, error: error.reason === 'inactive-invitee' ? MEMBER_LOOKUP_ERROR : 'Unauthorized' };
    }
    console.error('Create split group error:', error);
    return { success: false, error: 'Failed to create group' };
  }
}

export async function updateSplitGroup(
  groupId: string,
  data: z.infer<typeof updateSplitGroupSchema>,
): Promise<ApiResponse<SplitGroup>> {
  const loaded = await loadGroupForMember(groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const validated = updateSplitGroupSchema.parse(data);
    const saved = await withCurrentGroup(groupId, loaded, { requireOwner: true }, async (current) => {
      const reopening = current.isArchived && validated.isArchived === false;
      // Nothing was due while it was archived: start again from today instead of
      // adding every missed rent at once.
      const today = todayISO();
      return dbUpdateSplitGroup(groupId, {
        ...validated,
        ...(reopening && {
          recurrenceRules: current.recurrenceRules.map((r) =>
            r.lastGeneratedThrough && r.lastGeneratedThrough > today ? r : { ...r, lastGeneratedThrough: today }),
        }),
      }, loaded.userId);
    });
    if (!saved.ok) return { success: false, error: saved.error };
    const updated = saved.value;
    if (!updated) return { success: false, error: 'Group not found' };
    invalidateGroup(updated);
    return { success: true, data: updated };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Update split group error:', error);
    return { success: false, error: 'Failed to update group' };
  }
}

/** For everyone and for good, so only once nobody owes anybody anything. */
export async function deleteSplitGroup(groupId: string): Promise<ApiResponse<void>> {
  const loaded = await loadGroupForMember(groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    // Uncached and under the lock: an expense added a second ago counts.
    const result = await withCurrentGroup(groupId, loaded, { requireOwner: true }, async () => {
      if (hasUnsettledSplitBalance(groupId)) return false;
      await dbDeleteSplitGroup(groupId);
      return true;
    });
    if (!result.ok) return { success: false, error: result.error };
    if (!result.value) return { success: false, error: 'Settle up first, or archive the group instead' };
    invalidateGroup(result.group, { allMonths: true });
    return { success: true };
  } catch (error) {
    console.error('Delete split group error:', error);
    return { success: false, error: 'Failed to delete the group' };
  }
}

export async function addSplitGroupMember(
  groupId: string,
  data: z.infer<typeof addSplitMemberSchema>,
): Promise<ApiResponse<SplitGroup>> {
  const loaded = await loadGroupForMember(groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const { email, role } = addSplitMemberSchema.parse(data);
    const user = await findUserByEmail(email);
    if (!user || !user.isActive) return { success: false, error: MEMBER_LOOKUP_ERROR };
    const updated = await withGroupLock(groupId, () =>
      dbAddMember(groupId, {
        userId: user.id,
        email: user.email,
        name: user.name,
        role: role ?? 'member',
      }, loaded.userId),
    );
    if (!updated) return { success: false, error: 'Group not found' };
    invalidateGroup(updated);
    return { success: true, data: updated };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    if (error instanceof SharedMembershipError) {
      if (error.reason === 'inactive-invitee') return { success: false, error: MEMBER_LOOKUP_ERROR };
      return { success: false, error: error.reason === 'not-owner' ? 'Only an owner can do that' : 'Unauthorized' };
    }
    console.error('Add split member error:', error);
    return { success: false, error: 'Failed to add member' };
  }
}

type MemberRemoval = { ok: true; group: SplitGroup } | { ok: false; error: string };

/**
 * Remove `userId` from the group under the group lock, re-reading the group
 * doc and summary UNCACHED so the checks and the write see the same state.
 * Refuses while the member's net ≠ 0 and refuses removing the last owner (the
 * group would be left with nobody able to manage it).
 */
async function removeMemberLocked(
  groupId: string,
  userId: string,
  actor: Extract<LoadResult, { ok: true }>,
  messages: { notSettled: string; lastOwner: string; requireOwner: boolean },
): Promise<MemberRemoval> {
  if (!isSafeId(userId)) return { ok: false, error: 'Member not found' };
  try {
    const saved = await withCurrentGroup(groupId, actor, { requireOwner: messages.requireOwner }, async (group) => {
      const target = group.members.find((m) => m.userId === userId);
      if (!target) throw new SplitReviewError('Member not found');
      if (hasUnsettledSplitBalance(groupId, userId)) throw new SplitReviewError(messages.notSettled);
      if (target.role === 'owner' && group.members.filter((m) => m.role === 'owner').length <= 1) {
        throw new SplitReviewError(messages.lastOwner);
      }
      return dbRemoveMember(groupId, userId);
    });
    if (!saved.ok) return saved;
    return saved.value ? { ok: true, group: saved.value } : { ok: false, error: 'Group not found' };
  } catch {
    return { ok: false, error: 'Could not verify the group balance or remove the member. Try again.' };
  }
}

export async function removeSplitGroupMember(groupId: string, userId: string): Promise<ApiResponse<SplitGroup>> {
  const loaded = await loadGroupForMember(groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  const removed = await removeMemberLocked(groupId, userId, loaded, {
    requireOwner: true,
    notSettled: 'Settle this member up to €0 before removing them',
    lastOwner: 'Make another member an owner first — a group must always have one',
  });
  if (!removed.ok) return { success: false, error: removed.error };
  invalidateGroup(removed.group);
  // also drop the removed user's membership-list cache
  updateTag(`user:${userId}:split-groups`);
  return { success: true, data: removed.group };
}

/**
 * Self-service exit: any member may leave once their own balance is €0. The
 * last owner cannot leave (promote someone else first, or delete the group).
 */
export async function leaveSplitGroup(groupId: string): Promise<ApiResponse<void>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const removed = await removeMemberLocked(groupId, loaded.userId, loaded, {
    requireOwner: false,
    notSettled: 'Settle up to €0 before leaving this group',
    lastOwner: 'You are the only owner. Make another member an owner first, or delete the group.',
  });
  if (!removed.ok) return { success: false, error: removed.error };
  invalidateGroup(removed.group);
  updateTag(`user:${loaded.userId}:split-groups`);
  return { success: true };
}

export async function updateSplitGroupMemberRole(
  groupId: string,
  userId: string,
  role: SplitGroupMemberRole,
): Promise<ApiResponse<SplitGroup>> {
  const loaded = await loadGroupForMember(groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const parsedRole = splitGroupMemberRoleSchema.parse(role);
    const result = await withCurrentGroup(groupId, loaded, { requireOwner: true }, async (group) => {
      const target = group.members.find((m) => m.userId === userId);
      if (!target) throw new SplitReviewError('Member not found');
      if (target.role === 'owner' && parsedRole !== 'owner') {
        const ownerCount = group.members.filter((m) => m.role === 'owner').length;
        if (ownerCount <= 1) {
          throw new SplitReviewError('Make another member an owner first — a group must always have one');
        }
      }
      return dbUpdateMemberRole(groupId, userId, parsedRole);
    });
    if (!result.ok) return { success: false, error: result.error };
    if (!result.value) return { success: false, error: 'Group not found' };
    invalidateGroup(result.value);
    updateTag(`user:${userId}:split-groups`);
    return { success: true, data: result.value };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Update split member role error:', error);
    return { success: false, error: 'Failed to update member role' };
  }
}

export async function setDefaultSplitGroup(groupId: string): Promise<ApiResponse<void>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  await dbUpdateUserPreferences(loaded.userId, { defaultSplitGroupId: groupId });
  updateTag(`user:${loaded.userId}:preferences`);
  return { success: true };
}

/**
 * Move the viewer's "new since last visit" watermark for a group forward to
 * `seenAt` (an ISO createdAt). Monotonic — never moves backward — so a stale
 * flush can't un-see rows. A future timestamp is clamped to now.
 */
export async function markSplitGroupSeen(groupId: string, seenAt: string): Promise<ApiResponse<void>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const parsed = markSplitGroupSeenSchema.safeParse({ seenAt });
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid timestamp' };

  const next = Math.min(Date.parse(parsed.data.seenAt), Date.now());
  if (await advanceSplitGroupSeen(loaded.userId, groupId, next)) {
    updateTag(`user:${loaded.userId}:preferences`);
  }
  return { success: true };
}

// ============================================================
// EXPENSE MUTATIONS
// ============================================================

async function resolveOwnedBankLink(userId: string, group: SplitGroup, link: SplitExpenseBankLink): Promise<{ link: SplitExpenseBankLink; transaction: BankTransaction; transactions: BankTransaction[] } | { error: string }> {
  const connections = await getBankConnections(userId);
  const owned = connections.some((connection) => connection.linkedAccounts.some((account) => account.id === link.linkedAccountId));
  if (!owned) return { error: 'Bank account is not owned by the current user' };
  const transactions = await getBankTransactions(userId, link.linkedAccountId);
  const transaction = transactions.find((candidate) => candidate.id === link.txId);
  if (!transaction) return { error: 'Bank transaction not found' };
  if (transaction.amount >= 0 || transaction.status === 'other') return { error: 'Only booked or pending bank debits can be linked to split expenses' };
  if (transaction.currency !== group.currency) return { error: 'Bank transaction currency does not match the split group' };
  const connection = connections.find((candidate) => candidate.linkedAccounts.some((account) => account.id === link.linkedAccountId));
  return {
    link: {
      txId: transaction.id,
      linkedAccountId: link.linkedAccountId,
      ownerUserId: userId,
      bookingDate: transaction.bookingDate.slice(0, 10),
      amount: transaction.amount,
      currency: transaction.currency,
      counterpartyName: transaction.counterpartyName,
      bankName: connection?.aspspName,
    },
    transaction,
    transactions,
  };
}

/** Entries of the group that may already be this purchase, whoever added them and
 * from whichever copy of a shared account. */
async function duplicateCandidatesFor(group: SplitGroup, rows: SplitExpense[], link: SplitExpenseBankLink, transaction?: BankTransaction): Promise<ReturnType<typeof findSplitDuplicateCandidates>> {
  const tx = { id: link.txId, linkedAccountId: link.linkedAccountId, ownerUserId: link.ownerUserId, amount: transaction?.amount ?? link.amount, currency: transaction?.currency ?? link.currency, bookingDate: transaction?.bookingDate ?? link.bookingDate, transactionDate: transaction?.transactionDate, counterpartyName: transaction?.counterpartyName ?? link.counterpartyName, status: transaction?.status };
  const copies = createLedgerCopies(link.ownerUserId, link.linkedAccountId);
  const candidates: SplitLinkCandidate[] = [];
  for (const row of rows) {
    if (row.kind !== 'expense') continue;
    candidates.push({
      expenseId: row.id, groupId: group.id, groupName: group.name, title: row.title, date: row.date, amountCents: row.amountCents, currency: row.currency,
      addedBy: addedByFor(row, group, link.ownerUserId),
      bankLink: row.bankLink && (await copies.translate(row.bankLink)),
    });
  }
  return findSplitDuplicateCandidates(tx, candidates, group.id);
}

export async function createSplitExpense(
  groupId: string,
  data: z.infer<typeof createSplitExpenseSchema>,
): Promise<SplitCreateResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId, { adding: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const validated = createSplitExpenseSchema.parse(data);
    const reviewedMemberIds = reviewedMembers(loaded.group, validated.reviewedMemberIds);
    const saved = await withCurrentGroup(groupId, loaded, { adding: true, reviewedMemberIds }, async (group) => {
      checkAllocation(group, validated.split);
      let bankLink: SplitExpenseBankLink | undefined;
      if (validated.bankLink) {
        const resolved = await resolveOwnedBankLink(loaded.userId, group, { ...validated.bankLink, ownerUserId: loaded.userId });
        if ('error' in resolved) throw new SplitReviewError(resolved.error);
        bankLink = resolved.link;
        const existing = await dbGetAllExpenses(groupId);
        const duplicates = await duplicateCandidatesFor(group, existing, bankLink, resolved.transaction);
        const acknowledged = new Set(validated.acknowledgedDuplicateExpenseIds ?? []);
        const unacknowledged = duplicates.filter((candidate) => !acknowledged.has(candidate.expenseId));
        if (unacknowledged.length) return { duplicates: unacknowledged } as const;
      }
      const row = buildExpenseRow(group, validated, loaded.userId, 'manual', { bankLink });
      await dbAddExpense(groupId, row);
      return { row } as const;
    });
    if (!saved.ok) return { success: false, error: saved.error, ...(saved.error === changedSplit && { needsMemberReview: true }) };
    if ('duplicates' in saved.value) {
      return { success: false, error: 'This transaction may already be split', duplicate: saved.value.duplicates };
    }
    const { row } = saved.value;
    invalidateGroup(saved.group, { months: [ymOf(row.date)] });
    notifySplitActivity({ event: 'expense.created', group: saved.group, authorUserId: loaded.userId, expense: row });
    return { success: true, data: row };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Create split expense error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to add expense' };
  }
}

export async function quickAddSplitExpense(
  groupId: string,
  data: z.infer<typeof quickAddSplitExpenseSchema>,
): Promise<ApiResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const validated = quickAddSplitExpenseSchema.parse(data);
    const reviewedMemberIds = reviewedMembers(loaded.group, validated.reviewedMemberIds);
    const saved = await withCurrentGroup(groupId, loaded, { adding: true, reviewedMemberIds }, async (group) => {
      const row = buildExpenseRow(group, {
        title: validated.title,
        category: validated.category || guessCategory(validated.title),
        amountCents: validated.amountCents,
        date: validated.date ?? todayISO(),
        split: { paidByUserId: loaded.userId, splitMode: 'equal' },
      }, loaded.userId, 'manual');
      await dbAddExpense(groupId, row);
      return row;
    });
    if (!saved.ok) return { success: false, error: saved.error };
    const { group, value: row } = saved;
    invalidateGroup(group, { months: [ymOf(row.date)] });
    notifySplitActivity({ event: 'expense.created', group, authorUserId: loaded.userId, expense: row });
    return { success: true, data: row };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Quick-add split expense error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to add expense' };
  }
}

/** Confirm a bank-ledger heuristic by attaching the current user's verified
 * transaction to the existing expense. Financial split fields are preserved. */
export async function confirmSplitBankLink(
  groupId: string,
  data: z.infer<typeof confirmSplitBankLinkSchema>,
): Promise<ApiResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const parsed = confirmSplitBankLinkSchema.parse(data);
    const supplied: SplitExpenseBankLink = { ...parsed, ownerUserId: loaded.userId };
    const result = await withCurrentGroup(groupId, loaded, {}, async (group) => {
      const resolved = await resolveOwnedBankLink(loaded.userId, group, supplied);
      if ('error' in resolved) throw new SplitReviewError(resolved.error);
      const bankLink = resolved.link;
      const current = await dbGetExpenseById(groupId, parsed.expenseId);
      if (!current || current.kind !== 'expense') return null;
      // On a shared account the entry may name this very purchase in another member's copy.
      const existingLink = current.bankLink
        && await createLedgerCopies(loaded.userId, bankLink.linkedAccountId).translate(current.bankLink);
      if (existingLink?.txId === bankLink.txId && existingLink.linkedAccountId === bankLink.linkedAccountId) return { row: current, changed: false };
      const matches = findSplitDuplicateCandidates(
        {
          id: bankLink.txId,
          linkedAccountId: bankLink.linkedAccountId,
          ownerUserId: loaded.userId,
          amount: bankLink.amount,
          currency: bankLink.currency,
          bookingDate: bankLink.bookingDate,
          transactionDate: resolved.transaction.transactionDate,
          counterpartyName: bankLink.counterpartyName,
          status: 'booked',
        },
        [{ expenseId: current.id, groupId, groupName: group.name, title: current.title, date: current.date, amountCents: current.amountCents, currency: current.currency, bankLink: existingLink }],
        groupId,
      );
      if (!current.bankLink) {
        if (matches.length === 0) throw new Error('The suggested expense no longer matches this bank transaction');
      } else {
        const { ownerUserId, linkedAccountId, txId } = current.bankLink;
        if (resolved.transaction.status !== 'booked') throw new Error('Only a booked transaction can replace a pending link');
        if (!matches.some((candidate) => candidate.kind === 'recovered')) throw new Error('Expense is already linked to another bank transaction');
        // Still there and booked in the copy it was made from: a different purchase.
        const source = (await getBankTransactions(ownerUserId, linkedAccountId)).find((transaction) => transaction.id === txId);
        if (source && source.status !== 'pending') throw new Error('Existing bank link is not a pending transaction');
      }
      const row = await dbUpdateExpense(groupId, parsed.expenseId, { ...current, bankLink, updatedAt: new Date().toISOString() });
      return row ? { row, changed: true } : null;
    });
    if (!result.ok) return { success: false, error: result.error };
    const { group, value: saved } = result;
    if (!saved) return { success: false, error: 'Expense not found' };
    if (saved.row.kind !== 'expense') return { success: false, error: 'Expense not found' };
    if (!saved.changed) return { success: true, data: saved.row };
    invalidateGroup(group, { months: [ymOf(saved.row.date)] });
    notifySplitActivity({ event: 'expense.updated', group, authorUserId: loaded.userId, expense: saved.row });
    return { success: true, data: saved.row };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    return { success: false, error: error instanceof Error ? error.message : 'Failed to confirm bank link' };
  }
}

/** Only compare fields the editor changed. A newer allocation or a correction
 * to another field survives a concurrent rename. Returning the stored object
 * indicates a no-op, including a retry after an already committed save. */
function mergeExpenseDetails(
  existing: SplitExpenseItem,
  { original, changes }: Extract<z.infer<typeof updateSplitExpenseSchema>, { preserveSplit: true }>,
): SplitExpenseItem {
  const patch = clearNullsInPatch(changes, ['note']);
  let changed = false;
  for (const field of ['title', 'category', 'date', 'note'] as const) {
    if (changes[field] === undefined) {
      delete patch[field];
      continue;
    }
    if (existing[field] === patch[field]) continue;
    if (existing[field] !== original[field]) {
      throw new SplitReviewError('Someone else changed these details. Reopen the expense to review the latest version.');
    }
    changed = true;
  }
  if (!changed) return existing;
  return { ...existing, ...patch, updatedAt: new Date().toISOString() };
}

/** Reuse the locked month read and apply the net change to the summary. */
export async function updateSplitExpense(
  groupId: string,
  expenseId: string,
  data: z.infer<typeof updateSplitExpenseSchema>,
): Promise<ApiResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  if (!idSchema.safeParse(expenseId).success) return { success: false, error: 'Expense not found' };
  try {
    const validated = updateSplitExpenseSchema.parse(data);
    const reviewedMemberIds = validated.preserveSplit ? undefined : reviewedMembers(loaded.group, validated.reviewedMemberIds);
    const result = await withCurrentGroup(groupId, loaded, { reviewedMemberIds }, async (group) => {
      const loc = await dbLocateExpense(groupId, expenseId);
      const existing = loc?.rows[loc.index];
      if (!loc || !existing || existing.kind !== 'expense') return null;
      let next: SplitExpenseItem;
      if (validated.preserveSplit) {
        next = mergeExpenseDetails(existing, validated);
        if (next === existing) return { row: existing, fromYm: null };
      } else {
        if (validated.expectedUpdatedAt !== undefined && existing.updatedAt !== validated.expectedUpdatedAt) {
          throw new SplitReviewError('This expense changed. Reopen it to review the latest amount and split.');
        }
        if ((!existing.paidBy?.length || !existing.owed?.length) && !validated.confirmReplaceImported) {
          throw new SplitReviewError('Confirm that you want to replace the recorded balances with a new split.');
        }
        checkAllocation(group, validated.split);
        next = buildExpenseRow(group, validated, existing.createdByUserId, existing.source, {
          id: existing.id,
          createdAt: existing.createdAt,
          generatedFromRuleId: existing.generatedFromRuleId,
          occurrenceKey: existing.occurrenceKey,
          bankLink: existing.bankLink,
        });
      }
      const row = await dbReplaceLocatedExpense(groupId, loc, next);
      return { row, fromYm: loc.ym };
    });
    if (!result.ok) return { success: false, error: result.error };
    const { group, value: saved } = result;
    if (!saved) return { success: false, error: 'Expense not found' };
    if (saved.row.kind !== 'expense') return { success: false, error: 'Expense not found' };
    if (!saved.fromYm) return { success: true, data: saved.row };
    invalidateGroup(group, { months: [saved.fromYm, ymOf(saved.row.date)] });
    notifySplitActivity({
      event: 'expense.updated',
      group,
      authorUserId: loaded.userId,
      expense: saved.row,
    });
    return { success: true, data: saved.row };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Update split expense error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to update expense' };
  }
}

export async function deleteSplitExpense(groupId: string, expenseId: string): Promise<ApiResponse<Deleted>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
  const userId = session.user.id;
  if (!idSchema.safeParse(groupId).success) return { success: false, error: 'Group not found' };
  if (!idSchema.safeParse(expenseId).success) return { success: false, error: 'Expense not found' };
  try {
    const deleted = await withGroupLock(groupId, async () => {
      const group = await dbGetSplitGroupById(groupId);
      if (!group) return { ok: false, error: 'Group not found' } as const;
      if (!group.members.some((member) => member.userId === userId)) {
        return { ok: false, error: 'You do not have access to this group' } as const;
      }
      const loc = await dbLocateExpense(groupId, expenseId);
      if (!loc) return { ok: false, error: 'Expense not found' } as const;
      return { ok: true, group, ...dbDeleteLocatedExpenseToTrash(groupId, loc, userId) } as const;
    });
    if (!deleted.ok) return { success: false, error: deleted.error };
    const { group, row, undoId } = deleted;
    invalidateGroup(group, { months: [ymOf(row.date)] });
    if (row.kind === 'expense') {
      notifySplitActivity({ event: 'expense.deleted', group, authorUserId: userId, expense: row });
    }
    return { success: true, data: { undoId } };
  } catch (error) {
    if (error instanceof SplitBalanceError) return { success: false, error: error.message };
    console.error('Delete split expense error:', error);
    return { success: false, error: 'Failed to delete the entry' };
  }
}

/** Undo of `deleteSplitExpense`, for whoever deleted the row (see `undoDelete`). */
export async function restoreSplitExpense(undoId: string): Promise<ApiResponse<void>> {
  const session = await auth();
  if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
  const userId = session.user.id;
  const unavailable = 'It can no longer be brought back';
  try {
    const groupId = idSchema.safeParse(undoId).success ? getTrashEntry(userId, undoId)?.splitExpense?.groupId : undefined;
    if (!isSafeId(groupId)) return { success: false, error: unavailable };
    const restored = await withGroupLock(groupId, async () => {
      const entry = getTrashEntry(userId, undoId);
      if (entry?.splitExpense?.groupId !== groupId) return { ok: false, error: unavailable } as const;
      const { row } = entry.splitExpense;
      const group = await dbGetSplitGroupById(groupId);
      if (!group) return { ok: false, error: 'Group not found' } as const;
      const members = new Set(group.members.map((member) => member.userId));
      if (!members.has(userId)) return { ok: false, error: 'You do not have access to this group' } as const;
      // Imported expenses only have net balances. Native shares also
      // include people whose payment exactly cancelled their own share.
      const parties = row.kind === 'payment' ? [row.fromUserId, row.toUserId]
        : [...(row.paidBy ?? []), ...(row.owed ?? [])].map(share => share.userId);
      if (parties.some(id => !members.has(id)) ||
        Object.entries(row.netByUserId).some(([id, cents]) => cents !== 0 && !members.has(id))) {
        return { ok: false, error: 'Someone in it has left the group since' } as const;
      }
      const bankCopyIds = row.bankLink ? await idsInEveryCopy(row.bankLink) : [];
      const result = dbRestoreTrashedSplitExpense(groupId, userId, undoId, bankCopyIds);
      switch (result.status) {
        case 'restored': return { ok: true, group, row: result.row } as const;
        case 'already-present': return { ok: false, error: 'That Split entry is already present' } as const;
        case 'bank-conflict': return { ok: false, error: 'Its bank transaction is already in another Split entry' } as const;
        case 'unavailable': return { ok: false, error: unavailable } as const;
      }
    });
    if (!restored.ok) return { success: false, error: restored.error };
    const { group, row } = restored;
    invalidateGroup(group, { months: [ymOf(row.date)] });
    // The others were told it was deleted; tell them it is back.
    if (row.kind === 'expense') {
      notifySplitActivity({ event: 'expense.created', group, authorUserId: userId, expense: row });
    }
    return { success: true };
  } catch (error) {
    console.error('Restore split expense error:', error);
    return { success: false, error: 'Failed to bring it back' };
  }
}

const areMembers = (group: SplitGroup, { fromUserId, toUserId }: { fromUserId: string; toUserId: string }) =>
  [fromUserId, toUserId].every((id) => group.members.some((m) => m.userId === id));

/** Correct a recorded payment. What the bank says about it stays: a linked
 * payment keeps its amount and the person who received it. */
export async function updateSplitPayment(
  groupId: string,
  paymentId: string,
  data: z.infer<typeof settleUpSchema>,
): Promise<ApiResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const validated = settleUpSchema.parse(data);
    const result = await withCurrentGroup(groupId, loaded, {}, async (group) => {
      const loc = await dbLocateExpense(groupId, paymentId);
      const existing = loc?.rows[loc.index];
      if (!loc || !existing || existing.kind !== 'payment') return { error: 'Payment not found' };
      const sameParties = existing.fromUserId === validated.fromUserId && existing.toUserId === validated.toUserId;
      if (!sameParties && !areMembers(group, validated)) return { error: 'Both parties must be members of the group' };
      if (existing.bankLink && (validated.amountCents !== existing.amountCents || validated.toUserId !== existing.toUserId)) {
        return { error: 'This payment comes from the bank, so its amount and recipient stay as they are' };
      }
      const row = await dbReplaceLocatedExpense(groupId, loc, {
        ...existing,
        ...buildPaymentRow(group, { ...validated, date: validated.date ?? existing.date, note: validated.note ?? existing.note }, existing.createdByUserId),
        // Historical imported payments can contain more than two net entries.
        // Preserve the ledger for a note/date-only correction.
        ...(sameParties && existing.amountCents === validated.amountCents && { netByUserId: existing.netByUserId }),
        id: existing.id,
        source: existing.source,
        createdAt: existing.createdAt,
      });
      return { row, fromYm: loc.ym };
    });
    if (!result.ok) return { success: false, error: result.error };
    const { group, value: saved } = result;
    if (!saved.row) return { success: false, error: saved.error ?? 'Payment not found' };
    invalidateGroup(group, { months: [saved.fromYm, ymOf(saved.row.date)] });
    return { success: true, data: saved.row };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Update split payment error:', error);
    return { success: false, error: 'Failed to update the payment' };
  }
}

export async function recordSettleUp(
  groupId: string,
  data: z.infer<typeof settleUpSchema>,
): Promise<ApiResponse<SplitExpense>> {
  const loaded = await loadGroupForMember(groupId, { adding: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const validated = settleUpSchema.parse(data);
    const saved = await withCurrentGroup(groupId, loaded, { adding: true }, async (group) => {
      if (!areMembers(group, validated)) throw new SplitReviewError('Both parties must be members of the group');
      const payment = buildPaymentRow(group, validated, loaded.userId);
      await dbAddExpense(groupId, payment);
      return payment;
    });
    if (!saved.ok) return { success: false, error: saved.error };
    const { group, value: payment } = saved;
    invalidateGroup(group, { months: [ymOf(payment.date)] });
    notifySplitActivity({ event: 'payment.recorded', group, authorUserId: loaded.userId, payment });
    return { success: true, data: payment };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    console.error('Record settle-up error:', error);
    return { success: false, error: 'Failed to record payment' };
  }
}

// ============================================================
// BANK REPAYMENTS
// ============================================================

type RepaymentReferences = z.infer<typeof reviewBankRepaymentSchema>;

function assertRepaymentParties(group: SplitGroup, userId: string, fromUserId: string): void {
  if (!group.members.some((member) => member.userId === userId)) throw new Error('You do not have access to this group');
  if (group.isArchived) throw new Error('Choose an active Split group');
  if (fromUserId === userId || !group.members.some((member) => member.userId === fromUserId)) {
    throw new Error('Choose another member of this group as the payer');
  }
}

/** An incoming ledger row can only settle a payment received by its owner. */
async function resolveOwnedBankRepayment(userId: string, references: RepaymentReferences): Promise<{
  transaction: BankTransaction; transactions: BankTransaction[]; accountIds: Set<string>; bankLink: SplitPaymentBankLink; amountCents: number;
}> {
  const connections = await getBankConnections(userId);
  const connection = connections.find((candidate) => candidate.linkedAccounts.some((account) => account.id === references.linkedAccountId));
  if (!connection) throw new Error('Bank account is not owned by the current user');
  const transactions = await getBankTransactions(userId, references.linkedAccountId);
  const transaction = transactions.find((candidate) => candidate.id === references.txId);
  if (!transaction || transaction.linkedAccountId !== references.linkedAccountId) throw new Error('Bank transaction not found');
  if (transaction.amount <= 0 || (transaction.status !== 'booked' && transaction.status !== 'pending')) {
    throw new Error('Only positive booked or pending bank transactions can be recorded as repayments');
  }
  const amountCents = toCents(transaction.amount);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new Error('Invalid bank repayment amount');
  return {
    transaction,
    transactions,
    accountIds: new Set(connections.flatMap((candidate) => candidate.linkedAccounts.map((account) => account.id))),
    amountCents,
    bankLink: {
      txId: transaction.id,
      linkedAccountId: references.linkedAccountId,
      ownerUserId: userId,
      bookingDate: transaction.bookingDate.slice(0, 10),
      transactionDate: txDisplayDate(transaction),
      amount: transaction.amount,
      currency: transaction.currency,
      status: transaction.status,
      counterpartyName: transaction.counterpartyName,
      bankName: connection.aspspName,
    },
  };
}

/** `accountIds`: the recipient's connected accounts. A payment linked to one that
 * was disconnected can only be compared like a payment typed by hand. */
function repaymentCandidates(
  group: SplitGroup, rows: SplitPayment[], userId: string, fromUserId: string,
  { transaction, transactions, accountIds }: { transaction: BankTransaction; transactions: BankTransaction[]; accountIds: Set<string> },
): BankRepaymentReview['candidates'] {
  const tx: BankTxForMatch = { ...transaction, ownerUserId: userId };
  const transactionsById = new Map(transactions.map((transaction) => [transaction.id, transaction]));
  return rows.flatMap((row) => {
    if (row.groupId !== group.id || row.fromUserId !== fromUserId || row.toUserId !== userId) return [];
    const link = row.bankLink && accountIds.has(row.bankLink.linkedAccountId) ? row.bankLink : undefined;
    if (link && (link.ownerUserId !== userId || link.linkedAccountId !== transaction.linkedAccountId)) return [];
    const source = link ? transactionsById.get(link.txId) : undefined;
    const kind = getBankRepaymentCandidate(tx, { ...row, bankLink: link }, source);
    return kind ? [{ id: row.id, date: row.date, amountCents: row.amountCents, kind,
      ...(kind === 'amount-changed' && row.bankLink?.txId === transaction.id && { sameTransaction: true as const }),
    }] : [];
  });
}

export async function reviewBankRepayment(
  groupId: string,
  data: z.infer<typeof reviewBankRepaymentSchema>,
): Promise<ApiResponse<BankRepaymentReview>> {
  try {
    const loaded = await loadGroupForMember(groupId);
    if (!loaded.ok) return { success: false, error: loaded.error };
    const parsed = reviewBankRepaymentSchema.parse(data);
    return await withGroupLock(groupId, async () => {
      const group = await dbGetSplitGroupById(groupId);
      if (!group) return { success: false, error: 'Group not found' };
      assertRepaymentParties(group, loaded.userId, parsed.fromUserId);
      const resolved = await resolveOwnedBankRepayment(loaded.userId, parsed);
      if (resolved.transaction.currency !== group.currency) throw new Error('Bank transaction currency does not match the split group');
      const [rows, summary] = await Promise.all([dbGetSplitPaymentsBetween(groupId, parsed.fromUserId, loaded.userId), dbGetSplitGroupSummary(groupId)]);
      const suggestions = suggestSettleUp(group.members.map((member) => ({ ...member, netCents: summary.netByUserId[member.userId] ?? 0 })));
      const outstandingCents = suggestions.find((suggestion) => suggestion.fromUserId === parsed.fromUserId && suggestion.toUserId === loaded.userId)?.amountCents ?? 0;
      return { success: true, data: {
        bankLink: resolved.bankLink,
        outstandingCents,
        candidates: repaymentCandidates(group, rows, loaded.userId, parsed.fromUserId, resolved),
      } };
    });
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    return { success: false, error: error instanceof Error ? error.message : 'Failed to review repayment' };
  }
}

export async function recordBankRepayment(
  groupId: string,
  data: z.infer<typeof recordBankRepaymentSchema>,
): Promise<ApiResponse<SplitPayment>> {
  try {
    const loaded = await loadGroupForMember(groupId);
    if (!loaded.ok) return { success: false, error: loaded.error };
    const parsed = recordBankRepaymentSchema.parse(data);
    const saved = await withGroupLock(groupId, async () => {
      const resolved = await resolveOwnedBankRepayment(loaded.userId, parsed);
      if (parsed.expectedAmountCents !== resolved.amountCents) throw new Error('The bank amount changed. Review this repayment again');
      const copyIds = await idsInEveryCopy(resolved.bankLink);
      return dbSaveBankRepayment(groupId, resolved.bankLink, parsed.fromUserId, (group, rows) => {
        assertRepaymentParties(group, loaded.userId, parsed.fromUserId);
        if (resolved.transaction.currency !== group.currency) throw new Error('Bank transaction currency does not match the split group');
        const candidates = repaymentCandidates(group, rows, loaded.userId, parsed.fromUserId, resolved);
        if (parsed.existingPaymentId) {
          const match = candidates.find((candidate) => candidate.id === parsed.existingPaymentId);
          if (!match || match.kind === 'amount-changed') throw new Error('The selected payment no longer matches. Review it before recording a repayment');
          const payment = rows.find((row) => row.id === parsed.existingPaymentId);
          if (!payment) throw new Error('Payment not found');
          // Preserve the superseded pending identity as well as the booked id.
          if (payment.bankLink) resolved.bankLink.previousTxId = payment.bankLink.txId;
          return { payment, existingPaymentId: payment.id };
        }
        const acknowledged = new Set(parsed.acknowledgedPaymentIds ?? []);
        if (candidates.some((candidate) => !acknowledged.has(candidate.id))) {
          throw new Error('Matching payments changed. Review and acknowledge every current match before creating another repayment');
        }
        const payment = buildPaymentRow(group, { fromUserId: parsed.fromUserId, toUserId: loaded.userId,
          amountCents: resolved.amountCents, date: txDisplayDate(resolved.transaction) }, loaded.userId);
        return { payment };
      }, copyIds);
    });
    invalidateGroup(saved.group, { months: [ymOf(saved.payment.date)] });
    if (saved.created) notifySplitActivity({ event: 'payment.recorded', group: saved.group, authorUserId: loaded.userId, payment: saved.payment });
    return { success: true, data: saved.payment };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    return { success: false, error: error instanceof Error ? error.message : 'Failed to record repayment' };
  }
}

// ============================================================
// RECURRENCE
// ============================================================

/** Preview and commit use the same locked calculation. Only this template's
 * rows participate. A second request recomputes the plan, including changes
 * that leave counts and amounts identical (e.g. a new bank link). */
async function saveRecurringRule(
  group: SplitGroup,
  userId: string,
  rule: SplitRecurrenceRule,
  reviewToken: string | undefined,
  edit?: ReturnType<typeof planRecurrenceRuleUpdate>,
): Promise<SplitRecurrenceResponse> {
  const members = group.members.map((member) => member.userId);
  const today = todayISO();
  const issue = splitRuleProblem(rule, members);
  const patch = edit?.updates;
  if (issue && (!patch || patch.split || patch.amountCents !== undefined || patch.isActive ||
      ((patch.anchorDate || patch.interval || 'endDate' in patch) && splitScheduleProblem(rule)))) {
    throw new SplitReviewError(issue);
  }
  const dates = rule.isActive && !group.isArchived && !issue ? generateOccurrenceDates(rule, today) : [];
  // A bounded enumeration must never offer a partial review. Otherwise the
  // next automatic catch-up would silently post the rest of the history.
  if (dates.length) {
    const remaining = nextSplitOccurrence({ ...rule, lastGeneratedThrough: dates.at(-1) });
    if (remaining && remaining <= today) throw new SplitReviewError('Too many missed dates to review. Choose a later start or an earlier end.');
  }
  const cutoff = edit?.pruneAfter;
  const posted = edit && (dates.length || cutoff) ? getGeneratedSplitExpenses(group.id, rule.id) : [];
  const remove = cutoff ? posted.filter((row) => splitOccurrenceDate(row) > cutoff) : [];
  // A monthly rule that has already posted on a different day in the same
  // period must not generate a second expense when its anchor changes.
  const monthly = rule.interval === 'monthly' || rule.interval === 'yearly';
  const period = (date: string) => monthly ? ymOf(date) : date;
  const booked = new Set(posted.map(splitOccurrenceDate).filter((date) => !cutoff || date <= cutoff).map(period));
  const add = dates.filter((date) => !booked.has(period(date)));
  if (remove.length || (add.length && add[0] < today) || reviewToken) {
    // Omit randomly generated identity and timestamps for a new template.
    const token = createHash('sha256').update(JSON.stringify([
      group.id, userId, members, group.currency, edit ? [rule.id, rule.updatedAt] : group.recurrenceRules.map((r) => r.id),
      rule.title, rule.category, rule.note, rule.amountCents, rule.split, rule.anchorDate, rule.endDate,
      rule.interval, rule.isActive, rule.lastGeneratedThrough, add, remove,
    ])).digest('hex');
    if (token !== reviewToken) {
      const removedDates = remove.map(splitOccurrenceDate).sort();
      const net = add.length ? resolveSplit(members, rule.amountCents, rule.split).netByUserId[userId] ?? 0 : 0;
      const error = reviewToken ? 'The expenses changed. Review them again before saving.' : 'Review changes to the group history.';
      if (!add.length && !remove.length) return { success: false, error };
      return { success: false, error, review: {
        token, title: rule.title, currency: group.currency,
        addCount: add.length, addCents: add.length * rule.amountCents, addFirst: add[0], addLast: add.at(-1),
        removeCount: remove.length, removeCents: remove.reduce((sum, row) => sum + row.amountCents, 0),
        removeFirst: removedDates[0], removeLast: removedDates.at(-1),
        linkedCount: remove.filter((row) => row.bankLink).length,
        editedCount: remove.filter((row) => row.updatedAt !== row.createdAt || row.date !== splitOccurrenceDate(row)).length,
        viewerNetChangeCents: net * add.length - remove.reduce((sum, row) => sum + (row.netByUserId[userId] ?? 0), 0),
      } };
    }
  }

  const rows = add.map((date) => buildExpenseRow(
    group, { ...rule, date }, rule.split.paidByUserId, 'recurring',
    { generatedFromRuleId: rule.id, occurrenceKey: `${rule.id}:${date}` },
  ));
  const cursor = dates.length ? { lastGeneratedThrough: dates.at(-1)! } : {};
  const updated = edit
    ? await dbUpdateRule(group.id, rule.id, { ...edit.updates, ...cursor }, cutoff, rows)
    : await dbAddRule(group.id, { ...rule, ...cursor }, rows);
  if (!updated) throw new SplitReviewError('Recurring rule not found');
  invalidateGroup(updated, { allMonths: remove.length > 0, months: add.map(ymOf) });
  for (const expense of rows) {
    notifySplitActivity({ event: 'expense.generated', group: updated, authorUserId: rule.split.paidByUserId, expense });
  }
  return { success: true, data: updated };
}

export async function createSplitRecurrenceRule(
  groupId: string,
  data: z.infer<typeof createSplitRecurrenceRuleSchema>,
): Promise<SplitRecurrenceResponse> {
  const loaded = await loadGroupForMember(groupId, { adding: true });
  if (!loaded.ok) return { success: false, error: loaded.error };
  try {
    const { reviewedMemberIds, reviewToken, ...v } = createSplitRecurrenceRuleSchema.parse(data);
    const result = await withCurrentGroup(groupId, loaded, {
      adding: true, reviewedMemberIds: reviewedMembers(loaded.group, reviewedMemberIds),
    }, async (group) => {
      const now = new Date().toISOString();
      return saveRecurringRule(group, loaded.userId, {
        ...v, id: uuidv4(), currency: group.currency, isActive: v.isActive ?? true, createdAt: now, updatedAt: now,
      }, reviewToken);
    });
    return result.ok ? result.value : { success: false, error: result.error };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    return { success: false, error: 'Could not create the recurring expense. Try again.' };
  }
}

function reviewedRule(group: SplitGroup, ruleId: string, expectedUpdatedAt?: string) {
  const current = group.recurrenceRules.find((rule) => rule.id === ruleId);
  if (!current) throw new SplitReviewError('Recurring rule not found');
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt) {
    throw new SplitReviewError('This recurring expense changed. Reopen it to review the latest details.');
  }
  return current;
}

export async function updateSplitRecurrenceRule(
  groupId: string,
  ruleId: string,
  data: z.infer<typeof updateSplitRecurrenceRuleSchema>,
): Promise<SplitRecurrenceResponse> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  if (!idSchema.safeParse(ruleId).success) return { success: false, error: 'Recurring rule not found' };
  try {
    const { reviewedMemberIds, reviewToken, expectedUpdatedAt, ...v } = updateSplitRecurrenceRuleSchema.parse(data);
    const result = await withCurrentGroup(groupId, loaded, {
      reviewedMemberIds: reviewedMembers(loaded.group, reviewedMemberIds),
    }, async (group) => {
      const prev = reviewedRule(group, ruleId, expectedUpdatedAt);
      const edit = planRecurrenceRuleUpdate(prev, v);
      return saveRecurringRule(group, loaded.userId, { ...prev, ...edit.updates }, reviewToken, edit);
    });
    return result.ok ? result.value : { success: false, error: result.error };
  } catch (error) {
    if (error instanceof z.ZodError) return { success: false, error: error.issues[0]?.message ?? 'Validation error' };
    return { success: false, error: 'Could not update the recurring expense. Try again.' };
  }
}

export async function deleteSplitRecurrenceRule(
  groupId: string, ruleId: string, expectedUpdatedAt?: string,
): Promise<ApiResponse<SplitGroup>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  const input = z.object({ ruleId: idSchema, expectedUpdatedAt: z.string().optional() }).safeParse({ ruleId, expectedUpdatedAt });
  if (!input.success) return { success: false, error: 'Invalid recurring expense' };
  try {
    const saved = await withCurrentGroup(groupId, loaded, {}, async (group) => {
      reviewedRule(group, input.data.ruleId, input.data.expectedUpdatedAt);
      return dbDeleteRule(groupId, ruleId);
    });
    if (!saved.ok) return { success: false, error: saved.error };
    if (!saved.value) return { success: false, error: 'Group not found' };
    invalidateGroup(saved.value);
    return { success: true, data: saved.value };
  } catch {
    return { success: false, error: 'Could not delete the recurring expense. Try again.' };
  }
}

/**
 * Idempotently materialize any due recurring expenses for a group. Runs under
 * the per-group mutex and RE-READS the group doc uncached inside it, so a call
 * queued behind another sees the advanced rule cursors and generates nothing
 * twice. Uses deterministic occurrenceKeys so a re-run keeps existing
 * entries; advances each rule's cursor monotonically; notifies and counts
 * only newly created rows; and only invalidates when something was written.
 * A rule whose split can no longer resolve (e.g. its payer left) is skipped
 * without blocking the other rules.
 */
/** `generated` counts new rows; `changed` is true whenever any occurrence was
 * created or an exact-key retry rechecked the summary, i.e.
 * whenever callers should re-read balances. */
export async function catchUpGroupRecurrences(groupId: string): Promise<ApiResponse<{ generated: number; changed: boolean }>> {
  const loaded = await loadGroupForMember(groupId);
  if (!loaded.ok) return { success: false, error: loaded.error };
  return withGroupLock(groupId, async () => {
    try {
      const group = await dbGetSplitGroupById(groupId);
      if (!group || !group.members.some((m) => m.userId === loaded.userId)) {
        return { success: false, error: 'Group not found' };
      }
      if (group.isArchived) return { success: true, data: { generated: 0, changed: false } };
      const today = todayISO();
      let generated = 0;
      let wroteRule = false;
      let movedOccurrences: SplitExpense[] | undefined;
      const memberIds = group.members.map((member) => member.userId);
      const touchedMonths = new Set<string>();
      for (const rule of group.recurrenceRules) {
        if (!rule.isActive || splitRuleProblem(rule, memberIds)) continue;
        const dates = generateOccurrenceDates(rule, today);
        if (dates.length === 0) continue;
        try {
          movedOccurrences ??= await getMovedSplitOccurrences(groupId);
          const onePerMonth = rule.interval === 'monthly' || rule.interval === 'yearly';
          for (const d of dates) {
            const row = buildExpenseRow(
              group,
              { title: rule.title, category: rule.category, amountCents: rule.amountCents, date: d, note: rule.note, split: rule.split },
              rule.split.paidByUserId,
              'recurring',
              { generatedFromRuleId: rule.id, occurrenceKey: `${rule.id}:${d}` },
            );
            const result = await dbUpsertOccurrence(groupId, row, { onePerMonth, movedOccurrences });
            if (result.skipped) continue;
            touchedMonths.add(ymOf(d));
            if (!result.created) continue;
            generated++;
            // Safe inside withGroupLock: notifySplitActivity only *schedules* the
            // POST (Next's after()), which runs once the response is out.
            notifySplitActivity({ event: 'expense.generated', group, authorUserId: rule.split.paidByUserId, expense: row });
          }
        } catch (error) {
          console.error(`Catch-up skipped recurrence rule ${rule.id}:`, error);
          continue; // leave the cursor so the rule retries once it is fixed
        }
        const last = dates[dates.length - 1];
        if (!rule.lastGeneratedThrough || last > rule.lastGeneratedThrough) {
          await dbUpdateRule(groupId, rule.id, { lastGeneratedThrough: last });
          wroteRule = true;
        }
      }
      if (wroteRule || touchedMonths.size > 0) invalidateGroup(group, { months: touchedMonths });
      return { success: true, data: { generated, changed: touchedMonths.size > 0 } };
    } catch (error) {
      console.error('Catch-up recurrences error:', error);
      return { success: false, error: 'Failed to generate recurring expenses' };
    }
  });
}

// ============================================================
// CSV IMPORT (Splitwise export)
// ============================================================

export async function importSplitwiseCsv(
  data: z.infer<typeof importSplitwiseSchema>,
): Promise<ApiResponse<{ imported: number }>> {
  const parsedInput = importSplitwiseSchema.safeParse(data);
  if (!parsedInput.success) return { success: false, error: parsedInput.error.issues[0]?.message ?? 'Invalid import' };
  const loaded = await loadGroupForMember(parsedInput.data.groupId, { requireOwner: true });
  if (!loaded.ok) return { success: false, error: loaded.error };

  const { groupId, columnUserIds, rows, replaceAll } = parsedInput.data;
  try {
    const result = await withCurrentGroup(groupId, loaded, { requireOwner: true, adding: true }, async (group) => {
      const members = new Set(group.members.map((m) => m.userId));
      if (!columnUserIds.length || columnUserIds.some((id) => !members.has(id)) ||
        new Set(columnUserIds).size !== columnUserIds.length) {
        throw new SplitReviewError('Map each CSV column to a different current member of the group.');
      }
      const now = new Date().toISOString();
      const expenses = rows.map((r, index): SplitExpense => {
        if (r.currency !== group.currency) {
          throw new SplitReviewError(`CSV currency ${r.currency} does not match the group currency ${group.currency}`);
        }
        if (r.netByColumn.length !== columnUserIds.length || r.netByColumn.reduce((sum, net) => sum + net, 0) !== 0) {
          throw new SplitReviewError(`Check the member balances in entry ${index + 1}. Each column needs a balance and the total must be zero.`);
        }
        const base = {
          id: uuidv4(), groupId, date: r.date, currency: group.currency,
          netByUserId: buildNetByUserId(r.netByColumn, columnUserIds),
          source: 'import' as const, createdByUserId: loaded.userId, createdAt: now, updatedAt: now,
        };
        if (r.isPayment) {
          const parties = paymentParties(r.netByColumn, columnUserIds);
          if (!parties) throw new SplitReviewError(`Check entry ${index + 1}. A payment must have one payer and one recipient.`);
          return { ...base, kind: 'payment', ...parties };
        }
        return { ...base, kind: 'expense', title: r.description, category: r.category, amountCents: r.amountCents };
      });
      return dbBulkImport(groupId, expenses, replaceAll ?? false);
    });
    if (!result.ok) return { success: false, error: result.error };
    invalidateGroup(result.group, { allMonths: true });
    return { success: true, data: { imported: result.value } };
  } catch {
    return { success: false, error: 'Could not import these entries. Check the file and try again.' };
  }
}
