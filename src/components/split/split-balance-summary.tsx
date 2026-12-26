'use client';

import { useAppContext } from '@/components/layout/app-layout';
import { formatCents } from '@/lib/constants';
import type { Currency } from '@/types';

type Line = { group: { currency: Currency; isArchived: boolean }; myNetCents: number };

/** A payment settles one group. Netting across groups is useful, but a zero
 * net can still mean that two separate payments are outstanding. */
export function SplitBalanceSummary({ lines }: { lines: Line[] }) {
  useAppContext();
  const totals = new Map<Currency, { receive: number; pay: number }>();
  let archived = false;
  for (const { group, myNetCents } of lines) {
    if (!myNetCents) continue;
    if (group.isArchived) archived = true;
    const position = totals.get(group.currency) ?? { receive: 0, pay: 0 };
    if (myNetCents > 0) position.receive += myNetCents;
    else position.pay -= myNetCents;
    totals.set(group.currency, position);
  }
  if (!totals.size) return <p className="text-muted-foreground">All settled up</p>;
  return (
    <div className="min-w-0 space-y-1 text-sm tabular-nums wrap-anywhere">
      {[...totals].map(([currency, { receive, pay }]) => (
        <div key={currency}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            {totals.size > 1 && <span className="font-medium text-muted-foreground">{currency}</span>}
            {receive > 0 && <span className="font-semibold text-green-800 dark:text-green-400">You’re owed {formatCents(receive, currency)}</span>}
            {pay > 0 && <span className="font-semibold text-orange-800 dark:text-orange-400">You owe {formatCents(pay, currency)}</span>}
          </div>
          {receive > 0 && pay > 0 && (
            <p className="text-muted-foreground">Net {formatCents(receive - pay, currency)} · Settle each group separately</p>
          )}
        </div>
      ))}
      {archived && <p className="text-xs text-muted-foreground">Includes balances in archived groups.</p>}
    </div>
  );
}
