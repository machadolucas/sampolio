'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Plus, TrendingDown, TrendingUp } from 'lucide-react';
import { useAppContext } from '@/components/layout/app-layout';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DelayedSkeleton } from '@/components/ui/delayed-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadError } from '@/components/ui/load-error';
import { getSubscriptions, type SubscriptionRow } from '@/lib/actions/spending';
import { formatCurrency, formatDayMonth } from '@/lib/constants';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { isHouseholdBill, type ChargeInterval } from '@/lib/subscriptions';
import type { Currency } from '@/types';

const PER: Record<ChargeInterval, string> = { monthly: 'a month', quarterly: 'every 3 months', yearly: 'a year' };

/** What the rows cost in a year, one total per currency. */
function yearlyTotals(rows: SubscriptionRow[]): string {
  const totals = new Map<Currency, number>();
  for (const r of rows) totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.yearlyCost);
  return [...totals].map(([currency, total]) => formatCurrency(total, currency)).join(' + ');
}

/** Everything charged regularly, on every account and card, by what it costs a year. */
export function SubscriptionsView() {
  const router = useRouter();
  const appContext = useAppContext();
  const [rows, setRows] = useState<SubscriptionRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    const res = await getSubscriptions().catch(() => null);
    if (seq !== latest.current) return;
    if (res?.success && res.data) setRows(res.data.subscriptions);
    setFailed(!res?.success);
  }, []);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  if (!rows) {
    return failed ? (
      <LoadError what="your subscriptions" onRetry={load} />
    ) : (
      <DelayedSkeleton><div className="h-80 animate-pulse rounded-xl bg-muted" /></DelayedSkeleton>
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        icon="🔁"
        title="No regular charges found"
        body="A charge shows up here after three months in a row, or two years for yearly ones."
      />
    );
  }

  const addToPlan = (s: SubscriptionRow) =>
    appContext?.openDrawer({
      mode: 'create',
      entityType: 'expense',
      accountId: s.cashAccountId ?? undefined,
      prefill: {
        type: 'expense', name: s.merchant, amount: s.amount, category: s.category, frequency: s.interval,
        dueDay: Number(s.lastDate.slice(8, 10)), paidByCardLinkId: s.cardLinkId ?? undefined,
      },
    });

  const section = (title: string, hint: string, list: SubscriptionRow[]) =>
    list.length > 0 && (
      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          <p className="font-semibold tabular-nums">{yearlyTotals(list)} a year</p>
        </div>
        <p className="mb-2 text-sm text-muted-foreground">{hint}</p>
        <ul className="divide-y divide-border">
          {list.map((s) => (
            <li key={`${s.linkedAccountId}-${s.merchantKey}-${s.currency}`} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate font-medium">{s.merchant}</span>
                  <span className="shrink-0 tabular-nums">{formatCurrency(s.yearlyCost, s.currency)}<span className="text-xs text-muted-foreground"> / year</span></span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {formatCurrency(s.amount, s.currency)} {PER[s.interval]} · {s.accountLabel} · next around {formatDayMonth(s.nextDate)}
                </p>
                {s.priceChange && (
                  <p className={`mt-0.5 flex items-center gap-1 text-xs font-medium ${s.amount > s.priceChange.from ? 'text-amber-700 dark:text-amber-400' : 'text-green-700 dark:text-green-400'}`}>
                    {s.amount > s.priceChange.from ? <TrendingUp size={14} aria-hidden /> : <TrendingDown size={14} aria-hidden />}
                    {s.amount > s.priceChange.from ? 'Price went up' : 'Price went down'} from {formatCurrency(s.priceChange.from, s.currency)} on {formatDayMonth(s.priceChange.since)}
                  </p>
                )}
              </div>
              {s.planItem ? (
                <Button
                  label="Try cancelling"
                  aria-label={`Try cancelling ${s.merchant}`}
                  icon={<ArrowUpRight size={16} />}
                  text
                  size="small"
                  className="self-end sm:self-auto"
                  onClick={() => router.push(`/playground?account=${s.planItem!.accountId}&cancel=${s.planItem!.itemId}`)}
                />
              ) : (
                <Button
                  label="Add to plan"
                  aria-label={`Add ${s.merchant} to your plan`}
                  icon={<Plus size={16} />}
                  text
                  size="small"
                  className="self-end sm:self-auto"
                  onClick={() => addToPlan(s)}
                />
              )}
            </li>
          ))}
        </ul>
      </Card>
    );

  return (
    <div className="space-y-4">
      {failed && <LoadError what="your latest subscriptions" stale onRetry={load} />}
      {section('Subscriptions', 'Things you could stop paying for.', rows.filter((s) => !isHouseholdBill(s)))}
      {section('Household bills', 'Rent, insurance, power and the like.', rows.filter(isHouseholdBill))}
    </div>
  );
}
