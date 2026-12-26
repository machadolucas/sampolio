/**
 * Undo storage. Deleting something moves its rows here in the same transaction;
 * Undo puts them back exactly as they were, ids included, so every link to them
 * still works. Kept for a day, inside the same encrypted database.
 *
 * Never cached. Rows of shared Split groups are not restored here: their
 * summary and membership rules live in the action (`undoDelete`).
 */

import { v4 as uuidv4 } from 'uuid';
import { getTableName } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, getRawData, inTx, insertDoc, listDocs, listRows, putDoc, type Keys } from './sqlite/docs';
import {
  budget,
  debt,
  debtExtraPayment,
  debtReferenceRate,
  finAccount,
  goal,
  investment,
  investmentContribution,
  merchantRule,
  plannedItem,
  receivable,
  receivableRepayment,
  recurringItem,
  salaryConfig,
  taxedIncome,
  trash,
  trip,
} from './sqlite/schema';
import type { Debt, DebtExtraPayment, DebtReferenceRate, MerchantRule, PlannedItem, SplitExpense } from '@/types';
import { debtPaymentMonth } from '@/lib/debt-payment-month';

export const TRASH_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Tables Undo may write to — all owned by the user whose trash it is. */
const RESTORABLE: SQLiteTable[] = [
  finAccount, recurringItem, plannedItem, salaryConfig, taxedIncome, investment, investmentContribution,
  debt, debtReferenceRate, debtExtraPayment, receivable, receivableRepayment, budget, goal, trip, merchantRule,
];
const TABLE_BY_NAME = new Map(RESTORABLE.map((t) => [getTableName(t), t]));

export interface TrashEntry {
  id: string;
  deletedAt: string;
  /** What to call it in "… is back". */
  label: string;
  rows: { table: string; keys: Keys; doc: unknown }[];
  /** Standalone payments inherit their currency and start month from the debt. */
  paymentParent?: Pick<Debt, 'currency' | 'startDate'>;
  /** Older backups can contain several rules for a single shop. */
  shopPeers?: Pick<MerchantRule, 'id' | 'merchantName' | 'category' | 'updatedAt'>[];
  /** A row of a shared Split group, restored through the group's own code. */
  splitExpense?: { groupId: string; row: SplitExpense };
}

const trashKey = (userId: string, id: string) => ({ userId: assertSafeId(userId, 'userId'), id: assertSafeId(id) });

function otherShopRules(owner: string, key: string) {
  return listDocs<MerchantRule>(merchantRule, { userId: owner })
    .filter((rule) => rule.merchantKey === key)
    .map(({ id, merchantName, category, updatedAt }) => ({ id, merchantName, category, updatedAt }));
}

function store(userId: string, entry: Omit<TrashEntry, 'id' | 'deletedAt'>): string {
  const id = uuidv4();
  putDoc(trash, trashKey(userId, id), { id, deletedAt: new Date().toISOString(), ...entry } satisfies TrashEntry);
  return id;
}

/**
 * Delete rows, keeping a copy for Undo. Each selection is one table plus the
 * keys to match (always including the owner); put the row that gives the entry
 * its name first, or pass a `label`. Returns the undo id, or null when nothing
 * matched. Call it inside `inTx` with any other change the delete makes.
 */
export function moveToTrash(
  userId: string,
  label: string | null,
  selections: { table: SQLiteTable; where: Keys }[],
  paymentParent?: TrashEntry['paymentParent'],
): string | null {
  const owner = assertSafeId(userId, 'userId');
  return inTx(() => {
    const rows: TrashEntry['rows'] = [];
    for (const { table, where } of selections) {
      const name = getTableName(table);
      if (!TABLE_BY_NAME.has(name)) throw new Error(`Rows of ${name} cannot be moved to the trash`);
      const scope = { ...where, userId: owner };
      for (const { keys, doc } of listRows(table, scope)) rows.push({ table: name, keys, doc });
      deleteRows(table, scope);
    }
    if (rows.length === 0) return null;
    const { name } = rows[0].doc as { name?: string };
    const shopPeers = rows[0].table === getTableName(merchantRule)
      ? otherShopRules(owner, (rows[0].doc as MerchantRule).merchantKey) : undefined;
    return store(owner, { label: label ?? name ?? 'Item', rows, paymentParent, shopPeers });
  });
}

/** Keep a copy of a Split row that its own code has just deleted. */
export function rememberSplitExpense(userId: string, label: string, groupId: string, row: SplitExpense): string {
  return store(assertSafeId(userId, 'userId'), { label, rows: [], splitExpense: { groupId, row } });
}

/** The user's own entry, or null when it is gone or older than a day. */
export function getTrashEntry(userId: string, id: string, now: Date = new Date()): TrashEntry | null {
  const entry = getDoc<TrashEntry>(trash, trashKey(userId, id));
  if (!entry || !(Date.parse(entry.deletedAt) + TRASH_RETENTION_MS > now.getTime())) return null;
  return entry;
}

export function discardTrashEntry(userId: string, id: string): void {
  deleteRows(trash, trashKey(userId, id));
}

function occurrenceKey(item: PlannedItem) {
  return item.isRecurringOverride && item.linkedRecurringItemId && item.scheduledDate
    ? JSON.stringify([item.linkedRecurringItemId, item.scheduledDate]) : null;
}

export class DebtRestoreConflict extends Error {}
export class ShopRuleRestoreConflict extends Error {}

function checkDebtChild(owner: string, entry: TrashEntry, table: SQLiteTable, keys: Keys, doc: unknown) {
  const debtId = assertSafeId(keys.debtId, 'debtId');
  const parent = getDoc<Debt>(debt, { userId: owner, id: debtId });
  if (!parent) throw new DebtRestoreConflict('Restore the debt first, then try again.');
  if (table === debtReferenceRate) {
    const month = (doc as DebtReferenceRate).yearMonth;
    if (listDocs<DebtReferenceRate>(debtReferenceRate, { userId: owner, debtId }).some(r => r.yearMonth === month)) {
      throw new DebtRestoreConflict('This debt already has a rate for that month. The existing rate was kept.');
    }
  } else if (entry.paymentParent) {
    const previous = entry.paymentParent;
    const month = debtPaymentMonth((doc as DebtExtraPayment).date);
    if (previous.currency !== parent.currency || (month && month >= previous.startDate && month < parent.startDate)) {
      throw new DebtRestoreConflict('The payment no longer matches the debt’s currency or start month. Check the debt before restoring it.');
    }
  }
}

/** Restore a personal batch in full. Null means unavailable, [] means a
 * conflict with a newer row. In either case leave all rows and Undo alone. */
export function restoreFromTrash(userId: string, id: string, now: Date = new Date()): string[] | null {
  const owner = assertSafeId(userId, 'userId');
  return inTx(() => {
    const entry = getTrashEntry(owner, id, now);
    if (!entry?.rows.length || entry.splitExpense) return null;
    const occurrences = new Map<string, Set<string | null>>();
    // Restoring a whole debt restores its exact history, including any
    // older duplicate rates. Standalone rows need a compatible live parent.
    const restoredDebts = new Set(entry.rows.filter(r => r.table === getTableName(debt)).map(r => r.keys.id));
    const rows = [];
    for (const { table: name, keys, doc } of entry.rows) {
      const table = TABLE_BY_NAME.get(name);
      if (!table || keys.userId !== owner) return null;
      if (table === merchantRule) {
        const peers = otherShopRules(owner, (doc as MerchantRule).merchantKey);
        if (peers.length && JSON.stringify(peers) !== JSON.stringify(entry.shopPeers)) {
          throw new ShopRuleRestoreConflict('This shop already has a rule that was added or changed. The current category was kept.');
        }
      }
      if (getRawData(table, keys) !== undefined) return [];
      if ((table === debtReferenceRate || table === debtExtraPayment) && !restoredDebts.has(keys.debtId)) {
        checkDebtChild(owner, entry, table, keys, doc);
      }
      // Re-editing a cleaned-up month creates a different id. Projection
      // uses one override per series/month, so restoring both would lose one.
      if (table === plannedItem) {
        const key = occurrenceKey(doc as PlannedItem);
        if (key) {
          const accountId = assertSafeId(keys.accountId, 'accountId');
          let existing = occurrences.get(accountId);
          if (!existing) {
            existing = new Set(listDocs<PlannedItem>(plannedItem, { userId: owner, accountId }).map(occurrenceKey));
            occurrences.set(accountId, existing);
          }
          if (existing.has(key)) return [];
        }
      }
      rows.push({ table, keys, doc });
    }
    for (const { table, keys, doc } of rows) insertDoc(table, keys, doc);
    discardTrashEntry(owner, id);
    return [...new Set(entry.rows.map(row => row.table))];
  });
}

/** Drop entries older than a day. Without a user, everyone's (maintenance). */
export function pruneTrash(now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - TRASH_RETENTION_MS).toISOString();
  return inTx(() =>
    listRows<TrashEntry>(trash).reduce(
      (removed, { keys, doc }) => (doc.deletedAt <= cutoff ? removed + deleteRows(trash, keys) : removed),
      0
    )
  );
}

export function listTrash(userId: string): TrashEntry[] {
  return listDocs<TrashEntry>(trash, { userId: assertSafeId(userId, 'userId') });
}
