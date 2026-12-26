'use client';

import { useSyncExternalStore } from 'react';

// The saved preference follows the account. Permission belongs to this browser.
export const PERMISSION_CHANGED = 'sampolio-notification-permission';
export const DISMISS_CHECK_IN = 'sampolio-dismiss-check-in';

export function dismissCheckInNotifications(reason: 'signout' | 'completed' | 'disabled') {
  window.dispatchEvent(new CustomEvent(DISMISS_CHECK_IN, { detail: reason }));
}

function subscribe(update: () => void) {
  window.addEventListener(PERMISSION_CHANGED, update);
  window.addEventListener('focus', update);
  document.addEventListener('visibilitychange', update);
  return () => {
    window.removeEventListener(PERMISSION_CHANGED, update);
    window.removeEventListener('focus', update);
    document.removeEventListener('visibilitychange', update);
  };
}

export function browserPermission() {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function useNotificationPermission() {
  return useSyncExternalStore(subscribe, browserPermission, () => undefined);
}

export async function allowBrowserNotifications() {
  try {
    if (browserPermission() === 'default') await Notification.requestPermission();
    return browserPermission() === 'granted';
  } finally {
    window.dispatchEvent(new Event(PERMISSION_CHANGED));
  }
}
