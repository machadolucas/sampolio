'use client';

import { useId, useState } from 'react';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Dropdown } from '@/components/ui/dropdown';
import { addTransactionToBudget } from '@/lib/actions/budgets';
import type { BankPageBudget } from '@/lib/actions/bank-page';
import { txDisplayDate } from '@/lib/bank-utils';
import { guessItemCategory } from '@/lib/category-utils';
import { BUDGET_CATEGORIES, formatCurrency, formatDate } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import type { BankTransaction } from '@/types';

/** Budgets have their own short category list. */
const BUDGET_CATEGORY: Record<string, string> = {
  'Food & Groceries': 'Food', Travel: 'Travel', Transportation: 'Local transport', Insurance: 'Insurance', Housing: 'Accommodation',
};

/** Log a bank payment as spent in one of the user's budgets. */
export function AddToBudgetDialog({
  transaction,
  budgets,
  onHide,
}: {
  transaction: BankTransaction | null;
  /** Budgets in the payment's currency. */
  budgets: BankPageBudget[];
  onHide: () => void;
}) {
  const id = useId();
  const toast = useToast();
  useAppContext(); // Demo mode masks amounts
  const [budgetId, setBudgetId] = useState<string | null>(null);
  const [category, setCategory] = useState('Other');
  const [saving, setSaving] = useState(false);

  useOnOpen(transaction !== null, () => {
    if (!transaction) return;
    const month = txDisplayDate(transaction).slice(0, 7);
    setBudgetId((budgets.find((b) => b.startMonth <= month && month <= b.endMonth) ?? budgets[0])?.id ?? null);
    setCategory(BUDGET_CATEGORY[guessItemCategory(transaction.counterpartyName ?? '', 'expense') ?? ''] ?? 'Other');
  }, transaction?.id);

  const save = async () => {
    if (!transaction || !budgetId || saving) return;
    setSaving(true);
    const res = await addTransactionToBudget({
      budgetId, category, linkedAccountId: transaction.linkedAccountId, txId: transaction.id,
    }).catch(() => null);
    setSaving(false);
    if (!res?.success) {
      toast.error("Couldn't add it", res?.error ?? 'Check your connection and try again.');
      return;
    }
    notifyDataChanged();
    toast.success(`Added to ${budgets.find((b) => b.id === budgetId)?.name ?? 'the budget'}`);
    onHide();
  };

  return (
    <Dialog
      header="Add to a budget"
      visible={transaction !== null}
      onHide={onHide}
      style={{ width: '26rem' }}
      footer={
        <div className="flex justify-end gap-2">
          <Button label="Cancel" text onClick={onHide} disabled={saving} />
          <Button label="Add" loading={saving} disabled={!budgetId} onClick={() => void save()} />
        </div>
      }
    >
      {transaction && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {transaction.counterpartyName ?? 'Payment'}, {formatDate(txDisplayDate(transaction))}, {formatCurrency(-transaction.amount, transaction.currency)}
          </p>
          <div>
            <label htmlFor={`${id}-budget`} className="mb-1 block text-sm font-medium">Budget</label>
            <Dropdown
              inputId={`${id}-budget`}
              className="w-full"
              value={budgetId}
              options={budgets.map((b) => ({ label: b.name, value: b.id }))}
              onChange={(e) => setBudgetId(e.value)}
            />
          </div>
          <div>
            <label htmlFor={`${id}-category`} className="mb-1 block text-sm font-medium">Category</label>
            <Dropdown
              inputId={`${id}-category`}
              className="w-full"
              value={category}
              options={BUDGET_CATEGORIES}
              onChange={(e) => { if (e.value) setCategory(e.value); }}
            />
          </div>
        </div>
      )}
    </Dialog>
  );
}
