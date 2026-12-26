'use client';

import { PageHeader } from '@/components/ui/page-header';

import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { LoadError } from '@/components/ui/load-error';
import { ListPageSkeleton } from '@/components/ui/skeletons';
import { useAppContext } from '@/components/layout/app-layout';
import { getBudgets } from '@/lib/actions/budgets';
import { getTrips } from '@/lib/actions/trips';
import { getAccounts } from '@/lib/actions/accounts';
import { TripsSection } from '@/components/trips/trips-section';
import { BudgetsSection } from '@/components/budgets/budgets-section';
import type { Budget, Trip, FinancialAccount } from '@/types';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';

/**
 * "Trips & Budgets" — the merged travel/project planning page. Trips (per-diem
 * calculator) come first, then Budgets (bounded project/grant budgets). Both
 * are fetched together here and share one first-load skeleton + refresh
 * callback; each section owns its own dialogs and mutation flows.
 */
/** `useSearchParams` (exact links to a trip) needs a Suspense boundary. */
export default function TripsAndBudgetsPage() {
  return (
    <Suspense fallback={null}>
      <TripsAndBudgets />
    </Suspense>
  );
}

function TripsAndBudgets() {
  const appContext = useAppContext();

  const [isLoading, setIsLoading] = useState(true);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const hasLoadedOnce = useRef(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [hasData, setHasData] = useState(false);

  const fetchData = useCallback(async () => {
    if (!hasLoadedOnce.current) setIsLoading(true);
    try {
      const [budgetsRes, tripsRes, accountsRes] = await Promise.all([getBudgets(), getTrips(), getAccounts()]);
      // A part that failed keeps what is on screen instead of emptying it.
      if (budgetsRes.success && budgetsRes.data) setBudgets(budgetsRes.data);
      if (tripsRes.success && tripsRes.data) setTrips(tripsRes.data);
      if (accountsRes.success && accountsRes.data) setAccounts(accountsRes.data);
      const failed = !budgetsRes.success || !tripsRes.success || !accountsRes.success;
      setLoadFailed(failed);
      if (!failed) setHasData(true);
    } catch (err) {
      console.error('Failed to load trips & budgets:', err);
      setLoadFailed(true);
    } finally {
      hasLoadedOnce.current = true;
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);
  useDataRefresh(fetchData);

  if (isLoading) {
    return <div className="space-y-4 max-w-5xl mx-auto p-4 md:p-6"><PageHeader title="Trips & Budgets" /><ListPageSkeleton showTitle={false} /></div>;
  }

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto space-y-10">
      <PageHeader title="Trips & Budgets" />
      {loadFailed && <LoadError what="your trips and budgets" stale={hasData} onRetry={fetchData} />}
      {(hasData || !loadFailed) && (
        <>
          <TripsSection
            trips={trips}
            accounts={accounts}
            budgets={budgets}
            ready={hasData}
            loadFailed={loadFailed}
            onChanged={fetchData}
          />
          <BudgetsSection budgets={budgets} onChanged={fetchData} />
        </>
      )}
    </div>
  );
}
