'use client';

import { useId } from 'react';
import { useAppContext } from '@/components/layout/app-layout';
import { Checkbox } from '@/components/ui/checkbox';
import { Dropdown } from '@/components/ui/dropdown';
import type { OnboardingBankAccount } from '@/lib/actions/onboarding';
import { formatCurrency } from '@/lib/constants';

/** Start from what the bank already shows: the balance and the regular payments. */
export function BankStep({
  accounts,
  account,
  onSelectAccount,
  skipped,
  onToggle,
}: {
  accounts: OnboardingBankAccount[];
  account: OnboardingBankAccount;
  onSelectAccount: (linkId: string) => void;
  /** Suggestion keys the user doesn't want. */
  skipped: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  useAppContext(); // Demo mode masks amounts
  const id = useId();
  const money = (n: number) => formatCurrency(n, account.currency);
  return (
    <div className="mx-auto max-w-md space-y-5 py-2">
      <div className="text-center">
        <h3 className="text-xl font-semibold text-foreground">Here&apos;s what your bank shows</h3>
        <p className="mt-1 text-sm text-muted-foreground">Keep what is right. Everything can be changed later.</p>
      </div>
      {accounts.length > 1 && (
        <div>
          <label htmlFor={`${id}-account`} className="mb-1 block text-sm font-medium">Your main account</label>
          <Dropdown
            inputId={`${id}-account`}
            value={account.linkId}
            options={accounts.map((a) => ({ label: `${a.label} · ${a.bankName}`, value: a.linkId }))}
            onChange={(e) => { if (e.value) onSelectAccount(e.value); }}
            className="w-full"
          />
        </div>
      )}
      <div className="flex items-baseline justify-between gap-3 rounded-lg bg-muted p-3">
        <span className="min-w-0 truncate">{account.label}</span>
        <span className="shrink-0 font-semibold tabular-nums">{account.balance === null ? 'Balance on its way' : money(account.balance)}</span>
      </div>
      {account.suggestions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No regular payments found yet. Sampolio keeps looking and will suggest them on the Bank page.
        </p>
      ) : (
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Repeats every month</legend>
          <ul className="divide-y divide-border">
            {account.suggestions.map((s) => (
              <li key={s.key} className="flex items-center gap-2">
                <Checkbox inputId={`${id}-${s.key}`} checked={!skipped.has(s.key)} onChange={() => onToggle(s.key)} />
                <label htmlFor={`${id}-${s.key}`} className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-between gap-3">
                  <span className="min-w-0 truncate">{s.name}</span>
                  <span className={`shrink-0 tabular-nums ${s.type === 'income' ? 'text-green-600 dark:text-green-400' : ''}`}>
                    {s.type === 'income' ? '+' : '−'}{money(s.amount)}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
    </div>
  );
}
