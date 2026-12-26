'use client';

import { useCallback } from 'react';
import { useToast } from '@/components/providers/toast-provider';
import { undoDelete } from '@/lib/actions/undo';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';

/** Long enough to read and reach; later, Settings still has it for a day. */
const UNDO_TOAST_MS = 8000;

/** Announces a finished delete with an Undo button. */
export function useUndoToast(): (label: string, undoId: string | null | undefined) => void {
  const toast = useToast();
  return useCallback((label, undoId) => {
    toast.show({
      severity: 'success',
      summary: `${label} deleted`,
      life: undoId ? UNDO_TOAST_MS : 3000,
      action: undoId
        ? {
            label: 'Undo',
            onClick: async () => {
              const res = await undoDelete(undoId).catch(() => null);
              if (res?.success) {
                notifyDataChanged();
                toast.success(`${label} is back`);
              } else {
                toast.error(res ? `Couldn't bring back ${label}` : 'Could not confirm the restore',
                  res?.error ?? 'Check Recently deleted in Settings before trying again.');
              }
            },
          }
        : undefined,
    });
  }, [toast]);
}
