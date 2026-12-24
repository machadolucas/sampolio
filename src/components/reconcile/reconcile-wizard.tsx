'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { useState, useEffect, useCallback, useRef, useId } from 'react';
import { MdAccountBalanceWallet, MdArrowBack, MdArrowForward, MdCheck, MdError } from 'react-icons/md';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Steps } from '@/components/ui/steps';
import { InputNumber } from '@/components/ui/input-number';
import { Dropdown } from '@/components/ui/dropdown';
import { Card } from '@/components/ui/card';
import { Tag } from '@/components/ui/tag';
import { ProgressSpinner } from '@/components/ui/progress-spinner';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadError } from '@/components/ui/load-error';
import { useTheme } from '@/components/providers/theme-provider';
import { useToast } from '@/components/providers/toast-provider';
import { formatCurrency, formatYearMonth, MONTHS } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { getAccounts } from '@/lib/actions/accounts';
import { getInvestmentAccounts, getContributions } from '@/lib/actions/investments';
import { getReceivables, getRepayments } from '@/lib/actions/receivables';
import { getDebts, getReferenceRates, getExtraPayments } from '@/lib/actions/debts';
import { getProjection } from '@/lib/actions/projection';
import {
    startReconciliationSession,
    createBalanceSnapshot,
    completeReconciliationSession,
    applyReconciliationBalances,
    getLatestSnapshot,
} from '@/lib/actions/reconciliation';
import { expectedCashBalance, expectedInvestmentBalance, expectedReceivableBalance, expectedDebtState } from '@/lib/reconcile-prefill';
import { useAppContext } from '@/components/layout/app-layout';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { FinancialAccount, InvestmentAccount, Receivable, Debt, EntityType, Currency } from '@/types';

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
    expectedBalance: number;
    actualBalance: number | null;
    variance: number;
    // Debt-specific reconciliation fields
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

export function ReconcileWizard({
    visible,
    onHide,
    onComplete,
    initialYearMonth,
}: ReconcileWizardProps) {
    const uid = useId();
    const { theme } = useTheme();
    const isDark = theme === 'dark';
    const appContext = useAppContext();
    const isSimple = appContext?.displayMode === 'simple';

    const [activeStep, setActiveStep] = useState(0);
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const [loadFailed, setLoadFailed] = useState(false);

    // Step 1: Month selection
    const [selectedYearMonth, setSelectedYearMonth] = useState(initialYearMonth || getCurrentYearMonth());
    const [selectedYear, setSelectedYear] = useState(parseInt(selectedYearMonth.split('-')[0]));
    const [selectedMonth, setSelectedMonth] = useState(parseInt(selectedYearMonth.split('-')[1]));

    // Entity data
    const [entities, setEntities] = useState<EntityRow[]>([]);
    // Full non-cash entities, kept for the engine-based expected prefill.
    const sourceEntitiesRef = useRef<{ investments: InvestmentAccount[]; receivables: Receivable[]; debts: Debt[] }>({
        investments: [], receivables: [], debts: [],
    });
    const [sessionId, setSessionId] = useState<string | null>(null);
    const toast = useToast();

    // Fetch all entities
    const fetchEntities = useCallback(async () => {
        setIsLoading(true);
        setLoadFailed(false);
        setError('');

        try {
            const [accountsResult, investmentsResult, receivablesResult, debtsResult] = await Promise.all([
                getAccounts(),
                getInvestmentAccounts(),
                getReceivables(),
                getDebts(),
            ]);

            // A missing part would silently leave balances out of the check-in.
            if (![accountsResult, investmentsResult, receivablesResult, debtsResult].every((r) => r.success)) {
                setLoadFailed(true);
                return;
            }

            const rows: EntityRow[] = [];
            sourceEntitiesRef.current = {
                investments: investmentsResult.success && investmentsResult.data
                    ? investmentsResult.data.filter((i: InvestmentAccount) => !i.isArchived) : [],
                receivables: receivablesResult.success && receivablesResult.data
                    ? receivablesResult.data.filter((r: Receivable) => !r.isArchived) : [],
                debts: debtsResult.success && debtsResult.data
                    ? debtsResult.data.filter((d: Debt) => !d.isArchived) : [],
            };

            // Cash accounts
            if (accountsResult.success && accountsResult.data) {
                for (const account of accountsResult.data.filter((a: FinancialAccount) => !a.isArchived)) {
                    const balance = account.startingBalance;
                    rows.push({
                        entityType: 'cash-account',
                        entityId: account.id,
                        name: account.name,
                        currency: account.currency,
                        expectedBalance: balance,
                        actualBalance: balance,
                        variance: 0,
                    });
                }
            }

            // Investments
            if (investmentsResult.success && investmentsResult.data) {
                for (const investment of investmentsResult.data.filter((i: InvestmentAccount) => !i.isArchived)) {
                    const balance = investment.currentValuation ?? investment.startingValuation;
                    rows.push({
                        entityType: 'investment',
                        entityId: investment.id,
                        name: investment.name,
                        currency: investment.currency,
                        expectedBalance: balance,
                        actualBalance: balance,
                        variance: 0,
                    });
                }
            }

            // Receivables
            if (receivablesResult.success && receivablesResult.data) {
                for (const receivable of receivablesResult.data.filter((r: Receivable) => !r.isArchived)) {
                    const balance = receivable.currentBalance;
                    rows.push({
                        entityType: 'receivable',
                        entityId: receivable.id,
                        name: receivable.name,
                        currency: receivable.currency,
                        expectedBalance: balance,
                        actualBalance: balance,
                        variance: 0,
                    });
                }
            }

            // Debts – stored and displayed as positive values;
            // the system handles the negative wealth impact internally.
            if (debtsResult.success && debtsResult.data) {
                for (const debt of debtsResult.data.filter((d: Debt) => !d.isArchived)) {
                    rows.push({
                        entityType: 'debt',
                        entityId: debt.id,
                        name: debt.name,
                        currency: debt.currency,
                        expectedBalance: debt.initialPrincipal,
                        actualBalance: debt.initialPrincipal,
                        variance: 0,
                        remainingInstallments: debt.remainingInstallments ?? null,
                        installmentAmount: debt.installmentAmount ?? null,
                    });
                }
            }

            setEntities(rows);
        } catch (err) {
            setLoadFailed(true);
            console.error(err);
        } finally {
            setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (visible) {
            fetchEntities();
            setActiveStep(0);
            setSessionId(null);
            autoStartedRef.current = false;
        }
    }, [visible, fetchEntities]);

    // Update yearMonth when year/month changes
    useEffect(() => {
        setSelectedYearMonth(`${selectedYear}-${String(selectedMonth).padStart(2, '0')}`);
    }, [selectedYear, selectedMonth]);

    const handleActualBalanceChange = (entityId: string, value: number | null) => {
        setEntities(prev => prev.map(e => {
            if (e.entityId === entityId) {
                const actual = value ?? 0;
                // For debts, a decrease is positive for wealth
                const variance = e.entityType === 'debt'
                    ? e.expectedBalance - actual
                    : actual - e.expectedBalance;
                return {
                    ...e,
                    actualBalance: value,
                    variance,
                };
            }
            return e;
        }));
    };

    const handleDebtFieldChange = (entityId: string, field: 'remainingInstallments' | 'installmentAmount', value: number | null) => {
        setEntities(prev => prev.map(e => {
            if (e.entityId === entityId) {
                return { ...e, [field]: value };
            }
            return e;
        }));
    };

    // Refine every row's "expected" balance to the value the projection engines
    // hold for the START of the chosen month — cash from the account projection,
    // investments/receivables/debts from the same wealth engines the Overview
    // uses, anchored on each entity's latest snapshot (src/lib/reconcile-prefill.ts).
    // The actual is pre-filled to the same value, so confirming an untouched row
    // re-anchors at exactly what the projection already had and nothing moves.
    const refineExpectedBalances = useCallback(async () => {
        if (entities.length === 0) return;
        const { investments, receivables, debts } = sourceEntitiesRef.current;
        const cashRows = entities.filter(e => e.entityType === 'cash-account');

        type Refined = { expected: number; remainingInstallments?: number };
        const expectedById = new Map<string, Refined>();
        const safe = async (fn: () => Promise<void>) => {
            try { await fn(); } catch { /* Non-fatal: keep the stored value for this row */ }
        };

        await Promise.all([
            ...cashRows.map(row => safe(async () => {
                const res = await getProjection(row.entityId);
                if (res.success && res.data) {
                    const expected = expectedCashBalance(res.data.monthly, selectedYearMonth);
                    if (expected !== null) expectedById.set(row.entityId, { expected });
                }
            })),
            ...investments.map(inv => safe(async () => {
                const [contribs, snap] = await Promise.all([getContributions(inv.id), getLatestSnapshot('investment', inv.id)]);
                if (!contribs.success || !snap.success) return;
                expectedById.set(inv.id, {
                    expected: expectedInvestmentBalance(inv, contribs.data ?? [], snap.data ?? null, selectedYearMonth),
                });
            })),
            ...receivables.map(rec => safe(async () => {
                const [repayments, snap] = await Promise.all([getRepayments(rec.id), getLatestSnapshot('receivable', rec.id)]);
                if (!repayments.success || !snap.success) return;
                expectedById.set(rec.id, {
                    expected: expectedReceivableBalance(rec, repayments.data ?? [], snap.data ?? null, selectedYearMonth),
                });
            })),
            ...debts.map(debt => safe(async () => {
                const [rates, extras, snap] = await Promise.all([
                    getReferenceRates(debt.id), getExtraPayments(debt.id), getLatestSnapshot('debt', debt.id),
                ]);
                if (!rates.success || !extras.success || !snap.success) return;
                const state = expectedDebtState(debt, rates.data ?? [], extras.data ?? [], snap.data ?? null, selectedYearMonth);
                expectedById.set(debt.id, { expected: state.principal, remainingInstallments: state.remainingInstallments });
            })),
        ]);

        if (expectedById.size === 0) return;

        setEntities(prev => prev.map(e => {
            const refined = expectedById.get(e.entityId);
            if (!refined) return e;
            // The user hasn't edited anything yet at this point, so pre-fill the
            // actual to the projected value (zero variance until they change it).
            return {
                ...e,
                expectedBalance: refined.expected,
                actualBalance: refined.expected,
                variance: 0,
                ...(e.entityType === 'debt' && refined.remainingInstallments !== undefined
                    ? { remainingInstallments: refined.remainingInstallments }
                    : {}),
            };
        }));
    }, [entities, selectedYearMonth]);

    const handleStartSession = async () => {
        setError('');
        const result = await startReconciliationSession(selectedYearMonth).catch(() => null);
        if (result?.success && result.data) {
            setSessionId(result.data.id);
            await refineExpectedBalances();
            setActiveStep(1);
        } else {
            setError(result?.error || "Couldn't start the check-in. Check your connection and try again.");
        }
    };

    // Simple mode is a one-question check-in: skip the month step (current month)
    // and start the session as soon as the entities are loaded. The ref guards
    // against double-starting (React strict-mode re-runs effects in dev).
    const autoStartedRef = useRef(false);
    useEffect(() => {
        if (visible && isSimple && !isLoading && entities.length > 0 && activeStep === 0 && !autoStartedRef.current) {
            autoStartedRef.current = true;
            handleStartSession();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible, isSimple, isLoading, entities.length, activeStep]);

    const handleComplete = async () => {
        if (!sessionId) return;

        setIsSaving(true);
        setError('');

        try {
            // Create a snapshot for every confirmed balance (non-null), not only
            // changed ones. The confirmed balance is the anchor projections re-base
            // on, so recording it every month keeps forecasts correct even when a
            // balance happens to match the projection (zero variance).
            // Sequential on purpose: snapshot files are read-modify-write with
            // no cross-request locking. Stop at the first failure so the
            // success toast never claims a check-in that did not fully land.
            const failedSnapshots: string[] = [];
            let firstSnapshotError: string | undefined;
            for (const entity of entities) {
                if (entity.actualBalance !== null) {
                    // Store debt snapshots as negative values for historical consistency
                    const sign = entity.entityType === 'debt' ? -1 : 1;
                    const snapResult = await createBalanceSnapshot({
                        entityType: entity.entityType,
                        entityId: entity.entityId,
                        yearMonth: selectedYearMonth,
                        expectedBalance: entity.expectedBalance * sign,
                        actualBalance: entity.actualBalance * sign,
                    });
                    if (!snapResult?.success) {
                        failedSnapshots.push(entity.name);
                        firstSnapshotError ??= snapResult?.error;
                    }
                }
            }
            // Snapshots are written even if a later one fails — announce regardless.
            notifyDataChanged();
            if (failedSnapshots.length > 0) {
                const message = `Could not save ${failedSnapshots.length === 1 ? 'the balance for' : 'balances for'} ${failedSnapshots.join(', ')}${firstSnapshotError ? ` (${firstSnapshotError})` : ''}. Balances were not applied to your accounts yet — try saving again.`;
                setError(message);
                toast.error('Check-in not saved', message);
                return;
            }

            // Apply actual balances to the entities so current-state displays use
            // the reconciled values going forward
            const entriesToApply = entities
                .filter(e => e.actualBalance !== null)
                .map(e => ({
                    entityType: e.entityType,
                    entityId: e.entityId,
                    // Debts are stored as positive in UI; negate for the action
                    // (which calls Math.abs internally, so sign doesn't matter)
                    actualBalance: e.entityType === 'debt' ? -e.actualBalance! : e.actualBalance!,
                    // Include debt-specific fields when present
                    ...(e.entityType === 'debt' && e.remainingInstallments != null
                        ? { remainingInstallments: e.remainingInstallments }
                        : {}),
                    ...(e.entityType === 'debt' && e.installmentAmount != null
                        ? { installmentAmount: e.installmentAmount }
                        : {}),
                }));

            if (entriesToApply.length > 0) {
                const applyResult = await applyReconciliationBalances(entriesToApply);
                if (!applyResult.success) {
                    setError(applyResult.error || 'Failed to apply balances');
                    setIsSaving(false);
                    return;
                }
                notifyDataChanged();
            }

            // Complete the session
            const completeResult = await completeReconciliationSession(sessionId);
            if (!completeResult?.success) {
                const message = completeResult?.error || 'Balances were saved, but the check-in could not be marked complete.';
                setError(message);
                toast.error('Check-in not completed', message);
                return;
            }

            // Confirm to the user that the check-in landed and projections moved.
            const changedCount = entities.filter(e => e.actualBalance !== null && e.variance !== 0).length;
            toast.show({
                severity: 'success',
                summary: 'Check-in saved',
                detail: changedCount > 0
                    ? `${formatYearMonth(selectedYearMonth)}: ${changedCount} ${changedCount === 1 ? 'balance' : 'balances'} updated — your forecasts are now anchored here.`
                    : `${formatYearMonth(selectedYearMonth)}: balances confirmed — your forecasts are now anchored here.`,
                life: 6000,
                action: appContext
                    ? {
                        label: 'See your recap',
                        onClick: () => appContext.openRecap({ kind: 'month', month: addMonths(getCurrentYearMonth(), -1) }),
                    }
                    : undefined,
            });

            onComplete?.();
            onHide();
        } catch (err) {
            setError('Failed to complete reconciliation');
            console.error(err);
        } finally {
            setIsSaving(false);
        }
    };

    const entitiesWithVariance = entities.filter(e => e.actualBalance !== null && e.variance !== 0);
    const entitiesChanged = entitiesWithVariance;
    const totalVariance = entitiesWithVariance.reduce((sum, e) => sum + e.variance, 0);

    const yearOptions = Array.from({ length: 5 }, (_, i) => {
        const year = new Date().getFullYear() - 2 + i;
        return { label: String(year), value: year };
    });

    const monthOptions = MONTHS.map((name, i) => ({
        label: name,
        value: i + 1,
    }));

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
                <div className="flex items-center justify-center py-12">
                    <ProgressSpinner style={{ width: '50px', height: '50px' }} />
                </div>
            );
        }

        if (loadFailed) {
            return <LoadError what="your balances" onRetry={fetchEntities} />;
        }

        if (entities.length === 0) {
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
                if (isSimple && error) {
                    return (
                        <div className="flex justify-center py-12">
                            <Button label="Try again" onClick={handleStartSession} />
                        </div>
                    );
                }
                // Simple mode auto-starts on the current month; show a brief
                // spinner instead of flashing the month picker.
                if (isSimple) {
                    return (
                        <div className="flex items-center justify-center py-12">
                            <ProgressSpinner style={{ width: '50px', height: '50px' }} />
                        </div>
                    );
                }
                return (
                    <div className="space-y-6">
                        <p className={'text-muted-foreground'}>
                            Time for a quick check-in! Pick the month you want to review.
                            We&apos;ll compare what we expected with what actually happened, so your projections stay accurate.
                        </p>

                        <ControlGroup className="flex-nowrap gap-4" aria-label="Check-in month">
                            <div className="flex-1 min-w-0">
                                <label htmlFor={`${uid}-year`} className={`block text-sm font-medium mb-2 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Year
                                </label>
                                <Dropdown inputId={`${uid}-year`}
                                    value={selectedYear}
                                    options={yearOptions}
                                    onChange={(e) => { if (e.value !== null) setSelectedYear(e.value); }}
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
                                    onChange={(e) => { if (e.value !== null) setSelectedMonth(e.value); }}
                                    className="w-full"
                                />
                            </div>
                        </ControlGroup>

                        <Card className="mt-6">
                            <div className="text-sm text-muted-foreground">
                                <p className="font-medium mb-2">What we&apos;ll check:</p>
                                <ul className="list-disc list-inside space-y-1">
                                    <li>{entities.filter(e => e.entityType === 'cash-account').length} Cash Accounts</li>
                                    <li>{entities.filter(e => e.entityType === 'investment').length} Investments</li>
                                    <li>{entities.filter(e => e.entityType === 'receivable').length} Receivables</li>
                                    <li>{entities.filter(e => e.entityType === 'debt').length} Debts</li>
                                </ul>
                            </div>
                        </Card>
                    </div>
                );

            case 1: // Enter Balances
                return (
                    <div className="space-y-4">
                        <p className={'text-muted-foreground'}>
                            {isSimple
                                ? <>Enter what your bank shows for {formatYearMonth(selectedYearMonth)} — that&apos;s the whole check-in. We&apos;ve pre-filled what we expect, so only change what&apos;s different. Nothing is deleted or changed elsewhere; this just keeps your forecast accurate.</>
                                : <>Check your actual balances for {formatYearMonth(selectedYearMonth)}. We&apos;ve pre-filled what we expect — just update anything that&apos;s different.</>}
                        </p>

                        {['cash-account', 'investment', 'receivable', 'debt'].map((type) => {
                            const typeEntities = entities.filter(e => e.entityType === type);
                            if (typeEntities.length === 0) return null;

                            return (
                                <div key={type} className="mb-6">
                                    <h3 className="text-sm font-semibold uppercase tracking-wide mb-3 text-muted-foreground">
                                        {type === 'cash-account' ? 'Cash Accounts' :
                                            type === 'investment' ? 'Investments' :
                                                type === 'receivable' ? 'Receivables' : 'Debts'}
                                    </h3>
                                    <div className="space-y-3">
                                        {typeEntities.map((entity) => (
                                            <div
                                                key={entity.entityId}
                                                className="p-4 rounded-lg border bg-card border-border"
                                            >
                                                <div className="flex items-center justify-between mb-2">
                                                    <span className="font-medium text-foreground">
                                                        {entity.name}
                                                    </span>
                                                    {renderEntityTypeLabel(entity.entityType)}
                                                </div>
                                                <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mb-2 text-sm text-muted-foreground">
                                                    <span>Expected: <strong className={'text-foreground'}>{formatCurrency(entity.expectedBalance, entity.currency)}</strong></span>
                                                    {entity.actualBalance !== null && entity.variance !== 0 && (
                                                        <>
                                                            <span className={'text-muted-foreground'}>&rarr;</span>
                                                            <span>Actual: <strong className={'text-foreground'}>{formatCurrency(entity.actualBalance, entity.currency)}</strong></span>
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
                                                            aria-label={`Actual balance for ${entity.name}`}
                                                            value={entity.actualBalance}
                                                            onValueChange={(e) => handleActualBalanceChange(entity.entityId, e.value ?? null)}
                                                            mode="currency"
                                                            currency={entity.currency}
                                                            locale="fi-FI"
                                                            placeholder="Enter actual balance"
                                                            className="w-full"
                                                        />
                                                    </div>
                                                </div>
                                                {entity.entityType === 'debt' && !isSimple && (
                                                    <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 mt-3">
                                                        <div className="flex-1 min-w-0">
                                                            <label htmlFor={`${uid}-remaining-installments-${entity.entityId}`} className="text-xs mb-1 block text-muted-foreground">
                                                                Remaining Installments
                                                            </label>
                                                            <InputNumber inputId={`${uid}-remaining-installments-${entity.entityId}`}
                                                                value={entity.remainingInstallments}
                                                                onValueChange={(e) => handleDebtFieldChange(entity.entityId, 'remainingInstallments', e.value ?? null)}
                                                                locale="fi-FI"
                                                                placeholder="Remaining installments"
                                                                className="w-full"
                                                                min={0}
                                                            />
                                                        </div>
                                                        <div className="flex-1 min-w-0">
                                                            <label htmlFor={`${uid}-installment-amount-${entity.entityId}`} className="text-xs mb-1 block text-muted-foreground">
                                                                Installment Amount
                                                            </label>
                                                            <InputNumber inputId={`${uid}-installment-amount-${entity.entityId}`}
                                                                value={entity.installmentAmount}
                                                                onValueChange={(e) => handleDebtFieldChange(entity.entityId, 'installmentAmount', e.value ?? null)}
                                                                mode="currency"
                                                                currency={entity.currency}
                                                                locale="fi-FI"
                                                                placeholder="Installment amount"
                                                                className="w-full"
                                                                min={0}
                                                            />
                                                        </div>
                                                    </div>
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
                                Reconciliation Summary for {formatYearMonth(selectedYearMonth)}
                            </h3>

                            <div className="grid grid-cols-2 gap-4 mb-6">
                                <div>
                                    <span className="text-sm text-muted-foreground">
                                        Entities Changed
                                    </span>
                                    <p className="text-2xl font-bold text-foreground">
                                        {entitiesChanged.length}
                                    </p>
                                </div>
                                <div>
                                    <span className="text-sm text-muted-foreground">
                                        Total Variance
                                    </span>
                                    <p className={`text-2xl font-bold ${totalVariance >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                        {totalVariance >= 0 ? '+' : ''}{formatCurrency(totalVariance, entities[0]?.currency || 'EUR')}
                                    </p>
                                </div>
                            </div>

                            {entitiesChanged.length > 0 && (
                                <div className="space-y-2">
                                    <h4 className={`text-sm font-medium ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                        Changes
                                    </h4>
                                    {entitiesChanged.map((entity) => (
                                        <div key={entity.entityId} className="flex items-center justify-between py-2 border-b border-border last:border-0">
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
                                                <span className={`ml-2 text-sm ${entity.variance >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                                    ({entity.variance >= 0 ? '+' : ''}{formatCurrency(entity.variance, entity.currency)})
                                                </span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        {entitiesChanged.length === 0 && (
                            <div className={`flex items-center justify-center py-4 ${isDark ? 'text-green-400' : 'text-green-600'}`}>
                                <MdCheck className="mr-2" />
                                All balances match — we&apos;ll still record this check-in to keep your forecasts anchored.
                            </div>
                        )}
                    </div>
                );

            default:
                return null;
        }
    };

    const renderFooter = () => {
        // Nothing to confirm (still loading, failed, or no accounts yet).
        if (entities.length === 0) return undefined;

        const canProceed = () => {
            switch (activeStep) {
                case 0: return entities.length > 0;
                case 1: return true; // Can proceed without entering all balances
                // Allow completing even when nothing changed — recording the
                // check-in still anchors this month's balances for projections.
                case 2: return entities.some(e => e.actualBalance !== null);
                default: return false;
            }
        };

        // Simple mode: one screen, one button — enter balances, save.
        if (isSimple) {
            return (
                <div className="flex justify-end pt-4">
                    <Button
                        label="Save check-in"
                        icon={<MdCheck />}
                        severity="success"
                        onClick={handleComplete}
                        loading={isSaving}
                        disabled={activeStep === 0 || !sessionId || !entities.some(e => e.actualBalance !== null)}
                    />
                </div>
            );
        }

        return (
            <div className="flex justify-between pt-4">
                <Button
                    label="Back"
                    icon={<MdArrowBack />}
                    text
                    onClick={() => setActiveStep(s => s - 1)}
                    disabled={activeStep === 0}
                />
                {activeStep < 2 ? (
                    <Button
                        label="Continue"
                        icon={<MdArrowForward />}
                        iconPos="right"
                        onClick={() => {
                            if (activeStep === 0) {
                                handleStartSession();
                            } else {
                                setActiveStep(s => s + 1);
                            }
                        }}
                        disabled={!canProceed()}
                    />
                ) : (
                    <Button
                        label="Save check-in"
                        icon={<MdCheck />}
                        severity="success"
                        onClick={handleComplete}
                        loading={isSaving}
                        disabled={!canProceed()}
                    />
                )}
            </div>
        );
    };

    return (
        <>
        <Dialog
            visible={visible}
            onHide={onHide}
            header="Monthly Check-in"
            style={{ width: '700px', maxWidth: '95vw' }}
            modal
            // No dismissableMask: a stray click outside must not discard the
            // balances typed in; the close button and Esc stay deliberate.
            footer={renderFooter()}
        >
            <div className="space-y-6">
                {!isSimple && <Steps model={WIZARD_STEPS} activeIndex={activeStep} readOnly />}

                {error && (
                    <div className="flex items-center p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-500">
                        <MdError className="mr-2" />
                        {error}
                    </div>
                )}

                <div className="min-h-100">
                    {renderStep()}
                </div>
            </div>
        </Dialog>
        </>
    );
}
