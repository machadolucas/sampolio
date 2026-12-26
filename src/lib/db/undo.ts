import { inTx } from './sqlite/docs';
import { getTrashEntry, restoreFromTrash } from './trash';
import { recomputeSalaryLinkedTaxedIncomes } from './taxed-income';

/** Split is only identified here. Its own action checks membership and
 * consumes the entry with the write while holding the group lock. */
export function undoPersonalDelete(userId: string, id: string) {
  return inTx(() => {
    const now = new Date();
    const entry = getTrashEntry(userId, id, now);
    if (!entry || entry.splitExpense) return entry;
    const restored = restoreFromTrash(userId, id, now);
    if (!restored) return null;
    if (!restored.length) return 'conflict' as const;
    for (const { table, keys } of entry.rows) {
      if (table === 'salary_config') recomputeSalaryLinkedTaxedIncomes(userId, String(keys.accountId));
    }
    return entry;
  });
}
