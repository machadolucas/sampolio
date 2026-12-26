// Pure helpers for the Settings JSON export/import. No I/O.
import type { BalanceSnapshot, ImportCounts, ReconciliationAdjustment, ReconciliationSession } from '@/types';
import type { DataExport } from '@/lib/schemas/data-transfer.schema';

export function getFileCounts({ entities }: DataExport): ImportCounts {
  return {
    accounts: entities.accounts.length,
    accountSubItems: entities.accounts.reduce((count, account) => (
      count + account.recurringItems.length + account.plannedItems.length
        + account.salaryConfigs.length + account.taxedIncomes.length
    ), 0),
    investments: entities.investments.length,
    debts: entities.debts.length,
    receivables: entities.receivables.length,
    goals: entities.goals.length,
    budgets: entities.budgets.length,
    snapshots: entities.reconciliation.snapshots.length,
    adjustments: entities.reconciliation.adjustments.length,
    sessions: entities.reconciliation.sessions.length,
    trips: entities.trips?.length ?? null,
    merchantRules: entities.merchantRules?.length ?? null,
    preferences: entities.preferences !== null,
  };
}

type ReconciliationKeys = {
  snapshots: Pick<BalanceSnapshot, 'id' | 'entityType' | 'entityId' | 'yearMonth'>[];
  sessions: Pick<ReconciliationSession, 'id' | 'yearMonth'>[];
  adjustments: Pick<ReconciliationAdjustment, 'id' | 'snapshotId'>[];
};

interface ReconciliationConflict {
  group: keyof ReconciliationKeys;
  index: number;
  message: string;
}

/**
 * Import preserves ids (including adjustment references). Reconciliation also
 * writes by month, so two ids for one opening or session are ambiguous. Check
 * the file on its own for preview and against current rows inside a merge.
 * Historical adjustments may outlive their snapshots and share a snapshot id.
 */
export function findReconciliationConflict(
  existing: ReconciliationKeys,
  incoming: ReconciliationKeys,
): ReconciliationConflict | undefined {
  function check<T extends { id: string }>(
    group: keyof ReconciliationKeys,
    stored: T[],
    rows: T[],
    identity: (row: T) => string,
    unique: boolean,
  ): ReconciliationConflict | undefined {
    if (!rows.length) return;
    const storedKeys = new Map<string, string>();
    const owners = new Map<string, string | null>();
    for (const row of stored) {
      const key = identity(row);
      storedKeys.set(row.id, key);
      // Older imports may already have left two rows for this month.
      if (unique) owners.set(key, owners.has(key) ? null : row.id);
    }
    const seen = new Set<string>();
    for (const [index, row] of rows.entries()) {
      const key = identity(row);
      if (seen.has(row.id)) {
        return { group, index, message: 'A record ID appears twice in this section. Check the backup for duplicate rows.' };
      }
      if (storedKeys.has(row.id) && storedKeys.get(row.id) !== key) {
        return { group, index, message: 'This ID belongs to a different record here. Check the source of the backup before merging.' };
      }
      if (unique && owners.has(key) && owners.get(key) !== row.id) {
        const subject = group === 'snapshots' ? 'balance for this account or item' : 'check-in';
        return { group, index, message: `Another ${subject} has the same month. Check for duplicate records before importing.` };
      }
      seen.add(row.id);
      if (unique) owners.set(key, row.id);
    }
  }
  return check('snapshots', existing.snapshots, incoming.snapshots, s => `${s.entityType}:${s.entityId}:${s.yearMonth}`, true)
    ?? check('sessions', existing.sessions, incoming.sessions, s => s.yearMonth, true)
    ?? check('adjustments', existing.adjustments, incoming.adjustments, a => a.snapshotId, false);
}

/** Upsert `incoming` into `existing` by id: matching ids are replaced, new ids appended. */
export function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const merged = new Map<string, T>(existing.map((e) => [e.id, e]));
  for (const item of incoming) merged.set(item.id, item);
  return [...merged.values()];
}

/**
 * Bank data is never exported, so an imported item may carry a
 * `paidByCardLinkId` that doesn't exist on the target instance. Left as-is the
 * expense would vanish from projections (the card exclusion filter drops it but
 * no card bill is ever injected for the unknown link) — strip unknown refs and
 * report how many were stripped so the import summary can warn.
 */
export function stripOrphanCardLinks<T extends { paidByCardLinkId?: string }>(
  items: T[],
  validLinkIds: Set<string>
): { items: T[]; strippedCount: number } {
  let strippedCount = 0;
  const cleaned = items.map((item) => {
    if (item.paidByCardLinkId && !validLinkIds.has(item.paidByCardLinkId)) {
      strippedCount++;
      return { ...item, paidByCardLinkId: undefined };
    }
    return item;
  });
  return { items: cleaned, strippedCount };
}
