'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdArrowBack, MdArrowForward, MdCheck } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { Button } from '@/components/ui/button';
import { DelayedSkeleton } from '@/components/ui/delayed-loading';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadError } from '@/components/ui/load-error';
import { getRecapData, type RecapData } from '@/lib/actions/recap';
import { formatCurrency } from '@/lib/constants';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import { buildMonthlyRecap, buildYearRecap, recapId, recapTitle, type RecapRequest } from '@/lib/monthly-recap';

const TONE = {
  good: 'text-green-700 dark:text-green-400',
  bad: 'text-amber-700 dark:text-amber-400',
  neutral: 'text-foreground',
} as const;
const SWIPE_PX = 48;

/** A handful of cards about one finished month (or the year), one at a time. */
export function RecapDialog({ request, onHide }: { request: RecapRequest | null; onHide: () => void }) {
  const { demoMasked = false } = useAppContext() ?? {};
  const [data, setData] = useState<RecapData | null>(null);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const latest = useRef(0);
  const touchX = useRef<number | null>(null);

  const load = useCallback(async () => {
    if (!request) return;
    const seq = ++latest.current;
    setFailed(false);
    const res = await getRecapData(request).catch(() => null);
    if (seq !== latest.current) return;
    if (res?.success && res.data) setData(res.data);
    else setFailed(true);
  }, [request]);

  useOnOpen(request !== null, () => {
    setData(null);
    setIndex(0);
    void load();
  }, request ? recapId(request) : null);

  const recap = useMemo(() => {
    if (!request || !data) return null;
    const input = { ...data, money: (n: number) => formatCurrency(n, data.currency) };
    return request.kind === 'month' ? buildMonthlyRecap(request.month, input) : buildYearRecap(request.year, data.through, input);
    // formatCurrency reads the demo mask, so the sentences follow a toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, data, demoMasked]);

  const count = recap?.cards.length ?? 0;
  const go = useCallback((step: number) => setIndex((i) => Math.min(Math.max(0, i + step), Math.max(0, count - 1))), [count]);

  useEffect(() => {
    if (!request || count === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') go(1);
      if (e.key === 'ArrowLeft') go(-1);
    };
    // Capture: the dialog keeps arrow keys from bubbling out of it.
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [request, count, go]);

  const card = recap?.cards[index];
  const isLast = index === count - 1;

  return (
    <Dialog
      header={recap?.title ?? (request ? recapTitle(request) : '')}
      visible={request !== null}
      onHide={onHide}
      dismissableMask
      style={{ width: '26rem' }}
      footer={
        card ? (
          <div className="flex items-center justify-between gap-2">
            <Button label="Back" icon={<MdArrowBack />} text severity="secondary" disabled={index === 0} onClick={() => go(-1)} />
            <Button
              label={isLast ? 'Done' : 'Next'}
              icon={isLast ? <MdCheck /> : <MdArrowForward />}
              iconPos="right"
              onClick={() => (isLast ? onHide() : go(1))}
            />
          </div>
        ) : undefined
      }
    >
      {failed ? (
        <LoadError what="this recap" onRetry={load} />
      ) : !data ? (
        <DelayedSkeleton>
          <div className="h-64 animate-pulse rounded-2xl bg-muted" />
        </DelayedSkeleton>
      ) : !card ? (
        <EmptyState
          icon="🌱"
          title="Not enough to tell yet"
          body="Connect a bank or do a monthly check-in, and the next recap will have a story."
        />
      ) : (
        <div
          onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
          onTouchEnd={(e) => {
            const start = touchX.current;
            touchX.current = null;
            if (start === null) return;
            const moved = e.changedTouches[0].clientX - start;
            if (Math.abs(moved) >= SWIPE_PX) go(moved < 0 ? 1 : -1);
          }}
        >
          <div className="mb-4 flex gap-1.5" aria-hidden>
            {recap!.cards.map((c, i) => (
              <span key={c.kind} className={`h-1 flex-1 rounded-full ${i <= index ? 'bg-primary' : 'bg-muted'}`} />
            ))}
          </div>
          {/* Keyed, so each card gets the calm fade; announced as it changes. */}
          <div key={card.kind} role="status" className="animate-fade-in flex min-h-64 flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-muted p-6 text-center">
            <span className="text-5xl leading-none" aria-hidden>{card.emoji}</span>
            <p className="text-sm font-medium text-muted-foreground">
              {card.title}<span className="sr-only">, card {index + 1} of {count}</span>
            </p>
            <p className={`text-2xl font-bold break-words ${TONE[card.tone]}`}>{card.headline}</p>
            <p className="text-sm text-muted-foreground">{card.detail}</p>
            {data.otherCurrencyCount > 0 && ['top-category', 'surprise', 'biggest', 'favourite'].includes(card.kind) && (
              <p className="text-xs text-muted-foreground">
                {data.currency} only · Excludes {data.otherCurrencyCount} {data.otherCurrencyCount === 1 ? 'entry' : 'entries'} in other currencies.
              </p>
            )}
            {card.currencyRows && (
              <ul className="w-full divide-y divide-border text-left text-sm wrap-anywhere">
                {card.currencyRows.map((row) => (
                  <li key={row.currency} className="py-2">
                    <p className="flex flex-wrap justify-between gap-2 font-semibold tabular-nums">
                      <span>{row.currency}</span><span>{row.spent}</span>
                    </p>
                    <p className="text-muted-foreground">{row.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
