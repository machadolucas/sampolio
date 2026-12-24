'use client';

import { useId, useState, useSyncExternalStore } from 'react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Tag } from '@/components/ui/tag';
import { MdAutoAwesome, MdAdd, MdClose, MdExpandMore } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { createRecurringItem } from '@/lib/actions/recurring';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { getCurrentYearMonth } from '@/lib/projection';
import type { AccountRecurringSuggestion } from '@/lib/recurring-suggestions';

const DISMISSED_KEY = 'sampolio-dismissed-suggestions';

const dismissedChanged = new Set<() => void>();
const readDismissed = () => localStorage.getItem(DISMISSED_KEY) ?? '[]';

function dismiss(key: string) {
  const keys = new Set<string>(JSON.parse(readDismissed()));
  keys.add(key);
  localStorage.setItem(DISMISSED_KEY, JSON.stringify([...keys]));
  dismissedChanged.forEach((notify) => notify());
}

function useDismissed(): Set<string> {
  const stored = useSyncExternalStore(
    (notify) => { dismissedChanged.add(notify); return () => dismissedChanged.delete(notify); },
    readDismissed,
    () => '[]',
  );
  return new Set(JSON.parse(stored) as string[]);
}

/**
 * Regular bank transactions the plan doesn't have yet
 * (src/lib/recurring-detection.ts), one line until opened. One tap creates the
 * real item; Dismiss hides a suggestion on this device only.
 */
export function RecurringSuggestions({ suggestions: all }: { suggestions: AccountRecurringSuggestion[] }) {
  const toast = useToast();
  const panelId = useId();
  const dismissed = useDismissed();
  const [open, setOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const suggestions = all.filter((s) => !dismissed.has(s.key));

  if (suggestions.length === 0) return null;

  const handleTrack = async (s: AccountRecurringSuggestion) => {
    setBusyKey(s.key);
    try {
      const res = await createRecurringItem(s.accountId, {
        type: s.type,
        name: s.name,
        amount: s.amount,
        category: s.category ?? undefined,
        frequency: 'monthly',
        startDate: getCurrentYearMonth(),
        dueDay: s.dayOfMonth,
      });
      if (res.success) {
        dismiss(s.key);
        notifyDataChanged();
        toast.success('Added to your plan', `${s.name} is now on Cashflow.`);
      } else {
        toast.error('Could not add item', res.error);
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Card>
      <button
        type="button"
        className="flex min-h-11 w-full items-center gap-2 text-left"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <MdAutoAwesome className="shrink-0 text-blue-500" aria-hidden />
        <span className="min-w-0 flex-1 font-semibold">
          {suggestions.length === 1 ? '1 regular payment is' : `${suggestions.length} regular payments are`} missing from your plan
        </span>
        <MdExpandMore aria-hidden className={`shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div id={panelId} hidden={!open} className="mt-2 space-y-2">
        <p className="text-sm text-muted-foreground">
          They show up in your bank every month. Add them, and your forecast matches reality.
        </p>
        {suggestions.map((s) => (
          <div key={s.key} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border surface-border p-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-sm flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="truncate">{s.name}</span>
                <Tag value={s.type} severity={s.type === 'income' ? 'success' : 'danger'} className="text-xs !py-0 !px-1" />
                {s.category && <Tag value={s.category} className="text-xs !py-0 !px-1" severity="info" />}
              </div>
              <div className="text-xs text-muted-foreground">
                About {formatCurrency(s.amount, s.currency)} a month, around the {s.dayOfMonth}. ·
                Seen {s.monthsSeen.length} months ({formatYearMonth(s.monthsSeen[0])} – {formatYearMonth(s.monthsSeen[s.monthsSeen.length - 1])})
              </div>
            </div>
            <div className="flex gap-1 shrink-0 self-end sm:self-auto">
              <Button
                label="Add to plan"
                icon={<MdAdd />}
                size="small"
                outlined
                loading={busyKey === s.key}
                onClick={() => handleTrack(s)}
              />
              <Button
                icon={<MdClose />}
                text
                rounded
                size="small"
                severity="secondary"
                aria-label={`Hide ${s.name}`}
                onClick={() => dismiss(s.key)}
              />
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
