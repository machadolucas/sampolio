'use client';

import { PageHeader, ControlGroup, MaterialToolbar } from '@/components/ui/page-header';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/auth-client';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import { SelectButton } from '@/components/ui/select-button';
import { KpiGridSkeleton } from '@/components/ui/skeletons';
import { Tag } from '@/components/ui/tag';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { getOverviewData, type OverviewData } from '@/lib/actions/dashboard-data';
import {
    assembleWealthProjection,
    currentCashBalances,
    getEuriborDue,
    getWealthCurrencies,
    pickBudgetBanner,
    selectWealthCurrency,
    summarizeCardCredit,
} from '@/lib/wealth-assembly';
import { deriveHeroSummary, isZeroMoney } from '@/lib/overview-hero';
import { computeScopedNetWorth, WEALTH_SCOPE_TEXT } from '@/lib/wealth-chart-style';
import { netWorthChangeSinceLastMonth } from '@/lib/wealth-history';
import type { TimeHorizon, Currency } from '@/types';
import { StatusHeroCard } from '@/components/ui/status-hero-card';
import { KpiTile } from '@/components/ui/kpi-tile';
import { AlertBanner } from '@/components/ui/alert-banner';
import { BannerStack, isCheckInBannerVisible } from '@/components/overview/banner-stack';
import { KpiGroup } from '@/components/overview/kpi-group';
import { NetWorthExplainDialog } from '@/components/overview/net-worth-explain-dialog';
import { WealthDistribution } from '@/components/overview/wealth-distribution';
import { plainTerm, helpText } from '@/lib/plain-language';
import { hasPlanCheck, PlanCheckCard } from '@/components/overview/forecast-vs-actual-card';
import { MdSync, MdShowChart, MdEuro, MdAccountBalanceWallet, MdBarChart, MdGroup, MdCreditCard, MdArrowForward, MdAddCircle, MdRemoveCircle, MdHouse, MdHomeWork, MdErrorOutline } from 'react-icons/md';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { oneOf, useUrlParam } from '@/lib/hooks/use-url-param';

// Chart.js (@/components/ui/chart) is heavy and client-only — code-split both charts
// so they leave the Overview route's first-load JS. Imported from their own
// modules (never a barrel that would drag in the ECharts charts' side effects).
const ChartLoading = () => <div className="h-72 lg:h-96 rounded-lg bg-muted animate-pulse" />;
const NetWorthChart = dynamic(
    () => import('@/components/charts/net-worth-chart').then((m) => m.NetWorthChart),
    { ssr: false, loading: ChartLoading },
);
// The entity drawer is large and only opens on a KPI tap — load it on demand.
const EntityListDrawer = dynamic(
    () => import('@/components/ui/entity-list-drawer').then((m) => m.EntityListDrawer),
    { ssr: false },
);
const WealthChart = dynamic(
    () => import('@/components/charts/wealth-chart').then((m) => m.WealthChart),
    { ssr: false, loading: ChartLoading },
);

type EntityCategory = 'cash' | 'investments' | 'receivables' | 'debts';

function buildOverviewSnapshot(data: OverviewData, currencies: Currency[], currency: Currency, asOf: Date) {
    const wealth = selectWealthCurrency(data.wealth, currency);
    const month = `${asOf.getFullYear()}-${String(asOf.getMonth() + 1).padStart(2, '0')}`;
    return { data, currencies, currency, asOf, wealth, assembly: assembleWealthProjection(wealth, data.userId, month, 60, asOf) };
}

type OverviewHorizon = Exclude<TimeHorizon, 'custom'>;
const HORIZON_MONTHS = { '6m': 6, '1y': 12, '3y': 36, '5y': 60 } as const;
const parseHorizon = oneOf<OverviewHorizon>('6m', '1y', '3y', '5y');
const parseScope = oneOf<'liquid' | 'total'>('liquid', 'total');
const HORIZON_OPTIONS = [
    { label: '6M', value: '6m' },
    { label: '1Y', value: '1y' },
    { label: '3Y', value: '3y' },
    { label: '5Y', value: '5y' },
];

const SCOPE_OPTIONS = [
    { label: 'Total', value: 'total' },
    { label: 'Liquid', value: 'liquid' },
];

export default function OverviewPage() {
    const router = useRouter();
    const { data: session } = useSession();
    const appContext = useAppContext();

    const [horizon, setHorizon] = useUrlParam<OverviewHorizon>('range', parseHorizon, '1y');
    const [showBreakdown, setShowBreakdown] = useState(true);
    // Liquid net worth includes debts and credit cards, unlike the gross Liquid Assets tile.
    const [wealthScope, setWealthScope] = useUrlParam<'liquid' | 'total'>('scope', parseScope, 'total');
    // Simple mode: the grouped KPI grid stays collapsed behind "See all balances".
    const [showAllKpis, setShowAllKpis] = useState(false);
    const [entityDrawer, setEntityDrawer] = useState<{ visible: boolean; category: EntityCategory }>({ visible: false, category: 'cash' });
    // Latched on first open so the lazily loaded drawer keeps its close animation.
    const [entityDrawerMounted, setEntityDrawerMounted] = useState(false);
    if (entityDrawer.visible && !entityDrawerMounted) setEntityDrawerMounted(true);
    // Plain-words net-worth breakdown, opened by tapping the Net Worth KPI.
    const [explainNetWorthVisible, setExplainNetWorthVisible] = useState(false);
    const displayMode = appContext?.displayMode ?? 'advanced';
    const isSimple = displayMode === 'simple';

    // The last SUCCESSFUL load: raw inputs + the assembled wealth projection.
    // A failed refresh keeps it on screen (with an error banner) rather than
    // replacing it with totals computed from missing data.
    const [snapshot, setSnapshot] = useState<ReturnType<typeof buildOverviewSnapshot> | null>(null);
    const pickedCurrency = useRef<Currency | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [retrying, setRetrying] = useState(false);

    const fetchData = useCallback(async () => {
        try {
            // One aggregate read (one round trip) instead of ~30 serial actions.
            const res = await getOverviewData();
            if (!res.success || !res.data) {
                setLoadError(res.error || "Couldn't load the overview. Try again.");
                return;
            }
            const currencies = getWealthCurrencies(res.data.wealth);
            const pick = pickedCurrency.current;
            const currency = pick && currencies.includes(pick) ? pick : currencies[0];
            setSnapshot(buildOverviewSnapshot(res.data, currencies, currency, new Date()));
            if (currency !== pick) pickedCurrency.current = null;
            setLoadError(null);
        } catch (err) {
            console.error('Failed to fetch data:', err);
            setLoadError("Couldn't load the overview. Check your connection and try again.");
        }
    }, []);

    const handleCurrencyChange = (currency: Currency) => {
        if (!snapshot || currency === snapshot.currency || !snapshot.currencies.includes(currency)) return;
        try {
            setSnapshot(buildOverviewSnapshot(snapshot.data, snapshot.currencies, currency, snapshot.asOf));
            pickedCurrency.current = currency;
        } catch (error) {
            console.error('Failed to assemble the selected Overview currency:', error);
            setLoadError("Couldn't show that currency. Try again.");
        }
    };

    useEffect(() => {
        // A mount immediately cleaned up by React should not queue a second
        // expensive Overview read ahead of the live mount's request.
        let active = true;
        queueMicrotask(() => { if (active) void fetchData(); });
        return () => { active = false; };
    }, [fetchData]);

    useDataRefresh(fetchData);

    const handleRetry = useCallback(async () => {
        setRetrying(true);
        try {
            await fetchData();
        } finally {
            setRetrying(false);
        }
    }, [fetchData]);

    // Everything below derives from the last successful snapshot.
    const displayCurrency = snapshot?.currency ?? 'EUR';
    const wealth = snapshot?.wealth;
    const accounts = useMemo(() => wealth?.accounts ?? [], [wealth]);
    const investments = useMemo(() => wealth?.investments ?? [], [wealth]);
    const receivables = useMemo(() => wealth?.receivables ?? [], [wealth]);
    const debts = useMemo(() => wealth?.debts ?? [], [wealth]);
    const projection = useMemo(() => snapshot?.assembly.months ?? [], [snapshot]);
    const history = useMemo(() => snapshot?.data.historyByCurrency[displayCurrency] ?? [], [snapshot, displayCurrency]);
    const cashCurrentBalances = useMemo(() => (wealth ? currentCashBalances(wealth) : new Map<string, number>()), [wealth]);
    const { outstandingTotal: cardLiabilitiesTotal, credit: cardCredit } = useMemo(
        () => summarizeCardCredit(wealth?.cardLiabilities ?? []),
        [wealth]
    );
    const hasEstimatedCard = wealth?.cardLiabilities.some((card) => card.isEstimated);
    const splitNetTotal = (wealth?.splitNetCents ?? 0) / 100;
    const mortgageSummary = snapshot?.assembly.mortgageSlice ?? null;
    const data = snapshot?.data;
    const asOf = snapshot?.asOf;
    const euriborDue = useMemo(() => data && asOf ? getEuriborDue(data.wealth.mortgages, asOf) : null, [data, asOf]);
    const lastReconciled = snapshot?.data.lastReconciledMonth ?? null;
    const bankAttention = snapshot?.data.bankAttention ?? [];
    const checkInRemindersEnabled = snapshot?.data.checkInRemindersEnabled ?? true;
    const primaryAccount = accounts[0];
    const planCheck = primaryAccount ? wealth?.cashProjections[primaryAccount.id] : undefined;
    const showPlanCheck = planCheck && hasPlanCheck(planCheck.monthly, planCheck.retrospective);
    const hasCashAccounts = Boolean(data?.wealth.accounts.length);
    const showCashSetup = !hasCashAccounts && isZeroMoney(splitNetTotal);
    const splitOnly = !primaryAccount && !isZeroMoney(splitNetTotal) && !investments.length &&
        !receivables.length && !debts.length && !wealth?.cardLiabilities.length && !wealth?.mortgages.length;
    const compactBalances = (isSimple || splitOnly) && !showAllKpis;

    // Current month
    const currentYearMonth = snapshot?.assembly.startDate ?? '';

    const budgetBanner = useMemo(
        () => pickBudgetBanner(snapshot?.data.budgets ?? [], currentYearMonth),
        [snapshot, currentYearMonth]
    );

    // While the check-in reminder banner shows, it is the single check-in entry
    // point — the header button hides to avoid duplicate affordances.
    const checkInBannerVisible = isCheckInBannerVisible(checkInRemindersEnabled, lastReconciled, currentYearMonth);

    // The series starts this month. Both charts and the summary include the
    // selected end month (e.g. this month plus 60 future months for 5Y).
    const filteredProjection = useMemo(
        () => projection.slice(0, HORIZON_MONTHS[horizon] + 1),
        [projection, horizon]
    );
    const visibleHistory = useMemo(
        () => history.slice(-HORIZON_MONTHS[horizon]),
        [history, horizon]
    );

    // Calculate KPI values
    const kpiValues = useMemo(() => {
        // Prefer the latest real balance (bank sync / reconciliation) over the
        // manually-entered starting value, so the bank value is the source of truth.
        const cashTotal = accounts.reduce((sum, a) => sum + (cashCurrentBalances.get(a.id) ?? a.startingBalance), 0);
        // `??`, not `||`: an investment reconciled to exactly 0 is worth 0.
        const investmentsTotal = investments.reduce((sum, i) => sum + (i.currentValuation ?? i.startingValuation), 0);
        const receivablesTotal = receivables.reduce((sum, r) => sum + r.currentBalance, 0);
        const debtsTotal = debts.reduce((sum, d) => sum + d.initialPrincipal, 0);

        // Member's home equity (stake − loan-share liability) adds to net worth.
        const mortgageEquity = mortgageSummary?.equity ?? 0;
        const mortgageLiability = mortgageSummary?.liability ?? 0;

        // Linked credit-card outstanding is a real liability (read live from the bank).
        // Split balance (Splitwise replacement) adds when owed, subtracts when owing.
        const netWorth = cashTotal + investmentsTotal + receivablesTotal - debtsTotal - cardLiabilitiesTotal + mortgageEquity + splitNetTotal;

        const liquidAssets = cashTotal + investmentsTotal;

        return {
            netWorth,
            // undefined (badge hidden) unless last month's balances are fully known.
            netWorthChange: netWorthChangeSinceLastMonth(history, currentYearMonth, netWorth + cardLiabilitiesTotal),
            cashTotal,
            investmentsTotal,
            liquidAssets,
            receivablesTotal,
            debtsTotal,
            cardLiabilitiesTotal,
            splitNetTotal,
            mortgageEquity,
            mortgageLiability,
        };
    }, [accounts, investments, receivables, debts, history, currentYearMonth, mortgageSummary, cardLiabilitiesTotal, splitNetTotal, cashCurrentBalances]);

    const endMonth = filteredProjection.at(-1);
    const currentWorth = computeScopedNetWorth({ ...kpiValues, cashAccountsTotal: kpiValues.cashTotal }, wealthScope);
    const projectedWorth = endMonth && computeScopedNetWorth(endMonth, wealthScope);
    const projectedChange = (projectedWorth ?? currentWorth) - currentWorth;
    const worthLabel = wealthScope === 'total' ? 'Net Worth' : 'Liquid Net Worth';

    // Hero card: this month's real cash numbers from the per-account forecasts
    // (the wealth projection starts at the current month, so it has no
    // previous month to compare against — see src/lib/overview-hero.ts).
    const heroSummary = useMemo(() => {
        if (!wealth) return null;
        return deriveHeroSummary({
            accountIds: wealth.accounts.map((a) => a.id),
            cashProjections: wealth.cashProjections,
            currentYearMonth,
            wealthCurrentMonth: projection.find((p) => p.yearMonth === currentYearMonth),
        });
    }, [wealth, projection, currentYearMonth]);

    // Utilization ratio for the credit-card KPI's progress bar; drives its
    // color (green/yellow/red) independently of the tile's own `severity`.
    const cardUtilization = cardCredit ? (cardCredit.limit - cardCredit.available) / cardCredit.limit : null;

    if (!snapshot && loadError === null) {
        return <div className="space-y-4 max-w-360 mx-auto py-4 lg:py-8">
            <PageHeader title="Overview" description="Your balances and long-term picture." />
            <KpiGridSkeleton showTitle={false} />
        </div>;
    }

    const errorBanner = loadError && (
        <AlertBanner
            severity="error"
            icon={<MdErrorOutline />}
            action={{ label: retrying ? 'Retrying…' : 'Retry', onClick: handleRetry }}
        >
            {snapshot
                ? <>{loadError} Showing the balances from the last successful load.</>
                : loadError}
        </AlertBanner>
    );

    // First load failed: never show totals computed from missing data.
    if (!snapshot) {
        return (
            <div className="space-y-4 lg:space-y-6 max-w-360 mx-auto py-4 lg:py-8">
                <PageHeader title="Overview" description="Your balances and long-term picture." />
                {errorBanner || (
                    <AlertBanner severity="error" icon={<MdErrorOutline />} action={{ label: 'Retry', onClick: handleRetry }}>
                        Couldn&apos;t load the overview. Try again.
                    </AlertBanner>
                )}
            </div>
        );
    }

    const checkInText = lastReconciled ? ` Last check-in: ${formatYearMonth(lastReconciled)}.` : '';
    const showCurrencyPicker = snapshot.currencies.length > 1;

    return (
        <div className="space-y-4 lg:space-y-6 max-w-360 mx-auto py-4 lg:py-8">
            <PageHeader title="Overview"
                description={`${showCurrencyPicker ? 'Amounts are shown one currency at a time.' : `Balances and projections in ${displayCurrency}.`}${checkInText}`}
                actions={(showCurrencyPicker || !checkInBannerVisible) && <>
                    {showCurrencyPicker && (
                        <Dropdown
                            aria-label="Overview currency"
                            value={displayCurrency}
                            options={snapshot.currencies.map((currency) => ({ label: currency, value: currency }))}
                            onChange={({ value }) => value && handleCurrencyChange(value)}
                            className="w-24 [&_.ui-input]:min-h-11"
                        />
                    )}
                    {!checkInBannerVisible && <Button label="Monthly check-in" icon={<MdSync />} severity="success" onClick={() => appContext?.openReconcile()} />}
                </>}
            />

            {errorBanner}

            <BannerStack
                checkInRemindersEnabled={checkInRemindersEnabled}
                lastReconciled={lastReconciled}
                currentYearMonth={currentYearMonth}
                onStartCheckIn={() => appContext?.openReconcile()}
                euriborDue={euriborDue}
                onUpdateEuribor={() => router.push('/mortgage?dialog=euribor')}
                bankAttention={bankAttention}
                onReconnectBank={() => router.push('/settings?tab=banking')}
                budgetBanner={budgetBanner}
                onOpenBudget={(id) => router.push(`/budgets/${id}`)}
            />

            {(primaryAccount || showCashSetup) && (
                <StatusHeroCard
                    userName={session?.user?.name || 'there'}
                    summary={heroSummary}
                    currency={displayCurrency}
                />
            )}

            {/* KPI tiles, grouped Net / Assets / Debts & liabilities. Simple mode
                shows just Net Worth + Cash with a "See all" expander. */}
            {compactBalances && (
                <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-3 sm:gap-4">
                        <KpiTile
                            title={plainTerm('netWorth', isSimple)}
                            help={helpText('netWorth')}
                            value={kpiValues.netWorth}
                            currency={displayCurrency}
                            change={kpiValues.netWorthChange}
                            changeLabel={cardLiabilitiesTotal > 0 ? 'vs last month, without cards' : 'vs last month'}
                            icon={<MdShowChart />}
                            severity="info"
                            onClick={() => setExplainNetWorthVisible(true)}
                        />
                        {primaryAccount || showCashSetup ? (
                            <KpiTile
                                title="Cash"
                                value={kpiValues.cashTotal}
                                currency={displayCurrency}
                                icon={<MdAccountBalanceWallet />}
                                severity="success"
                                onClick={() => setEntityDrawer({ visible: true, category: 'cash' })}
                            />
                        ) : !isZeroMoney(splitNetTotal) && (
                            <KpiTile
                                title="Split balance"
                                help={helpText('splitBalance')}
                                value={splitNetTotal}
                                currency={displayCurrency}
                                icon={<MdGroup />}
                                severity={splitNetTotal < 0 ? 'danger' : 'warning'}
                                onClick={() => router.push('/split')}
                            />
                        )}
                    </div>
                    <div className="text-center">
                        <Button label="See all balances" text size="small" severity="secondary" onClick={() => setShowAllKpis(true)} />
                    </div>
                </div>
            )}
            {!compactBalances && (
                <div className={`space-y-4 ${isSimple ? 'animate-fade-in' : ''}`}>
                    <KpiGroup title="Net">
                        <KpiTile
                            title={plainTerm('netWorth', isSimple)}
                            help={helpText('netWorth')}
                            value={kpiValues.netWorth}
                            currency={displayCurrency}
                            change={kpiValues.netWorthChange}
                            changeLabel={cardLiabilitiesTotal > 0 ? 'vs last month, without cards' : 'vs last month'}
                            icon={<MdShowChart />}
                            severity="info"
                            onClick={() => setExplainNetWorthVisible(true)}
                        />
                        <KpiTile
                            title={plainTerm('liquidAssets', isSimple)}
                            help={helpText('liquidAssets')}
                            value={kpiValues.liquidAssets}
                            currency={displayCurrency}
                            icon={<MdEuro />}
                            severity="info"
                        />
                    </KpiGroup>
                    <KpiGroup title="Assets">
                        {(primaryAccount || showCashSetup) && (
                            <KpiTile
                                title="Cash"
                                value={kpiValues.cashTotal}
                                currency={displayCurrency}
                                icon={<MdAccountBalanceWallet />}
                                severity="success"
                                onClick={() => setEntityDrawer({ visible: true, category: 'cash' })}
                            />
                        )}
                        <KpiTile
                            title="Investments"
                            value={kpiValues.investmentsTotal}
                            currency={displayCurrency}
                            icon={<MdBarChart />}
                            severity="success"
                            onClick={() => setEntityDrawer({ visible: true, category: 'investments' })}
                        />
                        <KpiTile
                            title={plainTerm('receivables', isSimple)}
                            help={helpText('receivables')}
                            value={kpiValues.receivablesTotal}
                            currency={displayCurrency}
                            icon={<MdGroup />}
                            severity="warning"
                            onClick={() => setEntityDrawer({ visible: true, category: 'receivables' })}
                        />
                        {mortgageSummary && (
                            <KpiTile
                                title={plainTerm('homeEquity', isSimple)}
                                help={helpText('homeEquity')}
                                value={kpiValues.mortgageEquity}
                                currency={displayCurrency}
                                icon={<MdHouse />}
                                severity="success"
                                onClick={() => router.push('/mortgage')}
                            />
                        )}
                        {kpiValues.splitNetTotal > 0 && (
                            <KpiTile
                                title="Split balance"
                                help={helpText('splitBalance')}
                                value={kpiValues.splitNetTotal}
                                currency={displayCurrency}
                                icon={<MdGroup />}
                                severity="warning"
                                onClick={() => router.push('/split')}
                            />
                        )}
                    </KpiGroup>
                    <KpiGroup title="Debts & liabilities">
                        <KpiTile
                            title="Debts"
                            value={-kpiValues.debtsTotal}
                            currency={displayCurrency}
                            icon={<MdCreditCard />}
                            severity="danger"
                            onClick={() => setEntityDrawer({ visible: true, category: 'debts' })}
                        />
                        {kpiValues.cardLiabilitiesTotal > 0 && (
                            <KpiTile
                                title={plainTerm('creditCards', isSimple)}
                                help={helpText('creditCards')}
                                value={-kpiValues.cardLiabilitiesTotal}
                                currency={displayCurrency}
                                subline={(cardCredit || hasEstimatedCard) && <>
                                    {hasEstimatedCard && <span className="block">Includes estimated debt</span>}
                                    {cardCredit && `${formatCurrency(cardCredit.available, displayCurrency)} available of ${formatCurrency(cardCredit.limit, displayCurrency)} limit`}
                                </>}
                                progress={cardUtilization ?? undefined}
                                progressSeverity={cardUtilization === null ? undefined : cardUtilization >= 0.8 ? 'danger' : cardUtilization >= 0.5 ? 'warning' : 'success'}
                                icon={<MdCreditCard />}
                                severity="danger"
                                onClick={() => router.push('/bank')}
                            />
                        )}
                        {mortgageSummary && (
                            <KpiTile
                                title="Mortgage (your share)"
                                value={-kpiValues.mortgageLiability}
                                currency={displayCurrency}
                                icon={<MdHomeWork />}
                                severity="danger"
                                onClick={() => router.push('/mortgage')}
                            />
                        )}
                        {kpiValues.splitNetTotal < 0 && (
                            <KpiTile
                                title="Split balance"
                                value={kpiValues.splitNetTotal}
                                currency={displayCurrency}
                                icon={<MdGroup />}
                                severity="danger"
                                onClick={() => router.push('/split')}
                            />
                        )}
                    </KpiGroup>
                </div>
            )}

            {/* Where the wealth currently sits — shown in BOTH display modes
                (deliberately outside the chart grid, which Simple mode hides). */}
            <WealthDistribution
                values={kpiValues}
                currency={displayCurrency}
                isSimple={isSimple}
            />

            {/* Main Chart Section */}
            {!isSimple && <div className={`grid grid-cols-1 gap-6 ${showPlanCheck ? 'lg:grid-cols-3' : ''}`}>
                {/* Net Worth Chart */}
                <div className={showPlanCheck ? 'min-w-0 lg:col-span-2' : 'min-w-0'}>
                    <Card>
                        <div className="flex flex-col gap-3 mb-4">
                            <div className="flex items-center justify-between gap-2">
                                <h2 className="text-lg font-semibold text-foreground">
                                    {worthLabel}{showBreakdown || !visibleHistory.length ? ' Projection' : ''}
                                </h2>
                                <Button
                                    icon={showBreakdown ? <MdShowChart /> : <MdBarChart />}
                                    text
                                    severity="secondary"
                                    tooltip={showBreakdown ? 'Show net worth only' : 'Show breakdown'}
                                    aria-label={showBreakdown ? 'Show net worth only' : 'Show breakdown'}
                                    aria-pressed={showBreakdown}
                                    onClick={() => setShowBreakdown(!showBreakdown)}
                                />
                            </div>
                            <ControlGroup aria-label="Projection controls">
                                <SelectButton
                                    aria-label="How far ahead"
                                    value={horizon}
                                    options={HORIZON_OPTIONS}
                                    onChange={(e) => e.value && setHorizon(e.value)}
                                    className="text-sm"
                                />
                                <SelectButton
                                    aria-label="What to count"
                                    value={wealthScope}
                                    options={SCOPE_OPTIONS}
                                    onChange={(e) => e.value && setWealthScope(e.value)}
                                    className="text-sm"
                                />
                            </ControlGroup>
                        </div>

                        {wealthScope === 'liquid' && (
                            <p className="mb-1 text-sm text-muted-foreground">{WEALTH_SCOPE_TEXT.liquid}</p>
                        )}
                        {wealthScope === 'total' && !isZeroMoney(splitNetTotal) && (
                            <p className="mb-1 text-sm text-muted-foreground">The forecast carries today’s Split balance forward unchanged.</p>
                        )}
                        {showBreakdown ? (
                            <WealthChart data={filteredProjection} currency={displayCurrency} scope={wealthScope} />
                        ) : (
                            <NetWorthChart
                                data={filteredProjection}
                                currency={displayCurrency}
                                scope={wealthScope}
                                history={visibleHistory}
                                historyOmitsCards={cardLiabilitiesTotal > 0}
                            />
                        )}
                    </Card>
                </div>

                {/* Plan-vs-reality feedback loop */}
                {primaryAccount && (
                    <div className={showPlanCheck ? 'min-w-0 space-y-6' : 'flex flex-wrap items-center justify-between gap-2 -mt-4 px-2'}>
                        {showPlanCheck ? (
                            <PlanCheckCard
                                key={primaryAccount.id}
                                monthly={planCheck.monthly}
                                retrospective={planCheck.retrospective}
                                accountName={primaryAccount.name}
                                currency={primaryAccount.currency}
                            />
                        ) : (
                            <span className="min-w-0 wrap-anywhere text-sm text-muted-foreground">{primaryAccount.name} · {primaryAccount.currency}</span>
                        )}
                        <Button
                            label="View month details"
                            icon={<MdArrowForward />}
                            iconPos="right"
                            text
                            className={showPlanCheck ? 'w-full' : 'min-h-11'}
                            onClick={() => router.push(`/cashflow?account=${encodeURIComponent(primaryAccount.id)}`)}
                        />
                    </div>
                )}
            </div>}

            {!isSimple && endMonth && projectedWorth !== undefined && (
                <Card>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h2 className="text-lg font-semibold text-foreground">
                                Projected {worthLabel}
                            </h2>
                            <p className="text-sm text-muted-foreground">
                                End of {formatYearMonth(endMonth.yearMonth)} ({horizon.toUpperCase()})
                            </p>
                        </div>
                        <div className="min-w-0 text-left sm:text-right">
                            <p data-slot="projected-worth" className="text-2xl sm:text-3xl font-bold tabular-nums wrap-anywhere text-foreground">
                                {formatCurrency(projectedWorth, displayCurrency)}
                            </p>
                            {isZeroMoney(projectedChange) ? (
                                <span className="text-sm text-muted-foreground">Unchanged from today</span>
                            ) : (
                                <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                                    <Tag
                                        value={`${projectedChange > 0 ? '+' : ''}${formatCurrency(projectedChange, displayCurrency)}`}
                                        severity={projectedChange > 0 ? 'success' : 'danger'}
                                    />
                                    <span className="text-xs text-muted-foreground">from today</span>
                                </div>
                            )}
                        </div>
                    </div>
                    {!!endMonth.cardLiabilitiesTotal && (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 border-t border-border pt-3">
                            <p className="text-sm text-muted-foreground">
                                Projected payments leave {formatCurrency(endMonth.cardLiabilitiesTotal, displayCurrency)} of today’s card debt unpaid.
                            </p>
                            <Button label="Review card settings" text onClick={() => router.push('/settings?tab=banking')} />
                        </div>
                    )}
                </Card>
            )}

            {/* Quick Actions */}
            <MaterialToolbar aria-label="Quick actions" className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {(primaryAccount || showCashSetup) && <>
                    <Button
                        label="Add Income"
                        icon={<MdAddCircle />}
                        severity="success"
                        outlined
                        className="justify-center"
                        onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'income', accountId: primaryAccount?.id })}
                    />
                    <Button
                        label="Add Expense"
                        icon={<MdRemoveCircle />}
                        severity="danger"
                        outlined
                        className="justify-center"
                        onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'expense', accountId: primaryAccount?.id })}
                    />
                </>}
                <Button
                    label="Add Receivable"
                    icon={<MdGroup />}
                    severity="warning"
                    outlined
                    className="justify-center"
                    onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'receivable' })}
                />
                <Button
                    label="Add Debt"
                    icon={<MdCreditCard />}
                    severity="danger"
                    outlined
                    className="justify-center"
                    onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'debt' })}
                />
            </MaterialToolbar>

            {entityDrawerMounted && (
            <EntityListDrawer
                visible={entityDrawer.visible}
                category={entityDrawer.category}
                onClose={() => setEntityDrawer(prev => ({ ...prev, visible: false }))}
                // Through AppLayout so its shared account list (Cashflow's
                // source) refreshes too; it then calls fetchData.
                onRefresh={appContext?.refreshData}
            />
            )}

            <NetWorthExplainDialog
                visible={explainNetWorthVisible}
                onHide={() => setExplainNetWorthVisible(false)}
                values={kpiValues}
                currency={displayCurrency}
            />
        </div>
    );
}
