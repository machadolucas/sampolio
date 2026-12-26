/**
 * Pure "What If?" scenario logic — applies a list of scenario modifications to
 * cloned item lists. No server dependencies, fully deterministic given its
 * inputs (the caller passes the timestamp), so it's unit-testable.
 *
 * Synthetic items created by add-income/add-expense get `scenario-` prefixed
 * ids; nothing here is ever persisted.
 */

import type { Currency, PlannedItem, RecurringItem } from '@/types';

export interface ScenarioModification {
  /** Stable across preview retries, including when a save response is lost. */
  changeId?: string;
  type: 'add-income' | 'add-expense' | 'remove-item' | 'modify-amount';
  name?: string;
  amount?: number;
  frequency?: 'monthly' | 'quarterly' | 'yearly';
  itemId?: string; // for remove/modify
  newAmount?: number; // for modify
  // One-off scenario event: an add-income/add-expense that lands ONCE in a
  // single month (a synthetic planned item) instead of a recurring item.
  isOneOff?: boolean;
  scheduledDate?: string; // YYYY-MM — the one-off month (defaults to nowIso's month)
}

export interface ScenarioChangeReview {
  accountId: string;
  currency: Currency;
  month: string;
  mod: ScenarioModification;
  target?: {
    kind: 'recurring' | 'planned';
    updatedAt: string;
    name: string;
    amount: number;
    startMonth: string;
    once: boolean;
    salaryId?: string;
  };
}

/**
 * Apply scenario modifications to (copies of) the item lists.
 *
 * - `add-income` / `add-expense`: append a synthetic monthly/quarterly/yearly
 *   recurring item starting the month of `nowIso`. When `isOneOff` is set,
 *   append a synthetic one-off PlannedItem at `scheduledDate` (or `nowIso`'s
 *   month) instead.
 * - `remove-item`: a repeating item that has started ends after the month of
 *   `nowIso`, exactly what "End …" does to the real plan; anything that hasn't
 *   happened yet is dropped.
 * - `modify-amount`: update the amount on whichever list holds the id
 *   (recurring AND planned — planned items are matched too).
 * - Unknown ids are a no-op.
 *
 * @param nowIso ISO timestamp used for the synthetic items' createdAt/updatedAt
 *   and (its `YYYY-MM` prefix) their startDate — passed in so the function
 *   stays deterministic.
 */
export function applyScenarioModifications(
  recurringItems: RecurringItem[],
  plannedItems: PlannedItem[],
  modifications: ScenarioModification[],
  accountId: string,
  nowIso: string,
  startDate = nowIso.slice(0, 7),
): { recurring: RecurringItem[]; planned: PlannedItem[] } {
  let recurring = [...recurringItems];
  let planned = [...plannedItems];

  for (const [index, mod] of modifications.entries()) {
    switch (mod.type) {
      case 'add-income':
      case 'add-expense': {
        const isIncome = mod.type === 'add-income';
        const name = mod.name || (isIncome ? 'New Income' : 'New Expense');
        if (mod.isOneOff) {
          const newPlanned: PlannedItem = {
            id: `scenario-${mod.changeId ?? index}`,
            accountId,
            type: isIncome ? 'income' : 'expense',
            kind: 'one-off',
            name,
            amount: mod.amount || 0,
            scheduledDate: mod.scheduledDate || startDate,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          planned = [...planned, newPlanned];
        } else {
          const newItem: RecurringItem = {
            id: `scenario-${mod.changeId ?? index}`,
            accountId,
            type: isIncome ? 'income' : 'expense',
            name,
            amount: mod.amount || 0,
            frequency: mod.frequency || 'monthly',
            startDate,
            isActive: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          recurring = [...recurring, newItem];
        }
        break;
      }
      case 'remove-item': {
        if (mod.itemId) {
          const endNow = <T extends { id: string; endDate?: string }>(items: T[], starts: (item: T) => string | undefined): T[] =>
            items.flatMap((item) => {
              if (item.id !== mod.itemId) return [item];
              const start = starts(item);
              if (!start || start > startDate) return [];
              return [item.endDate && item.endDate < startDate ? item : { ...item, endDate: startDate }];
            });
          recurring = endNow(recurring, (r) => r.startDate);
          planned = endNow(planned, (p) => (p.kind === 'repeating' ? p.firstOccurrence : undefined));
        }
        break;
      }
      case 'modify-amount': {
        if (mod.itemId && mod.newAmount !== undefined) {
          recurring = recurring.map(r =>
            r.id === mod.itemId ? { ...r, amount: mod.newAmount! } : r
          );
          planned = planned.map(p =>
            p.id === mod.itemId ? { ...p, amount: mod.newAmount! } : p
          );
        }
        break;
      }
    }
  }

  return { recurring, planned };
}
