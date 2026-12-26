'use client';

import { useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { MdInsights } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { ChartExplain, type ReadCue } from '@/components/ui/chart-explain';
import { Dropdown } from '@/components/ui/dropdown';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadError } from '@/components/ui/load-error';
import { SelectButton } from '@/components/ui/select-button';
import { describeSplitSpend, describeSplitNet } from '@/lib/chart-descriptions';
import { formatCents, formatDate, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import { splitSpendSeries, type SplitInsights } from '@/lib/split-insights';
import type { Currency } from '@/types';

const ChartLoading = () => <div className="h-full rounded-lg bg-muted animate-pulse" />;
const SplitSpendChart = dynamic(
  () => import('@/components/charts/split-spend-chart').then((m) => m.SplitSpendChart),
  { ssr: false, loading: ChartLoading },
);
const SplitNetChart = dynamic(
  () => import('@/components/charts/split-net-chart').then((m) => m.SplitNetChart),
  { ssr: false, loading: ChartLoading },
);

type SpendMode = 'category' | 'member' | 'group';
const spendOptions = [
  { label: 'Category', value: 'category' },
  { label: 'Who paid', value: 'member' },
  { label: 'Group', value: 'group' },
];
const periods = [3, 6, 12].map((value) => ({ label: `${value} mo`, value }));

const spendCues: ReadCue[] = [
  { shape: 'square', color: '#3b82f6', text: 'Each bar shows the full cost of shared expenses in one month. Payments are excluded.' },
  { shape: 'updown', color: '#22c55e', color2: '#f59e0b', text: 'The colours divide that total by category, payer or group.' },
];
const netCues: ReadCue[] = [
  { shape: 'line', color: '#3b82f6', text: 'Each point shows your net balance after expenses and payments. The last month runs through today.' },
  { shape: 'line', color: '#9ca3af', dashed: true, text: 'Above zero, you are owed more than you owe. Below zero, you owe more. Open groups can offset each other.' },
];

/** Keep the opening balance immediately before the first displayed month,
 * including when the preceding month had no activity. */
function recentMonths(report: SplitInsights, count: number): SplitInsights {
  const offset = report.months.length - count;
  if (offset <= 0) return report;
  return {
    ...report,
    months: report.months.slice(offset),
    viewerNetBaseline: report.viewerNetByMonth[report.months[offset - 1]],
  };
}

function MonthlySpending({ insights, mode }: { insights: SplitInsights; mode: SpendMode }) {
  const series = useMemo(() => splitSpendSeries(insights, mode), [insights, mode]);
  return (
    <details className="mt-2 border-t border-border text-sm">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Monthly spending details</summary>
      <ul className="divide-y divide-border" aria-label="Monthly spending amounts">
        {insights.months.map((month, i) => {
          const total = series.reduce((sum, item) => sum + item.values[i], 0);
          return (
            <li key={month} className="py-2 tabular-nums">
              <div className="flex flex-wrap justify-between gap-2 font-semibold">
                <span>{formatYearMonth(month)}</span>
                <span>{formatCents(total, insights.currency)}</span>
              </div>
              {total > 0 && (
                <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-muted-foreground">
                  {series.map((item) => item.values[i] > 0 && (
                    <div className="contents" key={`${item.kind}:${item.key}`}>
                      <dt className="wrap-anywhere">{item.label}</dt>
                      <dd className="text-right">{formatCents(item.values[i], insights.currency)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          );
        }).reverse()}
      </ul>
    </details>
  );
}

function MonthlyNet({ insights }: { insights: SplitInsights }) {
  const { months, viewerNetBaseline, viewerNetByMonth, currency } = insights;
  return (
    <details className="mt-2 border-t border-border text-sm">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Monthly balance details</summary>
      <p className="mb-2 text-muted-foreground">Opening net {formatCents(viewerNetBaseline, currency)}</p>
      <table className="w-full table-fixed tabular-nums wrap-anywhere" aria-label="Monthly net balances">
        <thead className="text-muted-foreground">
          <tr>
            <th scope="col" className="w-[28%] text-left font-medium">Month</th>
            <th scope="col" className="text-right font-medium">Change</th>
            <th scope="col" className="text-right font-medium">Net</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {months.map((month, i) => {
            const net = viewerNetByMonth[month];
            const delta = net - (i ? viewerNetByMonth[months[i - 1]] : viewerNetBaseline);
            return (
              <tr key={month}>
                <th scope="row" className="py-2 text-left font-normal">{formatYearMonthShort(month)}</th>
                <td className="pl-1 text-right">{delta > 0 && '+'}{formatCents(delta, currency)}</td>
                <td className="pl-1 text-right font-medium">{formatCents(net, currency)}</td>
              </tr>
            );
          }).reverse()}
        </tbody>
      </table>
    </details>
  );
}

function Report({ insights }: { insights: SplitInsights }) {
  const { demoMasked } = useAppContext() ?? {};
  const [mode, setMode] = useState<SpendMode>('category');
  const { currency, months, viewerNetByMonth, viewerNetBaseline } = insights;
  const total = months.reduce((sum, m) => sum + Object.values(insights.spendByGroup[m]).reduce((a, b) => a + b, 0), 0);
  const unknown = months.reduce((sum, m) => sum + insights.unknownPaidByMonth[m], 0);
  const closing = viewerNetByMonth[months[months.length - 1]];
  const showNet = viewerNetBaseline !== 0 || months.some((m) => viewerNetByMonth[m] !== 0);
  const spendText = useMemo(
    () => describeSplitSpend(insights, mode, (n) => formatCents(n, currency)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatters read Demo mode
    [insights, mode, currency, demoMasked],
  );
  const netText = useMemo(
    () => describeSplitNet(insights, (n) => formatCents(n, currency)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatters read Demo mode
    [insights, currency, demoMasked],
  );

  if (!showNet && !total) return (
    <EmptyState icon={<MdInsights />} title="No spending or net balance in this period"
      body="Try a longer period or check the individual groups for payments." />
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {total > 0 && (
        <section className="ui-card px-4 py-3" aria-label="Shared spending">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm text-muted-foreground">Shared spending</h3>
              <p className="text-xl font-semibold tabular-nums wrap-anywhere">{formatCents(total, currency)}</p>
            </div>
            <SelectButton<SpendMode> aria-label="Compare spending" options={spendOptions} value={mode}
              allowEmpty={false} onChange={({ value }) => value && setMode(value)} />
          </div>
          {mode === 'member' && unknown > 0 && (
            <p className="mt-3 text-sm text-muted-foreground">
              Payer unknown for {formatCents(unknown, currency)}. These expenses have no complete record of who paid.
            </p>
          )}
          <ChartExplain chartLabel="Monthly shared spending" howToRead={spendCues}
            description={spendText} plainWordsLabel="In plain words">
            <div className="h-64 w-full sm:h-80">
              <SplitSpendChart insights={insights} mode={mode} currency={currency} />
            </div>
          </ChartExplain>
          <MonthlySpending insights={insights} mode={mode} />
        </section>
      )}
      {showNet && (
        <section className="ui-card px-4 py-3" aria-label="Net balance">
          <h3 className="text-sm text-muted-foreground">Your net balance · {formatDate(insights.through)}</h3>
          <p className="text-xl font-semibold tabular-nums wrap-anywhere">{formatCents(closing, currency)}</p>
          <p className="text-sm text-muted-foreground">
            {closing === 0 ? 'Group balances can offset each other.' : closing > 0 ? 'Net owed to you' : 'Net you owe'}
          </p>
          <ChartExplain chartLabel="Your running balance" howToRead={netCues}
            description={netText} plainWordsLabel="In plain words">
            <div className="h-56 w-full sm:h-72">
              <SplitNetChart insights={insights} currency={currency} />
            </div>
          </ChartExplain>
          <MonthlyNet insights={insights} />
        </section>
      )}
    </div>
  );
}

export function SplitInsightsPanel({ reports, failed, archived, retry }: {
  reports: SplitInsights[];
  failed: boolean;
  archived: boolean;
  retry: () => Promise<void>;
}) {
  const [currency, setCurrency] = useState<Currency>('EUR');
  const [count, setCount] = useState(12);
  const selected = reports.find((r) => r.currency === currency) ?? reports[0];
  const insights = useMemo(() => selected && recentMonths(selected, count), [selected, count]);
  return (
    <section aria-label="Split insights" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Insights</h2>
        {insights && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {reports.length > 1 && (
              <Dropdown<Currency> aria-label="Insights currency" className="w-24" value={insights.currency}
                options={reports.map((r) => ({ value: r.currency, label: r.currency }))}
                onChange={({ value }) => value && setCurrency(value)} />
            )}
            <SelectButton<number> aria-label="Insights period" value={count} options={periods} allowEmpty={false}
              onChange={({ value }) => value && setCount(value)} />
          </div>
        )}
      </div>
      {failed && <LoadError what="Split insights" stale={!!insights} onRetry={retry} />}
      {insights && (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {formatYearMonthShort(insights.months[0])} – {formatDate(insights.through)} · {insights.currency}
            {archived && ' · Includes archived groups'}
            {insights.hasLaterEntries && <span className="mt-1 block">Future entries count toward group balances above. These charts only include entries through {formatDate(insights.through)}.</span>}
          </p>
          <Report insights={insights} />
        </>
      )}
    </section>
  );
}
