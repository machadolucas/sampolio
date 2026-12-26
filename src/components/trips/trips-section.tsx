'use client';

import { MaterialToolbar } from '@/components/ui/page-header';

import { Trash2 } from 'lucide-react';

import { useState, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { MdAdd, MdFlightTakeoff } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { updateTrip, deleteTrip } from '@/lib/actions/trips';
import { TripCard } from '@/components/trips/trip-card';
import { TripDialog } from '@/components/trips/trip-dialog';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useHighlightParam } from '@/lib/hooks/use-highlight-param';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import type { Budget, FinancialAccount, Trip, TripStatus } from '@/types';

interface TripsSectionProps {
  trips: Trip[];
  accounts: FinancialAccount[];
  /** All of the user's budgets — used to label trips that fund a budget. */
  budgets: Budget[];
  ready: boolean;
  loadFailed: boolean;
  /** Re-fetch the parent page's data after a create/update/delete. */
  onChanged: () => void;
}

/**
 * The Trips half of the merged "Trips & Budgets" page: per-diem calculator
 * cards, status transitions, and the create/edit dialog. Trips/accounts are
 * fetched by the parent; status/delete announce via `notifyDataChanged` (the
 * parent refetches through `useDataRefresh`), the dialog's save also calls `onChanged`.
 */
export function TripsSection({ trips, accounts, budgets, ready, loadFailed, onChanged }: TripsSectionProps) {
  const toast = useToast();
  const announceDeleted = useUndoToast();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingTrip, setEditingTrip] = useState<Trip | null>(null);
  const [showReimbursed, setShowReimbursed] = useState(false);
  const section = useRef<HTMLElement>(null);
  const active = trips.filter((t) => t.status !== 'reimbursed');
  const reimbursed = trips.filter((t) => t.status === 'reimbursed');
  const requestedTrip = useHighlightParam('trip', {
    ready,
    canReportMissing: !loadFailed,
    container: section,
    onMissing: () => toast.info('Trip could not be found'),
    onHighlighted: (id) => {
      if (reimbursed.some((trip) => trip.id === id)) setShowReimbursed(true);
    },
  });
  const reimbursedExpanded = showReimbursed || reimbursed.some((trip) => trip.id === requestedTrip);

  const accountName = (id: string): string | undefined => accounts.find((a) => a.id === id)?.name;

  // tripId → name of the budget its per diem funds (any budget, any status).
  const tripToBudgetName = useMemo(() => {
    const map: Record<string, string> = {};
    for (const b of budgets) {
      for (const s of b.fundingSources) if (s.linkedTripId) map[s.linkedTripId] = b.name;
    }
    return map;
  }, [budgets]);

  const openCreate = () => { setEditingTrip(null); setDialogOpen(true); };
  const openEdit = (trip: Trip) => { setEditingTrip(trip); setDialogOpen(true); };

  const handleAdvanceStatus = async (trip: Trip, nextStatus: TripStatus) => {
    const res = await updateTrip(trip.id, { status: nextStatus });
    if (res.success) {
      toast.success(
        nextStatus === 'reimbursed' ? 'Trip marked reimbursed' : 'Trip marked completed',
        trip.name
      );
      notifyDataChanged();
    } else {
      toast.error('Error', res.error || 'Failed to update trip');
    }
  };

  const handleDelete = (trip: Trip) => {
    const fundsBudget = tripToBudgetName[trip.id];
    confirmDialog({
      message: fundsBudget
        ? `Delete “${trip.name}”? It funds “${fundsBudget}”, which will keep the trip's last amount. You can undo it for 24 hours.`
        : `Delete “${trip.name}”? You can undo it for 24 hours.`,
      header: 'Delete trip',
      icon: <Trash2 size={16} />,
      acceptLabel: 'Delete',
      severity: 'danger',
      accept: async () => {
        const res = await deleteTrip(trip.id);
        if (res.success) {
          announceDeleted(trip.name, res.data?.undoId);
          notifyDataChanged();
        } else {
          toast.error('Error', res.error || 'Failed to delete trip');
        }
      },
    });
  };

  const renderGrid = (list: Trip[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {list.map((t) => (
        <TripCard
          key={t.id}
          trip={t}
          linkedAccountName={accountName(t.linkedAccountId)}
          fundedByBudgetName={tripToBudgetName[t.id]}
          onEdit={() => openEdit(t)}
          onDelete={() => handleDelete(t)}
          onAdvanceStatus={(nextStatus) => handleAdvanceStatus(t, nextStatus)}
        />
      ))}
    </div>
  );

  return (
    <section ref={section} id="trips" className="space-y-4">
      <MaterialToolbar aria-label="Trips controls" className="justify-between">
        <div>
          <h2 className="text-xl font-semibold">Trips</h2>
          <p className="text-sm text-muted-foreground">
            Calculate tax-free per-diem allowances for work travel (Finnish Vero.fi rules) and track their reimbursement.
          </p>
        </div>
        <Button label="New trip" icon={<MdAdd />} className="shrink-0 self-start sm:self-auto" onClick={openCreate} />
      </MaterialToolbar>

      {trips.length === 0 ? (
        <EmptyState className="rounded-2xl border border-border bg-card"
          icon={<MdFlightTakeoff />}
          title="Plan your first trip"
          body="Enter the departure and return date/time and Sampolio works out the tax-free per-diem for you, using the official Vero.fi rates."
          action={{ label: 'New trip', icon: <MdAdd />, onClick: openCreate }}
        />
      ) : (
        <>
          {active.length > 0 ? renderGrid(active) : (
            <p className="text-sm text-muted-foreground py-4">No active trips — every trip has been reimbursed.</p>
          )}
          {reimbursed.length > 0 && (
            <div className="pt-2">
              <Button
                label={reimbursedExpanded ? 'Hide reimbursed' : `Show reimbursed (${reimbursed.length})`}
                aria-expanded={reimbursedExpanded}
                text
                size="small"
                severity="secondary"
                onClick={() => setShowReimbursed((s) => !s)}
              />
              {reimbursedExpanded && <div className="animate-fade-in mt-2">{renderGrid(reimbursed)}</div>}
            </div>
          )}
        </>
      )}

      <TripDialog
        visible={dialogOpen}
        trip={editingTrip}
        accounts={accounts}
        onHide={() => setDialogOpen(false)}
        onSaved={onChanged}
      />
    </section>
  );
}
