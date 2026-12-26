import { createHash } from 'node:crypto';
import { computeCompactionPlan } from '@/lib/maintenance-utils';
import type { BalanceSnapshot, FinancialAccount, HistoryCompactionStats, PlannedItem } from '@/types';
import { assertSafeId } from './encryption';
import { inTx, listDocs, listRows } from './sqlite/docs';
import { balanceSnapshot, finAccount, plannedItem } from './sqlite/schema';
import { moveToTrash } from './trash';

/** Read uncached rows within the caller's transaction. No reconciliation row is a deletion candidate. */
function readPlan(userId: string) {
  const owner = { userId: assertSafeId(userId, 'userId') };
  const snapshots = listDocs<BalanceSnapshot>(balanceSnapshot, owner, 'seq');
  const accounts = new Map<string, { account: FinancialAccount; items: Map<string, PlannedItem> }>();
  for (const { doc, keys } of listRows<FinancialAccount>(finAccount, owner)) {
    if (keys.id === doc.id) accounts.set(assertSafeId(doc.id, 'accountId'), { account: doc, items: new Map() });
  }
  for (const { doc, keys } of listRows<PlannedItem>(plannedItem, owner)) {
    if (keys.id !== doc.id || keys.accountId !== doc.accountId || !doc.isRecurringOverride) continue;
    accounts.get(doc.accountId)?.items.set(doc.id, doc);
  }
  const { overrides } = computeCompactionPlan(snapshots, Array.from(accounts.values(), ({ account, items }) => ({
    account, plannedItems: Array.from(items.values()),
  })));

  // Bind the confirmation to the rows themselves, including edits that leave
  // both the number of rows and their ids unchanged. DB reads are in PK order.
  const digest = createHash('sha256').update(JSON.stringify([userId, 'expired-overrides']));
  const groups = new Map<string, HistoryCompactionStats['accounts'][number]>();
  const selections = overrides.map(({ accountId, itemId }) => {
    const { account, items } = accounts.get(accountId)!;
    const item = items.get(itemId)!;
    const month = item.scheduledDate!;
    digest.update(JSON.stringify([account.id, account.name, item]));
    const group = groups.get(accountId) ?? {
      accountId, name: account.name, count: 0, firstMonth: month, lastMonth: month,
    };
    group.count++;
    if (month < group.firstMonth) group.firstMonth = month;
    if (month > group.lastMonth) group.lastMonth = month;
    groups.set(accountId, group);
    return { table: plannedItem, where: { userId, accountId, id: assertSafeId(itemId, 'itemId') } };
  });
  const stats: HistoryCompactionStats = {
    previewId: digest.digest('hex'), overrides: selections.length, accounts: Array.from(groups.values()),
  };
  return { stats, selections };
}

export function previewExpiredOverrides(userId: string): HistoryCompactionStats {
  return inTx(() => readPlan(userId).stats);
}

/** A stale or empty preview never authorizes a different batch. */
export function removeExpiredOverrides(userId: string, previewId: string) {
  return inTx(() => {
    const { stats, selections } = readPlan(userId);
    if (!selections.length || stats.previewId !== previewId) return null;
    const undoId = moveToTrash(userId, 'Cleanup batch', selections);
    if (!undoId) throw new Error('No matching overrides');
    return { ...stats, undoId };
  });
}
