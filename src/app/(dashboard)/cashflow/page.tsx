'use client';

import { useState, useRef, useEffect, useCallback, useMemo, startTransition } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Tag } from '@/components/ui/tag';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCurrency, formatDate, formatYearMonth } from '@/lib/constants';
import { helpText } from '@/lib/plain-language';
import type { CardStatementBreakdown } from '@/lib/actions/bank';
// The ECharts-based charts are large; code-split them into their own chunk so
// they don't bloat the cashflow page's initial JS (ssr:false — charts are
// client-only anyway). A short-delayed placeholder holds their layout height.
const ChartLoading = () => <div className="h-72 lg:h-96 rounded-lg bg-muted animate-pulse" />;
const MonthlyFlowChart = dynamic(
    () => import('@/components/charts/monthly-flow-chart').then((m) => m.MonthlyFlowChart),
    { ssr: false, loading: ChartLoading },
);
const CashflowWaterfallChart = dynamic(
    () => import('@/components/charts/cashflow-waterfall-chart').then((m) => m.CashflowWaterfallChart),
    { ssr: false, loading: ChartLoading },
);
const ExpenseTreemapChart = dynamic(
    () => import('@/components/charts/expense-treemap-chart').then((m) => m.ExpenseTreemapChart),
    { ssr: false, loading: ChartLoading },
);
import { getCashflowPage, type CashflowPageData } from '@/lib/actions/cashflow-page';
import { getCardStatementBreakdownForAccount } from '@/lib/actions/bank';
import { lineHref } from '@/lib/line-links';
import { LoadError } from '@/components/ui/load-error';
import { AlertBanner } from '@/components/ui/alert-banner';
import { ChartsPageSkeleton } from '@/components/ui/skeletons';
import { CashflowHeader } from '@/components/cashflow/cashflow-header';
import { MonthDetailsPanel } from '@/components/cashflow/month-details-panel';
import { ProjectionTable } from '@/components/cashflow/projection-table';
import { useMonthSelection } from '@/lib/hooks/use-month-selection';
import { useUrlParam } from '@/lib/hooks/use-url-param';
import type { FinancialAccount, MonthFlowData, CashflowItem, Currency, SalaryConfig, TaxedIncome } from '@/types';
import { MdAccountBalanceWallet, MdAdd, MdAccountTree, MdBarChart, MdTableChart, MdInfoOutline, MdHistory } from 'react-icons/md';
import { Tooltip } from '@/components/ui/tooltip';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { resolveSeriesEditTarget } from '@/lib/cashflow-edit-target';

const EMPTY_FORECAST: CashflowPageData = {
    monthly: [], retrospective: [], salaryConfigs: [], taxedIncomes: [], reconciledMonths: [], cardBreakdowns: [],
};

export default function CashflowPage() {
    const appContext = useAppContext();
    const router = useRouter();

    // Accounts come from AppLayout's context (it already fetches them) — no
    // second getAccounts round trip from this page.
    const contextAccounts = appContext?.accounts;
    const accounts = useMemo(
        () => (contextAccounts ?? []).filter((a: FinancialAccount) => !a.isArchived),
        [contextAccounts]
    );
    const isLoading = !(appContext?.accountsLoaded ?? false);
    // The user's explicit pick; the effective selection falls back to the first
    // active account (and re-picks if the chosen one is archived/deleted).
    const [selectedAccountId, setSelectedAccountId] = useUrlParam<string>(
        'account',
        (value) => accounts.find((a) => a.id === value)?.id ?? null,
        accounts[0]?.id ?? '',
    );
    // Keep the result and its owner together. A refresh can retain the current
    // forecast, but a new selection must never relabel another account's data.
    const [loaded, setLoaded] = useState<{ accountId: string; data: CashflowPageData }>();
    const [failedAccountId, setFailedAccountId] = useState<string>();
    const forecast = loaded?.accountId === selectedAccountId ? loaded.data : undefined;
    const loadFailed = failedAccountId === selectedAccountId;
    const { monthly: projection, retrospective, salaryConfigs, taxedIncomes, cardReview } = forecast ?? EMPTY_FORECAST;
    const reconciledMonths = useMemo(() => new Set(forecast?.reconciledMonths), [forecast]);
    // Per-card statement breakdown for the selected month (drills the Sankey's
    // card bill into individual purchases), keyed by the bank link id.
    const [statementData, setStatementData] = useState<{ account: string; month: string; rows: CardStatementBreakdown[] }>();
    const statementRequest = useRef(0);

    // Display mode
    const displayMode = appContext?.displayMode ?? 'advanced';
    const isSimple = displayMode === 'simple';
    const [showMoreCharts, setShowMoreCharts] = useState(false);

    // Get selected account
    const selectedAccount = accounts.find(a => a.id === selectedAccountId);
    const currency = selectedAccount?.currency || 'EUR';

    // Real bank-actual past months sit to the LEFT of the forecast; everything
    // downstream (strip, table, cards, chart, selected-month lookup) renders this
    // merged list. The yearly rollups stay forecast-only (server-side).
    const displayMonths = useMemo(() => [...retrospective, ...projection], [retrospective, projection]);
    const actualMonths = useMemo(() => new Set(retrospective.map(m => m.yearMonth)), [retrospective]);

    // Single source of truth for month selection — the strip, the table rows and
    // the mobile cards all read/write through this hook.
    const { selectedMonth, setSelectedMonth, months, selectedProjection, nowMonth } =
        useMonthSelection(displayMonths, projection);

    const cardBreakdowns = useMemo(() => {
        const rows = statementData?.account === selectedAccountId && statementData.month === selectedMonth
            ? statementData.rows : [];
        return new Map(rows.map((row) => [row.linkId, row]));
    }, [selectedAccountId, selectedMonth, statementData]);

    // One request for the account; another month of it only needs its card bill.
    const latestRequest = useRef(0);
    const selectedMonthRef = useRef(selectedMonth);
    useEffect(() => { selectedMonthRef.current = selectedMonth; }, [selectedMonth]);
    const loadPage = useCallback(async () => {
        if (!selectedAccountId) return;
        const request = ++latestRequest.current;
        const month = selectedMonthRef.current;
        const result = await getCashflowPage(selectedAccountId, month).catch(() => null);
        if (request !== latestRequest.current) return;
        if (!result?.success || !result.data) {
            setFailedAccountId(selectedAccountId);
            return;
        }
        const data = result.data;
        statementRequest.current += 1;
        startTransition(() => {
            setFailedAccountId(undefined);
            setLoaded({ accountId: selectedAccountId, data });
            setStatementData({ account: selectedAccountId, month, rows: data.cardBreakdowns });
        });
    }, [selectedAccountId]);
    useEffect(() => { void loadPage(); }, [loadPage]);
    useDataRefresh(loadPage);

    const needsCardBill = !!forecast
        && !!statementData && (statementData.account !== selectedAccountId || statementData.month !== selectedMonth);
    useEffect(() => {
        if (!needsCardBill) return;
        const request = ++statementRequest.current;
        void getCardStatementBreakdownForAccount(selectedAccountId, selectedMonth)
            .catch(() => null)
            .then((result) => {
                if (request === statementRequest.current) {
                    setStatementData({ account: selectedAccountId, month: selectedMonth, rows: result?.data ?? [] });
                }
            });
    }, [needsCardBill, selectedAccountId, selectedMonth]);

    // Current balance for the account selector affordance ("Everyday · €1 234"):
    // the anchor month's starting balance for the selected account.
    const accountBalances = useMemo(() => {
        const map = new Map<string, number>();
        const nowRow = projection.find((m) => m.yearMonth === nowMonth) ?? projection[0];
        if (selectedAccountId && nowRow) map.set(selectedAccountId, nowRow.startingBalance);
        return map;
    }, [projection, nowMonth, selectedAccountId]);

    // Convert projection to flow data
    // For salary items, show gross salary as income with tax/contributions as deduction outflows
    const flowData: MonthFlowData | null = useMemo(() => {
        if (!selectedProjection) return null;

        const mapSource = (src: string): CashflowItem['source'] => {
            if (src === 'planned-one-off' || src === 'planned-repeating') return 'planned';
            return src as CashflowItem['source'];
        };

        // Build salary config lookup: linkedRecurringItemId -> SalaryConfig
        const salaryByRecurringId = new Map<string, SalaryConfig>();
        for (const config of salaryConfigs) {
            if (config.isLinkedToRecurring && config.linkedRecurringItemId && config.isActive) {
                salaryByRecurringId.set(config.linkedRecurringItemId, config);
            }
        }

        // Taxed-income lookup by entity id (a taxed-income projection line carries
        // the TaxedIncome's own id as itemId).
        const taxedById = new Map<string, TaxedIncome>();
        for (const ti of taxedIncomes) taxedById.set(ti.id, ti);

        const inflows: CashflowItem[] = [];
        const syntheticOutflows: CashflowItem[] = [];

        for (const item of selectedProjection.incomeBreakdown) {
            const salaryConfig = salaryByRecurringId.get(item.itemId);
            const taxedIncome = item.source === 'taxed-income' ? taxedById.get(item.itemId) : undefined;
            if (salaryConfig) {
                // Compute ratio to handle shared expenses correctly
                const ratio = salaryConfig.netSalary > 0 ? item.amount / salaryConfig.netSalary : 1;
                const taxableBenefitsTotal = (salaryConfig.benefits || [])
                    .filter(b => b.isTaxable)
                    .reduce((sum, b) => sum + b.amount, 0);
                const taxableBase = salaryConfig.grossSalary + taxableBenefitsTotal;
                const taxAmount = taxableBase * (salaryConfig.taxRate / 100) * ratio;
                const contributionsAmount = taxableBase * (salaryConfig.contributionsRate / 100) * ratio;
                const otherDeductions = salaryConfig.otherDeductions * ratio;

                // Show gross salary as income
                inflows.push({
                    id: item.itemId,
                    name: item.name.replace('Salary:', 'Gross Salary:'),
                    amount: salaryConfig.grossSalary * ratio,
                    category: item.category,
                    type: 'income',
                    source: 'salary',
                    isRecurring: true,
                    linkedEntityId: salaryConfig.id,
                    linkedEntityType: 'salary',
                });

                // Add deduction outflows
                if (taxAmount > 0) {
                    syntheticOutflows.push({
                        id: `${salaryConfig.id}-tax`,
                        name: `Tax (${salaryConfig.taxRate}%)`,
                        amount: Math.round(taxAmount * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'salary',
                        isRecurring: true,
                        linkedEntityId: salaryConfig.id,
                        linkedEntityType: 'salary',
                    });
                }
                if (contributionsAmount > 0) {
                    syntheticOutflows.push({
                        id: `${salaryConfig.id}-contributions`,
                        name: `Contributions (${salaryConfig.contributionsRate}%)`,
                        amount: Math.round(contributionsAmount * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'salary',
                        isRecurring: true,
                        linkedEntityId: salaryConfig.id,
                        linkedEntityType: 'salary',
                    });
                }
                if (otherDeductions > 0) {
                    syntheticOutflows.push({
                        id: `${salaryConfig.id}-other-deductions`,
                        name: 'Other Deductions',
                        amount: Math.round(otherDeductions * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'salary',
                        isRecurring: true,
                        linkedEntityId: salaryConfig.id,
                        linkedEntityType: 'salary',
                    });
                }
            } else if (taxedIncome) {
                // Taxed income (bonus / holiday pay): mirror the salary treatment —
                // show the GROSS as income and split tax / contributions / other
                // deductions off as their own outflows. `ratio` scales everything
                // when the projected line differs from the stored net (shared/edge
                // cases); for the normal case it is 1.
                const ti = taxedIncome;
                const ratio = ti.netAmount > 0 ? item.amount / ti.netAmount : 1;
                const taxAmount = ti.taxAmount * ratio;
                const contributionsAmount = ti.contributionsAmount * ratio;
                const otherDeductions =
                    Math.max(0, ti.grossAmount - ti.taxAmount - ti.contributionsAmount - ti.netAmount) * ratio;
                // Effective rates derived from the frozen amounts (works for both
                // custom rates and salary-linked settings).
                const taxPct = ti.grossAmount > 0 ? Math.round((ti.taxAmount / ti.grossAmount) * 1000) / 10 : 0;
                const contribPct = ti.grossAmount > 0 ? Math.round((ti.contributionsAmount / ti.grossAmount) * 1000) / 10 : 0;

                inflows.push({
                    id: item.itemId,
                    name: `Gross: ${item.name}`,
                    amount: ti.grossAmount * ratio,
                    category: item.category,
                    type: 'income',
                    source: 'taxed-income',
                    isRecurring: ti.kind === 'recurring',
                    linkedEntityId: ti.id,
                    linkedEntityType: 'taxed-income',
                });

                if (taxAmount > 0) {
                    syntheticOutflows.push({
                        id: `${ti.id}-tax`,
                        name: `Tax (${taxPct}%)`,
                        amount: Math.round(taxAmount * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'taxed-income',
                        isRecurring: ti.kind === 'recurring',
                        linkedEntityId: ti.id,
                        linkedEntityType: 'taxed-income',
                    });
                }
                if (contributionsAmount > 0) {
                    syntheticOutflows.push({
                        id: `${ti.id}-contributions`,
                        name: `Contributions (${contribPct}%)`,
                        amount: Math.round(contributionsAmount * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'taxed-income',
                        isRecurring: ti.kind === 'recurring',
                        linkedEntityId: ti.id,
                        linkedEntityType: 'taxed-income',
                    });
                }
                if (otherDeductions > 0) {
                    syntheticOutflows.push({
                        id: `${ti.id}-other-deductions`,
                        name: 'Other Deductions',
                        amount: Math.round(otherDeductions * 100) / 100,
                        category: 'Taxes',
                        type: 'expense',
                        source: 'taxed-income',
                        isRecurring: ti.kind === 'recurring',
                        linkedEntityId: ti.id,
                        linkedEntityType: 'taxed-income',
                    });
                }
            } else {
                // Non-salary income — pass through unchanged
                inflows.push({
                    id: item.itemId,
                    name: item.name,
                    amount: item.amount,
                    category: item.category,
                    type: 'income',
                    source: mapSource(item.source),
                    isRecurring: item.source === 'recurring' || item.source === 'salary',
                });
            }
        }

        const outflows: CashflowItem[] = [
            ...syntheticOutflows,
            ...selectedProjection.expenseBreakdown.map(item => ({
                id: item.itemId,
                name: item.name,
                amount: item.amount,
                category: item.category,
                type: 'expense' as const,
                source: mapSource(item.source),
                isRecurring: item.source === 'recurring',
            })),
        ];

        const totalInflows = inflows.reduce((sum, i) => sum + i.amount, 0);
        const totalOutflows = outflows.reduce((sum, o) => sum + o.amount, 0);

        // Actualized month: the flows above are planned amounts, but netChange is
        // the adjusted (still-ahead) net — the gap is what already settled out of
        // today's balance. Pass it so the Sankey can add a balancing flow.
        const alreadySettledNet =
            selectedProjection.isActualized
                && selectedProjection.plannedTotalIncome !== undefined
                && selectedProjection.plannedTotalExpenses !== undefined
                ? selectedProjection.netChange - (selectedProjection.plannedTotalIncome - selectedProjection.plannedTotalExpenses)
                : undefined;

        return {
            yearMonth: selectedMonth,
            accountId: selectedAccountId,
            startingBalance: selectedProjection.startingBalance,
            endingBalance: selectedProjection.endingBalance,
            inflows,
            outflows,
            totalInflows,
            totalOutflows,
            netChange: selectedProjection.netChange, // preserve real net change for balance
            alreadySettledNet,
            isReconciled: reconciledMonths.has(selectedMonth),
        };
    }, [selectedProjection, selectedMonth, selectedAccountId, reconciledMonths, salaryConfigs, taxedIncomes]);

    // Whether the Sankey shows a gross figure (salary or taxed income) — drives
    // the gross-vs-net caption.
    const flowShowsGross = useMemo(
        () => !!flowData?.inflows.some((i) => (i.source === 'salary' || i.source === 'taxed-income') && i.linkedEntityId),
        [flowData]
    );

    const handleEditItem = (itemId: string, source: string, itemType?: string) => {
        // Lines computed from another feature (mortgage, budget, goal, trip, card
        // bill, bank row) are edited there, never here.
        const href = lineHref(source, itemId);
        if (href) {
            router.push(href);
            return;
        }

        // The form itself offers "every time" or "only this month". A salary shows
        // up as its linked recurring item and opens as the salary.
        if (source === 'recurring') {
            const target = resolveSeriesEditTarget(itemId, itemType ?? '', salaryConfigs, taxedIncomes);
            appContext?.openDrawer({ mode: 'edit', ...target, yearMonth: selectedMonth, accountId: selectedAccountId });
            return;
        }

        // Map CashflowItem source to EntityModalRouter entityType
        let entityType = source;
        if (source === 'planned-one-off' || source === 'planned-repeating' || source === 'planned') {
            entityType = 'planned';
        } else if (source === 'salary') {
            entityType = 'salary';
        } else if (source === 'taxed-income') {
            entityType = 'taxed-income';
        } else if (source === 'debt-payment') {
            entityType = 'debt';
        }
        appContext?.openDrawer({
            mode: 'edit',
            entityType,
            entityId: itemId,
            yearMonth: selectedMonth,
            accountId: selectedAccountId,
        });
    };

    const handleAddItem = (type: 'income' | 'expense') => {
        appContext?.openDrawer({
            mode: 'create',
            entityType: type,
            yearMonth: selectedMonth,
            accountId: selectedAccountId,
        });
    };

    const handleManageItems = () => {
        appContext?.openDrawer({
            mode: 'view',
            entityType: 'cashflow-item',
            yearMonth: selectedMonth,
            accountId: selectedAccountId,
        });
    };

    if (isLoading) {
        return <ChartsPageSkeleton />;
    }

    if (accounts.length === 0 && appContext?.accountsFailed) {
        return <LoadError what="your accounts" onRetry={appContext.reloadAccounts} />;
    }

    if (accounts.length === 0) {
        return (
            <Card>
                <div className="text-center py-12 text-muted-foreground">
                    <MdAccountBalanceWallet size={48} className="mb-4" />
                    <h2 className="text-xl font-semibold mb-2 text-foreground">
                        No Cash Accounts
                    </h2>
                    <p className="mb-4">Create a cash account to start tracking your cashflow.</p>
                    <Button
                        label="Create Account"
                        icon={<MdAdd />}
                        onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'account' })}
                    />
                </div>
            </Card>
        );
    }

    return (
        <div className="[overflow-anchor:none]">
            <CashflowHeader
                accounts={accounts}
                selectedAccountId={selectedAccountId}
                onSelectAccount={setSelectedAccountId}
                accountBalances={accountBalances}
                months={months}
                selectedMonth={selectedMonth}
                onSelectMonth={setSelectedMonth}
                reconciledMonths={reconciledMonths}
                actualMonths={actualMonths}
                addDisabled={!forecast || !!selectedProjection?.isActual}
                onAddItem={handleAddItem}
                onManageItems={handleManageItems}
            />

            <div className="space-y-4 lg:space-y-6 max-w-360 mx-auto py-4 lg:py-8">
                {loadFailed && <LoadError what="this account's forecast" stale={!!forecast} onRetry={loadPage} />}
                {!forecast && !loadFailed && <ChartsPageSkeleton />}
                {forecast && <>
                {cardReview === null && (
                    <AlertBanner action={{ label: 'Retry', onClick: loadPage }}>
                        Some card bills could not be calculated. This forecast may be incomplete.
                    </AlertBanner>
                )}
                {cardReview && (
                    <AlertBanner action={{
                        label: 'Review payment',
                        onClick: () => appContext?.openDrawer({
                            mode: 'edit', accountId: selectedAccountId, entityId: cardReview.first.id,
                            entityType: cardReview.first.entityType === 'recurring' ? 'expense' : 'planned',
                        }),
                    }}>
                        Check how <strong className="[overflow-wrap:anywhere]">{cardReview.first.name}</strong> is paid.
                        {cardReview.count > 1 && ` ${cardReview.count.toLocaleString('fi-FI')} expenses need review.`}
                        {' '}Card costs may be missing or in the wrong currency.
                    </AlertBanner>
                )}

                {/* Selected Month Banner */}
                {selectedProjection && (
                    <Card className="bg-linear-to-r! from-accent-600/10 to-accent-400/10 border border-accent-500/20">
                        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                            <div>
                                <p className="text-xs uppercase tracking-wider mb-1 text-muted-foreground">Selected Month</p>
                                <div className="flex items-center gap-2 flex-wrap">
                                    <h2 className="text-2xl font-bold text-foreground">
                                        {formatYearMonth(selectedMonth)}
                                    </h2>
                                    {selectedProjection.isActual && (
                                        <Tooltip content="Figures from real bank transactions, not a forecast"><button type="button" aria-label="About actual months" className="inline-flex min-h-11 items-center"><Tag
                                            icon={<MdHistory className="mr-1" size={13} />}
                                            value={isSimple ? 'From your bank' : 'Actual'}
                                            className="!bg-purple-500/15 !text-purple-500"
                                        /></button></Tooltip>
                                    )}
                                    {selectedProjection.isActualized && (
                                        <Tooltip content={helpText('stillAhead')}><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><Tag
                                            value="adjusted for what's already happened"
                                            severity="info"
                                        /></button></Tooltip>
                                    )}
                                </div>
                                {/* Simple mode leads with a sentence, not numbers. */}
                                {isSimple && (
                                    <p className={`text-sm mt-1 font-medium ${selectedProjection.netChange >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                                        {selectedProjection.isActualized ? (
                                            selectedProjection.netChange >= 0
                                                ? <>You&apos;re on track to end the month with {formatCurrency(selectedProjection.netChange, currency as Currency)} more than you have today.</>
                                                : <>You&apos;re on track to end the month with {formatCurrency(Math.abs(selectedProjection.netChange), currency as Currency)} less than you have today.</>
                                        ) : (
                                            selectedProjection.netChange >= 0
                                                ? <>You&apos;re set to keep {formatCurrency(selectedProjection.netChange, currency as Currency)} this month.</>
                                                : <>You&apos;re set to spend {formatCurrency(Math.abs(selectedProjection.netChange), currency as Currency)} more than comes in this month.</>
                                        )}
                                    </p>
                                )}
                            </div>
                            <div className="flex items-center gap-x-5 whitespace-nowrap text-sm sm:gap-x-6">
                                <div className="text-center">
                                    <div className="text-xs text-muted-foreground">
                                        {isSimple ? 'Money in' : selectedProjection.isActualized ? 'Income left' : 'Income'}
                                    </div>
                                    <div className="text-green-500 font-semibold">+{formatCurrency(selectedProjection.totalIncome, currency as Currency)}</div>
                                    {!isSimple && selectedProjection.isActualized
                                        && selectedProjection.plannedTotalIncome !== undefined
                                        && selectedProjection.plannedTotalIncome !== selectedProjection.totalIncome && (
                                            <div className="text-[10px] text-muted-foreground">
                                                of {formatCurrency(selectedProjection.plannedTotalIncome, currency as Currency)} planned
                                            </div>
                                        )}
                                </div>
                                <div className="text-center">
                                    <div className="text-xs text-muted-foreground">
                                        {isSimple ? 'Money out' : selectedProjection.isActualized ? 'Expenses left' : 'Expenses'}
                                    </div>
                                    <div className="text-red-500 font-semibold">-{formatCurrency(selectedProjection.totalExpenses, currency as Currency)}</div>
                                    {!isSimple && selectedProjection.isActualized
                                        && selectedProjection.plannedTotalExpenses !== undefined
                                        && selectedProjection.plannedTotalExpenses !== selectedProjection.totalExpenses && (
                                            <div className="text-[10px] text-muted-foreground">
                                                of {formatCurrency(selectedProjection.plannedTotalExpenses, currency as Currency)} planned
                                            </div>
                                        )}
                                </div>
                                <div className="text-center">
                                    <div className="text-xs text-muted-foreground">
                                        {isSimple ? 'Left over' : selectedProjection.isActualized ? 'Net left' : 'Net'}
                                    </div>
                                    <div className={`font-semibold ${selectedProjection.netChange >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                        {selectedProjection.netChange >= 0 ? '+' : ''}{formatCurrency(selectedProjection.netChange, currency as Currency)}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </Card>
                )}

                {/* Charts: Left 2/3 (Flow + Projection stacked) | Right 1/3 (Details + Treemap stacked) */}
                <div className={`grid grid-cols-1 ${isSimple && !showMoreCharts ? '' : 'lg:grid-cols-3'} gap-6`}>
                    {/* Left column: 2/3 width — hidden in simple mode unless "Show more" */}
                    {(!isSimple || showMoreCharts) && <div className="lg:col-span-2 space-y-6">
                        <Card>
                            <h3 className="flex items-center font-semibold text-foreground">
                                <MdAccountTree className="mr-2" />Monthly Flow
                                <Tooltip content="Sankey diagram showing how your income flows into expenses. Left side shows individual income sources, center aggregates into your budget, right side breaks down expenses by category and individual items."><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfoOutline
                                    className="info-monthly-flow ml-auto opacity-40 cursor-help"
                                    size={16}
                                /></button></Tooltip>
                            </h3>
                            {/* The Sankey uses GROSS salary and taxed income with
                                taxes/deductions as outflows, so its income figure is
                                deliberately higher than the (net) Selected Month card
                                above — say so instead of confusing. */}
                            {flowShowsGross && (
                                <p className="text-xs mb-3 text-muted-foreground">
                                    Shows gross salary and taxed income — taxes &amp; deductions appear as
                                    outflows, so income here is higher than the net figure above. Click a
                                    deduction to open its source.
                                </p>
                            )}
                            {selectedProjection?.isActualized && (
                                <p className="text-xs mb-3 text-muted-foreground">
                                    Some items are already paid — balance figures account for that.
                                </p>
                            )}
                            {!flowShowsGross && !selectedProjection?.isActualized && <div className="mb-3" />}
                            {flowData ? (
                                <MonthlyFlowChart
                                    data={flowData}
                                    currency={currency as Currency}
                                    height="350px"
                                    cardBreakdowns={cardBreakdowns}
                                    onClickItem={(item) => {
                                        if (item.id === 'new') {
                                            handleAddItem(item.type as 'income' | 'expense');
                                        } else {
                                            const entityId = item.linkedEntityId || item.id;
                                            handleEditItem(entityId, item.source, item.type);
                                        }
                                    }}
                                />
                            ) : (
                                <div className="text-center py-12 text-muted-foreground">
                                    No data for selected month
                                </div>
                            )}
                        </Card>

                        <Card>
                            <h3 className="flex items-center font-semibold mb-3 text-foreground">
                                <MdBarChart className="mr-2" />Cashflow Projection
                                <Tooltip content="Waterfall chart showing your projected balance over time. Green bars represent income, red bars represent expenses, and the line tracks your running balance across months. Tap a month to select it."><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfoOutline
                                    className="info-waterfall ml-auto opacity-40 cursor-help"
                                    size={16}
                                /></button></Tooltip>
                            </h3>
                            <CashflowWaterfallChart
                                data={displayMonths}
                                currency={currency as Currency}
                                height="350px"
                                nowMonth={nowMonth}
                                onSelectMonth={setSelectedMonth}
                            />
                        </Card>
                    </div>}

                    {/* Right column: 1/3 width */}
                    <div className="space-y-6">
                        <Card>
                            <h3 className="flex items-center font-semibold mb-2 text-foreground">
                                Month Details
                                <Tooltip content="Detailed breakdown of all income and expense items for the selected month. Shows starting and ending balance with the net change. Click any item to edit it."><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfoOutline
                                    className="info-month-details ml-auto opacity-40 cursor-help"
                                    size={16}
                                /></button></Tooltip>
                            </h3>
                            {/* Keyed on the month so switching months fade-rises the panel in
                                (cheap remount — the heavy projection table below is NOT keyed). */}
                            <div key={selectedMonth} className="animate-rise-in">
                                <MonthDetailsPanel
                                    projection={selectedProjection}
                                    currency={currency as Currency}
                                    onEditItem={handleEditItem}
                                    isSimple={isSimple}
                                />
                                {[...cardBreakdowns.values()].map((bill) => (
                                    <details key={bill.linkId} className="mt-2 border-t border-border text-sm">
                                        <summary className="min-h-11 cursor-pointer content-center py-2 font-medium break-words">
                                            {bill.cardName} · {bill.transactions.length} transactions
                                        </summary>
                                        <ul className="divide-y divide-border">
                                            {bill.transactions.map((row, index) => (
                                                <li key={index} className="flex items-baseline justify-between gap-2 py-1">
                                                    <span className="min-w-0 break-words">
                                                        {row.name}
                                                        <span className="block text-xs text-muted-foreground">
                                                            {formatDate(row.date)}{row.amount < 0 && ' · Refund'}
                                                        </span>
                                                    </span>
                                                    <span className="shrink-0 tabular-nums">{formatCurrency(row.amount, currency as Currency)}</span>
                                                </li>
                                            ))}
                                        </ul>
                                    </details>
                                ))}
                            </div>
                        </Card>

                        {selectedProjection && selectedProjection.expenseBreakdown.length > 0 && (!isSimple || showMoreCharts) && (
                            <Card className="overflow-visible">
                                <h3 className="flex items-center font-semibold mb-3 text-foreground">
                                    <MdBarChart className="mr-2" />Expenses Breakdown
                                    <Tooltip content="Treemap showing the proportional size of each expense category and item for the selected month. Larger blocks represent bigger expenses, making it easy to spot where most money goes."><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfoOutline
                                        className="info-treemap ml-auto opacity-40 cursor-help"
                                        size={16}
                                    /></button></Tooltip>
                                </h3>
                                <ExpenseTreemapChart
                                    expenses={selectedProjection.expenseBreakdown}
                                    currency={currency as Currency}
                                    height="350px"
                                    cardBreakdowns={cardBreakdowns}
                                    onClickItem={(item) => handleEditItem(item.itemId, item.source, 'expense')}
                                />
                            </Card>
                        )}
                    </div>
                </div>

                {/* Details toggle for simple mode (charts + the all-months table) */}
                {isSimple && (
                    <div className="text-center">
                        <Button
                            label={showMoreCharts ? 'Hide details' : 'Show details'}
                            text
                            severity="secondary"
                            onClick={() => setShowMoreCharts(!showMoreCharts)}
                        />
                    </div>
                )}

                {/* Data Table */}
                <div className={isSimple && !showMoreCharts ? 'hidden' : ''}>
                    <div className="mt-4 pt-6 border-t-2 border-border">
                        <p className="text-xs uppercase tracking-wider mb-3 text-muted-foreground">All Months Overview</p>
                    </div>
                    <Card>
                        <h3 className="flex items-center font-semibold mb-3 text-foreground">
                            <MdTableChart className="mr-2" />Projection Data
                            <Tooltip content="Table showing the full projection across all months — not just the selected one. Displays income, expenses, net change, and running balance. Click any row to jump to that month."><button type="button" aria-label="More information" className="inline-flex min-h-11 min-w-11 items-center justify-center"><MdInfoOutline
                                className="info-projection ml-auto opacity-40 cursor-help"
                                size={16}
                            /></button></Tooltip>
                        </h3>
                        <ProjectionTable
                            displayMonths={displayMonths}
                            nowMonth={nowMonth}
                            selectedMonth={selectedMonth}
                            selectedProjection={selectedProjection}
                            onSelectMonth={setSelectedMonth}
                            currency={currency as Currency}
                            isSimple={isSimple}
                        />
                    </Card>
                </div>
                </>}
            </div>
        </div>
    );
}
