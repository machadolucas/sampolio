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
import { planGoals, type GoalPlan } from '@/lib/goal-plan';
import { getCurrentYearMonth } from '@/lib/projection';
import { AlertBanner } from '@/components/ui/alert-banner';
import { PageHeader } from '@/components/ui/page-header';
import { GoalCard } from '@/components/goals/goal-card';
import { AddMoneyDialog } from '@/components/goals/add-money-dialog';
import { useGoalMilestones } from '@/lib/hooks/use-goal-milestones';
import { useHighlightParam } from '@/lib/hooks/use-highlight-param';
import { GoalDialog } from '@/components/goals/goal-dialog';
import type { FinancialAccount, Goal } from '@/types';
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
  const [goalPlan, setGoalPlan] = useState<GoalPlan>({ entries: [], archived: [] });
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingGoal, setEditingGoal] = useState<Goal | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const goalList = useRef<HTMLDivElement>(null);
  const [addingTo, setAddingTo] = useState<Goal | null>(null);
  const latest = useRef(0);
  // True once any load succeeded — a failed FIRST load must not render the
  // "Set your first goal" empty state as if the user had no goals.
  const [hasLoadedData, setHasLoadedData] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    const request = ++latest.current;
    try {
      // One aggregate read: goals + accounts + (when any goal needs them) the
      // wealth inputs, whose per-account projections also serve the
      // account-balance goals — each projection is computed exactly once.
      const res = await getGoalsPageData();
      if (request !== latest.current) return;
      if (!res.success || !res.data) {
        // Keep whatever loaded last; never fall back to an empty "no goals" state.
        setLoadError(res.error || "Couldn't load your goals. Try again.");
        return;
      }
      const { userId, goals: loadedGoals, accounts: loadedAccounts, wealth } = res.data;
      const plan = planGoals(loadedGoals, wealth, userId, getCurrentYearMonth(), loadedAccounts);
      setGoalPlan(plan);
      setAccounts(loadedAccounts);
      setLoadError(null);
      setHasLoadedData(true);
    } catch (err) {
      if (request !== latest.current) return;
      console.error('Failed to load goals:', err);
      setLoadError("Couldn't load your goals. Check your connection and try again.");
    } finally {
      if (request === latest.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void fetchData(); });
    return () => { active = false; };
  }, [fetchData]);
  useDataRefresh(fetchData);

  const { entries: active, archived } = goalPlan;
  const tracked = useMemo(() => active.filter((entry) => !entry.warning), [active]);
  useGoalMilestones(tracked);
  const requestedGoal = useHighlightParam('goal', {
    ready: !isLoading && hasLoadedData,
    canReportMissing: !loadError,
    container: goalList,
    onMissing: () => toast.info('Goal could not be found'),
    onHighlighted: (id) => {
      if (archived.some(({ goal }) => goal.id === id)) setShowArchived(true);
    },
  });
  const archivedExpanded = showArchived || archived.some(({ goal }) => goal.id === requestedGoal);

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

  if (isLoading) {
    return <div className="p-4 md:p-6 max-w-5xl mx-auto space-y-4">
      <PageHeader title="Goals" description="Set savings targets and see when your plan reaches them." />
      <ListPageSkeleton showTitle={false} />
    </div>;
  }

  const renderActiveGrid = () => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {active.map(({ goal: g, progress, warning, competingGoalIds, requiredMonthlySaving, targetDatePassed }) => (
        <GoalCard
          key={g.id}
          goal={g}
          progress={progress}
          warning={warning}
          plan={{ competingGoalIds, requiredMonthlySaving, targetDatePassed }}
          onAddMoney={g.trackingMethod === 'manual' ? () => setAddingTo(g) : undefined}
          onEdit={() => openEdit(g)}
          onToggleArchive={() => handleToggleArchive(g)}
          onDelete={() => handleDelete(g)}
        />
      ))}
    </div>
  );

  const renderArchivedGrid = () => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {archived.map(({ goal: g, progress, warning }) => {
        return (
          <GoalCard
            key={g.id}
            goal={g}
            progress={progress}
            warning={warning}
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
              {archivedExpanded && <div className="animate-fade-in mt-2">{renderArchivedGrid()}</div>}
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
