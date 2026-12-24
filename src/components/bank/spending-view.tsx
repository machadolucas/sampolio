'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Pencil, X } from 'lucide-react';
import { CategorizeDialog } from '@/components/bank/categorize-dialog';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DelayedSkeleton } from '@/components/ui/delayed-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { InputSwitch } from '@/components/ui/input-switch';
import { LoadError } from '@/components/ui/load-error';
import { getSpendingData, removeMerchantRule, type SpendingData } from '@/lib/actions/spending';
import { formatCurrency, formatDayMonth, formatYearMonth, getCategoryColor } from '@/lib/constants';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useDeviceBoolean } from '@/lib/hooks/use-device-boolean';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import {
  onlyMyShare, totalsByCategory, totalsByMerchant, typicalByCategory, UNCATEGORIZED, type SpendingEntry,
} from '@/lib/spending';
import type { Currency, YearMonth } from '@/types';

const MONTHS_SHOWN = 13;
const MONTHS_FOR_USUAL = 6;
const ALL_COLOR = '#3b82f6';

const SpendingTrendChart = dynamic(
  () => import('@/components/charts/spending-trend-chart').then((m) => m.SpendingTrendChart),
  { ssr: false, loading: () => <div className="h-64 animate-pulse rounded-lg bg-muted" /> },
);

function mostUsedCurrency(entries: SpendingEntry[]): Currency {
  const counts = new Map<Currency, number>();
  for (const e of entries) counts.set(e.currency, (counts.get(e.currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'EUR';
}

/** Where the money went, month by month: categories, then shops, then purchases. */
export function SpendingView({ month, onMonthChange }: { month: YearMonth; onMonthChange: (month: YearMonth) => void }) {
  useAppContext(); // re-render when Demo mode masks amounts
  const toast = useToast();
  const [data, setData] = useState<SpendingData | null>(null);
  const [failed, setFailed] = useState(false);
  const [wholePrice, setWholePrice] = useDeviceBoolean('sampolio-spending-whole-price');
  const [category, setCategory] = useState<string | null>(null);
  const [openShop, setOpenShop] = useState<string | null>(null);
  const [editing, setEditing] = useState<SpendingEntry | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const latest = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    const res = await getSpendingData(MONTHS_SHOWN).catch(() => null);
    if (seq !== latest.current) return;
    if (res?.success && res.data) setData(res.data);
    setFailed(!res?.success);
  }, []);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  const view = useMemo(() => {
    const all = data?.entries ?? [];
    const currency = mostUsedCurrency(all);
    const sameCurrency = all.filter((e) => e.currency === currency);
    const entries = wholePrice ? sameCurrency : onlyMyShare(sameCurrency);
    const current = getCurrentYearMonth();
    const months = Array.from({ length: MONTHS_SHOWN }, (_, i) => addMonths(current, i - MONTHS_SHOWN + 1));
    // Months before the first synced purchase aren't "zero", they're unknown.
    const firstMonth = all.reduce((min, e) => (e.month < min ? e.month : min), current);
    const known = months.filter((m) => m >= firstMonth);
    const usualMonths = known.filter((m) => m < current).slice(-MONTHS_FOR_USUAL);
    return {
      currency, entries, current, known,
      otherCurrencies: all.length - sameCurrency.length,
      hasShared: all.some((e) => e.myShare !== undefined),
      usualByCategory: typicalByCategory(entries, usualMonths),
      usualTotal: typicalByCategory(entries.map((e) => ({ ...e, category: '' })), usualMonths).get('') ?? 0,
    };
  }, [data, wholePrice]);

  if (!data) {
    return failed ? (
      <LoadError what="your spending" onRetry={load} />
    ) : (
      <DelayedSkeleton><div className="h-96 animate-pulse rounded-xl bg-muted" /></DelayedSkeleton>
    );
  }
  if (data.entries.length === 0) {
    return (
      <EmptyState
        icon="🧾"
        title="No purchases yet"
        body="Once your bank has sent some transactions, you'll see here what the money went to."
      />
    );
  }

  const { currency, entries, current, known, usualByCategory } = view;
  const money = (n: number) => formatCurrency(n, currency);
  const inMonth = entries.filter((e) => e.month === month);
  const categories = totalsByCategory(inMonth);
  const biggest = Math.max(1, ...categories.map((c) => c.total));
  const scoped = category === null ? entries : entries.filter((e) => e.category === category);
  const shown = category === null ? inMonth : inMonth.filter((e) => e.category === category);
  const total = Math.round(shown.reduce((sum, e) => sum + e.amount, 0) * 100) / 100;
  const usual = category === null ? view.usualTotal : (usualByCategory.get(category) ?? 0);
  const running = month === current;
  const difference = Math.round(total - usual);
  const points = known.map((m) => ({
    month: m,
    total: Math.round(scoped.reduce((sum, e) => (e.month === m ? sum + e.amount : sum), 0) * 100) / 100,
  }));

  const openCategory = (next: string | null) => {
    setCategory(next);
    setOpenShop(null);
    // The list just replaced itself: take the reader (and screen readers) to its top.
    requestAnimationFrame(() => {
      headingRef.current?.focus({ preventScroll: true });
      headingRef.current?.scrollIntoView({ block: 'nearest' });
    });
  };

  const removeRule = async (ruleId: string, name: string) => {
    setRemoving(ruleId);
    const res = await removeMerchantRule(ruleId).catch(() => null);
    setRemoving(null);
    if (!res?.success) {
      toast.error("Couldn't remove the rule", res?.error ?? 'Check your connection and try again.');
      return;
    }
    notifyDataChanged();
    toast.success(`${name} is sorted automatically again`);
  };

  return (
    <div className="space-y-4">
      {failed && <LoadError what="your latest spending" stale onRetry={load} />}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Button icon={<ChevronLeft size={18} />} text aria-label="Previous month" disabled={month <= known[0]} onClick={() => onMonthChange(addMonths(month, -1))} />
            <span className="min-w-28 text-center font-semibold" aria-live="polite">{formatYearMonth(month)}</span>
            <Button icon={<ChevronRight size={18} />} text aria-label="Next month" disabled={running} onClick={() => onMonthChange(addMonths(month, 1))} />
          </div>
          {!running && <Button label="This month" text size="small" onClick={() => onMonthChange(current)} />}
        </div>

        <div className="mt-3">
          {category !== null && (
            <Button label="All categories" icon={<ArrowLeft size={16} />} text size="small" className="-ml-2 mb-1" onClick={() => openCategory(null)} />
          )}
          <h2 ref={headingRef} tabIndex={-1} className="text-sm text-muted-foreground outline-none">
            {category ?? 'You spent'}{running && ' so far'}
          </h2>
          <p className="text-3xl font-bold tabular-nums">{money(total)}</p>
          {usual > 0 && (
            <p className="mt-1 text-sm text-muted-foreground">
              {running
                ? `A usual month is about ${money(usual)}.`
                : Math.abs(difference) < Math.max(5, usual * 0.05)
                  ? 'About the same as a usual month.'
                  : `${money(Math.abs(difference))} ${difference > 0 ? 'more' : 'less'} than a usual month.`}
            </p>
          )}
        </div>

        {known.length > 1 && (
          <div className="mt-4">
            <SpendingTrendChart
              points={points}
              selectedMonth={month}
              onSelectMonth={onMonthChange}
              usual={usual}
              what={category === null ? 'everything' : category}
              color={category === null ? ALL_COLOR : getCategoryColor(category === UNCATEGORIZED ? undefined : category)}
              currency={currency}
            />
          </div>
        )}

        {view.hasShared && (
          <div className="mt-4 flex min-h-11 items-center justify-between gap-3 border-t border-border pt-3">
            <span id="spending-my-share" className="text-sm">Count only my share of split purchases</span>
            <InputSwitch aria-labelledby="spending-my-share" checked={!wholePrice} onChange={({ value }) => setWholePrice(!value)} />
          </div>
        )}
        {view.otherCurrencies > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            {view.otherCurrencies} {view.otherCurrencies === 1 ? 'purchase' : 'purchases'} in other currencies {view.otherCurrencies === 1 ? 'is' : 'are'} not counted.
          </p>
        )}
      </Card>

      {shown.length === 0 ? (
        <EmptyState icon="🍃" title={`Nothing in ${formatYearMonth(month)}`} body={category ? `No purchases in ${category}.` : undefined} />
      ) : category === null ? (
        <Card>
          <ul className="divide-y divide-border">
            {categories.map((c) => {
              const usually = usualByCategory.get(c.category) ?? 0;
              const color = getCategoryColor(c.category === UNCATEGORIZED ? undefined : c.category);
              return (
                <li key={c.category}>
                  <button type="button" className="flex min-h-14 w-full items-center gap-3 py-2 text-left hover:bg-muted" onClick={() => openCategory(c.category)}>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate font-medium">{c.category === UNCATEGORIZED ? 'Not sorted yet' : c.category}</span>
                        <span className="shrink-0 tabular-nums">{money(c.total)}</span>
                      </span>
                      <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                        <span className="block h-full rounded-full" style={{ width: `${Math.max(0, (c.total / biggest) * 100)}%`, backgroundColor: color }} />
                      </span>
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {c.count} {c.count === 1 ? 'purchase' : 'purchases'}{usually >= 1 && ` · usually about ${money(usually)}`}
                      </span>
                    </span>
                    <ChevronRight size={18} className="shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {totalsByMerchant(shown).map((shop) => {
              const open = openShop === shop.merchantKey;
              return (
                <li key={shop.merchantKey}>
                  <button
                    type="button"
                    className="flex min-h-12 w-full items-center gap-3 py-2 text-left hover:bg-muted"
                    aria-expanded={open}
                    onClick={() => setOpenShop(open ? null : shop.merchantKey)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{shop.merchant}</span>
                      <span className="block text-xs text-muted-foreground">{shop.count} {shop.count === 1 ? 'purchase' : 'purchases'}</span>
                    </span>
                    <span className="shrink-0 tabular-nums">{money(shop.total)}</span>
                    <ChevronDown size={18} className={`shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
                  </button>
                  {open && (
                    <ul className="mb-2 space-y-1 rounded-lg bg-muted px-3 py-1">
                      {shown.filter((e) => e.merchantKey === shop.merchantKey).map((e) => (
                        <li key={e.txId} className="flex min-h-11 items-center gap-2 text-sm">
                          <span className="min-w-0 flex-1 truncate">
                            {formatDayMonth(e.date)} <span className="text-muted-foreground">· {e.accountLabel}</span>
                          </span>
                          <span className="shrink-0 tabular-nums">{money(e.amount)}</span>
                          <Button
                            icon={<Pencil size={15} />}
                            text
                            aria-label={`Change category of ${e.merchant}, ${formatDayMonth(e.date)}`}
                            onClick={() => setEditing(data.entries.find((x) => x.txId === e.txId) ?? e)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {data.rules.length > 0 && (
        <details className="rounded-xl border border-border bg-card px-4 py-1">
          <summary className="flex min-h-11 cursor-pointer items-center font-medium">Shops you sorted ({data.rules.length})</summary>
          <ul className="divide-y divide-border pb-2">
            {data.rules.map((rule) => (
              <li key={rule.id} className="flex min-h-12 items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{rule.merchantName} <span className="text-muted-foreground">→ {rule.category}</span></span>
                <Button
                  icon={<X size={16} />}
                  text
                  severity="secondary"
                  loading={removing === rule.id}
                  aria-label={`Sort ${rule.merchantName} automatically again`}
                  onClick={() => void removeRule(rule.id, rule.merchantName)}
                />
              </li>
            ))}
          </ul>
        </details>
      )}

      <CategorizeDialog entry={editing} categories={data.categories} onHide={() => setEditing(null)} />
    </div>
  );
}
