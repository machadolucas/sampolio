'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DelayedSpinner } from '@/components/ui/delayed-loading';
import { LoadError } from '@/components/ui/load-error';
import { getRecentlyDeleted, undoDelete, type RecentlyDeleted as Entry } from '@/lib/actions/undo';
import { formatDateTime } from '@/lib/constants';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';

function unexpired(entries: Entry[]) {
  const now = Date.now();
  return entries.filter(entry => Date.parse(entry.until) > now);
}

/** Everything deleted in the last 24 hours, for when the Undo button is gone. */
export function RecentlyDeleted() {
  const toast = useToast();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const restoring = useRef(false);
  const revision = useRef(0);

  const load = useCallback(async () => {
    const request = ++revision.current;
    const res = await getRecentlyDeleted().catch(() => null);
    if (request !== revision.current) return;
    if (res?.success && res.data) setEntries(unexpired(res.data));
    setFailed(!res?.success || !res.data);
  }, []);
  useEffect(() => {
    let active = true;
    // A brief mount followed by immediate cleanup does not need a server read.
    queueMicrotask(() => { if (active) void load(); });
    return () => { active = false; };
  }, [load]);
  useDataRefresh(load);
  useEffect(() => {
    if (!entries?.length) return;
    const next = entries.reduce((min, item) => Math.min(min, Date.parse(item.until)), Infinity);
    const timer = window.setTimeout(() => {
      setEntries(current => current && unexpired(current));
    }, Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [entries]);

  const restore = async (entry: Entry) => {
    if (restoring.current) return;
    restoring.current = true;
    setBusy(entry.undoId);
    const res = await undoDelete(entry.undoId).catch(() => null);
    restoring.current = false;
    setBusy(null);
    if (res?.success) {
      revision.current++;
      setEntries(current => current && current.filter(item => item.undoId !== entry.undoId));
      notifyDataChanged();
      toast.success(`${entry.label} is back`);
    } else {
      toast.error(res ? `Couldn't bring back ${entry.label}` : 'Could not confirm the restore',
        res?.error ?? 'Check your connection and refresh before trying again.');
      void load();
    }
  };

  return (
    <Card>
      <h2 className="mb-1 text-lg font-semibold text-foreground">Recently deleted</h2>
      <p className="mb-2 text-sm text-muted-foreground">Deleted things stay here for 24 hours.</p>
      {failed && <LoadError what="deleted items" stale={!!entries} onRetry={load} />}
      {!failed && !entries && <DelayedSpinner className="flex justify-center py-2" />}
      {!failed && entries?.length === 0 && <p className="text-sm text-muted-foreground">No items to restore.</p>}
      {entries && entries.length > 0 && (
        <ul className="divide-y divide-border">
          {entries.map((entry) => (
            <li key={entry.undoId} className="flex min-h-12 items-center gap-3 py-1">
              <span className="min-w-0 flex-1">
                <span className="block wrap-anywhere font-medium">{entry.label}</span>
                <span className="block text-xs text-muted-foreground">Until {formatDateTime(entry.until)}</span>
              </span>
              <Button
                label="Restore"
                aria-label={`Restore ${entry.label}`}
                icon={<RotateCcw size={16} />}
                text
                className="min-h-11 shrink-0"
                loading={busy === entry.undoId}
                disabled={busy !== null}
                onClick={() => void restore(entry)}
              />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
