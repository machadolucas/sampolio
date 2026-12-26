'use client';

import { useId, useRef, useState } from 'react';
import { BellOff } from 'lucide-react';
import { useToast } from '@/components/providers/toast-provider';
import { AlertBanner } from '@/components/ui/alert-banner';
import { Card } from '@/components/ui/card';
import { InputSwitch } from '@/components/ui/input-switch';
import { updateMoneyAlertPrefs, updateSplitNotificationPrefs } from '@/lib/actions/user-preferences';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { MoneyAlertKind, SplitNotifyEvent, UserPreferences } from '@/types';

type Choice = { label: string; hint?: string } & (
  | { group: 'money'; key: MoneyAlertKind }
  | { group: 'split'; key: SplitNotifyEvent }
);
type Saved = Pick<UserPreferences, 'moneyAlertPrefs' | 'splitNotificationPrefs'>;

const money: Choice[] = [
  { group: 'money', key: 'below-zero', label: 'Account may go below zero', hint: 'Your forecast ends below zero this month or in either of the next two months.' },
  { group: 'money', key: 'connection', label: 'Bank connection needs you', hint: 'Access is expiring, has expired or updates keep failing.' },
  { group: 'money', key: 'unusual-charge', label: 'Unusual payment', hint: 'A purchase is unusually large for that shop or your spending history.' },
];
const split: Choice[] = [
  { group: 'split', key: 'expense.created', label: 'New expenses' },
  { group: 'split', key: 'expense.updated', label: 'Edited expenses' },
  { group: 'split', key: 'expense.deleted', label: 'Deleted expenses' },
  { group: 'split', key: 'payment.recorded', label: 'Settle-ups' },
  { group: 'split', key: 'expense.generated', label: 'Recurring expenses' },
];

/** Owned by the Settings page so switching tabs keeps pending saves intact.
 * A refresh updates the saved values under the pending switches. */
export function usePushNotifications() {
  const toast = useToast();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [pending, setPending] = useState<Partial<Record<Choice['key'], boolean>>>({});
  const saving = useRef(new Set<Choice['key']>());

  async function change(choice: Choice, enabled: boolean, reload: () => Promise<void>) {
    const { key, label } = choice;
    if (!saved || saving.current.has(key)) return;
    saving.current.add(key);
    setPending(previous => ({ ...previous, [key]: enabled }));
    try {
      const result = await (choice.group === 'money'
        ? updateMoneyAlertPrefs(choice.key, enabled)
        : updateSplitNotificationPrefs(choice.key, enabled)).catch(() => null);
      if (result?.success) {
        // Never apply a whole action response over a sibling's later save.
        const field = choice.group === 'money' ? 'moneyAlertPrefs' : 'splitNotificationPrefs';
        setSaved(previous => ({ ...previous, [field]: { ...previous?.[field], [key]: enabled } }));
        notifyDataChanged();
        toast.success(`${label} ${enabled ? 'on' : 'off'}`);
      } else {
        toast.error(`Could not confirm “${label}”`, result?.error ?? 'Check your connection and review the saved setting.');
        await reload();
      }
    } finally {
      saving.current.delete(key);
      setPending(previous => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
  }

  return { saved, setSaved, pending, change };
}

export function PushNotificationsCard({ settings, configured, reload }: {
  settings: ReturnType<typeof usePushNotifications>;
  configured: boolean | null;
  reload: () => Promise<void>;
}) {
  const uid = useId();
  const { saved, pending, change } = settings;
  const checked = (choice: Choice) => pending[choice.key] ?? (choice.group === 'money'
    ? saved?.moneyAlertPrefs?.[choice.key] === true
    : saved?.splitNotificationPrefs?.[choice.key] !== false);

  function group(title: string, detail: string, choices: Choice[]) {
    const titleId = `${uid}-${choices[0].group}`;
    return (
      <div role="group" aria-labelledby={titleId} className="mt-5">
        <div className="flex items-center justify-between gap-2">
          <h3 id={titleId} className="font-semibold">{title}</h3>
          {saved && <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
            {choices.filter(checked).length} of {choices.length} on
          </span>}
        </div>
        <p className="mt-1 mb-2 text-sm text-muted-foreground">{detail}</p>
        <div className="divide-y divide-border">
          {choices.map(choice => {
            const id = `${uid}-${choice.key}`;
            const busy = pending[choice.key] !== undefined;
            return (
              <div key={id} className="flex items-center gap-4 py-1" aria-busy={busy}>
                <label htmlFor={id} className="flex min-h-11 min-w-0 flex-1 flex-col justify-center py-2">
                  <span id={`${id}-label`}>{choice.label}</span>
                  {choice.hint && <span id={`${id}-hint`} className="text-sm text-muted-foreground">{choice.hint}</span>}
                </label>
                <InputSwitch
                  inputId={id}
                  aria-labelledby={`${id}-label`}
                  aria-describedby={choice.hint ? `${id}-hint` : undefined}
                  checked={checked(choice)}
                  disabled={!saved || busy}
                  onChange={event => void change(choice, event.value, reload)}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <Card aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="text-lg font-semibold">Push notifications</h2>
      <p className="mt-1 text-sm text-muted-foreground">Choose what Home Assistant sends to your phone.</p>
      {configured === false && (
        <AlertBanner severity="info" icon={<BellOff size={18} />} className="mt-3">
          Phone delivery is off on this server. Your choices will apply once Home Assistant is connected.
        </AlertBanner>
      )}
      {group('Your money', 'Requires bank sync. Alerts can name an account, bank or shop. Amounts stay hidden.', money)}
      {group('Split', 'Updates from other members can include names, expense titles and amounts.', split)}
    </Card>
  );
}
