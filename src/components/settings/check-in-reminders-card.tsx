'use client';

import { useId, useRef, useState } from 'react';
import { useToast } from '@/components/providers/toast-provider';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { InputSwitch } from '@/components/ui/input-switch';
import { updateCheckInReminders, updateCheckInNotifications } from '@/lib/actions/user-preferences';
import { allowBrowserNotifications, dismissCheckInNotifications, useNotificationPermission } from '@/lib/checkin-notifications';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';

type Choice = 'banner' | 'browser';
type Preferences = Record<Choice, boolean>;

/** Keep a pending permission prompt or save intact when switching Settings tabs. */
export function useCheckInReminders(userId?: string) {
  const toast = useToast();
  const [saved, setSaved] = useState<Preferences | null>(null);
  const [pending, setPending] = useState<Partial<Preferences> | null>(null);
  const busy = useRef(false);

  async function change(choice: Choice | 'permission', value: boolean, reload: () => Promise<void>) {
    if (!saved || !userId || busy.current) return;
    busy.current = true;
    setPending(choice === 'permission' ? {} : { [choice]: value });
    try {
      if (choice !== 'banner' && value) {
        const granted = await allowBrowserNotifications().catch(() => false);
        if (!granted) {
          toast.error('Notifications not allowed', 'Review notification permission for Sampolio in this browser.');
          return;
        }
      }
      if (choice === 'permission') {
        toast.success('Notifications allowed in this browser');
        return;
      }
      const result = await (choice === 'banner'
        ? updateCheckInReminders(value, userId)
        : updateCheckInNotifications(value, userId)).catch(() => null);
      if (!result?.success) {
        toast.error('Could not confirm your reminder settings', result?.error ?? 'Check your connection and try again.');
        await reload();
        return;
      }
      setSaved(previous => previous && { ...previous, [choice]: value });
      if (!value) dismissCheckInNotifications('disabled');
      notifyDataChanged();
      const label = choice === 'banner' ? 'Check-in reminders' : 'Browser notifications';
      toast.success(`${label} ${value ? 'on' : 'off'}`);
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  return {
    setSaved, change,
    banner: pending?.banner ?? saved?.banner ?? true,
    browser: pending?.browser ?? saved?.browser ?? false,
    ready: !!saved && !!userId,
    saving: !!pending,
  };
}

export function CheckInRemindersCard({ settings, reload }: {
  settings: ReturnType<typeof useCheckInReminders>;
  reload: () => Promise<void>;
}) {
  const uid = useId();
  const { banner, browser, ready, saving, change } = settings;
  const permission = useNotificationPermission();
  const blocked = permission === 'denied' || permission === 'unsupported';
  const notice = !ready ? 'Loading your reminder settings…'
    : !banner ? 'Browser notifications are paused while reminders are off.'
    : permission === 'unsupported' ? 'This browser does not support notifications.'
    : permission === 'denied' ? 'Blocked here. Allow Sampolio notifications in your browser settings.'
    : permission === 'granted' ? 'Notifications allowed in this browser.'
    : 'This browser needs your permission.';

  function row(choice: Choice, title: string, description: string, value: boolean, disabled = false) {
    const id = `${uid}-${choice}`;
    return (
      <div className="flex items-center justify-between gap-4">
        <label htmlFor={id} className="flex min-h-11 min-w-0 flex-1 flex-col justify-center">
          <span id={`${id}-title`}>{title}</span>
          <span id={`${id}-hint`} className="text-sm text-muted-foreground">{description}</span>
        </label>
        <InputSwitch
          inputId={id}
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-hint` + (choice === 'browser' ? ` ${uid}-permission` : '')}
          checked={value}
          disabled={!ready || saving || disabled}
          onChange={event => void change(choice, event.value, reload)}
        />
      </div>
    );
  }

  return (
    <Card aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="mb-4 text-lg font-semibold">Reminders</h2>
      {row('banner', 'Monthly check-in reminders',
        'Show a reminder on Home and Overview when your opening balances are due for review.', banner)}
      <div className="mt-4 border-t border-border pt-4">
        {row('browser', 'Browser check-in notifications',
          'This setting follows your account. Each browser needs permission to notify you when you open or return to Sampolio.',
          browser, !browser && (!banner || blocked))}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted p-3">
          <span role="status" id={`${uid}-permission`} className="text-sm">{notice}</span>
          {ready && browser && banner && permission === 'default' && (
            <Button label="Allow on this browser" severity="secondary" disabled={saving}
              onClick={() => void change('permission', true, reload)} />
          )}
        </div>
      </div>
    </Card>
  );
}
