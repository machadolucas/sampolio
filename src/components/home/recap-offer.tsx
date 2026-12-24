'use client';

import { useSyncExternalStore } from 'react';
import { format } from 'date-fns';
import { MdClose } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { Button } from '@/components/ui/button';
import { recapId, recapTitle, recapToOffer, type RecapRequest } from '@/lib/monthly-recap';

const key = (r: RecapRequest) => `sampolio-recap-seen-${recapId(r)}`;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function isSeen(r: RecapRequest): boolean {
  try { return localStorage.getItem(key(r)) !== null; } catch { return false; }
}
function markSeen(r: RecapRequest): void {
  try { localStorage.setItem(key(r), '1'); } catch { /* private mode: it just shows again */ }
  listeners.forEach((l) => l());
}

/** Offers the current recap until it was opened or put away on this device. */
export function RecapOffer() {
  const appContext = useAppContext();
  const request = recapToOffer(format(new Date(), 'yyyy-MM-dd'));
  // Hidden on the server and until the device answers, so it never flashes.
  const seen = useSyncExternalStore(subscribe, () => (request ? isSeen(request) : true), () => true);
  if (!request || seen) return null;
  return (
    <section aria-label={recapTitle(request)} className="mb-5 flex items-center gap-3 rounded-xl border border-primary/25 bg-accent p-4">
      <span className="text-3xl leading-none" aria-hidden>{request.kind === 'year' ? '🎉' : '✨'}</span>
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-foreground">Your {recapTitle(request)}</p>
        <p className="text-sm text-muted-foreground">Five quick cards about your money.</p>
      </div>
      <Button
        label="Open"
        size="small"
        onClick={() => {
          appContext?.openRecap(request);
          markSeen(request);
        }}
      />
      <Button icon={<MdClose />} text rounded size="small" severity="secondary" aria-label="Not now" onClick={() => markSeen(request)} />
    </section>
  );
}
