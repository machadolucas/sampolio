'use client';

import { useCallback, useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { LoadError } from '@/components/ui/load-error';
import { getRecentlyDeleted, undoDelete, type RecentlyDeleted as Entry } from '@/lib/actions/undo';
import { formatDateTime } from '@/lib/constants';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';

/** Everything deleted in the last 24 hours, for when the Undo button is gone. */
export function RecentlyDeleted() {
  const toast = useToast();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await getRecentlyDeleted().catch(() => null);
    if (res?.success && res.data) setEntries(res.data);
    setFailed(!res?.success);
  }, []);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  const restore = async (entry: Entry) => {
    setBusy(entry.undoId);
    const res = await undoDelete(entry.undoId).catch(() => null);
    setBusy(null);
    if (res?.success) {
      notifyDataChanged();
      toast.success(`${entry.label} is back`);
    } else {
      toast.error(`Couldn't bring back ${entry.label}`, res?.error ?? 'Check your connection and try again.');
    }
  };

  return (
    <Card>
      <h2 className="mb-1 text-lg font-semibold text-foreground">Recently deleted</h2>
      <p className="mb-2 text-sm text-muted-foreground">Deleted things stay here for 24 hours.</p>
      {failed && <LoadError what="deleted items" stale={!!entries} onRetry={load} />}
      {entries?.length === 0 && <p className="text-sm text-muted-foreground">Nothing deleted since yesterday.</p>}
      {entries && entries.length > 0 && (
        <ul className="divide-y divide-border">
          {entries.map((entry) => (
            <li key={entry.undoId} className="flex min-h-12 items-center gap-3 py-1">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{entry.label}</span>
                <span className="block text-xs text-muted-foreground">Until {formatDateTime(entry.until)}</span>
              </span>
              <Button
                label="Restore"
                aria-label={`Restore ${entry.label}`}
                icon={<RotateCcw size={16} />}
                text
                size="small"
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
