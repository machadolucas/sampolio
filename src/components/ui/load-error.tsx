'use client';

import { useState } from 'react';
import { MdErrorOutline } from 'react-icons/md';
import { AlertBanner } from './alert-banner';

/**
 * "This didn't load" with a Retry button. A failed read must never look like an
 * empty account: show this instead of the page's empty state, and above the
 * last good data (`stale`) when a refresh fails.
 */
export function LoadError({
  what,
  stale = false,
  onRetry,
  className,
}: {
  /** What failed, as in "Couldn't load your groups." */
  what: string;
  /** Older data is still on screen below. */
  stale?: boolean;
  onRetry: () => unknown;
  className?: string;
}) {
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };
  return (
    <AlertBanner
      severity="error"
      icon={<MdErrorOutline />}
      className={className}
      action={{ label: retrying ? 'Retrying…' : 'Retry', onClick: () => void retry() }}
    >
      Couldn&apos;t load {what}. {stale ? 'Showing what loaded last.' : 'Your data is safe; check your connection and try again.'}
    </AlertBanner>
  );
}
