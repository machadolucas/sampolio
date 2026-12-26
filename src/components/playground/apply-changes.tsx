'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { MdAdd, MdEdit } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { DemoMoney } from '@/components/ui/demo-money';
import { applyScenarioChange } from '@/lib/actions/scenario-apply';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import type { ScenarioChangeReview } from '@/lib/scenario-utils';

interface Step {
  label: string;
  done: ReactNode;
  header: string;
  message: ReactNode;
  acceptLabel: string;
  danger?: boolean;
}

function describe({ mod, target, currency, month }: ScenarioChangeReview, account: string): Step {
  const name = target?.name ?? mod.name;
  if (!target) {
    const kind = mod.type === 'add-income' ? 'income' : 'expense';
    const timing = mod.isOneOff
      ? `once in ${formatYearMonth(mod.scheduledDate!)}`
      : `${mod.frequency ?? 'monthly'} starting in ${formatYearMonth(month)}`;
    return {
      label: `Add ${name}`,
      header: `Add ${name}?`,
      message: <>Record <DemoMoney amount={mod.amount!} currency={currency} /> as {kind} on {account}, {timing}.</>,
      acceptLabel: 'Add to plan',
      done: `${name} is in your plan`,
    };
  }
  if (mod.type === 'modify-amount') {
    const amount = <DemoMoney amount={mod.newAmount!} currency={currency} />;
    return {
      label: `Change ${name} to ${formatCurrency(mod.newAmount!, currency)}`,
      header: `Change ${name}?`,
      message: <>Change <DemoMoney amount={target.amount} currency={currency} /> to {amount} on {account}.{' '}
        {target.once ? `This affects ${formatYearMonth(target.startMonth)} only.`
          : 'This changes the whole series, including earlier projected months. Individual overrides stay as entered.'}</>,
      acceptLabel: 'Change amount',
      done: <>{name} is now {amount}</>,
    };
  }
  if (target.once || target.startMonth > month) {
    return {
      label: `Remove ${name}`,
      header: `Remove ${name}?`,
      message: target.once
        ? `Move the ${formatYearMonth(target.startMonth)} item on ${account} to Recently deleted.`
        : `Remove the whole series on ${account} before its first month, ${formatYearMonth(target.startMonth)}.`,
      acceptLabel: 'Remove',
      danger: true,
      done: `${name} is out of your plan`,
    };
  }
  return {
    label: `End ${name}`,
    header: `End ${name}?`,
    message: `${formatYearMonth(month)} is the last month on ${account}. This only changes your plan. Cancel any subscription with the provider too.`,
    acceptLabel: 'End it',
    done: `${name} ends after ${formatYearMonth(month)}`,
  };
}

/** Save a single reviewed change. The parent retires the comparison on success. */
export function ApplyChanges({
  changes, accountName, onApplied, onBusyChange,
}: {
  changes: ScenarioChangeReview[];
  accountName: string;
  onApplied: (change: ScenarioChangeReview) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const appContext = useAppContext();
  const toast = useToast();
  const undo = useUndoToast();
  const [busy, setBusy] = useState<ScenarioChangeReview | null>(null);
  const saving = useRef(false);
  const active = useRef<ScenarioChangeReview[] | null>(null);
  useEffect(() => {
    active.current = changes;
    return () => { active.current = null; };
  }, [changes]);

  const apply = async (change: ScenarioChangeReview, step: Step) => {
    // A queued confirmation may outlive the preview or even the page.
    if (active.current !== changes || saving.current) return;
    saving.current = true;
    setBusy(change);
    onBusyChange(true);
    try {
      const res = await applyScenarioChange(change).catch(() => null);
      if (!res?.success) {
        toast.error("Couldn't confirm the change", res?.error ?? 'Check your plan before retrying. Your changes are still here.');
        return;
      }
      onApplied(change);
      notifyDataChanged();
      if (res.data?.undoId) undo(change.target!.name, res.data.undoId);
      else toast.success(step.done);
    } finally {
      saving.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  return (
    <Card>
      <h2 className="mb-1 font-semibold">Save to your plan</h2>
      <p className="mb-3 text-sm text-muted-foreground wrap-anywhere">
        Review each change before saving to {accountName}.
        {changes.length > 1 && ' After each save, run the remaining changes against the updated plan.'}
      </p>
      <div className="flex flex-wrap gap-2">
        {changes.map((change) => {
          const { accountId, target, mod } = change;
          const salaryId = target?.salaryId;
          const key = mod.changeId ?? mod.itemId;
          const className = "max-w-full h-auto min-h-11 whitespace-normal wrap-anywhere";
          if (salaryId) return (
            <Button
              key={key} className={className} label={`Open ${target.name}`}
              icon={<MdEdit />} outlined disabled={!!busy}
              onClick={() => appContext?.openDrawer({ mode: 'edit', entityType: 'salary', entityId: salaryId, accountId })}
            />
          );
          const step = describe(change, accountName);
          return (
            <Button
              key={key} className={className} label={step.label}
              icon={target ? <MdEdit /> : <MdAdd />} outlined disabled={!!busy} loading={busy === change}
              onClick={() => confirmDialog({
                header: step.header, message: step.message, acceptLabel: step.acceptLabel,
                severity: step.danger ? 'danger' : undefined,
                accept: () => apply(change, step),
              })}
            />
          );
        })}
      </div>
    </Card>
  );
}
