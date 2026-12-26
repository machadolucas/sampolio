'use client';
import { Trash2 as UiTrashIcon } from 'lucide-react';

import { Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAppContext } from '@/components/layout/app-layout';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { ListPageSkeleton } from '@/components/ui/skeletons';
import { MdAdd, MdErrorOutline, MdFlag } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { updateGoal, deleteGoal } from '@/lib/actions/goals';
import { getGoalsPageData } from '@/lib/actions/dashboard-data';
import { calculateGoalProgress, computeGoalPlan } from '@/lib/goal-utils';
import { assembleWealthProjection } from '@/lib/wealth-assembly';
import { AlertBanner } from '@/components/ui/alert-banner';
import { PageHeader } from '@/components/ui/page-header';
import { GoalCard } from '@/components/goals/goal-card';
import { AddMoneyDialog } from '@/components/goals/add-money-dialog';
import { useGoalMilestones } from '@/lib/hooks/use-goal-milestones';
import { useHighlightParam } from '@/lib/hooks/use-highlight-param';
import { GoalDialog } from '@/components/goals/goal-dialog';
import type { FinancialAccount, Goal, MonthlyProjection, WealthProjectionMonth } from '@/types';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';

/** `useSearchParams` (exact links to a goal) needs a Suspense boundary. */
export default function GoalsPage() {
  return (
    <Suspense fallback={null}>
      <GoalsPageInner />
    </Suspense>
  );
}

function GoalsPageInner() {
  // Route children retain their identity when AppLayout changes; subscribe so
  // displayed money updates immediately without remounting drafts or details.
  useAppContext();
  const toast = useToast();
  const announceDeleted = useUndoToast();

  const [isLoading, setIsLoading] = useState(true);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const [cashProjections, setCashProjections] = useState<Map<string, MonthlyProjection[]>>(new Map());
  const [wealthMonths, setWealthMonths] = useState<WealthProjectionMonth[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingGoal, setEditingGoal] = useState<Goal | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const goalList = useRef<HTMLDivElement>(null);
  const [addingTo, setAddingTo] = useState<Goal | null>(null);
  const hasLoadedOnce = useRef(false);
  // True once any load succeeded — a failed FIRST load must not render the
  // "Set your first goal" empty state as if the user had no goals.
  const [hasLoadedData, setHasLoadedData] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    if (!hasLoadedOnce.current) setIsLoading(true);
    try {
      // One aggregate read: goals + accounts + (when any goal needs them) the
      // wealth inputs, whose per-account projections also serve the
      // account-balance goals — each projection is computed exactly once.
      const res = await getGoalsPageData();
      if (!res.success || !res.data) {
        // Keep whatever loaded last; never fall back to an empty "no goals" state.
        setLoadError(res.error || "Couldn't load your goals. Try again.");
        return;
      }
      const { userId, goals: loadedGoals, accounts: loadedAccounts, wealth } = res.data;
      setGoals(loadedGoals);
      setAccounts(loadedAccounts);

      // Projections only for the accounts goals actually track.
      const linkedAccountIds = new Set(
        loadedGoals
          .filter((g) => !g.isArchived && g.trackingMethod === 'account-balance' && g.linkedAccountId)
          .map((g) => g.linkedAccountId as string)
      );
      setCashProjections(new Map(
        [...linkedAccountIds].map((id) => [id, wealth?.cashProjections[id]?.monthly ?? []] as [string, MonthlyProjection[]])
      ));

      // The full wealth projection is needed for net-worth goals directly, AND
      // for the joint plan whenever ANY non-manual goal exists — an
      // account-balance goal's claim also reduces the net-worth pool for
      // later net-worth goals (see computeGoalPlan in goal-utils.ts). The
      // action returns `wealth` exactly in that case.
      if (wealth) {
        const now = new Date();
        const startDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        setWealthMonths(assembleWealthProjection(wealth, userId, startDate, 60, now).months);
      } else {
        setWealthMonths([]);
      }
      setLoadError(null);
      setHasLoadedData(true);
    } catch (err) {
      console.error('Failed to load goals:', err);
      setLoadError("Couldn't load your goals. Check your connection and try again.");
    } finally {
      hasLoadedOnce.current = true;
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);
  useDataRefresh(fetchData);

  const warningFor = (goal: Goal): string | undefined => {
    if (goal.trackingMethod === 'account-balance' && goal.linkedAccountId && !accounts.some((a) => a.id === goal.linkedAccountId)) {
      return 'The linked account no longer exists — edit the goal to pick another.';
    }
    return undefined;
  };

  // Active goals share pools (an account's balance, or net worth) — plan them
  // jointly so cards reflect what's actually left for each goal once earlier
  // (higher-priority / earlier-dated) goals have claimed their share.
  const activeGoals = goals.filter((g) => !g.isArchived);
  const archived = goals.filter((g) => g.isArchived);
  const goalPlan = useMemo(
    () => computeGoalPlan(activeGoals, cashProjections, wealthMonths),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeGoals.map((g) => g.id).join(','), activeGoals.map((g) => g.updatedAt).join(','), cashProjections, wealthMonths]
  );

  useGoalMilestones(goalPlan.entries);
  const requestedGoal = useHighlightParam('goal', {
    ready: !isLoading && hasLoadedData,
    canReportMissing: !loadError,
    container: goalList,
    onMissing: () => toast.info('Goal could not be found'),
    onHighlighted: (id) => {
      if (archived.some((goal) => goal.id === id)) setShowArchived(true);
    },
  });
  const archivedExpanded = showArchived || archived.some((goal) => goal.id === requestedGoal);

  const openCreate = () => { setEditingGoal(null); setDialogOpen(true); };
  const openEdit = (goal: Goal) => { setEditingGoal(goal); setDialogOpen(true); };

  const handleToggleArchive = async (goal: Goal) => {
    const res = await updateGoal(goal.id, { isArchived: !goal.isArchived });
    if (res.success) {
      toast.success(goal.isArchived ? 'Goal unarchived' : 'Goal archived', goal.name);
      notifyDataChanged();
    } else {
      toast.error('Error', res.error || 'Failed to update goal');
    }
  };

  const handleDelete = (goal: Goal) => {
    confirmDialog({
      message: `Delete “${goal.name}”? You can undo it for 24 hours.`,
      header: 'Delete goal',
      icon: <UiTrashIcon size={16}/>,
      acceptLabel: 'Delete',
      severity: 'danger',
      accept: async () => {
        const res = await deleteGoal(goal.id);
        if (res.success) {
          announceDeleted(goal.name, res.data?.undoId);
          notifyDataChanged();
        } else {
          toast.error('Error', res.error || 'Failed to delete goal');
        }
      },
    });
  };

  const active = activeGoals;

  if (isLoading) {
    return <div className="p-4 md:p-6 max-w-5xl mx-auto space-y-4">
      <PageHeader title="Goals" description="Set savings targets and see when your plan reaches them." />
      <ListPageSkeleton showTitle={false} />
    </div>;
  }

  // Active goals render in plan order (priority, then target date, then name)
  // with the joint-plan context; archived goals keep the standalone
  // calculateGoalProgress path (no pool claims — they're no longer competing).
  const renderActiveGrid = () => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {goalPlan.entries.map(({ goal: g, progress, competingGoalIds, requiredMonthlySaving, targetDatePassed }) => (
        <GoalCard
          key={g.id}
          goal={g}
          progress={progress}
          warning={warningFor(g)}
          plan={{ competingGoalIds, requiredMonthlySaving, targetDatePassed }}
          onAddMoney={g.trackingMethod === 'manual' ? () => setAddingTo(g) : undefined}
          onEdit={() => openEdit(g)}
          onToggleArchive={() => handleToggleArchive(g)}
          onDelete={() => handleDelete(g)}
        />
      ))}
    </div>
  );

  const renderArchivedGrid = (list: Goal[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {list.map((g) => {
        const progress = calculateGoalProgress(g, cashProjections, wealthMonths);
        return (
          <GoalCard
            key={g.id}
            goal={g}
            progress={progress}
            warning={warningFor(g)}
            onEdit={() => openEdit(g)}
            onToggleArchive={() => handleToggleArchive(g)}
            onDelete={() => handleDelete(g)}
          />
        );
      })}
    </div>
  );

  return (
    <div ref={goalList} className="p-4 md:p-6 max-w-5xl mx-auto space-y-4">
      <PageHeader title="Goals"
        description="Set savings targets and see when your plan reaches them."
        actions={<Button label="New goal" icon={<MdAdd />} className="shrink-0" onClick={openCreate} />}
      />

      {loadError && (
        <AlertBanner severity="error" icon={<MdErrorOutline />} action={{ label: 'Retry', onClick: () => { void fetchData(); } }}>
          {loadError}
        </AlertBanner>
      )}

      {loadError && !hasLoadedData ? null : active.length === 0 && archived.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <MdFlag size={48} className="opacity-30 mb-4" />
          <p className="text-lg font-medium mb-1">Set your first goal</p>
          <p className="text-sm text-muted-foreground max-w-md mb-4">
            A target amount and a date — Sampolio tracks it against an account&apos;s projected balance,
            your total net worth, or a number you update yourself.
          </p>
          <Button label="New goal" icon={<MdAdd />} onClick={openCreate} />
        </div>
      ) : (
        <>
          {renderActiveGrid()}
          {archived.length > 0 && (
            <div className="pt-2">
              <Button
                label={archivedExpanded ? 'Hide archived' : `Show archived (${archived.length})`}
                aria-expanded={archivedExpanded}
                text
                size="small"
                severity="secondary"
                onClick={() => setShowArchived((s) => !s)}
              />
              {archivedExpanded && <div className="animate-fade-in mt-2">{renderArchivedGrid(archived)}</div>}
            </div>
          )}
        </>
      )}

      <AddMoneyDialog goal={addingTo} onHide={() => setAddingTo(null)} />

      <GoalDialog
        visible={dialogOpen}
        goal={editingGoal}
        accounts={accounts}
        onHide={() => setDialogOpen(false)}
        // GoalDialog announces the change itself; this page refetches via useDataRefresh.
        onSaved={() => {}}
      />
    </div>
  );
}
