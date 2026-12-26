'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { useState, useEffect, useCallback, useRef, useId } from 'react';
import { MdAccountBalanceWallet, MdArrowBack, MdArrowForward, MdCheck, MdError } from 'react-icons/md';
import { requestConfirmation } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Steps } from '@/components/ui/steps';
import { editDecimals, InputNumber } from '@/components/ui/input-number';
import { Dropdown } from '@/components/ui/dropdown';
import { Card } from '@/components/ui/card';
import { Tag } from '@/components/ui/tag';
import { ProgressSpinner } from '@/components/ui/progress-spinner';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadError } from '@/components/ui/load-error';
import { useTheme } from '@/components/providers/theme-provider';
import { useToast } from '@/components/providers/toast-provider';
import { formatCurrency, formatDate, formatYearMonth, MONTHS } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { getCheckInEntities, getCheckInExpected, saveMonthlyCheckIn } from '@/lib/actions/check-in';
import { isYearMonth } from '@/lib/safe-id';
import { snapshotEntityKey } from '@/lib/latest-snapshots';
import { useAppContext } from '@/components/layout/app-layout';
import { dismissCheckInNotifications } from '@/lib/checkin-notifications';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { CheckInEntities, CheckInEntry, CheckInEstimate, EntityType, Currency, InstallmentBaseline } from '@/types';

interface ReconcileWizardProps {
    visible: boolean;
    onHide: () => void;
    onComplete?: () => void;
    initialYearMonth?: string;
}

interface EntityRow {
    entityType: EntityType;
    entityId: string;
    name: string;
    currency: Currency;
    expectedBalance: number | null;
    historyOnly?: boolean;
    actualBalance: number | null;
    variance: number;
    // Debt-specific reconciliation fields
    installmentBaseline?: InstallmentBaseline;
    projectedInstallments?: number;
    remainingInstallments?: number | null;
    installmentAmount?: number | null;
}

// Short labels so all three steps fit the width on a phone (each Steps item is
// flex:1 with a nowrap title — long labels overflow their slot and clip).
const WIZARD_STEPS = [
    { label: 'Month' },
    { label: 'Balances' },
    { label: 'Review' },
];

const ENTITY_KINDS: { type: EntityType; title: string; one: string; many: string }[] = [
    { type: 'cash-account', title: 'Cash accounts', one: 'cash account', many: 'cash accounts' },
    { type: 'investment', title: 'Investments', one: 'investment', many: 'investments' },
    { type: 'receivable', title: 'Owed to you', one: 'thing owed to you', many: 'things owed to you' },
    { type: 'debt', title: 'Debts', one: 'debt', many: 'debts' },
];

// Keep the closing animation, but start each opening with its own month, requests and draft.
export function ReconcileWizard(props: ReconcileWizardProps) {
    const [wasVisible, setWasVisible] = useState(props.visible);
    const [opening, setOpening] = useState(0);
    if (wasVisible !== props.visible) {
        setWasVisible(props.visible);
        if (props.visible) setOpening(n => n + 1);
    }
    return <CheckInForm key={opening} {...props} />;
}

function emptyBalances(data: CheckInEntities): EntityRow[] {
    const row = (entityType: EntityType, item: { id: string; name: string; currency: Currency }): EntityRow => ({
        entityType, entityId: item.id, name: item.name, currency: item.currency,
        expectedBalance: null, actualBalance: null, variance: 0,
    });
    return [
        ...data.accounts.map(item => row('cash-account', item)),
        ...data.investments.map(item => row('investment', item)),
        ...data.receivables.map(item => row('receivable', item)),
        ...data.debts.map(item => row('debt', item)),
    ];
}

function estimatedRow(item: EntityRow, estimate?: CheckInEstimate): EntityRow {
    const amount = estimate?.expected ?? null;
    const terms = estimate?.installmentBaseline;
    return {
        ...item, expectedBalance: amount, actualBalance: amount, variance: 0,
        installmentBaseline: terms,
        projectedInstallments: estimate?.remainingInstallments,
        remainingInstallments: estimate?.remainingInstallments,
        installmentAmount: terms?.installmentAmount,
        historyOnly: estimate?.historyOnly,
    };
}

function installmentError(row: EntityRow): string | null {
    if (!row.installmentBaseline || row.actualBalance === null) return null;
    if (row.remainingInstallments == null || !Number.isInteger(row.remainingInstallments) || row.remainingInstallments < 0) {
        return 'Enter a whole number of remaining installments, including zero if none are left.';
    }
    if (row.installmentAmount !== row.installmentBaseline.installmentAmount && !(row.installmentAmount && row.installmentAmount > 0)) {
        return 'Enter an installment amount greater than zero.';
    }
    return null;
}

function InstallmentFields({ row, simple, disabled, onChange }: {
    row: EntityRow;
    simple: boolean;
    disabled: boolean;
    onChange: (field: 'remainingInstallments' | 'installmentAmount', value: number | null) => void;
}) {
    const uid = useId();
    const issue = installmentError(row);
    const fields = (
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <div className="min-w-0">
                <label htmlFor={`${uid}-count`} className="mb-1 block text-sm">Remaining Installments</label>
                <InputNumber inputId={`${uid}-count`} value={row.remainingInstallments}
                    onValueChange={event => onChange('remainingInstallments', event.value)}
                    locale="fi-FI" min={0} maxFractionDigits={0} className="w-full" disabled={disabled} />
            </div>
            <div className="min-w-0">
                <label htmlFor={`${uid}-amount`} className="mb-1 block text-sm">Installment Amount</label>
                <InputNumber inputId={`${uid}-amount`} value={row.installmentAmount}
                    onValueChange={event => onChange('installmentAmount', event.value)}
                    maxFractionDigits={editDecimals(row.installmentBaseline?.installmentAmount)}
                    mode="currency" currency={row.currency} locale="fi-FI" min={0} className="w-full" disabled={disabled} />
            </div>
        </div>
    );
    return (
        <div className="mt-3 border-t border-border pt-3 text-sm [overflow-wrap:anywhere]">
            <p className="text-muted-foreground">Projected installments remaining at opening · {row.projectedInstallments}</p>
            {simple ? (
                <details>
                    <summary className="min-h-11 cursor-pointer py-3 font-medium text-primary">Check payment details</summary>
                    {fields}
                </details>
            ) : fields}
            {issue ? (
                <div role="alert" className="mt-2">
                    <p className="text-destructive">{issue}</p>
                    <Button type="button" text label="Use suggested terms" disabled={disabled} onClick={() => {
                        onChange('remainingInstallments', row.projectedInstallments ?? null);
                        onChange('installmentAmount', row.installmentBaseline?.installmentAmount ?? null);
                    }} />
                </div>
            ) : row.actualBalance != null && row.actualBalance > 0 && (!row.remainingInstallments || !row.installmentAmount) ? (
                <p className="mt-2 text-muted-foreground">There is a balance left but no regular payment to project. Check the count and amount.</p>
            ) : null}
        </div>
    );
}

function CheckInForm({
    visible,
    onHide,
    onComplete,
    initialYearMonth,
}: ReconcileWizardProps) {
    const uid = useId();
    const { theme } = useTheme();
    const isDark = theme === 'dark';
    const appContext = useAppContext();
    const [isSimple] = useState(appContext?.displayMode === 'simple');
    const [currentMonth] = useState(getCurrentYearMonth);
    const [openingMonth] = useState(() => !isSimple && isYearMonth(initialYearMonth) && initialYearMonth <= currentMonth
        ? initialYearMonth : currentMonth);

    const [activeStep, setActiveStep] = useState(0);
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const [conflictingDebtId, setConflictingDebtId] = useState<string>();
    const [loadFailed, setLoadFailed] = useState(false);

    const [selectedYearMonth, setSelectedYearMonth] = useState(openingMonth);
    const [selectedYear, selectedMonth] = selectedYearMonth.split('-').map(Number);
    const [currentYear, currentMonthNumber] = currentMonth.split('-').map(Number);
    const [draftMonth, setDraftMonth] = useState<string>();
    const [rows, setRows] = useState<EntityRow[]>([]);
    const [entities, setEntities] = useState<EntityRow[]>([]);
    const [baseline, setBaseline] = useState<EntityRow[]>([]);
    const toast = useToast();
    const request = useRef<symbol | null>(null);
    const busy = useRef(false);

    const loadBalances = useCallback(async (items: EntityRow[], month: string) => {
        const ticket = Symbol();
        request.current = ticket;
        busy.current = true;
        setIsLoading(true);
        setError('');
        const res = await getCheckInExpected(month).catch(() => null);
        if (request.current !== ticket) return;
        busy.current = false;
        setIsLoading(false);
        if (!res?.success || !res.data) {
            setError(res?.error || 'Could not load opening balances. Please try again.');
            return;
        }
        const expected = res.data;
        const next = items.map(item => estimatedRow(item, expected[snapshotEntityKey(item.entityType, item.entityId)]));
        setConflictingDebtId(undefined);
        setEntities(next);
        setBaseline(next);
        setDraftMonth(month);
        setActiveStep(1);
    }, []);

    const fetchEntities = useCallback(async () => {
        const ticket = Symbol();
        request.current = ticket;
        const res = await getCheckInEntities().catch(() => null);
        if (request.current !== ticket) return;
        if (!res?.success || !res.data) {
            setLoadFailed(true);
            setIsLoading(false);
            return;
        }
        const items = emptyBalances(res.data);
        setRows(items);
        if (isSimple && items.length) await loadBalances(items, openingMonth);
        else setIsLoading(false);
    }, [isSimple, loadBalances, openingMonth]);

    useEffect(() => {
        if (!visible) return;
        // Avoid dispatching a second server read during Strict Mode's effect replay.
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) void fetchEntities(); });
        return () => {
            cancelled = true;
            request.current = null;
        };
    }, [visible, fetchEntities]);

    const hasEdits = entities.some((row, i) => row.actualBalance !== baseline[i].actualBalance
        || row.remainingInstallments !== baseline[i].remainingInstallments
        || row.installmentAmount !== baseline[i].installmentAmount);

    const handleContinue = async () => {
        if (busy.current || isLoading) return;
        if (activeStep === 1) {
            setActiveStep(2);
            return;
        }
        if (draftMonth === selectedYearMonth) {
            setError('');
            setActiveStep(1);
            return;
        }
        if (hasEdits && draftMonth) {
            const ticket = request.current;
            const discard = await requestConfirmation({
                header: 'Change check-in month?',
                message: `This will discard your edits for ${formatYearMonth(draftMonth)}.`,
                acceptLabel: 'Change month', rejectLabel: 'Keep editing', severity: 'danger',
            });
            if (request.current !== ticket) return;
            if (!discard) {
                setSelectedYearMonth(draftMonth);
                setError('');
                setActiveStep(1);
                return;
            }
        }
        await loadBalances(rows, selectedYearMonth);
    };

    const handleActualBalanceChange = (entity: EntityRow, value: number | null) => {
        setEntities(prev => prev.map(e => {
            if (e.entityType !== entity.entityType || e.entityId !== entity.entityId) return e;
            const difference = value == null || e.expectedBalance == null ? 0 : value - e.expectedBalance;
            return { ...e, actualBalance: value, variance: e.entityType === 'debt' ? -difference : difference };
        }));
    };

    const handleDebtFieldChange = (entity: EntityRow, field: 'remainingInstallments' | 'installmentAmount', value: number | null) => {
        setEntities(prev => prev.map(e => e.entityType === 'debt' && e.entityId === entity.entityId ? { ...e, [field]: value } : e));
    };

    const conflictIndex = entities.findIndex(e => e.entityType === 'debt' && e.entityId === conflictingDebtId && e.actualBalance !== null);
    const conflict = entities[conflictIndex];
    const conflictAction = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (conflictingDebtId && !isLoading) conflictAction.current?.scrollIntoView?.({ block: 'nearest' });
    }, [conflictingDebtId, isLoading, activeStep]);
    const refreshLoan = async () => {
        if (busy.current || !draftMonth || !conflict) return;
        const ticket = Symbol();
        request.current = ticket;
        busy.current = true;
        setIsLoading(true);
        const result = await getCheckInExpected(draftMonth, { id: conflict.entityId, currency: conflict.currency }).catch(() => null);
        if (request.current !== ticket) return;
        busy.current = false;
        setIsLoading(false);
        const estimate = result?.success && result.data?.[snapshotEntityKey('debt', conflict.entityId)];
        if (!estimate) {
            setError('Could not reload this loan. Try again or clear its opening balance to skip it.');
            return;
        }
        const refreshed = estimatedRow(conflict, estimate);
        // Keep a typed opening, but recalculate its difference from the new estimate.
        const actualBalance = conflict.actualBalance === baseline[conflictIndex].actualBalance
            ? refreshed.actualBalance : conflict.actualBalance;
        const variance = actualBalance == null || refreshed.expectedBalance == null ? 0 : refreshed.expectedBalance - actualBalance;
        setBaseline(previous => previous.with(conflictIndex, refreshed));
        setEntities(previous => previous.with(conflictIndex, { ...refreshed, actualBalance, variance }));
        setConflictingDebtId(undefined);
        setError('');
        setActiveStep(1);
    };

    const invalidInstallment = entities.some(e => installmentError(e) !== null);
    const entries: CheckInEntry[] = entities.flatMap(e => e.actualBalance === null ? [] : [{
        entityType: e.entityType, entityId: e.entityId, currency: e.currency,
        expectedBalance: e.expectedBalance ?? e.actualBalance, actualBalance: e.actualBalance,
        ...(e.installmentBaseline && e.remainingInstallments != null
            ? { installmentBaseline: e.installmentBaseline, remainingInstallments: e.remainingInstallments } : {}),
        ...(e.installmentBaseline && e.installmentAmount != null && e.installmentAmount !== e.installmentBaseline.installmentAmount
            ? { installmentAmount: e.installmentAmount } : {}),
    }]);

    const handleComplete = async () => {
        if (busy.current || !entries.length || draftMonth !== selectedYearMonth || invalidInstallment || conflict) return;
        const ticket = Symbol();
        request.current = ticket;
        busy.current = true;
        setIsSaving(true);
        setError('');
        const result = await saveMonthlyCheckIn(draftMonth, entries).catch(() => null);
        busy.current = false;
        if (result?.success) {
            if (draftMonth === getCurrentYearMonth()) dismissCheckInNotifications('completed');
            notifyDataChanged();
        }
        if (ticket !== request.current) return;
        setIsSaving(false);
        if (!result?.success) {
            const message = result?.error || 'Could not confirm the save. Check your connection and try again.';
            setConflictingDebtId(result?.conflictingDebtId);
            setError(result?.conflictingDebtId ? '' : message);
            toast.error('Check-in not saved', message);
            return;
        }
        toast.show({
            severity: 'success',
            summary: 'Check-in saved',
            detail: `${entries.length} ${entries.length === 1 ? 'opening balance' : 'opening balances'} confirmed for ${formatYearMonth(draftMonth)}.`,
            life: 6000,
            action: appContext ? {
                label: 'See your recap',
                onClick: () => appContext.openRecap({ kind: 'month', month: addMonths(draftMonth, -1) }),
            } : undefined,
        });
        onComplete?.();
        onHide();
    };

    const changes = entities.flatMap((e, i) => {
        if (e.actualBalance === null) return [];
        const countChanged = !!e.installmentBaseline && e.remainingInstallments != null && e.remainingInstallments !== baseline[i].remainingInstallments;
        const paymentChanged = !!e.installmentBaseline && e.installmentAmount != null && e.installmentAmount !== baseline[i].installmentAmount;
        return e.variance !== 0 || e.expectedBalance === null || countChanged || paymentChanged
            ? [{ entity: e, countChanged, paymentChanged }] : [];
    });
    const skipped = entities.filter(e => e.actualBalance === null);
    const totals = new Map<Currency, number>();
    for (const { entity } of changes) {
        if (entity.variance !== 0) totals.set(entity.currency, (totals.get(entity.currency) ?? 0) + entity.variance);
    }
    const yearOptions = Array.from({ length: 3 }, (_, i) => {
        const year = currentYear - 2 + i;
        return { label: String(year), value: year };
    });
    const monthOptions = MONTHS.slice(0, selectedYear === currentYear ? currentMonthNumber : 12)
        .map((label, i) => ({ label, value: i + 1 }));
    const chooseMonth = (year: number, month: number) => {
        const next = `${year}-${String(month).padStart(2, '0')}`;
        setSelectedYearMonth(next > currentMonth ? currentMonth : next);
        setError('');
    };

    const renderEntityTypeLabel = (type: EntityType) => {
        const labels: Record<EntityType, { label: string; severity: 'info' | 'success' | 'warning' | 'danger' }> = {
            'cash-account': { label: 'Cash', severity: 'info' },
            'investment': { label: 'Investment', severity: 'success' },
            'receivable': { label: 'Receivable', severity: 'warning' },
            'debt': { label: 'Debt', severity: 'danger' },
        };
        const config = labels[type];
        return <Tag value={config.label} severity={config.severity} />;
    };

    const renderStep = () => {
        if (isLoading) {
            return (
                <div role="status" aria-label="Loading opening balances" className="flex items-center justify-center py-12">
                    <ProgressSpinner style={{ width: '50px', height: '50px' }} />
                </div>
            );
        }

        if (loadFailed) {
            return <LoadError what="your balances" onRetry={() => { setLoadFailed(false); setIsLoading(true); return fetchEntities(); }} />;
        }

        if (rows.length === 0) {
            return (
                <EmptyState
                    icon={<MdAccountBalanceWallet />}
                    title="Nothing to check in yet"
                    body="Add an account first, then come back to confirm its balance."
                    action={{
                        label: 'Add an account',
                        onClick: () => {
                            onHide();
                            appContext?.openDrawer({ mode: 'create', entityType: 'account' });
                        },
                    }}
                />
            );
        }

        switch (activeStep) {
            case 0: // Select Month
                if (isSimple) {
                    return (
                        <div className="flex justify-center py-12">
                            <Button label="Try again" onClick={handleContinue} />
                        </div>
                    );
                }
                return (
                    <div className="space-y-6">
                        <p className={'text-muted-foreground'}>
                            Choose a month to check its opening balances. Use your statements from the start of that month.
                        </p>

                        <ControlGroup className="flex-nowrap gap-4" aria-label="Check-in month">
                            <div className="flex-1 min-w-0">
                                <label htmlFor={`${uid}-year`} className={`block text-sm font-medium mb-2 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Year
                                </label>
                                <Dropdown inputId={`${uid}-year`}
                                    value={selectedYear}
                                    options={yearOptions}
                                    onChange={(e) => { if (e.value !== null) chooseMonth(e.value, selectedMonth); }}
                                    className="w-full"
                                />
                            </div>
                            <div className="flex-1 min-w-0">
                                <label htmlFor={`${uid}-month`} className={`block text-sm font-medium mb-2 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Month
                                </label>
                                <Dropdown inputId={`${uid}-month`}
                                    value={selectedMonth}
                                    options={monthOptions}
                                    onChange={(e) => { if (e.value !== null) chooseMonth(selectedYear, e.value); }}
                                    className="w-full"
                                />
                            </div>
                        </ControlGroup>

                        <Card className="mt-6">
                            <div className="text-sm text-muted-foreground">
                                <p className="font-medium mb-2">Balances to review</p>
                                <ul className="list-disc list-inside space-y-1">
                                    {ENTITY_KINDS.map(({ type, one, many }) => {
                                        const count = rows.filter(e => e.entityType === type).length;
                                        return count > 0 && <li key={type}>{count} {count === 1 ? one : many}</li>;
                                    })}
                                </ul>
                            </div>
                        </Card>
                    </div>
                );

            case 1: // Enter Balances
                return (
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <h3 className="font-semibold text-foreground">
                                Opening balances on {formatDate(`${selectedYearMonth}-01`)}
                            </h3>
                            <p className="text-sm text-muted-foreground">
                                Use the balances before the first transaction of {formatYearMonth(selectedYearMonth)}.
                                For a linked bank account, Cashflow adds booked transactions separately, so a live balance can count them twice.
                            </p>
                            <p className="text-sm text-muted-foreground">
                                Check the suggested amounts. Clear an opening balance to skip that row, or enter zero to confirm a zero balance.
                                Saving updates your balances and forecasts.
                            </p>
                            {entities.some(row => row.historyOnly) && (
                                <p className="text-sm text-muted-foreground">
                                    Rows marked “History only” keep your current balances and loan terms unchanged.
                                </p>
                            )}
                        </div>

                        {entities.some(row => row.entityType === 'debt') && (
                            <p className="text-sm text-muted-foreground">Enter debts as positive amounts.</p>
                        )}
                        {ENTITY_KINDS.map(({ type, title }) => {
                            const typeEntities = entities.filter(e => e.entityType === type);
                            if (typeEntities.length === 0) return null;

                            return (
                                <div key={type} className="mb-6">
                                    <h3 className="text-sm font-semibold uppercase tracking-wide mb-3 text-muted-foreground">
                                        {title}
                                    </h3>
                                    <div className="space-y-3">
                                        {typeEntities.map((entity) => (
                                            <div
                                                key={snapshotEntityKey(entity.entityType, entity.entityId)}
                                                className="p-4 rounded-lg border bg-card border-border"
                                            >
                                                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                                    <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                                                        {entity.name}
                                                    </span>
                                                    {renderEntityTypeLabel(entity.entityType)}
                                                </div>
                                                <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mb-2 text-sm text-muted-foreground">
                                                    {entity.historyOnly && <Tag value="History only" severity="info" />}
                                                    {entity.expectedBalance === null
                                                        ? <span>No opening balance available. Enter one or leave blank.</span>
                                                        : <span>{entity.historyOnly ? 'Recorded' : 'Expected'} <strong className="text-foreground">{formatCurrency(entity.expectedBalance, entity.currency)}</strong></span>}
                                                    {entity.actualBalance !== null && entity.variance !== 0 && (
                                                        <>
                                                            <span className={'text-muted-foreground'}>&rarr;</span>
                                                            <span>Entered <strong className={'text-foreground'}>{formatCurrency(entity.actualBalance, entity.currency)}</strong></span>
                                                            <Tag
                                                                value={`${entity.variance >= 0 ? '+' : ''}${formatCurrency(entity.variance, entity.currency)}`}
                                                                severity={entity.variance >= 0 ? 'success' : 'danger'}
                                                            />
                                                        </>
                                                    )}
                                                </div>
                                                <div className="flex items-center gap-4">
                                                    <div className="flex-1">
                                                        <InputNumber
                                                            aria-label={`Opening balance for ${entity.name}`}
                                                            disabled={isSaving}
                                                            min={entity.entityType === 'debt' || entity.entityType === 'receivable' ? 0 : undefined}
                                                            value={entity.actualBalance}
                                                            onValueChange={(e) => handleActualBalanceChange(entity, e.value ?? null)}
                                                            mode="currency"
                                                            currency={entity.currency}
                                                            locale="fi-FI"
                                                            placeholder="Opening balance"
                                                            className="w-full"
                                                        />
                                                    </div>
                                                </div>
                                                {entity.installmentBaseline && entity.actualBalance !== null && (
                                                    <InstallmentFields row={entity} simple={isSimple} disabled={isSaving}
                                                        onChange={(field, value) => handleDebtFieldChange(entity, field, value)} />
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                );

            case 2: // Review & Confirm
                return (
                    <div className="space-y-6">
                        <div className={`p-6 rounded-lg ${isDark ? 'bg-card' : 'bg-muted'}`}>
                            <h3 className="text-lg font-semibold mb-4 text-foreground">
                                Your check-in for {formatYearMonth(selectedYearMonth)}
                            </h3>

                            <div className="grid grid-cols-2 gap-4 mb-6">
                                <div>
                                    <span className="text-sm text-muted-foreground">
                                        Rows with changes
                                    </span>
                                    <p className="text-2xl font-bold text-foreground">
                                        {changes.length}
                                    </p>
                                </div>
                                <div>
                                    <span className="text-sm text-muted-foreground">
                                        Opening balance difference
                                    </span>
                                    {totals.size === 0 ? <p>No difference</p> : Array.from(totals, ([currency, total]) => (
                                        <p key={currency} className={`text-xl font-bold [overflow-wrap:anywhere] ${total >= 0 ? 'text-primary' : 'text-destructive'}`}>
                                            {total >= 0 ? '+' : ''}{formatCurrency(total, currency)}
                                        </p>
                                    ))}
                                </div>
                            </div>

                            {changes.length > 0 && (
                                <div className="space-y-2">
                                    <h4 className={`text-sm font-medium ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                        Changes
                                    </h4>
                                    {changes.map(({ entity, countChanged, paymentChanged }) => (
                                        <div key={snapshotEntityKey(entity.entityType, entity.entityId)} className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere] py-2 border-b border-border last:border-0">
                                            <div className="flex items-center gap-2">
                                                {renderEntityTypeLabel(entity.entityType)}
                                                <span className={'text-muted-foreground'}>
                                                    {entity.name}
                                                </span>
                                            </div>
                                            <div className="text-right">
                                                <span className={'text-foreground'}>
                                                    {formatCurrency(entity.actualBalance || 0, entity.currency)}
                                                </span>
                                                {entity.variance !== 0 && (
                                                    <span className={`ml-2 text-sm ${entity.variance > 0 ? 'text-primary' : 'text-destructive'}`}>
                                                        ({entity.variance > 0 ? '+' : ''}{formatCurrency(entity.variance, entity.currency)})
                                                    </span>
                                                )}
                                                {countChanged && <p className="text-sm">{entity.remainingInstallments} installments remaining (projected {entity.projectedInstallments})</p>}
                                                {paymentChanged && <p className="text-sm">{formatCurrency(entity.installmentAmount!, entity.currency)} per installment</p>}
                                                {entity.historyOnly && <p className="text-sm">History only</p>}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                            {entities.length === 1
                                ? 'Saving this opening balance will confirm the month.'
                                : `Saving ${entries.length} of ${entities.length} opening balances, including any you left unchanged.`}
                            {skipped.length > 0 && ` Skipping ${skipped.map(e => e.name).join(', ')}.`}
                        </p>
                    </div>
                );

            default:
                return null;
        }
    };

    const renderFooter = () => {
        if (isLoading || loadFailed || !rows.length || (isSimple && activeStep === 0)) return undefined;
        const canSave = entries.length > 0 && draftMonth === selectedYearMonth && !invalidInstallment && !conflict;
        return (
            <div className="flex justify-between gap-2 pt-4">
                {!isSimple && (
                    <Button
                        label="Back"
                        icon={<MdArrowBack />}
                        text
                        onClick={() => { setError(''); setActiveStep(s => s - 1); }}
                        disabled={activeStep === 0 || isSaving}
                    />
                )}
                {!isSimple && activeStep < 2 ? (
                    <Button
                        label={activeStep === 0 && error ? 'Try again' : 'Continue'}
                        icon={<MdArrowForward />}
                        iconPos="right"
                        onClick={handleContinue}
                        disabled={activeStep === 1 && !canSave}
                    />
                ) : (
                    <Button
                        label="Save check-in"
                        icon={<MdCheck />}
                        severity="success"
                        onClick={handleComplete}
                        loading={isSaving}
                        disabled={!canSave || isSaving}
                    />
                )}
            </div>
        );
    };

    return (
        <Dialog
            visible={visible}
            onHide={onHide}
            header="Monthly Check-in"
            draft={hasEdits}
            closable={!isSaving}
            closeOnEscape={!isSaving}
            style={{ width: '700px', maxWidth: '95vw' }}
            modal
            // No dismissableMask: a stray click outside must not discard the
            // balances typed in; the close button and Esc stay deliberate.
            footer={renderFooter()}
        >
            <div className="space-y-6">
                {!isSimple && <Steps model={WIZARD_STEPS} activeIndex={activeStep} readOnly />}

                {error && (
                    <div role="alert" className="flex items-center p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive">
                        <MdError className="mr-2" />
                        {error}
                    </div>
                )}

                {conflict && activeStep !== 0 && !isLoading && (
                    <div className="rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]" ref={conflictAction}>
                        <p role="alert" className="font-medium">The terms for {conflict.name} changed. Nothing was saved.</p>
                        <p className="mt-1 text-muted-foreground">
                            Reloading replaces this loan’s installment details. Your typed balances and other edits stay in place.
                        </p>
                        <Button type="button" className="mt-2" outlined label="Reload loan terms" onClick={refreshLoan} />
                    </div>
                )}

                <div className="min-h-100">
                    {renderStep()}
                </div>
            </div>
        </Dialog>
    );
}
