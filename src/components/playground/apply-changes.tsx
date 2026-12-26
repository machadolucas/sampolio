'use client';

import { useState, type ReactNode } from 'react';
import { MdAdd, MdCheck, MdEdit } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { DemoMoney } from '@/components/ui/demo-money';
import { createPlannedItem, deletePlannedItem, updatePlannedItem } from '@/lib/actions/planned';
import { createRecurringItem, updateRecurringItem } from '@/lib/actions/recurring';
import type { ScenarioItems } from '@/lib/actions/scenario';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { getCurrentYearMonth } from '@/lib/projection';
import type { ScenarioModification } from '@/lib/scenario-utils';
import type { ApiResponse, Currency, RecurringItem } from '@/types';

interface Step {
  label: string;
  done: ReactNode;
  /** Asked first when an item that already exists changes. */
  confirm?: { header: string; message: ReactNode; acceptLabel: string; danger?: boolean };
  run: () => Promise<ApiResponse<unknown>>;
}

/** Turns the changes of a scenario into real changes of the plan, one by one. */
export function ApplyChanges({
  accountId,
  currency,
  mods,
  items,
}: {
  accountId: string;
  currency: Currency;
  mods: ScenarioModification[];
  items: ScenarioItems;
}) {
  const appContext = useAppContext();
  const toast = useToast();
  const [applied, setApplied] = useState<ReadonlySet<ScenarioModification>>(new Set());
  const [busy, setBusy] = useState<ScenarioModification | null>(null);
  const month = getCurrentYearMonth();

  const describe = (mod: ScenarioModification): Step | null => {
    const name = mod.name || 'From What If?';
    if (mod.type === 'add-income' || mod.type === 'add-expense') {
      const type = mod.type === 'add-income' ? 'income' as const : 'expense' as const;
      if (!mod.amount) return null;
      const shared = { type, name, amount: mod.amount };
      return {
        label: `Add ${name}`,
        done: `${name} is in your plan`,
        run: () => mod.isOneOff
          ? createPlannedItem(accountId, { ...shared, kind: 'one-off', scheduledDate: mod.scheduledDate || month })
          : createRecurringItem(accountId, { ...shared, frequency: mod.frequency ?? 'monthly', startDate: month }),
      };
    }

    const recurring = items.recurring.find((r) => r.id === mod.itemId);
    const planned = items.planned.find((p) => p.id === mod.itemId);
    const item: { id: string; name: string } | undefined = recurring ?? planned;
    if (!item) return null;

    if (mod.type === 'modify-amount' && mod.newAmount) {
      const amount = <DemoMoney amount={mod.newAmount} currency={currency} />;
      return {
        label: `Change ${item.name} to ${formatCurrency(mod.newAmount, currency)}`,
        done: <>{item.name} is now {amount}</>,
        confirm: {
          header: `Change ${item.name}?`,
          message: <>Your plan will use {amount} from now on.</>,
          acceptLabel: 'Change amount',
        },
        run: () => recurring
          ? updateRecurringItem(accountId, item.id, { amount: mod.newAmount })
          : updatePlannedItem(accountId, item.id, { amount: mod.newAmount }),
      };
    }
    if (mod.type !== 'remove-item') return null;

    const once = planned?.kind === 'one-off';
    const startsLater = (recurring?.startDate ?? planned?.firstOccurrence ?? month) > month;
    if (once || startsLater) {
      return {
        label: `Remove ${item.name}`,
        done: `${item.name} is out of your plan`,
        confirm: {
          header: `Remove ${item.name}?`,
          message: once ? 'It will no longer be in your plan.' : 'It has not started yet, so it ends before it begins.',
          acceptLabel: 'Remove',
          danger: true,
        },
        run: () => recurring
          ? updateRecurringItem(accountId, item.id, { isActive: false })
          : deletePlannedItem(accountId, item.id),
      };
    }
    return {
      label: `End ${item.name}`,
      done: `${item.name} ends after ${formatYearMonth(month)}`,
      confirm: {
        header: `End ${item.name}?`,
        message: `${formatYearMonth(month)} is the last month in your plan. Remember to cancel it with the company too.`,
        acceptLabel: 'End it',
      },
      run: () => recurring
        ? updateRecurringItem(accountId, item.id, { endDate: month })
        : updatePlannedItem(accountId, item.id, { endDate: month }),
    };
  };

  const apply = async (mod: ScenarioModification, step: Step) => {
    setBusy(mod);
    const res = await step.run().catch(() => null);
    setBusy(null);
    if (!res?.success) {
      toast.error("Couldn't change your plan", res?.error ?? 'Check your connection and try again.');
      return;
    }
    setApplied((all) => new Set(all).add(mod));
    notifyDataChanged();
    toast.success(step.done);
  };

  const rows = mods.flatMap((mod) => {
    const salaryId = mod.itemId && items.salaryByItemId[mod.itemId];
    if (salaryId) {
      const item = items.recurring.find((r: RecurringItem) => r.id === mod.itemId);
      return [{
        mod,
        button: (
          <Button
            label={`Open ${item?.name ?? 'salary'}`}
            icon={<MdEdit />}
            size="small"
            outlined
            onClick={() => appContext?.openDrawer({ mode: 'edit', entityType: 'salary', entityId: salaryId, accountId })}
          />
        ),
      }];
    }
    const step = describe(mod);
    if (!step && !applied.has(mod)) return [];
    const done = applied.has(mod);
    return [{
      mod,
      button: (
        <Button
          label={done ? 'Done' : step!.label}
          icon={done ? <MdCheck /> : mod.type.startsWith('add') ? <MdAdd /> : <MdEdit />}
          size="small"
          outlined
          severity={done ? 'success' : undefined}
          disabled={done || busy !== null}
          loading={busy === mod}
          onClick={() => {
            const { confirm } = step!;
            if (!confirm) return void apply(mod, step!);
            confirmDialog({
              header: confirm.header,
              message: confirm.message,
              acceptLabel: confirm.acceptLabel,
              ...(confirm.danger ? { severity: 'danger' as const } : {}),
              accept: () => apply(mod, step!),
            });
          }}
        />
      ),
    }];
  });
  if (rows.length === 0) return null;

  return (
    <Card>
      <h2 className="mb-1 font-semibold text-foreground">Like what you see?</h2>
      <p className="mb-3 text-sm text-muted-foreground">Nothing has changed yet. Pick what to put in your real plan.</p>
      <div className="flex flex-wrap gap-2">
        {rows.map(({ mod, button }) => <span key={mods.indexOf(mod)}>{button}</span>)}
      </div>
    </Card>
  );
}
