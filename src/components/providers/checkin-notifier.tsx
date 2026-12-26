'use client';

import { useEffect, useRef } from 'react';
import { v4 as uuid } from 'uuid';
import { useSession } from '@/lib/auth-client';
import { getCheckInReminderStatus } from '@/lib/actions/check-in';
import { getCurrentYearMonth } from '@/lib/projection';
import { subscribeDataChanges } from '@/lib/hooks/use-data-refresh';
import { browserPermission, DISMISS_CHECK_IN, PERMISSION_CHANGED } from '@/lib/checkin-notifications';

const tag = 'sampolio-monthly-checkin';

async function closeReminder(registration: ServiceWorkerRegistration | undefined, deliveryId?: string) {
  if (!registration?.getNotifications) return;
  const shown = await registration.getNotifications({ tag });
  for (const notification of shown) {
    if (notification.tag === tag && (!deliveryId || deliveryId === notification.data?.deliveryId)) {
      notification.close();
    }
  }
}

/** Local, opt-in and foreground only. The layout already reads preferences, so
 * unconfigured accounts never need a reminder request. The server independently
 * verifies the current viewer, both preferences and the latest completed month. */
export function CheckinNotifier({ enabled }: { enabled: boolean }) {
  const { data: session } = useSession();
  const userId = session?.user.id;
  const priorUser = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (session === undefined) return;
    const worker = navigator.serviceWorker;
    if (priorUser.current && (priorUser.current !== userId || !enabled)) {
      void worker?.getRegistration().then(registration => closeReminder(registration)).catch(() => {});
    }
    priorUser.current = enabled ? userId : undefined;
    if (!userId || !enabled) return;
    const owner = userId;
    const key = `sampolio-checkin-notified:${owner}`;
    let generation = 0;
    let stopped = false;
    let fallback: Notification | undefined;
    const visible = () => document.visibilityState !== 'hidden';
    const eligible = () => !stopped && visible() && browserPermission() === 'granted';
    const dismiss = (event: Event) => {
      if ((event as CustomEvent).detail === 'signout') stopped = true;
      generation++;
      fallback?.close();
      void worker?.getRegistration().then(registration => closeReminder(registration)).catch(() => {});
    };

    async function check(ticket: number, recheckShown: boolean) {
      const month = getCurrentYearMonth();
      const current = () => ticket === generation && eligible() && getCurrentYearMonth() === month;
      if (!current()) return;
      const delivered = () => localStorage.getItem(key) === month;
      // Do not repeat an already delivered legacy reminder during the upgrade month.
      if (localStorage.getItem(`sampolio-checkin-notified-${month}`)) return;
      if (delivered() && !recheckShown) return;
      const registration = await worker?.getRegistration();
      if (!current()) return;
      // On first production load the worker registers after window.load. Its
      // controllerchange will retry. Never wait indefinitely for worker.ready.
      if (worker && !registration?.active && process.env.NODE_ENV === 'production') return;
      if (delivered() && !fallback && !(await registration?.getNotifications?.({ tag }))?.length) return;
      if (!current()) return;
      const result = await getCheckInReminderStatus(owner, month);
      if (!current() || !result.success || !result.data) return;
      if (!result.data.due) {
        fallback?.close();
        await closeReminder(registration);
        return;
      }
      if (delivered()) return;
      const deliveryId = uuid();
      const title = 'Monthly check-in';
      const options: NotificationOptions = {
        body: 'Open Sampolio to review your opening balances.',
        icon: '/icons/icon-192.png', tag, data: { deliveryId },
      };
      if (registration?.active) {
        await registration.showNotification(title, options);
        if (!current()) {
          await closeReminder(registration, deliveryId);
          return;
        }
      } else {
        const notice = new Notification(title, options);
        fallback = notice;
        notice.onclose = () => { if (fallback === notice) fallback = undefined; };
        notice.onclick = () => {
          notice.close();
          if (window.location.pathname === '/overview') window.focus();
          else window.open('/overview', '_blank', 'noopener');
        };
      }
      localStorage.setItem(key, month);
    }

    let checking = false;
    let recheck = false;
    function refresh(recheckShown = false) {
      if (!eligible()) return;
      if (checking) {
        // A foreground event can land while showNotification is resolving.
        // Keep that delivery and replay any overlapping remote change once.
        recheck ||= recheckShown;
        return;
      }
      checking = true;
      const ticket = generation;
      const run = () => check(ticket, recheckShown);
      // Serialize the read/show/stamp sequence across tabs when available.
      void (navigator.locks ? navigator.locks.request(tag, run) : run()).catch(() => {
        // Denied storage, offline reads and failed delivery leave the month retryable.
      }).finally(() => {
        checking = false;
        if (recheck) {
          recheck = false;
          refresh(true);
        }
      });
    }
    const resume = () => refresh();
    worker?.addEventListener('controllerchange', resume);
    window.addEventListener(PERMISSION_CHANGED, resume);
    window.addEventListener(DISMISS_CHECK_IN, dismiss);
    document.addEventListener('visibilitychange', resume);
    const unsubscribe = subscribeDataChanges(reason => {
      if (reason === 'focus') resume();
      else if (reason === 'remote') refresh(true);
    });
    resume();
    return () => {
      stopped = true;
      fallback?.close();
      unsubscribe();
      worker?.removeEventListener('controllerchange', resume);
      window.removeEventListener(PERMISSION_CHANGED, resume);
      window.removeEventListener(DISMISS_CHECK_IN, dismiss);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, session, userId]);

  return null;
}
