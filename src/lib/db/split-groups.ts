/**
 * Split group storage layer (Splitwise replacement).
 *
 * Like SharedMortgage, a split group is SHARED by a set of members and lives in
 * global, non-user-scoped tables; access control is enforced in the action
 * layer via the `members` list. A per-user reverse index maps userId → groupIds.
 *
 * Expenses are one row each (`split_expense`) keyed by group and id, with the
 * storage month (`yearMonth`, the former monthly chunk) and `seq` (position
 * within that month). A maintained summary holds running balances so the hot
 * paths never read the full history. Add, edit and delete normally apply a delta.
 * Import, pruning and occurrence retries rebuild it. Every write commits the
 * rows and the summary in one transaction.
 *
 * Tables (`sqlite/schema/finance.ts`): `split_group` (group meta + members +
 * recurrence rules), `split_expense`, `split_group_summary` (running balances +
 * month index), `split_group_member_index` (userId → groupIds, `seq` = order).
 *
 * Money is INTEGER CENTS everywhere; netByUserId sums to 0 per row (see split-utils).
 */

import { differenceInCalendarMonths, format, isValid, parseISO, subMonths } from 'date-fns';
import { v4 as uuidv4 } from 'uuid';
import type {
  Currency,
  SplitGroup,
  SplitGroupMember,
  SplitGroupMemberRole,
  SplitGroupSummary,
  SplitExpense,
  SplitExpenseBankLink,
  SplitPayment,
  SplitPaymentBankLink,
  SplitRecurrenceRule,
  CreateSplitGroupRequest,
  UpdateSplitGroupRequest,
} from '@/types';
import { assertChunkMonth, assertSafeId } from './encryption';
import {
  deleteRows,
  distinctValues,
  getDoc,
  inTx,
  listDocs,
  listRows,
  nextSeq,
  putDoc,
  replaceSeqDocs,
} from './sqlite/docs';
import { splitExpense, splitGroup, splitGroupMemberIndex, splitGroupSummary } from './sqlite/schema';
import { getSqlite } from './sqlite/client';
import { discardTrashEntry, getTrashEntry, rememberSplitExpense } from './trash';
import { requireActiveSharedAccounts, SharedMembershipError } from './shared-membership';
import { splitOccurrenceDate } from '@/lib/split-utils';

// ============================================================
// KEYS
// ============================================================

const groupKey = (groupId: string) => ({ id: assertSafeId(groupId, 'groupId') });
const expenseScope = (groupId: string) => ({ groupId: assertSafeId(groupId, 'groupId') });
const monthScope = (groupId: string, yearMonth: string) => ({
  ...expenseScope(groupId),
  yearMonth: assertChunkMonth(yearMonth),
});

const ymOf = (date: string): string => date.slice(0, 7);

function readGroup(groupId: string): SplitGroup | null {
  return getDoc<SplitGroup>(splitGroup, groupKey(groupId));
}

function writeGroup(group: SplitGroup): void {
  putDoc(splitGroup, groupKey(group.id), group);
}

function requireGroup(groupId: string): SplitGroup {
  const group = readGroup(groupId);
  if (!group) throw new Error('Group not found');
  return group;
}

export class SplitBalanceError extends Error {
  constructor() {
    super('This change would alter the balance of a former group member.');
    this.name = 'SplitBalanceError';
  }
}

/** Compare the net effect of the whole change, including both sides of any replacement. */
function assertFormerMemberBalancesUnchanged(
  group: SplitGroup,
  removed: readonly SplitExpense[],
  added: readonly SplitExpense[],
): void {
  const members = new Set(group.members.map((member) => member.userId));
  const changes = new Map<string, number>();
  const accumulate = (rows: readonly SplitExpense[], sign: number) => {
    for (const row of rows) {
      for (const [userId, cents] of Object.entries(row.netByUserId)) {
        if (!members.has(userId)) changes.set(userId, (changes.get(userId) ?? 0) + sign * cents);
      }
    }
  };
  accumulate(removed, -1);
  accumulate(added, 1);
  if ([...changes.values()].some((cents) => cents !== 0)) throw new SplitBalanceError();
}

// ============================================================
// REVERSE MEMBER INDEX
// ============================================================

function readGroupIds(userId: string): string[] {
  return listRows(splitGroupMemberIndex, { userId: assertSafeId(userId, 'userId') }, 'seq').map(
    (r) => r.keys.groupId as string,
  );
}

export async function getSplitGroupIdsForUser(userId: string): Promise<string[]> {
  return readGroupIds(userId);
}

function addUserToIndex(userId: string, groupId: string): void {
  const uid = assertSafeId(userId, 'userId');
  if (!readGroupIds(uid).includes(groupId)) {
    putDoc(splitGroupMemberIndex, { userId: uid, groupId, seq: nextSeq(splitGroupMemberIndex, { userId: uid }) });
  }
}

function removeUserFromIndex(userId: string, groupId: string): void {
  deleteRows(splitGroupMemberIndex, { userId: assertSafeId(userId, 'userId'), groupId });
}

// ============================================================
// GROUP CRUD
// ============================================================

export async function getSplitGroupById(groupId: string): Promise<SplitGroup | null> {
  return readGroup(groupId);
}

export async function getSplitGroupsForUser(userId: string): Promise<SplitGroup[]> {
  return readGroupIds(userId)
    .map((id) => readGroup(id))
    .filter((g): g is SplitGroup => g !== null)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/**
 * Create a split group. `resolvedMembers` must already be email→userId resolved
 * (done in the action layer); the creator is added as an 'owner'.
 */
export async function createSplitGroup(
  creator: { userId: string; email: string; name: string },
  data: CreateSplitGroupRequest,
  resolvedMembers: SplitGroupMember[],
  opts?: { requireActiveAccounts: true },
): Promise<SplitGroup> {
  const id = uuidv4();
  const now = new Date().toISOString();

  const creatorMember: SplitGroupMember = {
    userId: creator.userId,
    email: creator.email,
    name: creator.name,
    role: 'owner',
  };
  const members = [creatorMember, ...resolvedMembers.filter((m) => m.userId !== creator.userId)];

  const group: SplitGroup = {
    id,
    name: data.name,
    emoji: data.emoji,
    currency: data.currency,
    members,
    recurrenceRules: [],
    isArchived: false,
    createdBy: creator.userId,
    createdAt: now,
    updatedAt: now,
    updatedBy: creator.userId,
  };

  inTx(() => {
    if (opts?.requireActiveAccounts) requireActiveSharedAccounts(creator.userId, resolvedMembers);
    writeGroup(group);
    writeSummary(id, emptySummary(id));
    for (const m of members) addUserToIndex(m.userId, id);
  });

  return group;
}

/** Read-modify-write the group doc in one transaction. */
function mutateGroup(groupId: string, next: (group: SplitGroup) => SplitGroup): SplitGroup | null {
  return inTx(() => {
    const group = readGroup(groupId);
    if (!group) return null;
    const updated = next(group);
    writeGroup(updated);
    return updated;
  });
}

export async function updateSplitGroup(
  groupId: string,
  updates: UpdateSplitGroupRequest & Partial<Pick<SplitGroup, 'recurrenceRules'>>,
  byUserId: string,
): Promise<SplitGroup | null> {
  return mutateGroup(groupId, (group) => ({
    ...group,
    ...updates,
    updatedAt: new Date().toISOString(),
    updatedBy: byUserId,
  }));
}

export async function deleteSplitGroup(groupId: string): Promise<boolean> {
  return deleteSplitGroupSync(groupId);
}

export function deleteSplitGroupSync(groupId: string): boolean {
  inTx(() => {
    const group = readGroup(groupId);
    // Cascade: expenses + summary
    deleteRows(splitExpense, expenseScope(groupId));
    deleteRows(splitGroupSummary, { groupId: assertSafeId(groupId, 'groupId') });
    deleteRows(splitGroup, groupKey(groupId));
    if (group) {
      for (const m of group.members) removeUserFromIndex(m.userId, groupId);
    }
  });
  return true;
}

// ============================================================
// MEMBERS
// ============================================================

export async function addSplitGroupMember(
  groupId: string,
  member: SplitGroupMember,
  ownerUserId?: string,
): Promise<SplitGroup | null> {
  return inTx(() => {
    const group = readGroup(groupId);
    if (!group) return null;
    if (ownerUserId !== undefined) {
      if (!group.members.some((m) => m.userId === ownerUserId && m.role === 'owner')) {
        throw new SharedMembershipError('not-owner');
      }
      requireActiveSharedAccounts(ownerUserId, [member]);
    }
    if (group.members.some((m) => m.userId === member.userId)) return group;
    const updated: SplitGroup = {
      ...group,
      members: [...group.members, member],
      updatedAt: new Date().toISOString(),
    };
    writeGroup(updated);
    addUserToIndex(member.userId, groupId);
    return updated;
  });
}

export async function removeSplitGroupMember(groupId: string, userId: string): Promise<SplitGroup | null> {
  return removeSplitGroupMemberSync(groupId, userId);
}

export function removeSplitGroupMemberSync(groupId: string, userId: string): SplitGroup | null {
  return inTx(() => {
    const updated = mutateGroup(groupId, (group) => ({
      ...group,
      members: group.members.filter((m) => m.userId !== userId),
      updatedAt: new Date().toISOString(),
    }));
    if (updated) removeUserFromIndex(userId, groupId);
    return updated;
  });
}

export async function updateSplitGroupMemberRole(
  groupId: string,
  userId: string,
  role: SplitGroupMemberRole,
): Promise<SplitGroup | null> {
  return mutateGroup(groupId, (group) => ({
    ...group,
    members: group.members.map((m) => (m.userId === userId ? { ...m, role } : m)),
    updatedAt: new Date().toISOString(),
  }));
}

// ============================================================
// RECURRENCE RULES (embedded in the group doc)
// ============================================================

export async function addRecurrenceRule(
  groupId: string, rule: SplitRecurrenceRule, generated: SplitExpense[] = [],
): Promise<SplitGroup | null> {
  return mutateGroup(groupId, (group) => {
    if (generated.length) writeExpenseBatch(group, generated, false);
    return {
      ...group,
      recurrenceRules: [...group.recurrenceRules, rule],
      updatedAt: new Date().toISOString(),
    };
  });
}

export async function updateRecurrenceRule(
  groupId: string,
  ruleId: string,
  updates: Partial<SplitRecurrenceRule>,
  pruneAfter?: string | null,
  generated: SplitExpense[] = [],
): Promise<SplitGroup | null> {
  return inTx(() => {
    const group = readGroup(groupId);
    const rule = group?.recurrenceRules.find((candidate) => candidate.id === ruleId);
    if (!group || !rule) return null;
    if (pruneAfter != null) pruneGeneratedOccurrences(group, ruleId, pruneAfter);
    if (generated.length) writeExpenseBatch(group, generated, false);
    // A background cursor advance is not a change to the user's template.
    const authored = Object.keys(updates).some((key) => key !== 'lastGeneratedThrough');
    const updatedAt = new Date(Math.max(Date.now(), (Date.parse(rule.updatedAt) || 0) + 1)).toISOString();
    const updated = {
      ...group,
      recurrenceRules: group.recurrenceRules.map((r) => r.id === ruleId
        ? { ...r, ...updates, id: r.id, updatedAt: authored ? updatedAt : r.updatedAt } : r),
      updatedAt,
    };
    writeGroup(updated);
    return updated;
  });
}

export async function deleteRecurrenceRule(groupId: string, ruleId: string): Promise<SplitGroup | null> {
  return mutateGroup(groupId, (group) => ({
    ...group,
    recurrenceRules: group.recurrenceRules.filter((r) => r.id !== ruleId),
    updatedAt: new Date().toISOString(),
  }));
}

// ============================================================
// EXPENSES (rows grouped by storage month)
// ============================================================

function readMonths(groupId: string): string[] {
  return distinctValues(splitExpense, 'yearMonth', expenseScope(groupId));
}

function readMonth(groupId: string, yearMonth: string): SplitExpense[] {
  return listDocs<SplitExpense>(splitExpense, monthScope(groupId, yearMonth), 'seq');
}

/** Replace one storage month's rows (an empty list removes the month). */
function writeMonth(groupId: string, yearMonth: string, rows: SplitExpense[]): void {
  replaceSeqDocs(splitExpense, monthScope(groupId, yearMonth), rows, (r) => ({ id: assertSafeId(r.id) }));
}

export async function getExpenseMonths(groupId: string): Promise<string[]> {
  return readMonths(groupId);
}

export async function getExpensesForMonth(groupId: string, yearMonth: string): Promise<SplitExpense[]> {
  return readMonth(groupId, yearMonth);
}

/** Newest date first, then newest createdAt (sorts `rows` in place). */
export const sortExpenseRows = (rows: SplitExpense[]): SplitExpense[] =>
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt.localeCompare(a.createdAt)));

export async function getExpensesForMonths(groupId: string, months: string[]): Promise<SplitExpense[]> {
  return sortExpenseRows(months.flatMap((ym) => readMonth(groupId, ym)));
}

/** Latest rows by creation time across every storage month, bounded in SQLite. */
export async function getRecentExpenses(groupId: string, limit: number): Promise<SplitExpense[]> {
  const safeGroupId = assertSafeId(groupId, 'groupId');
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 1));
  const rows = getSqlite()
    .prepare(
      `SELECT "data" FROM "split_expense" WHERE "groupId" = ? ` +
        `ORDER BY json_extract("data", '$.createdAt') DESC, "id" DESC LIMIT ?`,
    )
    .all(safeGroupId, safeLimit) as { data: string }[];
  return rows.map((row) => JSON.parse(row.data) as SplitExpense);
}

export async function getAllExpenses(groupId: string): Promise<SplitExpense[]> {
  return getExpensesForMonths(groupId, readMonths(groupId));
}

export type BankLinkedSplitRow = SplitExpense & { bankLink: SplitExpenseBankLink };

/** Every entry made from a bank transaction in the groups the user can open now,
 * newest first: expenses and payments, whatever their month, archived groups
 * included. A purchase stays split when its group is put away. */
export async function getBankLinkedSplitRows(userId: string): Promise<BankLinkedSplitRow[]> {
  const rows = getSqlite().prepare(`
    SELECT e.data FROM split_expense AS e
    JOIN split_group_member_index AS m ON m.groupId = e.groupId
    WHERE m.userId = ? AND json_extract(e.data, '$.bankLink') IS NOT NULL
  `).all(assertSafeId(userId, 'userId')) as { data: string }[];
  return sortExpenseRows(rows.map((row) => JSON.parse(row.data) as SplitExpense)) as BankLinkedSplitRow[];
}

/** A row located inside its storage month (`rows` is that month's live read). */
export interface LocatedExpense {
  ym: string;
  rows: SplitExpense[];
  index: number;
}

function locate(groupId: string, id: string): LocatedExpense | null {
  const hit = listRows<SplitExpense>(splitExpense, { ...expenseScope(groupId), id: assertSafeId(id) })[0];
  if (!hit) return null;
  const ym = hit.keys.yearMonth as string;
  const rows = readMonth(groupId, ym);
  const index = rows.findIndex((r) => r.id === id);
  return index >= 0 ? { ym, rows, index } : null;
}

/** Find a row by id (an indexed lookup, wherever its month). */
export async function locateExpense(groupId: string, id: string): Promise<LocatedExpense | null> {
  return locate(groupId, id);
}

export async function getExpenseById(groupId: string, id: string): Promise<SplitExpense | null> {
  return getDoc<SplitExpense>(splitExpense, { ...expenseScope(groupId), id: assertSafeId(id) });
}

/** Append a brand-new row (hot path); delta-updates the summary without reading other months. */
function appendExpense(group: SplitGroup, expense: SplitExpense): SplitExpense {
  const groupId = group.id;
  const key = { ...expenseScope(groupId), id: assertSafeId(expense.id) };
  if (getDoc<SplitExpense>(splitExpense, key)) {
    throw new Error(expense.kind === 'payment' ? 'Payment already exists' : 'Split entry already exists');
  }
  assertFormerMemberBalancesUnchanged(group, [], [expense]);
  const scope = monthScope(groupId, ymOf(expense.date));
  putDoc(splitExpense, { ...scope, id: key.id, seq: nextSeq(splitExpense, scope) }, expense);
  applySummaryDelta(groupId, null, expense);
  return expense;
}

export async function addExpense(groupId: string, expense: SplitExpense): Promise<SplitExpense> {
  return inTx(() => appendExpense(requireGroup(groupId), expense));
}

/** Payments for this pair only, including old linked identities outside UI date windows. */
function readPaymentsBetween(groupId: string, fromUserId: string, toUserId: string): SplitPayment[] {
  const rows = getSqlite().prepare(
    `SELECT "data" FROM "split_expense" WHERE "groupId" = ? AND ` +
    `json_extract("data", '$.kind') = 'payment' AND ` +
    `json_extract("data", '$.fromUserId') = ? AND json_extract("data", '$.toUserId') = ?`,
  ).all(assertSafeId(groupId, 'groupId'), assertSafeId(fromUserId, 'fromUserId'), assertSafeId(toUserId, 'toUserId')) as { data: string }[];
  return rows.map((row) => JSON.parse(row.data) as SplitPayment);
}

export async function getSplitPaymentsBetween(groupId: string, fromUserId: string, toUserId: string): Promise<SplitPayment[]> {
  return readPaymentsBetween(groupId, fromUserId, toUserId);
}

/** Deliberately not limited to the viewer's groups: an old link must still
 * prevent reuse after leaving or archiving its group. Transaction ids are uuids,
 * so an id identifies the row by itself; `txIds` holds the ids the transaction has
 * in every copy of its account (`idsInEveryCopy` in `src/lib/bank/ledger-copies.ts`). */
function bankTransactionInUse(txIds: readonly string[], changedSince?: string): boolean {
  const ids = txIds.map(() => '?').join(', ');
  return getSqlite().prepare(
    `SELECT 1 FROM "split_expense" WHERE ` +
    `(json_extract("data", '$.bankLink.txId') IN (${ids}) OR json_extract("data", '$.bankLink.previousTxId') IN (${ids}))` +
    `${changedSince === undefined ? '' : ` AND json_extract("data", '$.updatedAt') > ?`} LIMIT 1`,
  ).get(...txIds, ...txIds, ...(changedSince === undefined ? [] : [changedSince])) !== undefined;
}

/** Whether a Split entry in any group uses this bank transaction; with
 * `changedSince`, only an entry written after that moment. */
export async function isBankTransactionLinked(txIds: readonly string[], changedSince?: string): Promise<boolean> {
  return bankTransactionInUse(txIds, changedSince);
}

/**
 * A repayment link is unique across every group, including archived groups.
 * The decision callback sees fresh group/row state in the same synchronous
 * transaction as the global duplicate check and write. Callers also hold the
 * group mutex around their bank-ledger read and this operation. `copyIds` are the
 * ids the same transfer has in other people's copies of a shared account.
 */
export async function saveBankRepayment(
  groupId: string,
  bankLink: SplitPaymentBankLink,
  fromUserId: string,
  decide: (group: SplitGroup, rows: SplitPayment[]) => { payment: SplitPayment; existingPaymentId?: string },
  copyIds: readonly string[] = [],
): Promise<{ group: SplitGroup; payment: SplitPayment; created: boolean }> {
  assertSafeId(groupId, 'groupId');
  assertSafeId(bankLink.ownerUserId, 'ownerUserId');
  assertSafeId(bankLink.linkedAccountId, 'linkedAccountId');
  assertSafeId(fromUserId, 'fromUserId');
  return inTx(() => {
    const group = readGroup(groupId);
    if (!group) throw new Error('Group not found');
    if (bankTransactionInUse([bankLink.txId, ...copyIds])) throw new Error('This bank transaction is already linked to a Split entry');
    const rows = readPaymentsBetween(groupId, fromUserId, bankLink.ownerUserId);
    const decision = decide(group, rows);
    const payment = decision.payment;
    assertSafeId(payment.id, 'paymentId');
    assertSafeId(payment.fromUserId, 'fromUserId');
    assertSafeId(payment.toUserId, 'toUserId');
    if (payment.groupId !== groupId || payment.kind !== 'payment' || payment.fromUserId !== fromUserId ||
        payment.toUserId !== bankLink.ownerUserId || payment.currency !== bankLink.currency) throw new Error('Invalid repayment');
    if (decision.existingPaymentId) {
      const stored = listRows<SplitExpense>(splitExpense, { ...expenseScope(groupId), id: assertSafeId(decision.existingPaymentId, 'paymentId') })[0];
      const existing = stored?.doc;
      if (!stored || !existing || existing.kind !== 'payment') throw new Error('Payment not found');
      if (existing.id !== payment.id || existing.fromUserId !== payment.fromUserId ||
          existing.toUserId !== payment.toUserId || existing.amountCents !== payment.amountCents ||
          existing.currency !== payment.currency) throw new Error('The payment no longer matches');
      // Attaching/replacing a link cannot rewrite any balance contribution,
      // dates, notes, attribution, or import provenance.
      const linked = { ...existing, bankLink, updatedAt: new Date().toISOString() };
      // A metadata-only change leaves the maintained summary untouched.
      putDoc(splitExpense, stored.keys, linked);
      return { group, payment: linked, created: false };
    }
    const linked = { ...payment, bankLink };
    appendExpense(group, linked);
    return { group, payment: linked, created: true };
  });
}

function readMovedSplitOccurrences(groupId: string): SplitExpense[] {
  const rows = getSqlite().prepare(`
    SELECT data FROM split_expense
    WHERE groupId = ? AND substr(json_extract(data, '$.occurrenceKey'), -10, 7) != yearMonth
  `).all(assertSafeId(groupId, 'groupId')) as { data: string }[];
  return rows.map(({ data }) => JSON.parse(data) as SplitExpense);
}

/** Load the small set of relocated occurrences once for a catch-up under its group lock. */
export async function getMovedSplitOccurrences(groupId: string): Promise<SplitExpense[]> {
  return readMovedSplitOccurrences(groupId);
}

/**
 * Upsert a recurrence-generated row by its `occurrenceKey` (idempotent re-run):
 * a posted expense is authoritative even when a catch-up was interrupted
 * before its cursor advanced. A new one is appended.
 *
 * `onePerMonth` (monthly/yearly rules): skip — write nothing — when the month
 * already holds another row generated from the same rule. Rules anchored on the
 * 29th–31st used to drift to the 28th, so a stored cursor such as `2026-04-28`
 * would otherwise get a second April row (`2026-04-30`).
 */
export async function upsertExpenseByOccurrence(
  groupId: string,
  expense: SplitExpense,
  opts?: { onePerMonth?: boolean; movedOccurrences?: readonly SplitExpense[] },
): Promise<{ expense: SplitExpense; created: boolean; skipped?: boolean }> {
  return inTx(() => {
    const group = requireGroup(groupId);
    const ym = ymOf(expense.date);
    const rows = readMonth(groupId, ym);
    const idx = expense.occurrenceKey
      ? rows.findIndex((r) => r.occurrenceKey && r.occurrenceKey === expense.occurrenceKey)
      : -1;
    if (idx >= 0) {
      // Retain manual changes, the original allocation and any bank link.
      // Still repair a stale summary on an exact-key retry.
      rebuild(groupId);
      return { expense: rows[idx], created: false };
    }

    const period = ymOf(splitOccurrenceDate(expense));
    const siblingInPeriod = (row: SplitExpense) => opts?.onePerMonth && expense.generatedFromRuleId &&
      row.generatedFromRuleId === expense.generatedFromRuleId && ymOf(splitOccurrenceDate(row)) === period;
    const sibling = rows.find(siblingInPeriod);
    if (sibling) return { expense: sibling, created: false, skipped: true };
    if (expense.occurrenceKey) {
      // The key identifies a relocated entry even when its storage month differs.
      const moved = (opts?.movedOccurrences ?? readMovedSplitOccurrences(groupId))
        .find((row) => row.occurrenceKey === expense.occurrenceKey || siblingInPeriod(row));
      if (moved) return { expense: moved, created: false, skipped: true };
    }
    appendExpense(group, expense);
    return { expense, created: true };
  });
}

function replaceLocated(groupId: string, loc: LocatedExpense, next: SplitExpense): SplitExpense {
  return inTx(() => {
    const prev = loc.rows[loc.index];
    if (next.id !== prev.id) throw new Error('A replacement must keep the original entry ID');
    assertFormerMemberBalancesUnchanged(requireGroup(groupId), [prev], [next]);
    const newYm = ymOf(next.date);
    if (loc.ym === newYm) {
      loc.rows[loc.index] = next;
      writeMonth(groupId, loc.ym, loc.rows);
    } else {
      loc.rows.splice(loc.index, 1);
      writeMonth(groupId, loc.ym, loc.rows);
      const target = readMonth(groupId, newYm);
      target.push(next);
      writeMonth(groupId, newYm, target);
    }
    applySummaryDelta(groupId, prev, next);
    return next;
  });
}

/**
 * Replace an already-located row (reusing the month read by `locateExpense`, so
 * the caller must hold the group lock between the two). May move the row across
 * months. Delta-updates the summary.
 */
export async function replaceLocatedExpense(groupId: string, loc: LocatedExpense, next: SplitExpense): Promise<SplitExpense> {
  return replaceLocated(groupId, loc, next);
}

function deleteLocated(groupId: string, loc: LocatedExpense): SplitExpense {
  assertFormerMemberBalancesUnchanged(requireGroup(groupId), [loc.rows[loc.index]], []);
  const [removed] = loc.rows.splice(loc.index, 1);
  writeMonth(groupId, loc.ym, loc.rows);
  applySummaryDelta(groupId, removed, null);
  return removed;
}

/** Delete an already-located row and save Undo together. Caller holds the group lock. */
export function deleteLocatedExpenseToTrash(groupId: string, loc: LocatedExpense, userId: string) {
  return inTx(() => {
    const row = deleteLocated(groupId, loc);
    const undoId = rememberSplitExpense(userId, row.kind === 'expense' ? row.title : 'Payment', groupId, row);
    return { row, undoId };
  });
}

/** Caller holds the group lock and has checked membership. The token can
 * expire while resolving the bank copies, so read it again before writing. */
export function restoreTrashedSplitExpense(groupId: string, userId: string, undoId: string, bankCopyIds: readonly string[]) {
  return inTx(() => {
    const entry = getTrashEntry(userId, undoId);
    if (entry?.splitExpense?.groupId !== groupId) return { status: 'unavailable' } as const;
    const { row } = entry.splitExpense;
    if (getDoc<SplitExpense>(splitExpense, { ...expenseScope(groupId), id: assertSafeId(row.id) })) {
      discardTrashEntry(userId, undoId);
      return { status: 'already-present' } as const;
    }
    // Older duplicates are allowed so Undo can put back one half of a double entry.
    if (row.bankLink && bankTransactionInUse(bankCopyIds, entry.deletedAt)) return { status: 'bank-conflict' } as const;
    appendExpense(requireGroup(groupId), row);
    discardTrashEntry(userId, undoId);
    return { status: 'restored', row } as const;
  });
}

/** Replace a row by id; may move it across months. Delta-updates the summary. */
export async function updateExpense(
  groupId: string,
  id: string,
  next: SplitExpense,
): Promise<SplitExpense | null> {
  return inTx(() => {
    const loc = locate(groupId, id);
    if (!loc) return null;
    return replaceLocated(groupId, loc, next);
  });
}

/** Delete a row by id. Delta-updates the summary. */
export async function deleteExpense(groupId: string, id: string): Promise<boolean> {
  return inTx(() => {
    const loc = locate(groupId, id);
    if (!loc) return false;
    deleteLocated(groupId, loc);
    return true;
  });
}

/** Reverse later months for a historical balance without loading each later
 * receipt into JS. The (groupId, yearMonth, seq) index limits the scan. */
export function getSplitNetAfterMonth(groupId: string, userId: string, month: string): number {
  const path = `$.netByUserId."${assertSafeId(userId, 'userId')}"`;
  const row = getSqlite().prepare(`
    SELECT COALESCE(SUM(json_extract(data, ?)), 0) AS cents
    FROM split_expense WHERE groupId = ? AND yearMonth > ?
  `).get(path, assertSafeId(groupId, 'groupId'), assertChunkMonth(month)) as { cents: number };
  return row.cents;
}

/** Call after checking membership under the group lock. An edit invalidates
 * multiple cache keys, so read both ends of this calculation in one snapshot. */
export function getSplitReportWindow(groupId: string, userId: string, first: string, last: string) {
  assertSafeId(userId, 'userId');
  assertChunkMonth(first);
  assertChunkMonth(last);
  return inTx(() => {
    const summary = readSummary(groupId) ?? emptySummary(groupId);
    const hasLaterMonths = summary.monthsWithData.some((ym) => ym > last);
    const later = hasLaterMonths ? getSplitNetAfterMonth(groupId, userId, last) : 0;
    const rows = summary.monthsWithData
      .filter((ym) => ym >= first && ym <= last)
      .flatMap((ym) => readMonth(groupId, ym));
    return { rows, hasLaterMonths, netThroughMonth: (summary.netByUserId[userId] ?? 0) - later };
  });
}

export interface SplitBalanceTimeline {
  currentCents: Partial<Record<Currency, number>>;
  closingCents: Partial<Record<Currency, Record<string, number>>>;
}

/** As-of-day and closed-month positions for an authenticated viewer. */
export function getSplitBalanceTimeline(
  userId: string,
  through: string,
  firstClosedMonth?: string,
): SplitBalanceTimeline {
  const viewerId = assertSafeId(userId, 'userId');
  const asOf = parseISO(through);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || !isValid(asOf)) {
    throw new Error('Invalid Split reporting date');
  }
  const currentMonth = ymOf(through);
  const lastClosedMonth = format(subMonths(asOf, 1), 'yyyy-MM');
  let closedMonths: string[] = [];
  if (firstClosedMonth !== undefined) {
    const first = parseISO(`${assertChunkMonth(firstClosedMonth)}-01`);
    const count = differenceInCalendarMonths(asOf, first);
    if (!isValid(first) || count < 1 || count > 24) {
      throw new Error('Invalid Split history range');
    }
    closedMonths = Array.from({ length: count }, (_, index) => format(subMonths(asOf, index + 1), 'yyyy-MM'));
  }
  const afterMonth = firstClosedMonth ?? lastClosedMonth;
  const path = `$.netByUserId."${viewerId}"`;

  return inTx(() => {
    const positions = new Map<Currency, { current: number; closings: Record<string, number> }>();
    // The summary already contains the first requested closing. Only later
    // movements must be reversed. Fold all open and future rows into one
    // bucket, with a second sum for the part that falls after the cutoff day.
    const movements = getSqlite().prepare<
      { path: string; groupId: string; currentMonth: string; through: string; afterMonth: string },
      { month: string; cents: number; laterCents: number }
    >(`
      SELECT CASE WHEN yearMonth > @currentMonth THEN @currentMonth ELSE yearMonth END AS month,
        COALESCE(SUM(json_extract(data, @path)), 0) AS cents,
        COALESCE(SUM(json_extract(data, @path)) FILTER (
          WHERE yearMonth > @currentMonth OR (yearMonth = @currentMonth AND json_extract(data, '$.date') > @through)
        ), 0) AS laterCents
      FROM split_expense
      WHERE groupId = @groupId AND yearMonth > @afterMonth
      GROUP BY month
    `);
    for (const groupId of readGroupIds(viewerId)) {
      const group = readGroup(groupId);
      if (!group?.members.some((member) => member.userId === viewerId)) continue;
      const summary = readSummary(groupId);
      if (!summary) throw new Error('Missing Split balance summary');
      const rows = summary.monthsWithData.some((month) => month > afterMonth)
        ? movements.all({ path, groupId, currentMonth, through, afterMonth })
        : [];
      const monthly = new Map(rows.map((row) => [row.month, row]));
      const open = monthly.get(currentMonth);
      let net = summary.netByUserId[viewerId] ?? 0;
      const position = positions.get(group.currency) ?? { current: 0, closings: {} };
      positions.set(group.currency, position);
      position.current += net - (open?.laterCents ?? 0);
      net -= open?.cents ?? 0;
      for (const month of closedMonths) {
        position.closings[month] = (position.closings[month] ?? 0) + net;
        net -= monthly.get(month)?.cents ?? 0;
      }
    }

    const timeline: SplitBalanceTimeline = { currentCents: {}, closingCents: {} };
    for (const [currency, { current, closings }] of positions) {
      const hasHistory = Object.values(closings).some((cents) => cents !== 0);
      if (current !== 0 || hasHistory) {
        timeline.currentCents[currency] = current;
        if (closedMonths.length) timeline.closingCents[currency] = closings;
      }
    }
    return timeline;
  });
}

/** Only this rule's ledger rows, including entries moved across months. */
export function getGeneratedSplitExpenses(groupId: string, ruleId: string): SplitExpense[] {
  const matches = getSqlite().prepare(`
    SELECT data FROM split_expense
    WHERE groupId = ? AND json_extract(data, '$.generatedFromRuleId') = ?
    ORDER BY id
  `).all(assertSafeId(groupId, 'groupId'), assertSafeId(ruleId, 'ruleId')) as { data: string }[];
  return matches.map(({ data }) => JSON.parse(data) as SplitExpense);
}

/** Remove the generated tail in the same transaction as the rule update. */
function pruneGeneratedOccurrences(group: SplitGroup, ruleId: string, endDateInclusive: string): void {
  const scope = expenseScope(group.id);
  const removed = getGeneratedSplitExpenses(group.id, ruleId).filter((row) => splitOccurrenceDate(row) > endDateInclusive);
  if (removed.length === 0) return;

  assertFormerMemberBalancesUnchanged(group, removed, []);
  for (const { id } of removed) deleteRows(splitExpense, { ...scope, id: assertSafeId(id) });
  rebuild(group.id);
}

/** Bulk import: group rows by month, write each month once, then rebuild the summary once. */
export async function bulkImportExpenses(
  groupId: string,
  expenses: SplitExpense[],
  replaceAll: boolean,
): Promise<number> {
  inTx(() => writeExpenseBatch(requireGroup(groupId), expenses, replaceAll));
  return expenses.length;
}

/** Single caller-owned transaction for imports and approved rule changes. */
function writeExpenseBatch(group: SplitGroup, expenses: SplitExpense[], replaceAll: boolean) {
  const groupId = group.id;
  const scope = expenseScope(groupId);
  const removed = replaceAll ? listDocs<SplitExpense>(splitExpense, scope) : [];
  assertFormerMemberBalancesUnchanged(group, removed, expenses);
  const ids = new Set(replaceAll ? [] : distinctValues(splitExpense, 'id', scope));
  const byMonth = new Map<string, SplitExpense[]>();
  for (const e of expenses) {
    if (ids.has(e.id)) throw new Error('Split entry already exists');
    ids.add(e.id);
    const ym = ymOf(e.date);
    const arr = byMonth.get(ym) ?? [];
    arr.push(e);
    byMonth.set(ym, arr);
  }
  if (replaceAll) deleteRows(splitExpense, scope);
  for (const [ym, newRows] of byMonth) {
    const existing = replaceAll ? [] : readMonth(groupId, ym);
    writeMonth(groupId, ym, [...existing, ...newRows]);
  }
  rebuild(groupId);
}

// ============================================================
// SUMMARY (running balances)
// ============================================================

function emptySummary(groupId: string): SplitGroupSummary {
  return {
    groupId,
    netByUserId: {},
    expenseCount: 0,
    paymentCount: 0,
    monthsWithData: [],
    updatedAt: new Date().toISOString(),
  };
}

function readSummary(groupId: string): SplitGroupSummary | null {
  return getDoc<SplitGroupSummary>(splitGroupSummary, { groupId: assertSafeId(groupId, 'groupId') });
}

export async function getSplitGroupSummary(groupId: string): Promise<SplitGroupSummary> {
  return readSummary(groupId) ?? emptySummary(groupId);
}

/** A stale or missing summary must never permit leaving or deleting an unsettled group. */
export function hasUnsettledSplitBalance(groupId: string, userId?: string): boolean {
  const id = userId === undefined ? null : assertSafeId(userId, 'userId');
  const nets = readSummary(groupId)?.netByUserId ?? {};
  if (id === null ? Object.values(nets).some((cents) => cents !== 0) : (nets[id] ?? 0) !== 0) return true;
  return getSqlite().prepare(`
    SELECT 1 FROM split_expense e, json_each(e.data, '$.netByUserId') net
    WHERE e.groupId = ? AND (? IS NULL OR net.key = ?)
    GROUP BY net.key HAVING SUM(net.value) != 0 LIMIT 1
  `).get(assertSafeId(groupId, 'groupId'), id, id) !== undefined;
}

function writeSummary(groupId: string, summary: SplitGroupSummary): void {
  putDoc(splitGroupSummary, { groupId: assertSafeId(groupId, 'groupId') }, summary);
}

/**
 * O(1) summary delta (no other months read): subtract `removed`'s contribution,
 * add `added`'s. Covers add (null, row), edit (old, new) and delete (row, null).
 * Falls back to a full {@link rebuildSummary} when the summary is missing or
 * when a delete removes the row that set `lastActivityAt` (the next-latest
 * createdAt can sit in any month). Zero nets are dropped (readers use `?? 0`).
 */
function applySummaryDelta(groupId: string, removed: SplitExpense | null, added: SplitExpense | null): void {
  const s = readSummary(groupId);
  const lostLatest =
    !!removed && removed.createdAt === s?.lastActivityAt && (!added || added.createdAt < removed.createdAt);
  if (!s || lostLatest) {
    rebuild(groupId);
    return;
  }
  const apply = (row: SplitExpense, sign: 1 | -1) => {
    for (const [uid, c] of Object.entries(row.netByUserId)) {
      const next = (s.netByUserId[uid] ?? 0) + sign * c;
      if (next === 0) delete s.netByUserId[uid];
      else s.netByUserId[uid] = next;
    }
    if (row.kind === 'expense') s.expenseCount += sign;
    else s.paymentCount += sign;
  };
  if (removed) apply(removed, -1);
  if (added) {
    apply(added, 1);
    if (!s.lastActivityAt || added.createdAt > s.lastActivityAt) s.lastActivityAt = added.createdAt;
  }
  s.monthsWithData = readMonths(groupId);
  s.updatedAt = new Date().toISOString();
  writeSummary(groupId, s);
}

function rebuild(groupId: string): SplitGroupSummary {
  const months = readMonths(groupId);
  const net: Record<string, number> = {};
  let expenseCount = 0;
  let paymentCount = 0;
  let lastActivityAt: string | undefined;
  for (const ym of months) {
    for (const r of readMonth(groupId, ym)) {
      for (const [uid, c] of Object.entries(r.netByUserId)) net[uid] = (net[uid] ?? 0) + c;
      if (r.kind === 'expense') expenseCount += 1;
      else paymentCount += 1;
      if (!lastActivityAt || r.createdAt > lastActivityAt) lastActivityAt = r.createdAt;
    }
  }
  const summary: SplitGroupSummary = {
    groupId,
    netByUserId: net,
    expenseCount,
    paymentCount,
    lastActivityAt,
    monthsWithData: months,
    updatedAt: new Date().toISOString(),
  };
  writeSummary(groupId, summary);
  return summary;
}

/** Full recompute from all rows (cold paths: import, occurrence pruning, repair). */
export async function rebuildSummary(groupId: string): Promise<SplitGroupSummary> {
  return inTx(() => rebuild(groupId));
}
