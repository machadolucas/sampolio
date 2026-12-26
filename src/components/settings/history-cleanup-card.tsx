'use client';

import { useId, useRef, useState } from 'react';
import { MdDeleteSweep, MdStorage } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { requestConfirmation } from '@/components/ui/confirm-dialog';
import { Message } from '@/components/ui/message';
import { compactHistory, previewHistoryCompaction, type HistoryCompactionStats } from '@/lib/actions/maintenance';
import { formatYearMonth } from '@/lib/constants';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';

type CleanupResult =
  | { kind: 'preview'; data: HistoryCompactionStats }
  | { kind: 'stale' }
  | { kind: 'error'; message: string };

function changeCount(count: number): string {
  return `${count.toLocaleString('fi-FI')} ${count === 1 ? 'change' : 'changes'}`;
}

export function HistoryCleanupCard() {
  const headingId = useId();
  const toast = useToast();
  const showUndo = useUndoToast();
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [operation, setOperation] = useState<'preview' | 'remove' | null>(null);
  const busy = useRef(false);
  const currentPreview = useRef<ReturnType<typeof previewHistoryCompaction> | null>(null);

  useDataRefresh(async () => {
    // The global refresh also fires for unrelated changes such as preferences.
    // Only invalidate the review if the batch itself changes or cannot be verified.
    // Track the request itself so a change during the read or before React's
    // next effect cannot fall through a gap between loading and review.
    const request = currentPreview.current;
    if (!request) return;
    const reviewed = await request.catch(() => null);
    if (request !== currentPreview.current || !reviewed?.success || !reviewed.data) return;
    const latest = await previewHistoryCompaction().catch(() => null);
    if (request !== currentPreview.current || (latest?.success && latest.data?.previewId === reviewed.data.previewId)) return;
    currentPreview.current = null;
    setResult({ kind: 'stale' });
  }, { focus: false });

  function showError(title: string, message: string) {
    setResult({ kind: 'error', message });
    toast.error(title, message);
  }

  async function preview() {
    if (busy.current) return;
    busy.current = true;
    setOperation('preview');
    setResult(null);
    try {
      const request = previewHistoryCompaction();
      currentPreview.current = request;
      const response = await request.catch(() => null);
      if (request !== currentPreview.current) return;
      if (response?.success && response.data) {
        setResult({ kind: 'preview', data: response.data });
      } else {
        currentPreview.current = null;
        showError('Could not preview cleanup', response?.error ?? 'Check your connection and preview again.');
      }
    } finally {
      busy.current = false;
      setOperation(null);
    }
  }

  async function remove(data: HistoryCompactionStats) {
    const request = currentPreview.current;
    if (busy.current || !request) return;
    busy.current = true;
    try {
      const confirmed = await requestConfirmation({
        header: 'Remove expired changes?',
        message: (
          <div className="space-y-2">
            <p>This removes {changeCount(data.overrides)} from the accounts in your preview. Check-in history and current forecasts are kept.</p>
            <p>If you later move the start of a forecast back to one of these months, recurring items will use their usual amounts and skipped payments may reappear.</p>
          </div>
        ),
        severity: 'danger',
        acceptLabel: 'Remove changes',
        acceptClassName: 'min-h-11',
        rejectClassName: 'min-h-11',
      });
      if (!confirmed || request !== currentPreview.current) return;

      currentPreview.current = null;
      setOperation('remove');
      setResult(null);
      const response = await compactHistory(data.previewId).catch(() => null);
      if (response?.success && response.data) {
        showUndo('Cleanup batch', response.data.undoId);
        notifyDataChanged();
      } else {
        showError('Could not remove expired changes', response?.error ?? 'Check your connection and preview again.');
      }
    } finally {
      busy.current = false;
      setOperation(null);
    }
  }

  const review = result?.kind === 'preview' ? result.data : null;

  return (
    <Card aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-1 text-lg font-semibold text-foreground">Clean up expired changes</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Remove old one-time edits and skips for recurring items. Your check-in history is kept.
      </p>

      {review && (review.overrides > 0 ? (
        <div className="mb-4 rounded-lg border border-border px-3 py-2 text-sm">
          <p role="status" className="font-medium">{changeCount(review.overrides)} can be removed.</p>
          <ul aria-label="Expired changes by account" className="mt-1 divide-y divide-border">
            {review.accounts.map((account) => (
              <li key={account.accountId} className="py-2">
                <p className="break-words font-medium">{account.name}</p>
                <p className="text-muted-foreground">
                  {changeCount(account.count)} · {formatYearMonth(account.firstMonth)}
                  {account.firstMonth !== account.lastMonth && ` – ${formatYearMonth(account.lastMonth)}`}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : <Message className="mb-4" text="No expired one-time changes to remove." />)}

      {result?.kind === 'stale' && (
        <Message className="mb-4" text="Your data changed. Preview cleanup again to review the latest changes." />
      )}
      {result?.kind === 'error' && <Message className="mb-4" severity="error" text={result.message} />}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button
          label="Preview cleanup"
          icon={<MdStorage />}
          outlined
          className="min-h-11"
          onClick={() => void preview()}
          loading={operation === 'preview'}
          disabled={operation !== null}
        />
        <Button
          label="Remove expired changes"
          icon={<MdDeleteSweep />}
          severity="danger"
          outlined
          className="min-h-11"
          onClick={() => { if (review) void remove(review); }}
          loading={operation === 'remove'}
          disabled={operation !== null || !review?.overrides}
        />
      </div>
    </Card>
  );
}
