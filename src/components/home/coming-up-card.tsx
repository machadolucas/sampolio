'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { differenceInCalendarDays, parseISO, startOfToday } from 'date-fns';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCurrency, formatDayMonth } from '@/lib/constants';
import { lineEntityType, lineHref } from '@/lib/line-links';
import type { HomeUpcomingItem } from '@/lib/actions/dashboard-data';

const COLLAPSED_ROWS = 5;

function whenLabel(item: HomeUpcomingItem): string {
  if (item.date === null) return 'Sometime this month';
  if (item.isLate) return `Expected ${formatDayMonth(item.date, { short: true })}, not seen yet`;
  const days = differenceInCalendarDays(parseISO(item.date), startOfToday());
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : formatDayMonth(item.date, { short: true });
  return item.isUsualDay && days > 1 ? `Usually around ${day}` : day;
}

/** The next two weeks of bills and income, soonest first. */
export function ComingUpCard({ items }: { items: HomeUpcomingItem[] }) {
  const router = useRouter();
  const appContext = useAppContext();
  const [showAll, setShowAll] = useState(false);
  if (items.length === 0) return null;

  const severalAccounts = new Set(items.map((i) => i.accountId)).size > 1;
  const visible = showAll ? items : items.slice(0, COLLAPSED_ROWS);
  const open = (item: HomeUpcomingItem) => {
    const href = lineHref(item.source, item.itemId);
    if (href) router.push(href);
    else {
      appContext?.openDrawer({
        mode: 'edit',
        entityType: lineEntityType(item.source, item.type),
        entityId: item.itemId,
        accountId: item.accountId,
      });
    }
  };

  return (
    <section aria-labelledby="home-coming-up" className="mb-5 rounded-xl border border-border bg-card p-4">
      <h2 id="home-coming-up" className="mb-1 text-sm font-medium text-muted-foreground">Coming up</h2>
      <ul className="divide-y divide-border">
        {visible.map((item) => (
          <li key={item.key}>
            <button
              type="button"
              onClick={() => open(item)}
              className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center justify-between gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted active:bg-muted"
            >
              <span className="min-w-0">
                <span className="block break-words text-foreground">{item.name}</span>
                <span className={`block text-xs ${item.isLate ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>
                  {whenLabel(item)}
                  {severalAccounts && ` · ${item.accountName}`}
                </span>
              </span>
              <span className={`shrink-0 text-sm font-medium tabular-nums ${item.type === 'income' ? 'text-green-700 dark:text-green-400' : 'text-foreground'}`}>
                {item.type === 'income' ? '+' : '−'}
                {formatCurrency(item.amount, item.currency)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {items.length > COLLAPSED_ROWS && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={showAll}
          className="min-h-11 text-sm text-accent-600 dark:text-accent-400"
        >
          {showAll ? 'Show fewer' : `Show ${items.length - COLLAPSED_ROWS} more`}
        </button>
      )}
    </section>
  );
}
