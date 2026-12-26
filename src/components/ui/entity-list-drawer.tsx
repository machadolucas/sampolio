'use client';
import { TriangleAlert as UiWarningIcon } from 'lucide-react';

import { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, useDialogDraft } from '@/components/ui/dialog';
import { Sidebar } from '@/components/ui/sheet';
import { InputText } from '@/components/ui/input-text';
import { editDecimals, InputNumber } from '@/components/ui/input-number';
import { MonthPicker as MonthInput } from '@/components/ui/date-picker';
import { InputTextarea } from '@/components/ui/input-textarea';
import { Dropdown } from '@/components/ui/dropdown';
import { Checkbox } from '@/components/ui/checkbox';
import { DelayedSpinner } from '@/components/ui/delayed-loading';
import { AlertBanner } from '@/components/ui/alert-banner';
import { plainTerm } from '@/lib/plain-language';
import { Message } from '@/components/ui/message';
import { LoadError } from '@/components/ui/load-error';
import { Tooltip } from '@/components/ui/tooltip';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { MdAccountBalanceWallet, MdBarChart, MdGroup, MdCreditCard, MdAdd, MdCheck, MdDelete, MdInfo, MdVisibility, MdVisibilityOff } from 'react-icons/md';
import { formatCurrency, formatDate, formatYearMonth, formatRate, LOCALE, CURRENCIES, FREQUENCIES, PLANNING_HORIZONS } from '@/lib/constants';
import { getCurrentYearMonth, addMonths, resolveAnchor } from '@/lib/projection';
import { cashEditPatch, debtEditPatch, investmentEditPatch, receivableEditPatch } from '@/lib/entity-edit-patches';
import { isYearMonth } from '@/lib/safe-id';
import { debtPaymentMonth } from '@/lib/debt-payment-month';
import { debtScheduleError, getDebtPayoffInfo } from '@/lib/debt-utils';
import { calculateDebtAmortization } from '@/lib/wealth-projection';
import { DebtProgressCard, displayPaidPercent } from '@/components/ui/debt-progress-card';
import { useAppContext } from '@/components/layout/app-layout';
import { HelpTip, MonthPicker, ItemCard, SubEntityList } from '@/components/ui/form-primitives';
import { useToast } from '@/components/providers/toast-provider';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import {
    getCashAccountDetails,
    createAccount,
    updateAccount,
    deleteAccount as deleteAccountAction,
} from '@/lib/actions/accounts';
import {
    getInvestmentDetails,
    createInvestmentAccount,
    updateInvestmentAccount,
    deleteInvestmentAccount,
    createContribution,
    updateContribution,
    deleteContribution,
} from '@/lib/actions/investments';
import {
    getReceivableDetails,
    createReceivable,
    updateReceivable,
    deleteReceivable as deleteReceivableAction,
    createRepayment,
    deleteRepayment as deleteRepaymentAction,
} from '@/lib/actions/receivables';
import {
    getDebtDetails,
    createDebt,
    updateDebt,
    deleteDebt as deleteDebtAction,
    setReferenceRate,
    deleteReferenceRate as deleteReferenceRateAction,
    createExtraPayment,
    deleteExtraPayment as deleteExtraPaymentAction,
} from '@/lib/actions/debts';
import type {
    ApiResponse,
    CashBalance,
    CashAccountDetail,
    InvestmentDetail,
    FinancialAccount,
    InvestmentContribution,
    ReceivableDetail,
    DebtDetail,
    DebtExtraPayment,
    DebtReferenceRate,
    Currency,
    Frequency,
} from '@/types';

// ──── Helpers ────

type EntityCategory = 'cash' | 'investments' | 'receivables' | 'debts';

interface EntityListDrawerProps {
    visible: boolean;
    category: EntityCategory;
    onClose: () => void;
    onRefresh?: () => void;
    editEntityId?: string;
    /** Layout-level Add shortcuts go straight to the form, without loading a list. */
    createOnly?: boolean;
}

const categoryConfig = {
    cash: { title: 'Cash Accounts', icon: <MdAccountBalanceWallet />, color: 'text-green-500', description: 'Manage your bank and cash accounts. These are the foundation for tracking income, expenses, and projections.' },
    investments: { title: 'Investments', icon: <MdBarChart />, color: 'text-blue-500', description: 'Track investment portfolios, stocks, and funds. Set an expected growth rate and manage contributions.' },
    receivables: { title: 'Receivables', icon: <MdGroup />, color: 'text-yellow-500', description: 'Money owed to you — personal loans, deposits, or any amount you expect to receive back.' },
    debts: { title: 'Debts', icon: <MdCreditCard />, color: 'text-red-500', description: 'Track loans, mortgages, and other debts. Monitor how they diminish over time with payments.' },
};

// ──── Form Components ────

type FormCallbacks = {
    isSaving: boolean;
    onSavingChange: (saving: boolean) => void;
    onSave: () => void;
    onCancel: () => void;
};

function CurrencyField({ value, onChange, recorded }: {
    value: Currency; onChange: (currency: Currency) => void; recorded?: Currency;
}) {
    const id = useId();
    return (
        <div className="flex flex-col gap-1">
            <label htmlFor={id} className="font-medium text-sm">Currency</label>
            <Dropdown inputId={id} value={value} onChange={(e) => { if (e.value !== null) onChange(e.value); }}
                options={CURRENCIES} optionLabel="label" optionValue="value" disabled={!!recorded && value === recorded} />
            {recorded && (value === recorded
                ? <HelpTip text="Recorded amounts use this currency." />
                : <p role="alert" className="text-sm text-destructive">A balance was recorded in {recorded}. Select {recorded} to keep your other edits.</p>)}
        </div>
    );
}

function RecordedBalance({ label, hint, onKeep }: { label: string; hint: string; onKeep?: () => void }) {
    return (
        <div className="rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]" aria-live="polite">
            <p className="font-medium">{label}</p>
            <p className="mt-1 text-muted-foreground">{hint}</p>
            {onKeep && (
                <>
                    <p className="mt-2">A balance was recorded while you were editing. Keep it to save your other changes.</p>
                    <Button type="button" className="mt-2" label="Keep recorded balance" outlined onClick={onKeep} />
                </>
            )}
        </div>
    );
}

// The localized fields commit on blur. useFormSubmit dispatches on the next
// tick, so two submissions can be queued before disabled controls repaint.
function useEntitySave({ isSaving, onSavingChange, onSave }: Omit<FormCallbacks, 'onCancel'>) {
    const toast = useToast();
    const [error, setError] = useState('');
    const pending = useRef(false);
    const save = async (action: () => Promise<ApiResponse<unknown>>, success: string) => {
        if (isSaving || pending.current) return;
        pending.current = true;
        setError('');
        onSavingChange(true);
        try {
            const result = await action();
            if (!result.success) {
                const message = result.error || 'Please try again.';
                setError(message);
                toast.error('Could not save', message);
                pending.current = false;
                return;
            }
            toast.success(success);
            onSave();
        } catch {
            const message = 'Could not confirm the save. Check the list before trying again.';
            setError(message);
            toast.error('Could not confirm the save');
            pending.current = false;
        } finally { onSavingChange(false); }
    };
    return { error, setError, save };
}

function AccountForm({ account, current = account, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { account: CashAccountDetail | null; current?: CashAccountDetail | null }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [name, setName] = useState(account?.name || '');
    const [currency, setCurrency] = useState<Currency>(account?.currency || 'EUR');
    const [startingBalance, setStartingBalance] = useState(account?.startingBalance || 0);
    const [startingDate, setStartingDate] = useState(account?.startingDate || getCurrentYearMonth());
    const [planningHorizonMonths, setPlanningHorizonMonths] = useState(account?.customEndDate ? -1 : account?.planningHorizonMonths ?? 36);
    const [customEndDate, setCustomEndDate] = useState(account?.customEndDate || '');
    // Hidden by default — the start month is auto-managed. Only auto-expand for an
    // existing account whose start month isn't the current month (e.g. backfilled history).
    const [showAdvanced, setShowAdvanced] = useState(!!account && account.startingDate !== getCurrentYearMonth());
    const anchored = current?.latestSnapshotMonth && current.latestSnapshotMonth >= current.startingDate;
    const balanceConflict = anchored && account && startingBalance !== account.startingBalance;

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!name.trim()) { setError('Account name is required.'); return; }
        if (balanceConflict) { setError('Keep the recorded balance before saving.'); return; }
        if (!isYearMonth(startingDate)) { setError('Choose a history start month.'); return; }
        if (planningHorizonMonths === -1 && (!isYearMonth(customEndDate) || customEndDate < startingDate)) {
            setError('Choose an end month on or after the history start month.');
            return;
        }
        const payload = {
            name: name.trim(), currency, startingBalance, startingDate,
            // Older backups can carry both a rolling duration and a custom date.
            planningHorizonMonths: planningHorizonMonths === -1 && account?.customEndDate === customEndDate
                ? account.planningHorizonMonths : planningHorizonMonths,
            customEndDate: planningHorizonMonths === -1 ? customEndDate : undefined,
        };
        // On update a switch away from a custom end date sends `null` so it is
        // cleared (an `undefined` key is dropped in transit and kept as-is).
        await save(() => account
            ? updateAccount(account.id, cashEditPatch(account, payload))
            : createAccount(payload), account ? 'Account updated successfully' : 'Account created successfully');
    };

    useDialogDraft({ name, currency, startingBalance, startingDate, planningHorizonMonths, customEndDate: planningHorizonMonths === -1 ? customEndDate : null });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            {!account && <Message severity="info" text="Track a bank account or wallet and project its balance over time." className="w-full" />}
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-account-name`} className="font-medium text-sm">Account Name</label>
                <InputText id={`${uid}-account-name`} placeholder="e.g., Main Checking Account" value={name} onChange={(e) => setName(e.target.value)} />
                <HelpTip text="Give your account a memorable name to easily identify it." />
            </div>

            <CurrencyField value={currency} onChange={setCurrency} recorded={current?.latestSnapshotMonth ? current.currency : undefined} />

            {anchored && current && <RecordedBalance label={cashSubtitle(current, current.balance)}
                hint={current.balance.source === 'bank' ? 'Bank sync updates this balance. A manual check-in applies until the next sync.' : 'Use Monthly check-in to update the opening balance.'}
                onKeep={balanceConflict ? () => { setStartingBalance(account.startingBalance); setError(''); } : undefined} />}
            {(!anchored || balanceConflict) && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-starting-balance`} className="font-medium text-sm">Starting Balance</label>
                    <InputNumber inputId={`${uid}-starting-balance`} value={startingBalance} onValueChange={(e) => setStartingBalance(e.value || 0)}
                        maxFractionDigits={editDecimals(account?.startingBalance)} mode="currency" currency={currency} locale="fi-FI" placeholder="Opening balance" />
                    <HelpTip text="The opening balance for the history start month. A later check-in or bank sync updates the forecast." />
                </div>
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-planning-horizon`} className="font-medium text-sm">Planning Horizon</label>
                <Dropdown inputId={`${uid}-planning-horizon`} value={planningHorizonMonths} onChange={(e) => { if (e.value !== null) setPlanningHorizonMonths(e.value); }} options={PLANNING_HORIZONS} optionLabel="label" optionValue="value" placeholder="How far ahead to project" />
                <HelpTip text="How many months into the future to project your balance." />
            </div>

            {planningHorizonMonths === -1 && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-custom-end-date`} className="font-medium text-sm">Custom End Date</label>
                    <MonthPicker inputId={`${uid}-custom-end-date`} value={customEndDate} onChange={setCustomEndDate} placeholder="Projection end date" helpText="The last month to include, up to 50 years from the history start month. This date stays fixed after each check-in." />
                </div>
            )}

            <div>
                <button type="button" onClick={() => setShowAdvanced(v => !v)} aria-expanded={showAdvanced} className="min-h-11 text-sm font-medium text-primary hover:underline">
                    {showAdvanced ? 'Hide advanced options' : 'Advanced options'}
                </button>
            </div>

            {showAdvanced && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-history-start-month`} className="font-medium text-sm">History Start Month</label>
                    <MonthPicker inputId={`${uid}-history-start-month`} value={startingDate} onChange={setStartingDate} placeholder="When to start projections" helpText="The month your history begins. Defaults to the current month — you normally don't need to change it. After each monthly check-in, projections automatically re-anchor on your latest confirmed balance." />
                </div>
            )}

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={account ? 'Save Changes' : 'Create Account'} icon={account ? <MdCheck /> : <MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

function InvestmentForm({ investment, current = investment, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { investment: InvestmentDetail | null; current?: InvestmentDetail | null }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [name, setName] = useState(investment?.name || '');
    const [description, setDescription] = useState(investment?.description || '');
    const [currency, setCurrency] = useState<Currency>(investment?.currency || 'EUR');
    const [startingValuation, setStartingValuation] = useState(investment?.startingValuation || 0);
    const [valuationDate, setValuationDate] = useState(investment?.valuationDate || getCurrentYearMonth());
    const [annualGrowthRate, setAnnualGrowthRate] = useState(investment?.annualGrowthRate ?? 7);

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!name.trim()) { setError('Investment name is required.'); return; }
        const payload = { name: name.trim(), description: description || undefined, currency, startingValuation, valuationDate, annualGrowthRate };
        await save(() => investment
            ? updateInvestmentAccount(investment.id, investmentEditPatch(investment, payload))
            : createInvestmentAccount(payload), investment ? 'Investment updated successfully' : 'Investment created successfully');
    };

    useDialogDraft({ name, description, currency, startingValuation, valuationDate, annualGrowthRate });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            {!investment && <Message severity="info" text="Set a starting value and growth rate to project the future value of your investment." className="w-full" />}
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-name`} className="font-medium text-sm">Name</label>
                <InputText id={`${uid}-name`} placeholder="e.g., Index Fund Portfolio" value={name} onChange={(e) => setName(e.target.value)} />
                <HelpTip text="A descriptive name for this investment." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputTextarea id={`${uid}-description-optional`} placeholder="Additional notes about this investment" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
            </div>

            <CurrencyField value={currency} onChange={setCurrency} recorded={current?.latestOpening ? current.currency : undefined} />

            {current?.latestOpening && (
                <RecordedBalance
                    label={`Latest check-in · ${formatYearMonth(current.latestOpening.yearMonth)} · ${formatCurrency(current.latestOpening.actualBalance, current.currency)}`}
                    hint={current.latestOpening.yearMonth >= current.valuationDate
                        ? 'The forecast starts from this opening. Use Monthly check-in to update it.'
                        : 'This check-in predates the starting valuation, so the forecast uses the starting valuation.'}
                />
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-current-valuation`} className="font-medium text-sm">{investment ? 'Starting Valuation' : 'Current Valuation'}</label>
                <InputNumber inputId={`${uid}-current-valuation`} value={startingValuation} maxFractionDigits={editDecimals(investment?.startingValuation)} onValueChange={(e) => setStartingValuation(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Value at the start" />
                <HelpTip text="The value at the start of the selected month." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-valuation-date`} className="font-medium text-sm">Starting Month</label>
                <MonthPicker inputId={`${uid}-valuation-date`} value={valuationDate} onChange={setValuationDate} placeholder="When was this valued?" helpText="The month this investment history begins." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-expected-annual-growth`} className="font-medium text-sm">Expected Annual Growth Rate</label>
                <InputNumber inputId={`${uid}-expected-annual-growth`} value={annualGrowthRate} onValueChange={(e) => setAnnualGrowthRate(e.value || 0)} suffix=" %" locale="fi-FI" minFractionDigits={1} maxFractionDigits={editDecimals(investment?.annualGrowthRate, 3)} placeholder="e.g., 7" />
                <HelpTip text="Use 0% to see how contributions and withdrawals alone affect your balance." />
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={investment ? 'Save Changes' : 'Create Investment'} icon={investment ? <MdCheck /> : <MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

function contributionDetail(row: InvestmentContribution) {
    const interval = row.customIntervalMonths ?? 1;
    const frequency = row.frequency === 'custom'
        ? interval === 1 ? 'Monthly' : `Every ${interval} months`
        : FREQUENCIES.find(f => f.value === row.frequency)?.label;
    const timing = row.kind === 'one-off'
        ? row.scheduledDate
        : `${frequency ?? 'Recurring'} from ${row.startDate}${row.endDate ? ' through ' + row.endDate : ''}`;
    return [timing, row.description].filter(Boolean).join(' · ');
}

const CONTRIBUTION_TYPES = [{ label: 'Contribution', value: 'contribution' }, { label: 'Withdrawal', value: 'withdrawal' }];
const CONTRIBUTION_KINDS = [{ label: 'One-off', value: 'one-off' }, { label: 'Recurring', value: 'recurring' }];

function ContributionForm({ investmentId, contribution, currency, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { investmentId: string; contribution: InvestmentContribution | null; currency: Currency }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [contribType, setContribType] = useState<'contribution' | 'withdrawal'>(contribution?.type || 'contribution');
    const [contribKind, setContribKind] = useState<'one-off' | 'recurring'>(contribution?.kind || 'one-off');
    const [amount, setAmount] = useState(contribution?.amount || 0);
    const [scheduledDate, setScheduledDate] = useState(contribution?.scheduledDate || getCurrentYearMonth());
    const [startDate, setStartDate] = useState(contribution?.startDate || getCurrentYearMonth());
    const [endDate, setEndDate] = useState(contribution?.endDate || '');
    const [frequency, setFrequency] = useState<Frequency>(contribution?.frequency || 'monthly');
    const [customIntervalMonths, setCustomIntervalMonths] = useState<number | null>(
        contribution?.customIntervalMonths ?? (contribution?.frequency === 'custom' ? 1 : null)
    );
    const hasCustomInterval = contribKind === 'recurring' && frequency === 'custom';
    const [description, setDescription] = useState(contribution?.description || '');
    const [isActive, setIsActive] = useState(contribution?.isActive ?? true);

    const handleSubmit = async () => {
        if (isSaving) return;
        if (amount <= 0) { setError('Enter an amount greater than zero.'); return; }
        if (contribKind === 'one-off' && !isYearMonth(scheduledDate)) { setError('Choose a scheduled month.'); return; }
        if (contribKind === 'recurring' && (!isYearMonth(startDate) || (endDate && endDate < startDate))) {
            setError('Choose a start month and an optional end month on or after it.');
            return;
        }
        if (hasCustomInterval && (!customIntervalMonths || !Number.isInteger(customIntervalMonths) || customIntervalMonths < 1 || customIntervalMonths > 1200)) {
            setError('Enter a whole number of months from 1 to 1200.');
            return;
        }
        const payload = {
            type: contribType, kind: contribKind, amount,
            scheduledDate: contribKind === 'one-off' ? scheduledDate : undefined,
            startDate: contribKind === 'recurring' ? startDate : undefined,
            endDate: contribKind === 'recurring' && endDate ? endDate : undefined,
            frequency: contribKind === 'recurring' ? frequency : undefined,
            customIntervalMonths: hasCustomInterval ? customIntervalMonths ?? undefined : undefined,
            description: description.trim() || undefined, isActive,
        };
        await save(() => contribution
            ? updateContribution(investmentId, contribution.id, {
                ...payload,
                endDate: payload.endDate ?? null,
                customIntervalMonths: payload.customIntervalMonths ?? null,
                description: payload.description ?? null,
            })
            : createContribution(investmentId, payload), contribution ? 'Contribution updated' : 'Contribution added');
    };

    useDialogDraft({ contribType, contribKind, amount, scheduledDate, startDate, endDate, frequency, customIntervalMonths, description, isActive });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            <Message severity="info" text="A contribution adds money to this investment; a withdrawal takes money out. Set it as one-off for a single event, or recurring for a regular schedule." className="w-full" />
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-type`} className="font-medium text-sm">Type</label>
                <Dropdown inputId={`${uid}-type`} value={contribType} onChange={(e) => { if (e.value !== null) setContribType(e.value); }} options={CONTRIBUTION_TYPES} optionLabel="label" optionValue="value" />
                <HelpTip text="Contribution = money going in. Withdrawal = money coming out." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-kind`} className="font-medium text-sm">Kind</label>
                <Dropdown inputId={`${uid}-kind`} value={contribKind} onChange={(e) => { if (e.value !== null) setContribKind(e.value); }} options={CONTRIBUTION_KINDS} optionLabel="label" optionValue="value" />
                <HelpTip text="One-off = happens once. Recurring = repeats on a schedule." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-amount`} className="font-medium text-sm">Amount</label>
                <InputNumber inputId={`${uid}-amount`} value={amount} onValueChange={(e) => setAmount(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" />
            </div>

            {contribKind === 'one-off' && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-scheduled-date`} className="font-medium text-sm">Scheduled Date</label>
                    <MonthPicker inputId={`${uid}-scheduled-date`} value={scheduledDate} onChange={setScheduledDate} placeholder="When will this happen?" helpText="The month this one-off contribution or withdrawal occurs." />
                </div>
            )}
            {contribKind === 'recurring' && (
                <>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-frequency`} className="font-medium text-sm">Frequency</label>
                        <Dropdown inputId={`${uid}-frequency`} value={frequency} onChange={(e) => { if (e.value !== null) setFrequency(e.value); }} options={FREQUENCIES} optionLabel="label" optionValue="value" />
                    </div>
                    {hasCustomInterval && (
                        <div className="flex flex-col gap-1">
                            <label htmlFor={`${uid}-interval-months`} className="font-medium text-sm">Interval (months)</label>
                            <InputNumber inputId={`${uid}-interval-months`} value={customIntervalMonths}
                                onValueChange={e => setCustomIntervalMonths(e.value)} locale="fi-FI"
                                useGrouping={false} min={1} max={1200} maxFractionDigits={0} placeholder="e.g., 6" />
                            <HelpTip text="The first payment falls in the start month. Enter 6 to repeat every six months." />
                        </div>
                    )}
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-start-date`} className="font-medium text-sm">Start Date</label>
                        <MonthPicker inputId={`${uid}-start-date`} value={startDate} onChange={setStartDate} placeholder="First occurrence" helpText="The month the recurring contribution begins." />
                    </div>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-end-date-optional`} className="font-medium text-sm">End Date (optional)</label>
                        <MonthPicker inputId={`${uid}-end-date-optional`} value={endDate} onChange={setEndDate} placeholder="Leave empty for indefinite" helpText="Leave empty if this continues indefinitely." />
                    </div>
                </>
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputText id={`${uid}-description-optional`} placeholder="e.g., Monthly auto-invest" value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>

            <div className="flex items-center gap-2">
                <Checkbox inputId={`${uid}-active`} checked={isActive} onChange={(e) => setIsActive(e.checked ?? true)} />
                <label htmlFor={`${uid}-active`} className="text-sm">Active</label>
                <Tooltip content="Inactive contributions are paused and won't affect projections"><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfo className="contribActiveHelp text-xs opacity-50 cursor-help" /></button></Tooltip>
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={contribution ? 'Save' : 'Create'} icon={contribution ? <MdCheck /> : <MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

function describeReceivableBalance(receivable: ReceivableDetail, currentMonth: string) {
    if (isYearMonth(receivable.startDate) && receivable.startDate > currentMonth) {
        return `Starts ${formatYearMonth(receivable.startDate)}`;
    }
    const remaining = `${formatCurrency(receivable.currentBalance, receivable.currency)} remaining`;
    return receivable.openingMonth
        ? `${remaining} · Based on the ${formatYearMonth(receivable.openingMonth)} check-in`
        : `${remaining} · Based on the original amount and recorded repayments`;
}

function ReceivableForm({ receivable, current = receivable, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { receivable: ReceivableDetail | null; current?: ReceivableDetail | null }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [name, setName] = useState(receivable?.name || '');
    const [description, setDescription] = useState(receivable?.description || '');
    const [currency, setCurrency] = useState<Currency>(receivable?.currency || 'EUR');
    const [initialPrincipal, setInitialPrincipal] = useState(receivable?.initialPrincipal || 0);
    const [startDate, setStartDate] = useState(receivable?.startDate || getCurrentYearMonth());
    const [hasInterest, setHasInterest] = useState(receivable?.hasInterest ?? false);
    const [annualInterestRate, setAnnualInterestRate] = useState(receivable?.annualInterestRate ?? null);
    const [expectedMonthlyRepayment, setExpectedMonthlyRepayment] = useState(receivable?.expectedMonthlyRepayment ?? null);
    const [note, setNote] = useState(receivable?.note || '');
    const currencyLocked = !!current && (current.hasCheckIns || current.repayments.length > 0);

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!name.trim()) { setError('Name is required.'); return; }
        if (initialPrincipal <= 0) { setError('Enter an original amount greater than zero.'); return; }
        if (!isYearMonth(startDate)) { setError('Choose a start month.'); return; }
        const payload = {
            name: name.trim(), description, currency, initialPrincipal, startDate, hasInterest, note,
            annualInterestRate: hasInterest ? annualInterestRate ?? 0 : 0,
            expectedMonthlyRepayment: expectedMonthlyRepayment ?? 0,
        };
        await save(() => receivable ? updateReceivable(receivable.id, receivableEditPatch(receivable, payload)) : createReceivable(payload), receivable ? 'Receivable updated' : 'Receivable added');
    };

    useDialogDraft({ name, description, currency, initialPrincipal, startDate, hasInterest, annualInterestRate, expectedMonthlyRepayment, note });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            {current ? (
                <p className="text-sm text-muted-foreground">{describeReceivableBalance(current, getCurrentYearMonth())}</p>
            ) : (
                <p className="text-sm text-muted-foreground">Track money you expect to get back, such as a loan to a friend or a rental deposit.</p>
            )}
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-name`} className="font-medium text-sm">Name</label>
                <InputText id={`${uid}-name`} placeholder="e.g., Rental deposit" value={name} onChange={(e) => setName(e.target.value)} />
                <HelpTip text="Who owes you and/or a description of what this receivable is for." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputTextarea id={`${uid}-description-optional`} placeholder="Additional details or notes" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
            </div>

            <CurrencyField value={currency} onChange={setCurrency} recorded={currencyLocked ? current?.currency : undefined} />

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-initial-principal`} className="font-medium text-sm">Original amount owed</label>
                <InputNumber inputId={`${uid}-initial-principal`} value={initialPrincipal} maxFractionDigits={editDecimals(receivable?.initialPrincipal)} onValueChange={(e) => setInitialPrincipal(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Total amount owed to you" />
                <HelpTip text="The total original amount that was lent or is owed to you." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-start-date`} className="font-medium text-sm">Start Date</label>
                <MonthPicker inputId={`${uid}-start-date`} value={startDate} onChange={setStartDate} placeholder="When the receivable was created" helpText="The month the receivable started (e.g., when you lent the money)." />
            </div>

            <div className="flex items-center gap-2">
                <Checkbox inputId={`${uid}-has-interest`} checked={hasInterest} onChange={(e) => setHasInterest(e.checked ?? false)} />
                <label htmlFor={`${uid}-has-interest`} className="text-sm">Earns Interest</label>
                <Tooltip content="Check if the person is paying interest on the amount owed"><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfo className="interestHelp text-xs opacity-50 cursor-help" /></button></Tooltip>
            </div>

            {hasInterest && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-annual-interest-rate`} className="font-medium text-sm">Annual Interest Rate</label>
                    <InputNumber inputId={`${uid}-annual-interest-rate`} value={annualInterestRate} onValueChange={(e) => setAnnualInterestRate(e.value ?? null)} suffix=" %" locale="fi-FI" minFractionDigits={1} maxFractionDigits={editDecimals(receivable?.annualInterestRate, 3)} placeholder="e.g., 5" />
                    <HelpTip text="The yearly interest rate applied to the outstanding balance." />
                </div>
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-expected-monthly-repayment`} className="font-medium text-sm">Expected Monthly Repayment</label>
                <InputNumber inputId={`${uid}-expected-monthly-repayment`} value={expectedMonthlyRepayment} maxFractionDigits={editDecimals(receivable?.expectedMonthlyRepayment)} onValueChange={(e) => setExpectedMonthlyRepayment(e.value ?? null)} mode="currency" currency={currency} locale="fi-FI" placeholder="How much do you expect per month?" />
                <HelpTip text="Expected repayments reduce the amount owed in the forecast. Add expected deposits in Cashflow to include them in your cash forecast." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-note-optional`} className="font-medium text-sm">Note (optional)</label>
                <InputText id={`${uid}-note-optional`} placeholder="Any additional notes" value={note} onChange={(e) => setNote(e.target.value)} />
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={receivable ? 'Save Changes' : 'Create Receivable'} icon={receivable ? <MdCheck /> : <MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

function RepaymentForm({ receivable, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { receivable: ReceivableDetail }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const currentMonth = getCurrentYearMonth();
    const [date, setDate] = useState<string | null>(currentMonth);
    const [amount, setAmount] = useState<number | null>(null);
    const [description, setDescription] = useState('');
    const { currency, openingMonth, startDate } = receivable;
    const dateIsValid = isYearMonth(date) && date >= startDate && date <= currentMonth;

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!dateIsValid) { setError('Choose a month between the start month and this month.'); return; }
        if (amount === null || amount <= 0) { setError('Enter a repayment amount greater than zero.'); return; }
        await save(() => createRepayment(receivable.id, { date, amount, currency, description: description.trim() || undefined }), 'Repayment recorded');
    };

    useDialogDraft({ date, amount, description });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            <div className="min-w-0 space-y-1 text-sm">
                <p className="font-medium [overflow-wrap:anywhere]">{receivable.name}</p>
                <p className="text-muted-foreground">{describeReceivableBalance(receivable, currentMonth)}</p>
                <p className="text-muted-foreground">This reduces the amount owed to you. Track the deposit separately through bank sync or in Cashflow.</p>
            </div>
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-date`} className="font-medium text-sm">Month received</label>
                <MonthInput id={`${uid}-date`} value={date} onValueChange={setDate} min={startDate} max={currentMonth} disabled={isSaving} className="w-full" />
            </div>
            {date && openingMonth && date < openingMonth && (
                <Message severity="info" text={`This repayment will appear in history. Your balance still uses the ${formatYearMonth(openingMonth)} opening.`} className="w-full" />
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-amount-received`} className="font-medium text-sm">Amount Received</label>
                <InputNumber inputId={`${uid}-amount-received`} value={amount} onValueChange={(e) => setAmount(e.value ?? null)} mode="currency" currency={currency} locale="fi-FI" placeholder="Amount received" disabled={isSaving} />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputText id={`${uid}-description-optional`} placeholder="e.g., Bank transfer" value={description} onChange={(e) => setDescription(e.target.value)} disabled={isSaving} />
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label="Record repayment" icon={<MdCheck />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

const DEBT_TYPES = [
    { label: 'Amortized Loan', value: 'amortized', description: 'A standard loan with monthly payments that include both principal and interest (e.g., mortgages, car loans)' },
    { label: 'Fixed Installment', value: 'fixed-installment', description: 'A loan repaid in equal installments of a fixed amount (e.g., buy-now-pay-later plans)' },
];
const INTEREST_MODELS = [
    { label: 'None', value: 'none' },
    { label: 'Fixed Rate', value: 'fixed' },
    { label: 'Variable Rate', value: 'variable' },
];

function DebtForm({ debt, current = debt, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { debt: DebtDetail | null; current?: DebtDetail | null }) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [name, setName] = useState(debt?.name || '');
    const [description, setDescription] = useState(debt?.description || '');
    const [currency, setCurrency] = useState<Currency>(debt?.currency || 'EUR');
    const [debtType, setDebtType] = useState(debt?.debtType || 'amortized');
    const [initialPrincipal, setInitialPrincipal] = useState(debt?.initialPrincipal || 0);
    const [startDate, setStartDate] = useState(debt?.startDate || getCurrentYearMonth());
    const [interestModelType, setInterestModelType] = useState(debt?.interestModelType || 'fixed');
    const [fixedInterestRate, setFixedInterestRate] = useState(debt?.fixedInterestRate || 0);
    const [referenceRateMargin, setReferenceRateMargin] = useState(debt?.referenceRateMargin || 0);
    const [monthlyPayment, setMonthlyPayment] = useState(debt?.monthlyPayment || 0);
    const [installmentAmount, setInstallmentAmount] = useState(debt?.installmentAmount || 0);
    const [totalInstallments, setTotalInstallments] = useState(debt?.totalInstallments || 0);
    const opening = current?.latestSnapshot && current.latestSnapshot.yearMonth >= current.startDate ? current.latestSnapshot : null;
    const balanceConflict = opening && debt && initialPrincipal !== debt.initialPrincipal;

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!name.trim()) { setError('Debt name is required.'); return; }
        if (balanceConflict) { setError('Keep the recorded balance before saving.'); return; }
        const scheduleError = debtScheduleError({ debtType, monthlyPayment, installmentAmount, totalInstallments }, debt);
        if (scheduleError) { setError(scheduleError); return; }
        const payload = {
            name: name.trim(), description: description || undefined, currency, debtType, initialPrincipal, startDate,
            interestModelType: debtType === 'amortized' ? interestModelType : undefined,
            fixedInterestRate: debtType === 'amortized' && interestModelType === 'fixed' ? fixedInterestRate : undefined,
            referenceRateMargin: debtType === 'amortized' && interestModelType === 'variable' ? referenceRateMargin : undefined,
            monthlyPayment: debtType === 'amortized' ? monthlyPayment || undefined : undefined,
            installmentAmount: debtType === 'fixed-installment' ? installmentAmount || undefined : undefined,
            totalInstallments: debtType === 'fixed-installment' ? totalInstallments || undefined : undefined,
        };
        await save(() => debt ? updateDebt(debt.id, debtEditPatch(debt, payload)) : createDebt(payload), debt ? 'Debt updated successfully' : 'Debt created successfully');
    };

    useDialogDraft({ name, description, currency, debtType, initialPrincipal, startDate, interestModelType, fixedInterestRate, referenceRateMargin, monthlyPayment, installmentAmount, totalInstallments });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            {!debt && <Message severity="info" text="Enter the loan balance and repayment terms to project how much you will owe each month." className="w-full" />}
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-name`} className="font-medium text-sm">Name</label>
                <InputText id={`${uid}-name`} placeholder="e.g., Home Mortgage" value={name} onChange={(e) => setName(e.target.value)} />
                <HelpTip text="A descriptive name for this debt." />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputTextarea id={`${uid}-description-optional`} placeholder="Additional notes about this debt" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
            </div>

            <CurrencyField value={currency} onChange={setCurrency} recorded={current?.latestSnapshot || current?.extraPayments.length ? current.currency : undefined} />

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-debt-type`} className="font-medium text-sm">Debt Type</label>
                <Dropdown inputId={`${uid}-debt-type`} value={debtType} onChange={(e) => { if (e.value !== null) setDebtType(e.value); }} options={DEBT_TYPES} optionLabel="label" optionValue="value" />
                <HelpTip text={debtType === 'amortized'
                    ? 'An amortized loan calculates interest on the remaining balance each month. Your monthly payment stays the same, but the interest/principal split changes over time.'
                    : 'A fixed installment debt is repaid in equal payments of a set amount, without interest calculations. Common for buy-now-pay-later or interest-free plans.'} />
            </div>

            {opening && current && <RecordedBalance
                label={`Latest check-in · ${formatYearMonth(opening.yearMonth)} · ${formatCurrency(Math.abs(opening.actualBalance), current.currency)}`}
                hint="Use Monthly check-in to update the outstanding principal."
                onKeep={balanceConflict ? () => { setInitialPrincipal(debt.initialPrincipal); setError(''); } : undefined} />}
            {(!opening || balanceConflict) && (
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${uid}-initial-principal`} className="font-medium text-sm">Initial Principal</label>
                    <InputNumber inputId={`${uid}-initial-principal`} value={initialPrincipal} maxFractionDigits={editDecimals(debt?.initialPrincipal)}
                        onValueChange={(e) => setInitialPrincipal(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Balance at the start" />
                    <HelpTip text="The amount owed at the start of the selected month, before any payments." />
                </div>
            )}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-start-date`} className="font-medium text-sm">Start Date</label>
                <MonthPicker inputId={`${uid}-start-date`} value={startDate} onChange={setStartDate} placeholder="When did the debt start?" helpText="The month the debt originated or the first payment was due." />
            </div>

            {debtType === 'amortized' && (
                <>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-interest-model`} className="font-medium text-sm">Interest Model</label>
                        <Dropdown inputId={`${uid}-interest-model`} value={interestModelType} onChange={(e) => { if (e.value !== null) setInterestModelType(e.value); }} options={INTEREST_MODELS} optionLabel="label" optionValue="value" />
                        <HelpTip text="Fixed = the rate stays the same. Variable = the rate changes based on a reference rate (e.g., Euribor). None = no interest." />
                    </div>
                    {interestModelType === 'fixed' && (
                        <div className="flex flex-col gap-1">
                            <label htmlFor={`${uid}-fixed-interest-rate`} className="font-medium text-sm">Fixed Interest Rate</label>
                            <InputNumber inputId={`${uid}-fixed-interest-rate`} value={fixedInterestRate} onValueChange={(e) => setFixedInterestRate(e.value || 0)} suffix=" %" locale="fi-FI" minFractionDigits={1} maxFractionDigits={editDecimals(debt?.fixedInterestRate, 3)} placeholder="e.g. 3,5" />
                            <HelpTip text="The annual interest rate. E.g., 3.5% means you pay 3.5% of remaining balance per year." />
                        </div>
                    )}
                    {interestModelType === 'variable' && (
                        <div className="flex flex-col gap-1">
                            <label htmlFor={`${uid}-reference-rate-margin`} className="font-medium text-sm">Reference Rate Margin</label>
                            <InputNumber inputId={`${uid}-reference-rate-margin`} value={referenceRateMargin} onValueChange={(e) => setReferenceRateMargin(e.value || 0)} suffix=" %" locale="fi-FI" minFractionDigits={1} maxFractionDigits={editDecimals(debt?.referenceRateMargin, 3)} placeholder="e.g. 1,5" />
                            <HelpTip text="The margin added on top of the reference rate (e.g., Euribor + this margin = your actual rate). Set reference rates per month in the expanded details." />
                        </div>
                    )}
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-monthly-payment`} className="font-medium text-sm">Monthly Payment</label>
                        <InputNumber inputId={`${uid}-monthly-payment`} value={monthlyPayment} maxFractionDigits={editDecimals(debt?.monthlyPayment)} onValueChange={(e) => setMonthlyPayment(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Regular monthly payment" />
                        <HelpTip text="The fixed amount you pay each month (principal + interest). Check your loan agreement for this value." />
                    </div>
                </>
            )}

            {debtType === 'fixed-installment' && (
                <>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-installment-amount`} className="font-medium text-sm">Installment Amount</label>
                        <InputNumber inputId={`${uid}-installment-amount`} value={installmentAmount} maxFractionDigits={editDecimals(debt?.installmentAmount)} onValueChange={(e) => setInstallmentAmount(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Amount per installment" />
                        <HelpTip text="The fixed amount for each installment payment." />
                    </div>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={`${uid}-total-installments`} className="font-medium text-sm">Total Installments</label>
                        <InputNumber inputId={`${uid}-total-installments`} value={totalInstallments} onValueChange={(e) => setTotalInstallments(e.value || 0)} placeholder="e.g., 12" />
                        <HelpTip text={opening && current?.debtType === 'fixed-installment' && current.remainingInstallments != null
                            ? `Original count. The forecast uses ${current.remainingInstallments} remaining at the ${formatYearMonth(opening.yearMonth)} check-in. Update the remaining count in Monthly check-in.`
                            : "The total number of installment payments (e.g., 12 for a 12-month plan)."} />
                    </div>
                </>
            )}

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={debt ? 'Save Changes' : 'Create Debt'} icon={debt ? <MdCheck /> : <MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

function ReferenceRateForm({ debt, editing, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & {
    debt: DebtDetail; editing?: DebtReferenceRate;
}) {
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [yearMonth, setYearMonth] = useState(editing?.yearMonth ?? getCurrentYearMonth());
    const [rate, setRate] = useState<number | null>(editing?.rate ?? null);
    const matches = debt.referenceRates.filter(row => row.yearMonth === yearMonth);
    const previous = matches[0];
    const validPrevious = previous && Number.isFinite(previous.rate);
    const ambiguous = matches.length > 1 || (previous && !validPrevious);

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!isYearMonth(yearMonth)) { setError('Choose a month for the reference rate.'); return; }
        if (rate === null || !Number.isFinite(rate)) { setError('Enter a reference rate. Enter 0 for a zero rate.'); return; }
        if (ambiguous) { setError('Remove invalid or duplicate entries for this month before adding a rate.'); return; }
        const reviewed = previous ? { id: previous.id, rate: previous.rate } : null;
        await save(() => setReferenceRate(debt.id, yearMonth, rate, reviewed), previous ? 'Reference rate updated' : 'Reference rate added');
    };

    useDialogDraft({ yearMonth, rate });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {debt.name} · This rate applies from the selected month until the next entry.
            </p>
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                {editing ? <p className="font-medium">{formatYearMonth(editing.yearMonth)}</p> : (
                    <>
                        <label htmlFor={`${uid}-month`} className="font-medium text-sm">Month</label>
                        <MonthPicker inputId={`${uid}-month`} value={yearMonth} onChange={setYearMonth} placeholder="Select month" />
                    </>
                )}
                {ambiguous ? (
                    <p className="text-sm text-destructive">Remove invalid or duplicate entries for this month before adding a rate.</p>
                ) : validPrevious && (
                    <p role="status" className="text-sm text-muted-foreground">
                        Replacing the {formatYearMonth(yearMonth)} rate of {formatRate(previous.rate, 3)}.
                    </p>
                )}
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-rate`} className="font-medium text-sm">Rate</label>
                <InputNumber inputId={`${uid}-rate`} value={rate} onValueChange={(e) => setRate(e.value)} suffix=" %" locale="fi-FI" minFractionDigits={1} maxFractionDigits={editDecimals(editing?.rate, 3)} placeholder="e.g. 3,2" />
                <HelpTip text={rate == null
                    ? 'Enter the reference rate, such as Euribor. Zero and negative rates are allowed.'
                    : `With the ${formatRate(debt.referenceRateMargin ?? 0, 3)} margin, the annual rate is ${formatRate(rate + (debt.referenceRateMargin ?? 0), 3)}.`} />
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={previous ? "Replace Rate" : "Add Rate"} icon={previous ? <MdCheck /> : <MdAdd />} loading={isSaving} disabled={!!ambiguous} type="submit" />
            </div>
        </form>
    );
}

function paymentTiming(debt: DebtDetail, month: string, currentMonth: string) {
    if (month < debt.startDate) return 'Before the loan start';
    if (debt.latestSnapshot && month < debt.latestSnapshot.yearMonth) return 'Before the latest opening';
    return month > currentMonth ? 'Planned' : null;
}

function extraPaymentDetail(debt: DebtDetail, payment: DebtExtraPayment, currentMonth: string) {
    const month = debtPaymentMonth(payment.date);
    const date = !month ? 'Invalid date' : payment.date === month ? formatYearMonth(month) : formatDate(payment.date);
    const status = !month || !Number.isFinite(payment.amount) || payment.amount <= 0
        ? 'Excluded from forecast' : paymentTiming(debt, month, currentMonth);
    const note = payment.description || payment.note;
    return [date, status, typeof note === 'string' ? note : null].filter(Boolean).join(' · ');
}

function ExtraPaymentForm({ debt, isSaving, onSavingChange, onSave, onCancel }: FormCallbacks & { debt: DebtDetail }) {
    const { id: debtId, currency } = debt;
    const currentMonth = getCurrentYearMonth();
    const uid = useId();
    const { error, setError, save } = useEntitySave({ isSaving, onSavingChange, onSave });
    const [date, setDate] = useState(debt.startDate > currentMonth ? debt.startDate : currentMonth);
    const openingMonth = debt.latestSnapshot?.yearMonth;
    const historical = openingMonth && date >= debt.startDate && date < openingMonth;
    const planned = date > currentMonth;
    const [amount, setAmount] = useState(0);
    const [description, setDescription] = useState('');

    const handleSubmit = async () => {
        if (isSaving) return;
        if (!isYearMonth(date)) { setError('Choose a payment month.'); return; }
        if (amount <= 0) { setError('Enter an amount greater than zero.'); return; }
        if (date < debt.startDate) { setError('Choose a month on or after the loan start.'); return; }
        await save(() => createExtraPayment(debtId, { date, amount, currency, description: description || undefined }),
            planned ? 'Extra payment planned' : 'Extra payment recorded');
    };

    useDialogDraft({ date, amount, description });
    const onFormSubmit = useFormSubmit(handleSubmit, { disabled: isSaving });

    return (
        <form className="space-y-4" onSubmit={onFormSubmit} noValidate>
            <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {debt.name} · {currency}. Add the outgoing payment in Cashflow separately to include it in your cash forecast.
            </p>
            {error && <Message severity="error" text={error} className="w-full" />}

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-date`} className="font-medium text-sm">Date</label>
                <MonthPicker inputId={`${uid}-date`} value={date} onChange={setDate} placeholder="Payment month"
                    helpText={`Choose ${formatYearMonth(debt.startDate)} or later.`} />
                {historical && (
                    <p role="status" className="text-sm text-muted-foreground">
                        History only. This payment predates the {formatYearMonth(openingMonth)} opening and won’t reduce it again.
                    </p>
                )}
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-amount`} className="font-medium text-sm">Amount</label>
                <InputNumber inputId={`${uid}-amount`} value={amount} onValueChange={(e) => setAmount(e.value || 0)} mode="currency" currency={currency} locale="fi-FI" placeholder="Extra amount paid" />
            </div>

            <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-description-optional`} className="font-medium text-sm">Description (optional)</label>
                <InputText id={`${uid}-description-optional`} placeholder="e.g., Year-end bonus payment" value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>

            <div className="flex justify-end gap-2 pt-4">
                <Button type="button" label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={isSaving} />
                <Button label={planned ? "Plan Payment" : "Add Payment"} icon={<MdAdd />} loading={isSaving} type="submit" />
            </div>
        </form>
    );
}

// ──────────────────────────────────────────────────
// Main Entity List Drawer
// ──────────────────────────────────────────────────

type FormState =
    | { kind: 'none' }
    | { kind: 'account'; account: CashAccountDetail | null }
    | { kind: 'investment'; investment: InvestmentDetail | null }
    | { kind: 'contribution'; investmentId: string; contribution: InvestmentContribution | null; currency: Currency }
    | { kind: 'receivable'; receivable: ReceivableDetail | null }
    | { kind: 'repayment'; receivable: ReceivableDetail }
    | { kind: 'debt'; debt: DebtDetail | null }
    | { kind: 'referenceRate'; debt: DebtDetail; editing?: DebtReferenceRate }
    | { kind: 'extraPayment'; debt: DebtDetail };

/** "€1 234,50 · From your bank, 24.12.2026" — the number the Cash tile adds up. */
function cashSubtitle(account: FinancialAccount, balance: CashBalance): string {
    const origin =
        balance.source === 'bank'
            ? `From your bank, ${formatDate(balance.asOf)}`
            : balance.source === 'check-in'
              ? `Check-in, ${formatYearMonth(balance.asOf)}`
              : `Starting balance, ${formatYearMonth(balance.asOf)}`;
    return `${formatCurrency(balance.amount, account.currency)} · ${origin}`;
}

function newEntityForm(category: EntityCategory): FormState {
    switch (category) {
        case 'cash': return { kind: 'account', account: null };
        case 'investments': return { kind: 'investment', investment: null };
        case 'receivables': return { kind: 'receivable', receivable: null };
        case 'debts': return { kind: 'debt', debt: null };
    }
}

type DrawerDetails =
    | { category: 'cash'; items: CashAccountDetail[] }
    | { category: 'investments'; items: InvestmentDetail[] }
    | { category: 'receivables'; items: ReceivableDetail[] }
    | { category: 'debts'; items: DebtDetail[] };

async function readDetails(category: EntityCategory): Promise<DrawerDetails | null> {
    switch (category) {
        case 'cash': {
            const result = await getCashAccountDetails();
            return result.success && result.data ? { category, items: result.data } : null;
        }
        case 'investments': {
            const result = await getInvestmentDetails();
            return result.success && result.data ? { category, items: result.data } : null;
        }
        case 'receivables': {
            const result = await getReceivableDetails();
            return result.success && result.data ? { category, items: result.data } : null;
        }
        case 'debts': {
            const result = await getDebtDetails();
            return result.success && result.data ? { category, items: result.data } : null;
        }
    }
}

function editForm(details: DrawerDetails, id: string): FormState | null {
    switch (details.category) {
        case 'cash': {
            const account = details.items.find(row => row.id === id);
            return account ? { kind: 'account', account } : null;
        }
        case 'investments': {
            const investment = details.items.find(row => row.id === id);
            return investment ? { kind: 'investment', investment } : null;
        }
        case 'receivables': {
            const receivable = details.items.find(row => row.id === id);
            return receivable ? { kind: 'receivable', receivable } : null;
        }
        case 'debts': {
            const debt = details.items.find(row => row.id === id);
            return debt ? { kind: 'debt', debt } : null;
        }
    }
}

function debtProgress(debt: DebtDetail, month: string) {
    const { referenceRates, extraPayments, latestSnapshot, principalBase } = debt;
    const rows = calculateDebtAmortization(debt, referenceRates, extraPayments, debt.startDate, addMonths(month, 480), latestSnapshot);
    // A confirmed zero produces no schedule rows. Preserve that opening even
    // when an older imported debt still carries a positive starting balance.
    const anchor = resolveAnchor(debt.startDate, debt.initialPrincipal, latestSnapshot, true);
    return getDebtPayoffInfo({ ...debt, initialPrincipal: anchor.startBalance }, rows, {
        currentMonth: month, originalPrincipal: principalBase,
    });
}

const percent = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });

function debtSubtitle(debt: DebtDetail, month: string, simple: boolean, payoff?: ReturnType<typeof debtProgress>) {
    if (debt.startDate > month) return `Starts ${formatYearMonth(debt.startDate)}`;
    if (simple && payoff) {
        if (payoff.principalBase <= 0) return 'No balance remaining';
        return `Projected at month end · ${percent.format(displayPaidPercent(payoff))} % paid off`;
    }
    const source = debt.latestSnapshot && debt.latestSnapshot.yearMonth >= debt.startDate
        && Math.abs(debt.latestSnapshot.actualBalance) === debt.initialPrincipal
        ? `Check-in, ${formatYearMonth(debt.latestSnapshot.yearMonth)}` : 'Recorded principal';
    const terms = debt.debtType === 'fixed-installment' ? 'Fixed installment'
        : debt.interestModelType === 'variable' ? 'Variable rate' : debt.interestModelType === 'fixed' ? 'Fixed rate' : 'No interest';
    return `${formatCurrency(debt.initialPrincipal, debt.currency)} · ${source} · ${terms}`;
}

export function EntityListDrawer(props: EntityListDrawerProps) {
    // Overview retains the drawer between openings. A different category or
    // search request gets its own list, archive filter and edit state.
    return <EntityDrawer key={`${props.category}:${props.editEntityId ?? ''}:${!!props.createOnly}`} {...props} />;
}

function EntityDrawer({ visible, category, onClose, onRefresh = notifyDataChanged, editEntityId, createOnly = false }: EntityListDrawerProps) {
    const config = categoryConfig[category];
    const toast = useToast();
    const announceDeleted = useUndoToast();
    const isSimple = useAppContext()?.displayMode === 'simple';
    const title = category === 'receivables' ? plainTerm('receivables', isSimple) : config.title;
    const [showArchived, setShowArchived] = useState(false);
    const [listForm, setFormState] = useState<FormState>({ kind: 'none' });
    const formState = createOnly ? newEntityForm(category) : listForm;
    const [isSaving, onSavingChange] = useState(false);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const fetchRequest = useRef<symbol | null>(null);
    const [details, setDetails] = useState<DrawerDetails | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [missingTarget, setMissingTarget] = useState(false);
    const pendingEdit = useRef(editEntityId);
    const sectionId = useId();
    const currentMonth = getCurrentYearMonth();
    const progressTarget = isSimple ? null : expandedId;
    const progress = useMemo(() => {
        const byId = new Map<string, ReturnType<typeof debtProgress>>();
        if (!visible || details?.category !== 'debts' || (!isSimple && !progressTarget)) return byId;
        for (const debt of details.items) {
            if (!!debt.isArchived !== showArchived || (!isSimple && debt.id !== progressTarget)) continue;
            byId.set(debt.id, debtProgress(debt, currentMonth));
        }
        return byId;
    }, [details, currentMonth, isSimple, progressTarget, showArchived, visible]);

    const fetchData = useCallback(async () => {
        const request = Symbol();
        fetchRequest.current = request;
        const next = await readDetails(category).catch(() => null);
        if (request !== fetchRequest.current) return;
        setLoadFailed(!next);
        if (!next) return;
        setDetails(next);
        if (pendingEdit.current) {
            const form = editForm(next, pendingEdit.current);
            setMissingTarget(!form);
            if (form) setFormState(previous => previous.kind === 'none' ? form : previous);
            pendingEdit.current = undefined;
        }
    }, [category]);

    useEffect(() => {
        if (!visible || createOnly) return;
        let active = true;
        queueMicrotask(() => { if (active) void fetchData(); });
        return () => { active = false; fetchRequest.current = null; };
    }, [visible, createOnly, fetchData]);

    // The form holds the row captured at open. Refreshing the list beneath
    // it keeps Cancel current without replacing any draft field.
    useDataRefresh(() => {
        if (visible && !createOnly) return fetchData();
    });

    const handleFormSave = () => {
        if (createOnly) {
            onClose();
            onRefresh();
            return;
        }
        if ((formState.kind === 'account' && !formState.account)
            || (formState.kind === 'investment' && !formState.investment)
            || (formState.kind === 'receivable' && !formState.receivable)
            || (formState.kind === 'debt' && !formState.debt)) setShowArchived(false);
        setFormState({ kind: 'none' });
        onRefresh();
    };

    const handleFormCancel = () => {
        if (isSaving) return;
        if (createOnly) onClose();
        else setFormState({ kind: 'none' });
    };
    const formCallbacks = { isSaving, onSavingChange, onSave: handleFormSave, onCancel: handleFormCancel };

    const handleArchive = async (id: string, archive: boolean) => {
        try {
            let result;
            switch (category) {
                case 'cash': result = await updateAccount(id, { isArchived: archive }); break;
                case 'investments': result = await updateInvestmentAccount(id, { isArchived: archive }); break;
                case 'receivables': result = await updateReceivable(id, { isArchived: archive }); break;
                case 'debts': result = await updateDebt(id, { isArchived: archive }); break;
            }
            if (result?.success) {
                toast.success('Success', archive ? 'Archived successfully' : 'Restored successfully');
                onRefresh();
            } else {
                toast.error(archive ? 'Could not archive' : 'Could not restore', result?.error ?? 'Please try again.');
            }
        } catch (err) {
            console.error('Archive failed:', err);
            toast.error('Error', 'Failed to update archive status');
        }
    };

    const runDelete = async (id: string, name: string) => {
        try {
            let result;
            switch (category) {
                case 'cash': result = await deleteAccountAction(id); break;
                case 'investments': result = await deleteInvestmentAccount(id); break;
                case 'receivables': result = await deleteReceivableAction(id); break;
                case 'debts': result = await deleteDebtAction(id); break;
            }
            if (result?.success) {
                announceDeleted(name, result.data?.undoId);
                onRefresh();
            } else {
                toast.error('Could not delete', result?.error ?? 'Please try again.');
            }
        } catch (err) {
            console.error('Delete failed:', err);
            toast.error('Failed to delete');
        }
    };

    const handleDelete = (id: string, name: string) => {
        confirmDialog({
            header: `Delete ${name}?`,
            message: 'You can undo it for 24 hours. To only hide it, archive it instead.',
            icon: <UiWarningIcon size={16}/>,
            acceptLabel: 'Delete',
            rejectLabel: 'Cancel',
            severity: 'danger',
            accept: () => { void runDelete(id, name); },
        });
    };

    const runDeleteSubEntity = async (parentId: string, subId: string, subType: 'contribution' | 'repayment' | 'referenceRate' | 'extraPayment') => {
        try {
            let result;
            switch (subType) {
                case 'contribution': result = await deleteContribution(parentId, subId); break;
                case 'repayment': result = await deleteRepaymentAction(parentId, subId); break;
                case 'referenceRate': result = await deleteReferenceRateAction(parentId, subId); break;
                case 'extraPayment': result = await deleteExtraPaymentAction(parentId, subId); break;
            }
            if (result?.success) {
                const label = SUB_ENTITY_LABELS[subType];
                announceDeleted(label[0].toUpperCase() + label.slice(1), result.data?.undoId);
                onRefresh();
            } else {
                toast.error('Could not delete', result?.error ?? 'Please try again.');
            }
        } catch (err) {
            console.error('Delete sub-entity failed:', err);
            toast.error('Failed to delete');
        }
    };

    const SUB_ENTITY_LABELS = {
        contribution: 'contribution',
        repayment: 'repayment',
        referenceRate: 'rate entry',
        extraPayment: 'extra payment',
    } as const;

    const handleDeleteSubEntity = (parentId: string, subId: string, subType: 'contribution' | 'repayment' | 'referenceRate' | 'extraPayment') => {
        confirmDialog({
            header: `Delete this ${SUB_ENTITY_LABELS[subType]}?`,
            message: 'You can undo it for 24 hours.',
            icon: <UiWarningIcon size={16}/>,
            acceptLabel: 'Delete',
            rejectLabel: 'Cancel',
            severity: 'danger',
            accept: () => { void runDeleteSubEntity(parentId, subId, subType); },
        });
    };

    const renderEmpty = () => (
        <div className="text-center py-12 opacity-50">
            <span className={`text-4xl mb-4 block ${config.color}`}>{config.icon}</span>
            <p className="mb-4">{showArchived ? `No archived ${title.toLowerCase()}` : `No ${title.toLowerCase()} yet`}</p>
        </div>
    );

    const renderItems = (data: DrawerDetails) => {
        switch (data.category) {
            case 'cash': {
                const items = data.items.filter(a => showArchived ? a.isArchived : !a.isArchived);
                if (items.length === 0) return renderEmpty();
                return items.map(a => (
                    <ItemCard key={a.id} name={a.name}
                        subtitle={cashSubtitle(a, a.balance)}
                        tags={a.isArchived ? [{ label: 'Archived', severity: 'warning' as const }] : []}
                        onEdit={() => setFormState({ kind: 'account', account: a })}
                        onArchive={() => handleArchive(a.id, !a.isArchived)} isArchived={a.isArchived}
                        onDelete={() => handleDelete(a.id, a.name)}
                    />
                ));
            }
            case 'investments': {
                const items = data.items.filter(i => showArchived ? i.isArchived : !i.isArchived);
                if (items.length === 0) return renderEmpty();
                return items.map(inv => {
                    const invContribs = inv.contributions;
                    const isExpanded = expandedId === inv.id;
                    return (
                        <div key={inv.id}>
                            <ItemCard name={inv.name}
                                subtitle={`${formatCurrency(inv.currentValuation ?? inv.startingValuation, inv.currency)} · ${formatRate(inv.annualGrowthRate, 3)} annual`}
                                tags={inv.isArchived ? [{ label: 'Archived', severity: 'warning' as const }] : []}
                                onEdit={() => setFormState({ kind: 'investment', investment: inv })}
                                onArchive={() => handleArchive(inv.id, !inv.isArchived)} isArchived={inv.isArchived}
                                onDelete={() => handleDelete(inv.id, inv.name)}
                                onExpand={() => setExpandedId(isExpanded ? null : inv.id)} isExpanded={isExpanded} expandedSectionId={sectionId} expandLabel="Contributions"
                            />
                            {isExpanded && (
                                <div id={sectionId} className="animate-fade-in">
                                <SubEntityList
                                    title="Contributions and withdrawals"
                                    items={invContribs.map(c => ({ id: c.id, label: `${c.type === 'contribution' ? '+' : '-'}${formatCurrency(c.amount, inv.currency)}`, detail: contributionDetail(c), inactive: !c.isActive }))}
                                    onAdd={inv.isArchived ? undefined : () => setFormState({ kind: 'contribution', investmentId: inv.id, contribution: null, currency: inv.currency })}
                                    onEditItem={inv.isArchived ? undefined : (subId) => { const c = invContribs.find(x => x.id === subId); if (c) setFormState({ kind: 'contribution', investmentId: inv.id, contribution: c, currency: inv.currency }); }}
                                    onDeleteItem={(subId) => handleDeleteSubEntity(inv.id, subId, 'contribution')}
                                    addLabel="Add Contribution"
                                />
                                </div>
                            )}
                        </div>
                    );
                });
            }
            case 'receivables': {
                const items = data.items.filter(r => showArchived ? r.isArchived : !r.isArchived);
                if (items.length === 0) return renderEmpty();
                return items.map(rec => {
                    const isExpanded = expandedId === rec.id;
                    const startIsValid = isYearMonth(rec.startDate);
                    const canRecord = !rec.isArchived && startIsValid && rec.startDate <= currentMonth;
                    return (
                        <div key={rec.id} className="space-y-2">
                            <ItemCard name={rec.name}
                                subtitle={describeReceivableBalance(rec, currentMonth)}
                                tags={rec.isArchived ? [{ label: 'Archived', severity: 'warning' as const }] : []}
                                onEdit={() => setFormState({ kind: 'receivable', receivable: rec })}
                                onArchive={() => handleArchive(rec.id, !rec.isArchived)} isArchived={rec.isArchived}
                                onDelete={() => handleDelete(rec.id, rec.name)}
                                onExpand={() => setExpandedId(isExpanded ? null : rec.id)} isExpanded={isExpanded} expandedSectionId={sectionId} expandLabel="Repayments"
                            />
                            {canRecord && (
                                <Button label="Record repayment" icon={<MdAdd />} outlined className="min-h-11"
                                    aria-label={`Record repayment for ${rec.name}`}
                                    onClick={() => setFormState({ kind: 'repayment', receivable: rec })} />
                            )}
                            {!rec.isArchived && !startIsValid && (
                                <p className="text-sm text-muted-foreground">Correct the start month to record a repayment.</p>
                            )}
                            {isExpanded && (
                                <section id={sectionId} className="space-y-1 border-l surface-border pl-3">
                                    <h4 className="text-sm font-medium">Repayments</h4>
                                    {rec.repayments.length ? (
                                        <ul className="space-y-1">
                                            {rec.repayments.map(repayment => {
                                                const amount = formatCurrency(repayment.amount, rec.currency);
                                                const month = isYearMonth(repayment.date) ? formatYearMonth(repayment.date) : repayment.date;
                                                const status = repayment.date > currentMonth ? 'Future-dated'
                                                    : rec.openingMonth && repayment.date < rec.openingMonth ? 'History only'
                                                        : null;
                                                return (
                                                    <li key={repayment.id} className="flex items-center justify-between gap-2 rounded-md p-2 text-sm surface-ground">
                                                        <div className="min-w-0 [overflow-wrap:anywhere]">
                                                            <p>{amount}</p>
                                                            <p className="text-muted-foreground">{month}{status && ` · ${status}`}{repayment.description && ` · ${repayment.description}`}</p>
                                                        </div>
                                                        <Button icon={<MdDelete />} text severity="danger" className="min-h-11 min-w-11 shrink-0"
                                                            aria-label={`Delete ${amount} repayment from ${month}`}
                                                            onClick={() => handleDeleteSubEntity(rec.id, repayment.id, 'repayment')} />
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    ) : <p className="text-sm text-muted-foreground">No repayments recorded.</p>}
                                </section>
                            )}
                        </div>
                    );
                });
            }
            case 'debts': {
                const items = data.items.filter(d => showArchived ? d.isArchived : !d.isArchived);
                if (items.length === 0) return renderEmpty();
                return items.map(debt => {
                    const isExpanded = expandedId === debt.id;
                    const payoff = progress.get(debt.id);
                    const variable = debt.debtType === 'amortized' && debt.interestModelType === 'variable';
                    const subtitle = debtSubtitle(debt, currentMonth, isSimple, payoff);
                    return (
                        <div key={debt.id}>
                            <ItemCard name={debt.name}
                                subtitle={subtitle}
                                tags={debt.isArchived ? [{ label: 'Archived', severity: 'warning' as const }] : []}
                                onEdit={() => setFormState({ kind: 'debt', debt })}
                                onArchive={() => handleArchive(debt.id, !debt.isArchived)} isArchived={debt.isArchived}
                                onDelete={() => handleDelete(debt.id, debt.name)}
                                onExpand={() => setExpandedId(isExpanded ? null : debt.id)} isExpanded={isExpanded} expandedSectionId={sectionId} expandLabel="Details"
                            />
                            {isExpanded && (
                                <div id={sectionId} className="animate-fade-in mt-2 mb-3 space-y-2">
                                    {payoff && <DebtProgressCard debt={debt} payoffInfo={payoff} isSimpleMode={isSimple} currentMonth={currentMonth} />}
                                    {(variable || debt.referenceRates.length > 0) && (
                                        <SubEntityList title={variable ? 'Reference Rates' : 'Reference Rates · Inactive'}
                                            items={debt.referenceRates.map(r => ({
                                                id: r.id, label: Number.isFinite(r.rate) ? formatRate(r.rate, 3) : 'Invalid rate',
                                                detail: isYearMonth(r.yearMonth) ? formatYearMonth(r.yearMonth) : 'Invalid month',
                                            }))}
                                            onAdd={variable && !debt.isArchived ? () => setFormState({ kind: 'referenceRate', debt }) : undefined}
                                            onEditItem={variable && !debt.isArchived ? id => {
                                                const editing = debt.referenceRates.find(rate => rate.id === id);
                                                if (editing && isYearMonth(editing.yearMonth) && Number.isFinite(editing.rate)) {
                                                    setFormState({ kind: 'referenceRate', debt, editing });
                                                } else toast.error('Remove the invalid entry before adding a replacement.');
                                            } : undefined}
                                            onDeleteItem={(subId) => handleDeleteSubEntity(debt.id, subId, 'referenceRate')}
                                            addLabel="Add Rate"
                                        />
                                    )}
                                    <SubEntityList title="Extra Payments"
                                        items={debt.extraPayments.map(p => ({
                                            id: p.id, label: Number.isFinite(p.amount) ? formatCurrency(p.amount, debt.currency) : 'Invalid amount',
                                            detail: extraPaymentDetail(debt, p, currentMonth),
                                        }))}
                                        onAdd={debt.isArchived ? undefined : () => setFormState({ kind: 'extraPayment', debt })}
                                        onDeleteItem={(subId) => handleDeleteSubEntity(debt.id, subId, 'extraPayment')}
                                        addLabel="Add Payment"
                                    />
                                </div>
                            )}
                        </div>
                    );
                });
            }
        }
    };

    const openCreateForm = () => setFormState(newEntityForm(category));

    const formTitle = (() => {
        switch (formState.kind) {
            case 'account': return formState.account ? 'Edit Account' : 'New Account';
            case 'investment': return formState.investment ? 'Edit Investment' : 'New Investment';
            case 'contribution': return formState.contribution ? 'Edit Contribution' : 'New Contribution';
            case 'receivable': return formState.receivable ? 'Edit Receivable' : 'New Receivable';
            case 'repayment': return 'Record repayment';
            case 'debt': return formState.debt ? 'Edit Debt' : 'New Debt';
            case 'referenceRate': return formState.editing ? 'Edit Reference Rate' : 'Add Reference Rate';
            case 'extraPayment': return 'Add Extra Payment';
            default: return '';
        }
    })();

    const sidebarHeader = (
        <div className="flex items-center gap-3">
            <span className={`text-xl ${config.color} flex items-center`}>{config.icon}</span>
            <span className="text-lg font-semibold">{title}</span>
        </div>
    );

    return (
        <>
            <Sidebar
                visible={visible && !createOnly}
                suspended={formState.kind !== 'none'}
                onHide={onClose}
                position="right"
                header={sidebarHeader}
                className="w-[28rem]"
                modal
                dismissable
            >
                {/* Category description */}
                <p className="text-sm text-muted-foreground mb-4">{config.description}</p>

                {/* Toolbar */}
                <div className="flex items-center justify-between mb-4">
                    <Button label={showArchived ? 'Active' : 'Archived'} icon={showArchived ? <MdVisibility /> : <MdVisibilityOff />} severity="secondary" text size="small" onClick={() => setShowArchived(!showArchived)} />
                    <Button label="Add" icon={<MdAdd />} size="small" onClick={openCreateForm} />
                </div>

                {loadFailed && (
                    <LoadError what={`your ${config.title.toLowerCase()}`} stale={details !== null} onRetry={fetchData} className="mb-3" />
                )}
                {missingTarget && (
                    <AlertBanner severity="info" onDismiss={() => setMissingTarget(false)} className="mb-3">
                        The selected item is no longer available.
                    </AlertBanner>
                )}
                {!details && !loadFailed && <DelayedSpinner />}
                {details && <div className="space-y-3">{renderItems(details)}</div>}
            </Sidebar>

            {/* Form Dialog */}
            <Dialog header={formTitle} visible={visible && formState.kind !== 'none'} onHide={handleFormCancel} style={{ width: '500px' }} modal closable={!isSaving} closeOnEscape={!isSaving}>
                <fieldset disabled={isSaving} aria-busy={isSaving} className="min-w-0">
                    {formState.kind === 'account' && <AccountForm account={formState.account}
                        current={details?.category === 'cash' ? details.items.find(row => row.id === formState.account?.id) : undefined}
                        {...formCallbacks} />}
                    {formState.kind === 'investment' && <InvestmentForm investment={formState.investment}
                        current={details?.category === 'investments' ? details.items.find(row => row.id === formState.investment?.id) : undefined}
                        {...formCallbacks} />}
                    {formState.kind === 'contribution' && <ContributionForm investmentId={formState.investmentId} contribution={formState.contribution} currency={formState.currency} {...formCallbacks} />}
                    {formState.kind === 'receivable' && <ReceivableForm receivable={formState.receivable}
                        current={details?.category === 'receivables' ? details.items.find(row => row.id === formState.receivable?.id) : undefined}
                        {...formCallbacks} />}
                    {formState.kind === 'repayment' && <RepaymentForm receivable={formState.receivable} {...formCallbacks} />}
                    {formState.kind === 'debt' && <DebtForm debt={formState.debt}
                        current={details?.category === 'debts' ? details.items.find(row => row.id === formState.debt?.id) : undefined}
                        {...formCallbacks} />}
                    {formState.kind === 'referenceRate' && <ReferenceRateForm debt={formState.debt} editing={formState.editing} {...formCallbacks} />}
                    {formState.kind === 'extraPayment' && <ExtraPaymentForm debt={formState.debt} {...formCallbacks} />}
                </fieldset>
            </Dialog>
        </>
    );
}
