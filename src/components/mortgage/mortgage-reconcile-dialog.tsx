'use client';

import { Check } from 'lucide-react';

import { useState, useId } from 'react';
import { Dialog } from '@/components/ui/dialog';
import { InputNumber } from '@/components/ui/input-number';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { Tag } from '@/components/ui/tag';
import { HelpTip } from '@/components/ui/form-primitives';
import { formatCurrency, formatDate, formatYearMonthShort } from '@/lib/constants';
import { reconcileMortgageMonth } from '@/lib/actions/shared-mortgages';
import type { SharedMortgage, MortgageProjectionMonth, Currency } from '@/types';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';

const round2 = (n: number) => Math.round(n * 100) / 100;

interface LoanDraft {
  loanId: string;
  label: string;
  showSubsidy: boolean;
  remaining: number;
  repayment: number; // full bank charge (P+I + insurance + invoicing share)
  /** The part of an estimated `repayment` that is an extra payment; not known for a recorded month. */
  extraPayment: number;
  interest: number;
  insurance: number;
  subsidy: number;
  /** When the bank charges it and how many days of interest it covers. */
  charged: string | null;
}

/**
 * Reconcile a single month: confirm (and optionally adjust) the per-loan figures
 * so the month flips from forecast → actual. Prefilled with Sampolio's projection
 * so a typical "nothing drifted" month is a one-click confirm.
 */
export function MortgageReconcileDialog({
  visible,
  month,
  mortgage,
  currency,
  onClose,
  onSaved,
}: {
  visible: boolean;
  month: MortgageProjectionMonth | null;
  mortgage: SharedMortgage;
  currency: Currency;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const uid = useId();
  const [drafts, setDrafts] = useState<LoanDraft[]>([]);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Re-seed the editable rows from the projection whenever a new target month is
  // selected. Derive-during-render (not an effect) so there's no cascading render.
  if (month && month.yearMonth !== seededFor) {
    setSeededFor(month.yearMonth);
    setError('');
    setDrafts(
      mortgage.loans.map((loan) => {
        const lr = month.loans.find((l) => l.loanId === loan.id);
        return {
          loanId: loan.id,
          label: loan.label,
          showSubsidy: loan.kind === 'asp' && !!loan.aspSubsidy?.enabled,
          remaining: round2(lr?.endingPrincipal ?? 0),
          repayment: round2(lr?.monthlyCharge ?? 0),
          extraPayment: lr && !lr.isActual ? round2(lr.monthlyCharge - lr.scheduledPayment - lr.insurance - lr.invoicingFeeShare) : 0,
          interest: round2(lr?.interestPaid ?? 0),
          insurance: round2(lr?.insurance ?? 0),
          subsidy: round2(lr?.subsidy ?? 0),
          charged: lr?.calc?.usesDebitDates
            ? `Charged ${formatDate(lr.calc.debit)} · ${lr.periodDays} days of interest`
            : null,
        };
      })
    );
  }

  const update = (loanId: string, field: keyof LoanDraft, value: number) =>
    setDrafts((d) => d.map((x) => (x.loanId === loanId ? { ...x, [field]: value } : x)));

  const totalCharge = drafts.reduce((s, d) => s + d.repayment, 0);
  const totalRemaining = drafts.reduce((s, d) => s + d.remaining, 0);

  const save = async () => {
    if (!month) return;
    setSaving(true);
    setError('');
    const entries = drafts.map((d) => ({
      loanId: d.loanId,
      yearMonth: month.yearMonth,
      remaining: d.remaining,
      repayment: d.repayment,
      interest: d.interest,
      insurance: d.insurance,
      subsidy: d.subsidy,
    }));
    const res = await reconcileMortgageMonth(mortgage.id, entries);
    setSaving(false);
    if (res.success) {
      notifyDataChanged();
      onSaved(`${formatYearMonthShort(month.yearMonth)} marked as actual.`);
    } else setError(res.error ?? 'Failed to reconcile');
  };

  const label = month ? formatYearMonthShort(month.yearMonth) : '';

  return (
    <Dialog
      draft={drafts}
      header={`Reconcile ${label}`}
      visible={visible}
      onHide={onClose}
      style={{ width: '40rem' }}
    >
      <p className="text-sm text-muted-foreground mb-3">
        {month?.isAllActual ? (
          <>These are the figures recorded for <b>{label}</b>. Correct anything that differs from your bank statement.</>
        ) : (
          <>
            Open your bank statement for <b>{label}</b> and compare. These figures are Sampolio&apos;s estimate, so change
            any that differ, even by a cent. The month then becomes an <b className="text-green-600">actual</b> and future
            forecasts continue from it.
          </>
        )}
      </p>

      <div className="space-y-4">
        {drafts.map((d) => (
          <div key={d.loanId} className="p-3 rounded-lg surface-ground">
            <div className="mb-2">
              <div className="font-medium">{d.label}</div>
              {d.charged && <div className="text-xs text-muted-foreground">{d.charged}</div>}
            </div>
            <div className={`grid gap-3 ${d.showSubsidy ? 'grid-cols-2 md:grid-cols-3' : 'grid-cols-2'}`}>
              <div>
                <label htmlFor={`${uid}-remaining-balance-${d.loanId}`} className="text-xs text-muted-foreground">Remaining balance</label>
                <InputNumber inputId={`${uid}-remaining-balance-${d.loanId}`} value={d.remaining} onValueChange={(e) => update(d.loanId, 'remaining', e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
                <HelpTip text="What's still owed on this loan after this month's payment." />
              </div>
              <div>
                <label htmlFor={`${uid}-repayment-total-charge-${d.loanId}`} className="text-xs text-muted-foreground">Repayment (total charge)</label>
                <InputNumber inputId={`${uid}-repayment-total-charge-${d.loanId}`} value={d.repayment} onValueChange={(e) => update(d.loanId, 'repayment', e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
                <HelpTip
                  text={
                    d.extraPayment > 0
                      ? `The bank's full charge this month, including your extra payment of ${formatCurrency(d.extraPayment, currency)}.`
                      : "The bank's full charge this month: principal + interest + insurance + invoicing share."
                  }
                />
              </div>
              <div>
                <label htmlFor={`${uid}-interest-paid-${d.loanId}`} className="text-xs text-muted-foreground">Interest paid</label>
                <InputNumber inputId={`${uid}-interest-paid-${d.loanId}`} value={d.interest} onValueChange={(e) => update(d.loanId, 'interest', e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
                <HelpTip text="The interest part of this month's charge, after any subsidy." />
              </div>
              <div>
                <label htmlFor={`${uid}-insurance-${d.loanId}`} className="text-xs text-muted-foreground">Insurance</label>
                <InputNumber inputId={`${uid}-insurance-${d.loanId}`} value={d.insurance} onValueChange={(e) => update(d.loanId, 'insurance', e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
                <HelpTip text="Loan-protection insurance charged this month (0 if none)." />
              </div>
              {d.showSubsidy && (
                <div>
                  <label htmlFor={`${uid}-asp-subsidy-${d.loanId}`} className="text-xs text-muted-foreground">ASP subsidy</label>
                  <InputNumber inputId={`${uid}-asp-subsidy-${d.loanId}`} value={d.subsidy} onValueChange={(e) => update(d.loanId, 'subsidy', e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
                  <HelpTip text="Government interest subsidy this month (only when the rate is above the ASP threshold). Negative when the bank takes some back." />
                </div>
              )}
            </div>
          </div>
        ))}

        <div className="flex items-center gap-2 text-sm">
          <Tag value={`Total charge ${formatCurrency(totalCharge, currency)}`} severity="info" />
          <Tag value={`Remaining ${formatCurrency(totalRemaining, currency)}`} />
        </div>

        {error && <Message severity="error" text={error} />}
      </div>

      <div className="flex justify-end gap-2 mt-4">
        <Button label="Cancel" text onClick={onClose} disabled={saving} />
        <Button label={`Confirm ${label} as actual`} icon={<Check size={16} />} loading={saving} onClick={save} disabled={!month || drafts.length === 0} />
      </div>
    </Dialog>
  );
}
