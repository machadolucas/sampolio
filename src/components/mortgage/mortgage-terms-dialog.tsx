'use client';

import { useId, useState } from 'react';
import { ControlGroup } from '@/components/ui/page-header';
import { Dialog } from '@/components/ui/dialog';
import { InputNumber } from '@/components/ui/input-number';
import { Dropdown } from '@/components/ui/dropdown';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { MonthPicker, HelpTip } from '@/components/ui/form-primitives';
import { MONTHS } from '@/lib/constants';
import { addMonths, getMonthsBetween } from '@/lib/projection';
import { updateMortgage, updateMortgageLoan } from '@/lib/actions/shared-mortgages';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { MortgageLoan, SharedMortgage } from '@/types';

interface LoanTermsDraft {
  loanId: string;
  paymentDay: number | null;
  lastPayment: string; // YYYY-MM
}

const toDraft = (loan: MortgageLoan): LoanTermsDraft => ({
  loanId: loan.id,
  paymentDay: loan.paymentDayOfMonth ?? null,
  lastPayment: addMonths(loan.startDate, loan.originalTermMonths - 1),
});

const isDay = (value: number | null): value is number =>
  value !== null && Number.isInteger(value) && value >= 1 && value <= 31;

/**
 * The terms the bank's calculation depends on: payment day, last payment month
 * and the yearly rate-reset date. With these set the schedule matches the bank's
 * to the cent (docs/mortgage.md §2).
 */
export function LoanTermsDialog({
  visible,
  mortgage,
  onClose,
  onSaved,
}: {
  visible: boolean;
  mortgage: SharedMortgage;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const uid = useId();
  const [drafts, setDrafts] = useState<LoanTermsDraft[]>(() => mortgage.loans.map(toDraft));
  const [resetMonth, setResetMonth] = useState(mortgage.rateResetMonth);
  const [resetDay, setResetDay] = useState<number | null>(mortgage.rateResetDay);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // The dialog stays mounted between openings: start each one from stored values.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setDrafts(mortgage.loans.map(toDraft));
      setResetMonth(mortgage.rateResetMonth);
      setResetDay(mortgage.rateResetDay);
      setError('');
    }
  }

  const update = (loanId: string, patch: Partial<LoanTermsDraft>) =>
    setDrafts((all) => all.map((d) => (d.loanId === loanId ? { ...d, ...patch } : d)));

  const save = async () => {
    for (const draft of drafts) {
      const loan = mortgage.loans.find((l) => l.id === draft.loanId)!;
      // A loan that never had a payment day may stay without one.
      if (!isDay(draft.paymentDay) && (draft.paymentDay !== null || loan.paymentDayOfMonth !== undefined)) {
        setError(`Enter a payment day from 1 to 31 for ${loan.label}`);
        return;
      }
      if (!draft.lastPayment || getMonthsBetween(loan.startDate, draft.lastPayment) < 0) {
        setError(`The last payment for ${loan.label} can't be before its first`);
        return;
      }
    }
    if (!isDay(resetDay)) {
      setError('Enter a rate reset day from 1 to 31');
      return;
    }

    setSaving(true);
    setError('');
    const changes: (() => Promise<{ success: boolean; error?: string }>)[] = [];
    if (resetMonth !== mortgage.rateResetMonth || resetDay !== mortgage.rateResetDay) {
      changes.push(() => updateMortgage(mortgage.id, { rateResetMonth: resetMonth, rateResetDay: resetDay }));
    }
    for (const draft of drafts) {
      const loan = mortgage.loans.find((l) => l.id === draft.loanId)!;
      const originalTermMonths = getMonthsBetween(loan.startDate, draft.lastPayment) + 1;
      const paymentDayOfMonth = draft.paymentDay ?? undefined;
      if (originalTermMonths !== loan.originalTermMonths || paymentDayOfMonth !== loan.paymentDayOfMonth) {
        changes.push(() => updateMortgageLoan(mortgage.id, loan.id, { originalTermMonths, paymentDayOfMonth }));
      }
    }
    let failure: string | null = null;
    let saved = 0;
    for (const change of changes) {
      const res = await change();
      if (!res.success) {
        failure = res.error ?? 'Failed to save';
        break;
      }
      saved += 1;
    }
    setSaving(false);
    if (saved > 0) notifyDataChanged();
    if (failure) setError(saved > 0 ? `Only some of the terms were saved. ${failure}` : failure);
    else onSaved('Loan terms saved. The schedule is recalculated.');
  };

  const onFormSubmit = useFormSubmit(save, { disabled: saving });

  return (
    <Dialog header="Loan terms" draft={{ drafts, resetMonth, resetDay }} visible={visible} onHide={onClose} style={{ width: '34rem' }}>
      <form onSubmit={onFormSubmit} noValidate>
        <p className="text-sm text-muted-foreground mb-3">
          Copy these from your loan papers or the bank&apos;s payment plan. With them, Sampolio counts interest the same
          way your bank does.
        </p>
        <div className="space-y-4">
          {drafts.map((draft) => {
            const loan = mortgage.loans.find((l) => l.id === draft.loanId);
            if (!loan) return null;
            return (
              <fieldset key={loan.id} className="p-3 rounded-lg surface-ground">
                <legend className="sr-only">{loan.label}</legend>
                <div className="font-medium mb-2" aria-hidden="true">{loan.label}</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor={`${uid}-payment-day-${loan.id}`} className="text-sm font-medium">Payment day</label>
                    <InputNumber
                      inputId={`${uid}-payment-day-${loan.id}`}
                      value={draft.paymentDay}
                      onValueChange={(e) => update(loan.id, { paymentDay: e.value })}
                      min={1}
                      max={31}
                      maxFractionDigits={0}
                      placeholder="Not set"
                      className="w-full"
                    />
                    <HelpTip text="Day of the month. Weekends and bank holidays move it to the next banking day by themselves." />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-last-payment-${loan.id}`} className="text-sm font-medium">Last payment</label>
                    <MonthPicker
                      inputId={`${uid}-last-payment-${loan.id}`}
                      value={draft.lastPayment}
                      onChange={(lastPayment) => update(loan.id, { lastPayment })}
                    />
                    <HelpTip text="The final month in the bank's payment plan. No need to change it after an extra payment." />
                  </div>
                </div>
              </fieldset>
            );
          })}

          <div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor={`${uid}-reset-day`} className="text-sm font-medium">Rate reset day</label>
                <InputNumber
                  inputId={`${uid}-reset-day`}
                  value={resetDay}
                  onValueChange={(e) => setResetDay(e.value)}
                  min={1}
                  max={31}
                  maxFractionDigits={0}
                  className="w-full"
                />
              </div>
              <div>
                <label htmlFor={`${uid}-reset-month`} className="text-sm font-medium">Rate reset month</label>
                <Dropdown
                  inputId={`${uid}-reset-month`}
                  value={resetMonth}
                  options={MONTHS.map((label, i) => ({ label, value: i + 1 }))}
                  onChange={(e) => { if (e.value !== null) setResetMonth(e.value); }}
                  className="w-full"
                />
              </div>
            </div>
            <HelpTip text="The first day the new yearly rate counts. It is usually the date the loan was taken out." />
          </div>

          {error && <Message severity="error" text={error} />}
        </div>
        <ControlGroup className="justify-end mt-4">
          <Button type="button" label="Cancel" text onClick={onClose} />
          <Button label="Save terms" loading={saving} type="submit" />
        </ControlGroup>
      </form>
    </Dialog>
  );
}
