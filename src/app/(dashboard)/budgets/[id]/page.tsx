'use client';

import dynamic from 'next/dynamic';
import { PageHeader } from '@/components/ui/page-header';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Menu } from '@/components/ui/menu';
import { Tag } from '@/components/ui/tag';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { MdCloudOff, MdFileDownload, MdMoreVert, MdPlace } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { ListPageSkeleton } from '@/components/ui/skeletons';
import { EmptyState } from '@/components/ui/empty-state';
import { getBudgetById, getBudgets, updateBudget, deleteBudget, unconfirmBudget } from '@/lib/actions/budgets';
import { getTrips } from '@/lib/actions/trips';
import { getProjection } from '@/lib/actions/projection';
import { computeFeasibility, computeActualsRollup, getBudgetMonths } from '@/lib/budget-utils';
import { formatYearMonth, getCurrencySymbol } from '@/lib/constants';
import { BudgetVerdictCard } from '@/components/budgets/budget-verdict-card';
import { BudgetCoverageBars } from '@/components/budgets/budget-coverage-bars';
import { BudgetLinesPanel, BudgetFundingPanel, type RegularIncomeInfo } from '@/components/budgets/budget-panels';
import { BudgetExpenseLog } from '@/components/budgets/budget-expense-log';
import { BudgetSplitExpenses } from '@/components/budgets/budget-split-expenses';
import { BudgetDetailsDialog } from '@/components/budgets/budget-dialogs';
import { BudgetConfirmDialog } from '@/components/budgets/budget-confirm-dialog';
import { BudgetExportDialog } from '@/components/budgets/budget-export-dialog';
import { statusTag } from '@/components/budgets/budget-card';
import type { Budget, Trip } from '@/types';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';

// Chart.js loads with the chart, not with the page.
const BudgetMonthChart = dynamic(
  () => import('@/components/budgets/budget-month-chart').then((m) => m.BudgetMonthChart),
  { ssr: false, loading: () => <div className="h-64 rounded-lg bg-muted animate-pulse" /> },
);

export default function BudgetDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const announceDeleted = useUndoToast();
  const appContext = useAppContext();
  const isSimple = appContext?.displayMode === 'simple';
  const accounts = useMemo(() => appContext?.accounts ?? [], [appContext?.accounts]);
  const appToast = useToast();

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [budget, setBudget] = useState<Budget | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [allBudgets, setAllBudgets] = useState<Budget[]>([]);
  const [regularIncome, setRegularIncome] = useState<RegularIncomeInfo | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const menuRef = useRef<Menu>(null);
  const hasLoadedOnce = useRef(false);

  const budgetId = params.id;

  const fetchData = useCallback(async () => {
    if (!hasLoadedOnce.current) setIsLoading(true);
    try {
      // Trips power the funding dialog's "from a trip" picker + the linked-row
      // labels; all budgets tell the picker which trips are already taken.
      const [res, tripsRes, budgetsRes] = await Promise.all([getBudgetById(budgetId), getTrips(), getBudgets()]);
      if (res.success && res.data) setBudget(res.data);
      // A background refetch that fails transiently keeps the loaded budget;
      // only a genuinely missing one (or a failed first load) leaves the page.
      else if (hasLoadedOnce.current && res.error !== 'Budget not found') return;
      else { router.push('/budgets'); return; }
      setTrips(tripsRes.success && tripsRes.data ? tripsRes.data : []);
      setAllBudgets(budgetsRes.success && budgetsRes.data ? budgetsRes.data : []);
    } catch (err) {
      console.error('Failed to load budget:', err);
      // A thrown fetch (network/server) must not leave the page loading
      // forever: show an error state with Retry when nothing is on screen yet;
      // a failed background refresh keeps the loaded data and says so.
      if (hasLoadedOnce.current) appToast.error('Could not refresh', 'Showing the last loaded data.');
      else setLoadError(true);
    } finally {
      hasLoadedOnce.current = true;
      setIsLoading(false);
    }
  }, [budgetId, router, appToast]);

  useEffect(() => { fetchData(); }, [fetchData]);
  useDataRefresh(fetchData);

  // Refresh just the trips list — used after a trip is created inline from the
  // funding dialog, so the linked-trip label on the funding row resolves once
  // the funding source is saved (no full page refetch needed).
  const refreshTrips = useCallback(async () => {
    const res = await getTrips();
    if (res.success && res.data) setTrips(res.data);
  }, []);

  // Regular income during the period — context only, never part of the budget math.
  const incomeAccountId = budget?.linkedAccountId ?? accounts[0]?.id;
  const includeRegularIncome = budget?.includeRegularIncome;
  const startMonth = budget?.startMonth;
  const endMonth = budget?.endMonth;
  const incomeRequestId = useRef(0);
  const loadRegularIncome = useCallback(async () => {
    const requestId = ++incomeRequestId.current;
    if (!includeRegularIncome || !incomeAccountId || !startMonth || !endMonth) {
      setRegularIncome(null);
      return;
    }
    const account = accounts.find(a => a.id === incomeAccountId);
    if (!account) {
      setRegularIncome(null);
      return;
    }
    const res = await getProjection(incomeAccountId, { startDate: startMonth, endDate: endMonth });
    // Superseded by a newer request, or a failed refetch: keep what is shown.
    if (requestId !== incomeRequestId.current || !res.success || !res.data) return;
    const months = res.data.monthly;
    if (months.length === 0) {
      setRegularIncome(null);
      return;
    }
    // Exclude this feature's own injected lines to avoid circularity once confirmed.
    const totalIncome = months.reduce(
      (sum, m) => sum + m.incomeBreakdown.filter(i => i.source !== 'budget').reduce((s, i) => s + i.amount, 0),
      0
    );
    const expectedMonths = getBudgetMonths({ startMonth, endMonth } as Budget).length;
    setRegularIncome({
      monthlyAverage: totalIncome / months.length,
      currency: account.currency,
      accountName: account.name,
      partial: months.length < expectedMonths,
    });
  }, [includeRegularIncome, incomeAccountId, startMonth, endMonth, accounts]);
  useEffect(() => {
    void loadRegularIncome();
  }, [loadRegularIncome]);
  // Income / cashflow edits elsewhere change the projection this figure reads.
  useDataRefresh(loadRegularIncome);

  const feasibility = useMemo(() => (budget ? computeFeasibility(budget) : null), [budget]);
  const rollup = useMemo(() => (budget ? computeActualsRollup(budget) : null), [budget]);

  // tripId → name of another budget already funding it (this budget excluded),
  // so the funding dialog can disable trips that are already taken elsewhere.
  const tripToBudgetName = useMemo(() => {
    const map: Record<string, string> = {};
    for (const b of allBudgets) {
      if (b.id === budgetId) continue;
      for (const s of b.fundingSources) if (s.linkedTripId) map[s.linkedTripId] = b.name;
    }
    return map;
  }, [allBudgets, budgetId]);

  const toast = (msg: string, severity: 'success' | 'error' = 'success') =>
    severity === 'success' ? appToast.success('Done', msg) : appToast.error('Error', msg);

  if (loadError && !budget) {
    return (
      <div className="max-w-5xl mx-auto space-y-4 p-4 md:p-6"><PageHeader title="Budget" /><div className="rounded-2xl border border-border bg-card">      <EmptyState
        className="py-16"
        icon={<MdCloudOff />}
        title="Couldn't load this budget"
        body="Check your connection and try again."
        action={{ label: 'Retry', onClick: () => { setLoadError(false); hasLoadedOnce.current = false; void fetchData(); } }}
      /></div></div>
    );
  }

  if (isLoading || !budget || !feasibility || !rollup) {
    return <div className="space-y-4 max-w-5xl mx-auto p-4 md:p-6"><PageHeader title="Budget" /><ListPageSkeleton rows={4} showTitle={false} /></div>;
  }

  const tag = statusTag(budget);
  const hasCoverage = feasibility.totalCosts > 0 && feasibility.totalFunding > 0;
  const missingLinkedAccount = budget.status === 'confirmed' && budget.linkedAccountId && !accounts.some(a => a.id === budget.linkedAccountId);

  const handleUnconfirm = () =>
    confirmDialog({
      message: 'Take this budget out of your cashflow? The budget itself is kept — nothing is deleted.',
      header: 'Remove from cashflow',
      acceptLabel: 'Remove it',
      rejectLabel: 'Keep it there',
      accept: async () => {
        const res = await unconfirmBudget(budget.id);
        if (res.success && res.data) {
          setBudget(res.data);
          notifyDataChanged();
          toast('Removed from your cashflow');
        } else {
          toast(res.error ?? 'Something went wrong', 'error');
        }
      },
    });

  const handleArchive = async () => {
    const res = await updateBudget(budget.id, { isArchived: !budget.isArchived });
    if (res.success && res.data) {
      setBudget(res.data);
      notifyDataChanged();
      toast(res.data.isArchived ? 'Archived — it no longer shows in your cashflow' : 'Unarchived');
    } else {
      toast(res.error ?? 'Something went wrong', 'error');
    }
  };

  const handleDelete = () =>
    confirmDialog({
      message: `Delete “${budget.name}” with its costs, funding and spending log? You can undo it for 24 hours.`,
      header: 'Delete budget',
      acceptLabel: 'Delete',
      rejectLabel: 'Keep it',
      severity: 'danger',
      accept: async () => {
        const res = await deleteBudget(budget.id);
        if (res.success) {
          notifyDataChanged();
          announceDeleted(budget.name, res.data?.undoId);
          router.push('/budgets');
        } else toast(res.error ?? 'Something went wrong', 'error');
      },
    });

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto space-y-4">

      {/* Header — stacks on mobile so the title gets the full width instead of
          truncating beside a full-width export button. */}
      <PageHeader title={<span className="flex flex-wrap items-center gap-2">{budget.name}<Tag value={budget.isArchived ? 'Archived' : tag.value} severity={budget.isArchived ? 'secondary' : tag.severity} /></span>} description={<span className="flex flex-wrap items-center gap-1">
            {budget.destination && (
              <>
                <MdPlace size={14} aria-hidden /> {`${budget.destination} · `}
              </>
            )}
            {formatYearMonth(budget.startMonth)} – {formatYearMonth(budget.endMonth)} · {getCurrencySymbol(budget.currency)} ({budget.currency})
      </span>} actions={<>
          <Button label="Export for reporting" icon={<MdFileDownload />} outlined size="small" onClick={() => setExportOpen(true)} />
          <Button icon={<MdMoreVert />} text severity="secondary" aria-label="More budget actions" aria-haspopup="menu" onClick={(e) => menuRef.current?.toggle(e)} />
          <Menu
            ref={menuRef}
            popup
            model={[
              { label: 'Edit details', command: () => setDetailsOpen(true) },
              { label: budget.isArchived ? 'Unarchive' : 'Archive', command: handleArchive },
              { separator: true },
              { label: 'Delete…', command: handleDelete },
            ]}
          />
      </>} />

      {missingLinkedAccount && (
        <div className="p-3 rounded-lg border border-yellow-300 bg-yellow-50 dark:border-yellow-800 dark:bg-yellow-900/20 text-sm">
          The account this budget was linked to no longer exists, so it isn&apos;t showing in any cashflow. Remove it
          from your cashflow and add it again to pick a new account.
        </div>
      )}

      {/* Verdict */}
      <BudgetVerdictCard
        budget={budget}
        feasibility={feasibility}
        onConfirmClick={() => setConfirmOpen(true)}
        onUnconfirmClick={handleUnconfirm}
      />

      {/* Who pays for what */}
      {hasCoverage && (
        <Card>
          <h3 className="text-base font-semibold mb-3">Who pays for what</h3>
          <BudgetCoverageBars allocation={feasibility.allocation} currency={budget.currency} />
        </Card>
      )}

      {/* Costs & funding */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <BudgetLinesPanel budget={budget} onChanged={setBudget} />
        <BudgetFundingPanel
          budget={budget}
          allocation={feasibility.allocation}
          isSimple={!!isSimple}
          regularIncome={regularIncome}
          trips={trips}
          accounts={accounts}
          tripToBudgetName={tripToBudgetName}
          onToggleRegularIncome={async (include) => {
            const res = await updateBudget(budget.id, { includeRegularIncome: include });
            if (res.success && res.data) {
              setBudget(res.data);
              notifyDataChanged();
            }
          }}
          onChanged={setBudget}
          onTripsChanged={refreshTrips}
        />
      </div>

      {/* Month by month (advanced mode) */}
      {!isSimple && feasibility.totalCosts > 0 && feasibility.perMonth.length > 1 && (
        <Card>
          <h3 className="text-base font-semibold mb-3">Month by month</h3>
          <BudgetMonthChart perMonth={feasibility.perMonth} currency={budget.currency} />
        </Card>
      )}

      {/* Spending log */}
      <BudgetExpenseLog budget={budget} rollup={rollup} onChanged={setBudget} />

      {/* Linked split group — read-only, never part of the budget math */}
      {budget.linkedSplitGroupId && <BudgetSplitExpenses budget={budget} />}

      {/* Dialogs */}
      <BudgetDetailsDialog visible={detailsOpen} budget={budget} onHide={() => setDetailsOpen(false)} onSaved={setBudget} />
      <BudgetConfirmDialog
        visible={confirmOpen}
        budget={budget}
        accounts={accounts}
        onHide={() => setConfirmOpen(false)}
        onConfirmed={(b) => {
          setBudget(b);
          notifyDataChanged();
          const hasTripFunding = b.fundingSources.some((s) => s.linkedTripId);
          toast(
            hasTripFunding
              ? "Added to your cashflow — your forecast now includes this budget. Trip reimbursements now arrive through this budget's funding."
              : 'Added to your cashflow — your forecast now includes this budget'
          );
        }}
      />
      <BudgetExportDialog visible={exportOpen} budget={budget} onHide={() => setExportOpen(false)} />
    </div>
  );
}
