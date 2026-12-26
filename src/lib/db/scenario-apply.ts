import { isDeepStrictEqual } from 'node:util';
import { getCurrentYearMonth } from '@/lib/projection';
import type { ScenarioChangeReview } from '@/lib/scenario-utils';
import type { FinancialAccount, PlannedItem, RecurringItem } from '@/types';
import { assertSafeId } from './encryption';
import { insertPlannedItem, patchPlannedItem } from './planned-items';
import { insertRecurringItem, patchRecurringItem } from './recurring-items';
import { readSalaryConfigs } from './salary-configs';
import { getDoc, inTx } from './sqlite/docs';
import { finAccount, plannedItem, recurringItem } from './sqlite/schema';
import { moveToTrash } from './trash';

export class ScenarioChangeError extends Error {}

type ChangeResult = { kind: 'recurring' | 'planned'; undoId: string | null };

function itemChanged(): never {
  throw new ScenarioChangeError('This item has changed or is no longer available. Run What If again to review it.');
}

function matchesAddition(item: RecurringItem | PlannedItem | null, expected: object): boolean {
  return !!item && isDeepStrictEqual(item, { ...expected, createdAt: item.createdAt, updatedAt: item.updatedAt });
}

/** Review the live account and item and apply one change in the same transaction. */
export function commitScenarioChange(userId: string, review: ScenarioChangeReview): ChangeResult {
  const { accountId, currency, month, mod, target } = review;
  const owner = assertSafeId(userId, 'userId');
  const accountKey = { userId: owner, id: assertSafeId(accountId, 'accountId') };
  const itemKey = (id: string) => ({ userId: owner, accountId, id: assertSafeId(id) });

  return inTx(() => {
    const account = getDoc<FinancialAccount>(finAccount, accountKey);
    if (!account || account.isArchived) {
      throw new ScenarioChangeError('This account is no longer active. Choose an active account and run What If again.');
    }
    if (account.currency !== currency) {
      throw new ScenarioChangeError('The account currency has changed. Run What If again to review the amounts.');
    }
    if (month !== getCurrentYearMonth()) {
      throw new ScenarioChangeError('The month has changed. Run What If again to review the dates.');
    }

    if (mod.type === 'add-income' || mod.type === 'add-expense') {
      if (!mod.changeId || !mod.amount) throw new ScenarioChangeError('Run What If again before adding this item.');
      const key = itemKey(mod.changeId);
      const type = mod.type === 'add-income' ? 'income' as const : 'expense' as const;
      const shared = {
        accountId,
        name: mod.name || (type === 'income' ? 'New Income' : 'New Expense'),
        type,
        amount: mod.amount,
      };
      const recurring = getDoc<RecurringItem>(recurringItem, key);
      const planned = getDoc<PlannedItem>(plannedItem, key);
      if (mod.isOneOff) {
        const scheduledDate = mod.scheduledDate ?? month;
        if (scheduledDate < month) {
          throw new ScenarioChangeError('That month has passed. Choose a new month and run What If again.');
        }
        const data = { ...shared, kind: 'one-off' as const, scheduledDate };
        if (!recurring && !planned) insertPlannedItem(owner, data, key.id);
        else if (recurring || !matchesAddition(planned, { ...data, id: key.id })) itemChanged();
        return { kind: 'planned', undoId: null };
      }

      const data = { ...shared, frequency: mod.frequency ?? 'monthly', startDate: month, isActive: true };
      if (!recurring && !planned) insertRecurringItem(owner, data, key.id);
      else if (planned || !matchesAddition(recurring, { ...data, id: key.id })) itemChanged();
      return { kind: 'recurring', undoId: null };
    }

    if (!mod.itemId || !target) itemChanged();
    const key = itemKey(mod.itemId);
    const recurring = target.kind === 'recurring' ? getDoc<RecurringItem>(recurringItem, key) : null;
    const planned = target.kind === 'planned' ? getDoc<PlannedItem>(plannedItem, key) : null;
    const item = recurring ?? planned;
    if (!item || (recurring && !recurring.isActive) || planned?.isRecurringOverride) itemChanged();
    if (target.salaryId || (recurring && readSalaryConfigs(owner, accountId).some(
      (config) => config.isLinkedToRecurring && config.linkedRecurringItemId === key.id
    ))) {
      throw new ScenarioChangeError('Change this linked income in the salary form.');
    }

    const once = planned?.kind === 'one-off';
    const startMonth = recurring?.startDate ?? (once ? planned?.scheduledDate : planned?.firstOccurrence);
    if (!startMonth || startMonth !== target.startMonth || once !== target.once ||
        item.name !== target.name || item.amount !== target.amount || item.updatedAt !== target.updatedAt ||
        (once ? startMonth < month : item.endDate && item.endDate < month)) {
      itemChanged();
    }

    if (mod.type === 'modify-amount') {
      if (!mod.newAmount) itemChanged();
      const patch = { amount: mod.newAmount };
      if (recurring) patchRecurringItem(owner, accountId, key.id, patch);
      else patchPlannedItem(owner, accountId, key.id, patch);
    } else if (recurring) {
      patchRecurringItem(owner, accountId, key.id, startMonth > month ? { isActive: false } : { endDate: month });
    } else if (once || startMonth > month) {
      const undoId = moveToTrash(owner, null, [{ table: plannedItem, where: key }]);
      return { kind: 'planned', undoId };
    } else {
      patchPlannedItem(owner, accountId, key.id, { endDate: month });
    }
    return { kind: target.kind, undoId: null };
  });
}
