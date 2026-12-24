'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { Trash2, TriangleAlert } from 'lucide-react';

import { useState, useEffect, useMemo, useRef, useId } from 'react';
import { Dialog } from '@/components/ui/dialog';
import { InputNumber } from '@/components/ui/input-number';
import { InputText } from '@/components/ui/input-text';
import { Dropdown } from '@/components/ui/dropdown';
import { SelectButton } from '@/components/ui/select-button';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { Tag } from '@/components/ui/tag';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { MonthPicker, HelpTip } from '@/components/ui/form-primitives';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useUserProfiles } from '@/lib/hooks/use-user-profiles';
import { formatCurrency, formatDayMonth, formatRate, formatYearMonth } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { calculateMortgageProjection } from '@/lib/mortgage-projection';
import type { MortgageProjectionInputsResult } from '@/lib/actions/shared-mortgages';
import {
  setMortgageRate,
  recordMortgageBalanceSnapshot,
  addMortgageExtraPayment,
  addMortgageMemberByEmail,
  removeMortgageMember,
  updateMortgageMember,
  setMyMortgageLinkedAccount,
} from '@/lib/actions/shared-mortgages';
import { fetchCurrentEuribor12m } from '@/lib/actions/euribor';
import { getAccounts } from '@/lib/actions/accounts';
import type { SharedMortgage, Currency, FinancialAccount, MortgageActualEntry } from '@/types';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';

interface RatePreview {
  before: number;
  after: number;
  /** One-time correction in the first payment for days since the reset date. */
  catchUp: number;
  resetDate: string | null;
}

/** The installments the schedule itself would give for `effectiveDate`, with and without the new rate. */
function previewRate(
  inputs: MortgageProjectionInputsResult,
  effectiveDate: string,
  euriborRate: number
): RatePreview | null {
  if (!/^\d{4}-\d{2}$/.test(effectiveDate)) return null;
  const otherRates = inputs.rates.filter((r) => r.effectiveDate !== effectiveDate);
  // Recorded months from then on would hide the change: look at the rule instead.
  const actuals = inputs.actuals.filter((a) => a.yearMonth < effectiveDate);
  const rowsWith = (rates: MortgageProjectionInputsResult['rates']) =>
    calculateMortgageProjection({ ...inputs, rates, actuals }, effectiveDate).at(-1)?.loans ?? [];
  const before = rowsWith(otherRates);
  const after = rowsWith([
    ...otherRates,
    { id: 'preview', mortgageId: inputs.mortgage.id, effectiveDate, euriborRate, createdAt: '' },
  ]);
  if (!after.some((l) => l.calc)) return null;
  const installments = (rows: typeof after) => rows.reduce((sum, l) => sum + (l.calc?.installment ?? 0), 0);
  const catchUps = after.flatMap((l) => l.calc?.segments.filter((s) => s.kind === 'catch-up') ?? []);
  return {
    before: installments(before),
    after: installments(after),
    catchUp: catchUps.reduce((sum, s) => sum + s.amount, 0),
    resetDate: after.find((l) => l.calc?.resetDate)?.calc?.resetDate ?? null,
  };
}

// ── Euribor update (the key yearly action) ──────────────────────────────────
export function EuriborUpdateDialog({
  visible,
  inputs,
  defaultEffectiveMonth,
  lastEuribor,
  currency,
  onClose,
  onSaved,
}: {
  visible: boolean;
  inputs: MortgageProjectionInputsResult;
  defaultEffectiveMonth: string;
  lastEuribor: number;
  currency: Currency;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const uid = useId();
  const [euribor, setEuribor] = useState<number>(lastEuribor);
  const [effectiveDate, setEffectiveDate] = useState(defaultEffectiveMonth);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // Convenience prefill from a public source. Never auto-saves; manual entry
  // is always the fallback (a failed/slow fetch leaves the dialog untouched).
  const [prefill, setPrefill] = useState<{ rate: number; date: string; source: string } | null>(null);
  // Mirror of `euribor` — lets the async prefill see the CURRENT value.
  // Compare the current value with its opening default before applying a
  // delayed public-source prefill, so typed values always win.
  const euriborRef = useRef(euribor);
  const [prefillApplied, setPrefillApplied] = useState(false);

  useEffect(() => {
    if (!visible) return;
    // Only prefill while the field still holds its opening default — any user
    // edit changes the value away from it and the prefill backs off.
    const initialRate = euriborRef.current;
    let cancelled = false;
    fetchCurrentEuribor12m().then((res) => {
      if (cancelled) return;
      if (!res.success || !res.data) {
        setPrefill(null);
        setPrefillApplied(false);
        return;
      }
      setPrefill(res.data);
      if (euriborRef.current === initialRate) {
        euriborRef.current = res.data.rate;
        setEuribor(res.data.rate);
        setPrefillApplied(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  const handleHide = () => {
    // Clear the prefill note so a reopen starts clean (a failed refetch then
    // can't leave a stale "prefilled" claim behind).
    setPrefill(null);
    setPrefillApplied(false);
    onClose();
  };

  const preview = useMemo(
    () => (visible ? previewRate(inputs, effectiveDate, euribor) : null),
    [visible, inputs, effectiveDate, euribor]
  );
  const delta = preview ? Math.round((preview.after - preview.before) * 100) / 100 : 0;
  const margin = inputs.mortgage.loans[0]?.margin ?? 0;

  const save = async () => {
    setSaving(true);
    setError('');
    const res = await setMortgageRate(inputs.mortgage.id, { effectiveDate, euriborRate: euribor });
    setSaving(false);
    if (res.success) {
      notifyDataChanged();
      onSaved('Euribor updated — your payments are recalculated.');
    } else setError(res.error ?? 'Failed to save');
  };

  const onFormSubmit = useFormSubmit(save, { disabled: saving });

  return (
    <Dialog header="Update your Euribor rate" draft={{ euribor, effectiveDate }} visible={visible} onHide={handleHide} style={{ width: '32rem' }}>
      <form onSubmit={onFormSubmit} noValidate>
      <p className="text-sm text-muted-foreground mb-3">
        Banks reset the 12-month Euribor once a year. Enter the new rate and your payments update automatically.
      </p>
      <div className="space-y-3">
        <div>
          <label htmlFor={`${uid}-new-12-month`} className="text-sm font-medium">New 12-month Euribor rate</label>
          <InputNumber inputId={`${uid}-new-12-month`} locale="fi-FI"
            value={euribor}
            onValueChange={(e) => {
              const next = e.value ?? 0;
              // A real edit moves the value away from what we hold — drop the
              // "prefilled" note then; formatting echoes (same value) don't.
              if (next !== euriborRef.current) setPrefillApplied(false);
              euriborRef.current = next;
              setEuribor(next);
            }}
            suffix=" %"
            minFractionDigits={2}
            maxFractionDigits={3}
            className="w-full"
          />
          {prefillApplied && prefill && (
            <p className="text-xs text-muted-foreground mt-1">
              Prefilled from {prefill.source} ({prefill.date}) — confirm before saving.
            </p>
          )}
          <HelpTip text="Euribor is the rate European banks charge each other. Your loan rate = Euribor + the bank's fixed margin." />
        </div>
        <div>
          <label htmlFor={`${uid}-effective-from`} className="text-sm font-medium">Effective from</label>
          <MonthPicker inputId={`${uid}-effective-from`} value={effectiveDate} onChange={setEffectiveDate} />
          <HelpTip text="The first payment with the new amount. Banks usually send notice first, so it can be a month or two after the reset date." />
        </div>

        {preview && <div className="p-3 rounded-lg surface-ground text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Loan payment (principal + interest)</span>
            <span>
              {formatCurrency(preview.before, currency)} → <span className="font-semibold">{formatCurrency(preview.after, currency)}</span>
            </span>
          </div>
          <div className="mt-2">
            <Tag
              value={`${delta >= 0 ? '+' : ''}${formatCurrency(delta, currency)} / month`}
              severity={delta > 0 ? 'danger' : delta < 0 ? 'success' : 'info'}
            />
            <span className="ml-2 text-muted-foreground">
              {delta > 0 ? 'goes up' : delta < 0 ? 'goes down' : 'no change'} at the new rate ({formatRate(euribor + margin, 3)})
            </span>
          </div>
          {preview.resetDate && preview.catchUp !== 0 && (
            <p className="mt-2 text-muted-foreground">
              In {formatYearMonth(effectiveDate)} the bank also {preview.catchUp > 0 ? 'adds' : 'gives back'}{' '}
              {formatCurrency(Math.abs(preview.catchUp), currency)} of interest for the days since{' '}
              {formatDayMonth(preview.resetDate)}, when the new rate started. The payment stays the same;{' '}
              {preview.catchUp > 0 ? 'less' : 'more'} of it pays off the loan that month.
            </p>
          )}
        </div>}

        {error && <Message severity="error" text={error} />}
      </div>
      <ControlGroup className="justify-end mt-4">
        <Button type="button" label="Cancel" text onClick={handleHide} />
        <Button label="Update rate" loading={saving} type="submit" />
      </ControlGroup>
      </form>
    </Dialog>
  );
}

// ── Drift adjustment ────────────────────────────────────────────────────────
export function DriftAdjustmentDialog({
  visible,
  mortgageId,
  loans,
  expectedByLoan,
  currency,
  onClose,
  onSaved,
}: {
  visible: boolean;
  mortgageId: string;
  loans: { id: string; label: string }[];
  expectedByLoan: Record<string, number>;
  currency: Currency;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const uid = useId();
  const [loanId, setLoanId] = useState(loans[0]?.id ?? '');
  const [yearMonth, setYearMonth] = useState(getCurrentYearMonth());
  // Starts empty: Save stays disabled until the user types the statement's
  // balance, so a habitual tap can never record a €0 snapshot.
  const [actualBalance, setActualBalance] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // The dialog stays mounted between openings — start every opening fresh
  // (reset during render on the closed→open transition, no effect needed).
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setLoanId(loans[0]?.id ?? '');
      setYearMonth(getCurrentYearMonth());
      setActualBalance(null);
      setError('');
    }
  }

  const expected = expectedByLoan[loanId] ?? 0;
  const variance = actualBalance === null ? null : actualBalance - expected;

  const save = async () => {
    if (actualBalance === null) { setError('Enter the balance from your statement'); return; }
    setSaving(true);
    setError('');
    const res = await recordMortgageBalanceSnapshot(mortgageId, { loanId, yearMonth, actualBalance });
    setSaving(false);
    if (res.success) {
      notifyDataChanged();
      onSaved('Balance corrected — projections re-anchored to your real number.');
    } else setError(res.error ?? 'Failed to save');
  };

  const onFormSubmit = useFormSubmit(save, { disabled: saving });

  return (
    <Dialog header="Correct a balance" draft={{ loanId, yearMonth, actualBalance }} visible={visible} onHide={onClose} style={{ width: '30rem' }}>
      <form onSubmit={onFormSubmit} noValidate>
      <p className="text-sm text-muted-foreground mb-3">
        If your bank statement differs from our estimate, enter the real balance here. We&apos;ll re-anchor future projections to it.
      </p>
      <div className="space-y-3">
        <div>
          <label htmlFor={`${uid}-loan`} className="text-sm font-medium">Loan</label>
          <Dropdown inputId={`${uid}-loan`} value={loanId} options={loans.map((l) => ({ label: l.label, value: l.id }))} onChange={(e) => { if (e.value !== null) setLoanId(e.value); }} className="w-full" />
        </div>
        <div>
          <label htmlFor={`${uid}-month-of-the`} className="text-sm font-medium">Month of the statement</label>
          <MonthPicker inputId={`${uid}-month-of-the`} value={yearMonth} onChange={setYearMonth} />
        </div>
        <div>
          <label htmlFor={`${uid}-actual-balance-from`} className="text-sm font-medium">Actual balance from your bank statement</label>
          <InputNumber inputId={`${uid}-actual-balance-from`} value={actualBalance} onValueChange={(e) => setActualBalance(e.value ?? null)} placeholder={formatCurrency(expected, currency)} mode="currency" currency={currency} locale="fi-FI" className="w-full" inputClassName="w-full" />
        </div>
        <div className="p-3 rounded-lg surface-ground text-sm">
          We projected {formatCurrency(expected, currency)}.
          {variance !== null && actualBalance !== null && (
            <>
              {' '}You entered {formatCurrency(actualBalance, currency)}.
              <div className="mt-1">
                <Tag value={`Difference: ${variance >= 0 ? '+' : ''}${formatCurrency(variance, currency)}`} severity={Math.abs(variance) < 1 ? 'info' : variance > 0 ? 'danger' : 'success'} />
              </div>
            </>
          )}
        </div>
        {error && <Message severity="error" text={error} />}
      </div>
      <ControlGroup className="justify-end mt-4">
        <Button type="button" label="Cancel" text onClick={onClose} />
        <Button label="Save correction" loading={saving} type="submit" disabled={!loanId || actualBalance === null} />
      </ControlGroup>
      </form>
    </Dialog>
  );
}

// ── Extra / early payment ────────────────────────────────────────────────────
export function ExtraPaymentDialog({
  visible,
  mortgageId,
  loans,
  actuals,
  currency,
  onClose,
  onSaved,
}: {
  visible: boolean;
  mortgageId: string;
  loans: { id: string; label: string }[];
  actuals: MortgageActualEntry[];
  currency: Currency;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const uid = useId();
  const [loanId, setLoanId] = useState(loans[0]?.id ?? '');
  const [date, setDate] = useState(getCurrentYearMonth());
  const isRecorded = actuals.some((a) => a.loanId === loanId && a.yearMonth === date);
  const [amount, setAmount] = useState<number>(0);
  const [mode, setMode] = useState<'shorten-term' | 'lower-payment'>('shorten-term');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // The dialog stays mounted between openings — never pre-fill the previous
  // payment (saving it again would record a duplicate). Reset during render on
  // the closed→open transition.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setLoanId(loans[0]?.id ?? '');
      setDate(getCurrentYearMonth());
      setAmount(0);
      setMode('shorten-term');
      setError('');
    }
  }

  const save = async () => {
    if (!amount || amount <= 0) { setError('Enter an amount'); return; }
    setSaving(true);
    setError('');
    const res = await addMortgageExtraPayment(mortgageId, { loanId, date, amount, mode });
    setSaving(false);
    if (res.success) {
      notifyDataChanged();
      onSaved("Extra payment added. It's listed under Schedule.");
    } else setError(res.error ?? 'Failed to save');
  };

  const onFormSubmit = useFormSubmit(save, { disabled: saving });

  return (
    <Dialog header="Make an extra payment" draft={{ loanId, date, amount, mode }} visible={visible} onHide={onClose} style={{ width: '30rem' }}>
      <form onSubmit={onFormSubmit} noValidate>
      <div className="space-y-3">
        <div>
          <label htmlFor={`${uid}-loan`} className="text-sm font-medium">Loan</label>
          <Dropdown inputId={`${uid}-loan`} value={loanId} options={loans.map((l) => ({ label: l.label, value: l.id }))} onChange={(e) => { if (e.value !== null) setLoanId(e.value); }} className="w-full" />
        </div>
        <div>
          <label htmlFor={`${uid}-month`} className="text-sm font-medium">Month</label>
          <MonthPicker inputId={`${uid}-month`} value={date} onChange={setDate} />
          {isRecorded && (
            <HelpTip
              text={`${formatYearMonth(date)} is already recorded. If its balance doesn't show this payment yet, it counts from ${formatYearMonth(addMonths(date, 1))}.`}
            />
          )}
        </div>
        <div>
          <label htmlFor={`${uid}-amount`} className="text-sm font-medium">Amount</label>
          <InputNumber inputId={`${uid}-amount`} value={amount} onValueChange={(e) => setAmount(e.value ?? 0)} mode="currency" currency={currency} locale="fi-FI" className="w-full" />
        </div>
        <div>
          <label id={`${uid}-what-should-it`} className="text-sm font-medium block mb-1">What should it do?</label>
          <SelectButton aria-labelledby={`${uid}-what-should-it`}
            value={mode}
            onChange={(e) => e.value && setMode(e.value)}
            options={[
              { label: 'Pay it off sooner', value: 'shorten-term' },
              { label: 'Lower my monthly payment', value: 'lower-payment' },
            ]}
          />
          <HelpTip
            text={
              mode === 'shorten-term'
                ? 'Your monthly payment stays the same, but you finish paying earlier.'
                : 'You keep paying until the same end date, but each month costs less.'
            }
          />
        </div>
        {error && <Message severity="error" text={error} />}
      </div>
      <ControlGroup className="justify-end mt-4">
        <Button type="button" label="Cancel" text onClick={onClose} />
        <Button label="Add payment" loading={saving} type="submit" disabled={!loanId || !(amount > 0)} />
      </ControlGroup>
      </form>
    </Dialog>
  );
}

// ── Members management ───────────────────────────────────────────────────────
export function MortgageMembersDialog({
  visible,
  mortgage,
  currentUserId,
  onClose,
  onChanged,
}: {
  visible: boolean;
  mortgage: SharedMortgage;
  currentUserId?: string;
  onClose: () => void;
  onChanged: (msg: string) => void;
}) {
  const uid = useId();
  const [email, setEmail] = useState('');
  const [initialPayment, setInitialPayment] = useState<number>(0);
  const [sharePercent, setSharePercent] = useState<number>(50);
  const [targetPercent, setTargetPercent] = useState<number>(50);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const isOwner = mortgage.members.find((m) => m.userId === currentUserId)?.role === 'owner';
  const myLinkedAccountId = mortgage.members.find((m) => m.userId === currentUserId)?.linkedAccountId ?? null;
  const profiles = useUserProfiles(mortgage.members.map((m) => m.userId));

  // Load the current user's own cash accounts to offer as the "pay from" account.
  useEffect(() => {
    if (!visible) return;
    getAccounts().then((res) => {
      if (res.success && res.data) setAccounts(res.data.filter((a) => !a.isArchived));
    });
  }, [visible]);

  const linkAccount = async (accountId: string | null) => {
    const res = await setMyMortgageLinkedAccount(mortgage.id, accountId);
    if (res.success) {
      notifyDataChanged();
      onChanged(accountId ? 'Mortgage transfer will show in that account’s cashflow.' : 'Mortgage transfer removed from cashflow.');
    } else setError(res.error ?? 'Failed to update linked account');
  };

  const add = async () => {
    setSaving(true);
    setError('');
    const res = await addMortgageMemberByEmail(mortgage.id, { email, initialPayment, loanSharePercent: sharePercent / 100, ownershipTargetPercent: targetPercent / 100 });
    setSaving(false);
    if (res.success) {
      setEmail('');
      notifyDataChanged();
      onChanged('Member added.');
    } else setError(res.error ?? 'Failed to add member');
  };

  const remove = (userId: string, name: string) => {
    confirmDialog({
      header: 'Remove member?',
      message: `Remove ${name} from this mortgage? They lose access to it, and adding them back means re-entering their down payment and loan share.`,
      icon: <TriangleAlert size={16} />,
      acceptLabel: 'Remove',
      rejectLabel: 'Cancel',
      severity: 'danger',
      accept: async () => {
        setError('');
        const res = await removeMortgageMember(mortgage.id, userId);
        if (res.success) {
          notifyDataChanged();
          onChanged('Member removed.');
        } else setError(res.error ?? 'Failed to remove member');
      },
    });
  };

  const changeRole = async (userId: string, role: 'owner' | 'member') => {
    setError('');
    const res = await updateMortgageMember(mortgage.id, userId, { role });
    if (res.success) {
      notifyDataChanged();
      onChanged('Member updated.');
    } else setError(res.error ?? 'Failed to update member');
  };

  return (
    <Dialog header="Who can see this mortgage" draft={{ email, initialPayment, sharePercent, targetPercent }} visible={visible} onHide={onClose} style={{ width: '32rem' }}>
      <p className="text-sm text-muted-foreground mb-3">Both members can see and edit everything here — there&apos;s no privacy between you.</p>
      {/* Shared error slot at the top so role/remove failures are visible without scrolling. */}
      {error && <Message severity="error" text={error} className="w-full mb-3" />}
      <div className="space-y-2 mb-4">
        {mortgage.members.map((m) => (
          <div key={m.userId} className="p-2 rounded surface-ground text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex items-center gap-2">
                <UserAvatar userId={m.userId} name={m.name} avatarUrl={profiles[m.userId]?.avatarUrl} size={32} />
                <div className="min-w-0">
                  <span className="font-medium">{m.name}</span>
                  <span className="text-muted-foreground ml-2 break-all">{m.email}</span>
                  {m.userId === currentUserId && <Tag value="you" severity="success" className="ml-2 text-xs" />}
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap shrink-0">
                {isOwner ? (
                  <Dropdown
                    value={m.role}
                    options={[
                      { label: 'Owner', value: 'owner' },
                      { label: 'Member', value: 'member' },
                    ]}
                    onChange={(e) => { if (e.value !== null) changeRole(m.userId, e.value); }}
                    style={{ width: '8rem' }}
                  />
                ) : (
                  m.role === 'owner' && <Tag value="owner" severity="info" className="text-xs" />
                )}
                {isOwner && m.userId !== currentUserId && (
                  <Button
                    icon={<Trash2 size={16} />}
                    text
                    severity="danger"
                    size="small"
                    aria-label={`Remove ${m.name}`}
                    tooltip={`Remove ${m.name}`}
                    tooltipOptions={{ position: 'top' }}
                    className="min-w-[44px] min-h-[44px]"
                    onClick={() => remove(m.userId, m.name)}
                  />
                )}
              </div>
            </div>
            {/* Each member privately links the cash account they pay the transfer from. */}
            {m.userId === currentUserId && (
              <div className="mt-2">
                {/* Label + dropdown wrap as a row on wider screens and stack on
                    mobile; the help text is a full-width block below — putting
                    HelpTip inside the flex row squeezes it into a skinny column. */}
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <span className="text-xs text-muted-foreground whitespace-nowrap shrink-0">Pay this mortgage from</span>
                  <Dropdown
                    value={myLinkedAccountId}
                    options={[{ label: 'Not linked (hide from cashflow)', value: null }, ...accounts.map((a) => ({ label: a.name, value: a.id }))]}
                    onChange={(e) => linkAccount(typeof e.value === 'string' ? e.value : null)}
                    placeholder="Choose an account"
                    className="w-full sm:flex-1"
                    showClear={false}
                  />
                </div>
                <HelpTip text="Your monthly transfer to this mortgage will appear as a recurring expense in the chosen account's cashflow, recomputed each month from the loan." />
              </div>
            )}
          </div>
        ))}
      </div>

      {isOwner && (
        <div className="border-t surface-border pt-3 space-y-2">
          <label htmlFor={`${uid}-invite-by-email`} className="text-sm font-medium">Invite by email</label>
          <InputText id={`${uid}-invite-by-email`} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="partner@example.com" className="w-full" />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="min-w-0">
              <label htmlFor={`${uid}-down-payment`} className="text-xs text-muted-foreground">Down payment</label>
              <InputNumber inputId={`${uid}-down-payment`} value={initialPayment} onValueChange={(e) => setInitialPayment(e.value ?? 0)} mode="currency" currency={mortgage.currency} locale="fi-FI" className="w-full" inputClassName="w-full" />
            </div>
            <div className="min-w-0">
              <label htmlFor={`${uid}-loan-share`} className="text-xs text-muted-foreground">Loan share %</label>
              <InputNumber inputId={`${uid}-loan-share`} locale="fi-FI" value={sharePercent} onValueChange={(e) => setSharePercent(e.value ?? 0)} suffix=" %" className="w-full" inputClassName="w-full" />
            </div>
            <div className="min-w-0">
              <label htmlFor={`${uid}-target-own`} className="text-xs text-muted-foreground">Target own %</label>
              <InputNumber inputId={`${uid}-target-own`} locale="fi-FI" value={targetPercent} onValueChange={(e) => setTargetPercent(e.value ?? 0)} suffix=" %" className="w-full" inputClassName="w-full" />
            </div>
          </div>
          <Button label="Add member" loading={saving} onClick={add} disabled={!email} className="w-full mt-1" />
        </div>
      )}
    </Dialog>
  );
}
