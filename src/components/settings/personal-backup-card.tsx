'use client';

import Link from 'next/link';
import { useId, useRef, useState } from 'react';
import { MdDownload, MdUpload } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { requestConfirmation } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Message } from '@/components/ui/message';
import { exportUserData, importUserData, type ImportSummary } from '@/lib/actions/data-transfer';
import { getFileCounts } from '@/lib/data-transfer-utils';
import { formatDateTime } from '@/lib/constants';
import { downloadTextFile } from '@/lib/csv-utils';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { DataExport, ImportOptions } from '@/lib/schemas/data-transfer.schema';

type BackupCounts = ImportSummary['counts'];
type BackupCandidate = { fileName: string; payload: DataExport; counts: BackupCounts; warnings: string[] };
type Operation = 'export' | 'read' | 'confirm' | 'import';

const COUNT_LABELS = [
  ['accounts', 'Accounts'],
  ['accountSubItems', 'Account items'],
  ['investments', 'Investments'],
  ['debts', 'Debts'],
  ['receivables', 'Receivables'],
  ['goals', 'Goals'],
  ['budgets', 'Budgets'],
  ['snapshots', 'Balance snapshots'],
  ['adjustments', 'Adjustments'],
  ['sessions', 'Check-ins'],
  ['trips', 'Trips'],
  ['merchantRules', 'Shop category rules'],
] as const satisfies readonly [keyof BackupCounts, string][];

function BackupCountsList({ counts, applied = false }: { counts: BackupCounts; applied?: boolean }) {
  return (
    <dl className="grid gap-x-4 text-sm min-[375px]:grid-cols-2">
      {COUNT_LABELS.map(([key, label]) => (
        <div key={key} className="flex items-start justify-between gap-2 border-b border-border/60 py-1">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="shrink-0 tabular-nums">{counts[key]?.toLocaleString('fi-FI') ?? 'Kept'}</dd>
        </div>
      ))}
      <div className="flex items-start justify-between gap-2 border-b border-border/60 py-1">
        <dt className="text-muted-foreground">Preferences</dt>
        <dd>{counts.preferences ? (applied ? 'Restored' : 'Included') : 'Kept'}</dd>
      </div>
    </dl>
  );
}

function replacementScope(count: number | null, label: string) {
  if (count === null) return `Your current ${label} will be kept.`;
  if (count === 0) return `The file contains zero ${label}. Your current ${label} will be removed.`;
  return `Your current ${label} will be replaced by those in the file.`;
}

export function PersonalBackupResult({ result, onDismiss }: {
  result: ImportSummary;
  onDismiss: () => void;
}) {
  const headingId = useId();
  return (
    <Card aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="status">
          <h2 id={headingId} className="text-lg font-semibold">Personal backup imported</h2>
        </div>
        <Button label="Dismiss" text size="small" onClick={onDismiss} />
      </div>
      <BackupCountsList counts={result.counts} applied />
      {result.warnings.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {result.warnings.map((warning) => <li key={warning}>{warning}</li>)}
        </ul>
      )}
      {result.reviewBankLinks && (
        <Link
          href="/settings?tab=banking"
          className="mt-2 inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium underline underline-offset-4"
        >
          Review Accounts &amp; Banking
        </Link>
      )}
    </Card>
  );
}

export function PersonalBackupCard({ onResult }: { onResult: (result: ImportSummary | null) => void }) {
  const id = useId();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const activeOperation = useRef<Operation | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [candidate, setCandidate] = useState<BackupCandidate | null>(null);
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isImporting = operation === 'import';

  function changeOperation(value: Operation | null) {
    activeOperation.current = value;
    setOperation(value);
  }

  function showError(title: string, message: string) {
    setError(message);
    toast.error(title, message);
  }

  async function handleExport() {
    if (activeOperation.current) return;
    changeOperation('export');
    setError(null);
    try {
      const response = await exportUserData();
      if (!response.success || !response.data) {
        showError('Export failed', response.error || 'Could not export your backup.');
        return;
      }

      const date = new Date().toISOString().slice(0, 10);
      downloadTextFile(`sampolio-export-${date}.json`, JSON.stringify(response.data, null, 2), 'application/json');
      toast.success('Export ready', 'Your personal backup was downloaded as JSON.');
    } catch {
      showError('Export failed', 'Could not export your backup. Try again.');
    } finally {
      changeOperation(null);
    }
  }

  async function readBackup(file: File) {
    if (activeOperation.current) return;
    changeOperation('read');
    setError(null);
    try {
      const text = await file.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        showError('Import failed', 'The file is not valid JSON.');
        return;
      }

      const { parseBackup } = await import('@/lib/schemas/data-transfer.schema');
      const result = parseBackup(payload);
      if (!result.success) {
        showError('Import failed', result.error);
        return;
      }

      onResult(null);
      setReplace(false);
      setCandidate({ fileName: file.name, payload: result.data, counts: getFileCounts(result.data), warnings: result.warnings });
    } catch {
      showError('Import failed', 'Could not read the backup. Try choosing the file again.');
    } finally {
      changeOperation(null);
    }
  }

  function dismissPreview() {
    if (activeOperation.current) return;
    setCandidate(null);
    setError(null);
  }

  async function handleImport(review: BackupCandidate, mode: ImportOptions['mode']) {
    if (activeOperation.current) return;
    changeOperation(mode === 'replace' ? 'confirm' : 'import');
    setError(null);
    try {
      if (mode === 'replace') {
        const { counts } = review;
        const confirmed = await requestConfirmation({
          header: 'Replace data from this backup?',
          message: (
            <div className="space-y-2 text-sm">
              <p>
                This deletes your current accounts and their items, investments, debts, receivables,
                goals, budgets, and reconciliation history before restoring those in the file.
              </p>
              <p>{replacementScope(counts.trips, 'trips')} {replacementScope(counts.merchantRules, 'shop category rules')}</p>
              <p>{counts.preferences ? 'The file replaces your saved preferences.' : 'Your current preferences will be kept.'}</p>
              <p>Your bank connections, bank transactions, shared mortgages and Split groups are kept.</p>
              <p className="font-semibold">This cannot be undone.</p>
            </div>
          ),
          severity: 'danger',
          acceptLabel: 'Delete and replace',
        });
        if (!confirmed) return;
        changeOperation('import');
      }

      const response = await importUserData(review.payload, { mode });
      if (!response.success || !response.data) {
        showError('Import failed', response.error || 'Could not import the backup.');
        return;
      }

      onResult(response.data);
      setCandidate(null);
      notifyDataChanged();
      toast.success('Import complete');
      for (const warning of response.data.warnings) {
        toast.show({ severity: 'warn', summary: 'Import note', detail: warning, life: 8000 });
      }
    } catch {
      showError('Import failed', 'Could not import the backup. Try again.');
    } finally {
      changeOperation(null);
    }
  }

  const exportedAt = candidate ? new Date(candidate.payload.exportedAt) : null;

  return (
    <Card aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="mb-1 text-lg font-semibold text-foreground">Personal backup</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        The unencrypted JSON file contains your real financial amounts and can include saved bank balances and shop category rules.
        Demo mode leaves the download unmasked. Keep the file private.
      </p>
      <p className="mb-4 text-sm text-muted-foreground">
        The export excludes bank connections, transactions, sync history, and individual transaction categories.
        It also excludes shared mortgages, Split groups, avatars, and sign-in details.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          label="Export"
          icon={<MdDownload />}
          outlined
          onClick={() => void handleExport()}
          disabled={operation !== null}
          loading={operation === 'export'}
        />
        <Button
          label="Import"
          icon={<MdUpload />}
          outlined
          onClick={() => { if (!activeOperation.current) fileInput.current?.click(); }}
          disabled={operation !== null}
          loading={operation === 'read'}
        />
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void readBackup(file);
          }}
        />
      </div>
      {error && !candidate && <Message className="mt-4 [overflow-wrap:anywhere]" severity="error" text={error} />}

      <Dialog
        header="Import backup"
        visible={candidate !== null}
        onHide={dismissPreview}
        closable={!isImporting}
        closeOnEscape={!isImporting}
        style={{ width: '34rem' }}
        footer={
          <>
            <Button label="Cancel" severity="secondary" text onClick={dismissPreview} disabled={isImporting} />
            <Button
              label={replace ? 'Review replacement' : 'Import (merge)'}
              icon={<MdUpload />}
              severity={replace ? 'danger' : undefined}
              onClick={() => { if (candidate) void handleImport(candidate, replace ? 'replace' : 'merge'); }}
              loading={isImporting}
            />
          </>
        }
      >
        {candidate && (
          <div className="space-y-3">
            <div>
              <p className="font-medium [overflow-wrap:anywhere]">{candidate.fileName}</p>
              <p className="text-sm text-muted-foreground">
                Export format v{candidate.payload.version} · {exportedAt && Number.isFinite(exportedAt.getTime())
                  ? formatDateTime(exportedAt)
                  : 'Export date unavailable'}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <Checkbox
                inputId={`${id}-replace`}
                checked={replace}
                disabled={isImporting}
                aria-describedby={`${id}-mode`}
                onChange={(event) => { if (!activeOperation.current) setReplace(event.checked); }}
              />
              <label htmlFor={`${id}-replace`} className="text-sm font-medium">Replace data covered by this file</label>
            </div>
            <p id={`${id}-mode`} className="text-sm text-muted-foreground">
              {replace
                ? 'Replace removes existing records in the included groups, even when the file contains zero records in a group.'
                : 'Merge adds records and overwrites matching IDs regardless of age. Other records are kept.'}
              {' '}{candidate.counts.preferences ? 'Saved preferences will be replaced.' : 'Saved preferences will be kept.'}
            </p>
            <p className="text-sm text-muted-foreground">
              Expenses linked to a credit card missing here will become direct cash expenses.
              {replace && ' If a cash account is removed or archived, a bank balance or card bill may need to be linked to a different account.'}
            </p>
            {candidate.warnings.map((warning) => <Message key={warning} severity="warn" text={warning} />)}
            {isImporting && <p role="status" className="text-sm font-medium">Importing your personal backup…</p>}
            {error && <Message severity="error" className="[overflow-wrap:anywhere]" text={error} />}
            <div>
              <p className="text-sm font-medium">Records in this file</p>
              <BackupCountsList counts={candidate.counts} />
            </div>
          </div>
        )}
      </Dialog>
    </Card>
  );
}
