/** Which cached reads change when the rows of an undo entry go or come back. */

import type { TrashEntry } from '@/lib/db/trash';

function tagsFor(table: string, keys: Record<string, unknown>): string[] {
  const user = `user:${keys.userId}`;
  const account = `${user}:account:${keys.accountId}`;
  switch (table) {
    case 'fin_account': return [`${user}:accounts`];
    case 'recurring_item': return [`${account}:recurring`];
    case 'planned_item': return [`${account}:planned`];
    case 'salary_config': return [`${account}:salary`, `${account}:taxed-income`];
    case 'taxed_income': return [`${account}:taxed-income`];
    case 'investment': return [`${user}:investments`];
    case 'investment_contribution': return [`${user}:investments`, `${user}:investment:${keys.investmentId}:contributions`];
    case 'debt': return [`${user}:debts`];
    case 'debt_reference_rate': return [`${user}:debts`, `${user}:debt:${keys.debtId}:rates`];
    case 'debt_extra_payment': return [`${user}:debts`, `${user}:debt:${keys.debtId}:payments`];
    case 'receivable': return [`${user}:receivables`];
    case 'receivable_repayment': return [`${user}:receivables`, `${user}:receivable:${keys.receivableId}:repayments`];
    case 'budget': return [`${user}:budgets`];
    case 'goal': return [`${user}:goals`];
    case 'trip': return [`${user}:trips`];
    case 'merchant_rule': return [`${user}:spending`];
    default: throw new Error(`No cache tags for ${table}`);
  }
}

export function trashEntryTags(entry: Pick<TrashEntry, 'rows'>): Set<string> {
  return new Set(entry.rows.flatMap(({ table, keys }) => tagsFor(table, keys)));
}
