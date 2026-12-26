'use client';

import { useId, useState } from 'react';
import dynamic from 'next/dynamic';
import { CalendarArrowDown, ChartNoAxesCombined, Wallet } from 'lucide-react';
import { useAppContext } from '@/components/layout/app-layout';
import { Card } from '@/components/ui/card';
import { KpiTile } from '@/components/ui/kpi-tile';
import type { ScenarioResult } from '@/lib/actions/scenario';
import { formatCurrency, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import type { Currency } from '@/types';

const ScenarioComparisonChart = dynamic(
  () => import('@/components/charts/scenario-comparison-chart').then((module) => module.ScenarioComparisonChart),
  { ssr: false, loading: () => <div className="h-72 rounded-lg bg-muted motion-safe:animate-pulse lg:h-96" /> },
);

const MONTHS_PER_PERIOD = 12;

function Difference({ amount, currency }: { amount: number; currency: Currency }) {
  const difference = Math.abs(amount) < 0.005 ? 0 : amount;
  const tone = difference < 0
    ? 'text-red-700 dark:text-red-300'
    : difference > 0
      ? 'text-green-700 dark:text-green-300'
      : 'text-foreground';
  return (
    <span className={`inline-block max-w-full wrap-anywhere tabular-nums ${tone}`}>
      {difference > 0 ? '+' : ''}{formatCurrency(difference, currency)}
    </span>
  );
}

function MonthlyComparison({ current, modified, currency }: Pick<ScenarioResult, 'current' | 'modified' | 'currency'>) {
  const periodId = useId();
  const [offset, setOffset] = useState(0);
  const periodCount = Math.ceil(current.length / MONTHS_PER_PERIOD);
  const months = current.slice(offset, offset + MONTHS_PER_PERIOD);
  const cellAmount = 'wrap-anywhere py-2.5 pl-2 text-right tabular-nums sm:pl-4';

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <h3 className="font-semibold">Monthly comparison</h3>
        {periodCount > 1 && (
          <div className="w-full min-w-0 sm:w-auto">
            <label htmlFor={periodId} className="mb-1 block text-sm font-medium">Forecast period</label>
            <select id={periodId} className="ui-input max-w-full" value={offset} onChange={(event) => setOffset(Number(event.target.value))}>
              {Array.from({ length: periodCount }, (_, index) => {
                const start = index * MONTHS_PER_PERIOD;
                const end = Math.min(start + MONTHS_PER_PERIOD, current.length) - 1;
                const firstMonth = formatYearMonthShort(current[start].yearMonth);
                const range = start === end ? firstMonth : `${firstMonth} – ${formatYearMonthShort(current[end].yearMonth)}`;
                return <option key={start} value={start}>{range}</option>;
              })}
            </select>
          </div>
        )}
      </div>
      <table className="w-full table-fixed text-[0.8125rem] sm:text-sm">
        <caption className="sr-only">
          Projected month-end balances from {formatYearMonth(months[0].yearMonth)} through {formatYearMonth(months[months.length - 1].yearMonth)}
        </caption>
        <thead className="text-muted-foreground">
          <tr className="border-b border-border">
            <th scope="col" className="w-[20%] sm:w-1/4 py-2 text-left font-medium">Month</th>
            <th scope="col" className="py-2 pl-2 text-right font-medium sm:pl-4">Current plan</th>
            <th scope="col" className="py-2 pl-2 text-right font-medium sm:pl-4">With changes</th>
            <th scope="col" className="py-2 pl-2 text-right font-medium sm:pl-4">Difference</th>
          </tr>
        </thead>
        <tbody>
          {months.map((month, index) => {
            const changedBalance = modified[offset + index].endingBalance;
            return (
              <tr key={month.yearMonth} className="border-b border-border last:border-b-0">
                <th scope="row" className="py-2.5 text-left font-medium">
                  <span className="sm:hidden" aria-hidden>{formatYearMonthShort(month.yearMonth)}</span>
                  <span className="sr-only sm:not-sr-only">{formatYearMonth(month.yearMonth)}</span>
                </th>
                <td className={cellAmount}>{formatCurrency(month.endingBalance, currency)}</td>
                <td className={cellAmount}>{formatCurrency(changedBalance, currency)}</td>
                <td className={cellAmount}><Difference amount={changedBalance - month.endingBalance} currency={currency} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}

export function ScenarioResults({ result }: { result: ScenarioResult }) {
  useAppContext(); // Re-render when the shared money formatter changes in Demo mode.
  const titleId = useId();
  const { current, modified, currency, accountName, summary } = result;
  const firstMonth = current[0].yearMonth;
  const endMonth = current[current.length - 1].yearMonth;
  const formattedEnd = formatYearMonth(endMonth);
  const lowest = modified.reduce((min, month) => (month.endingBalance < min.endingBalance ? month : min));

  return (
    <section aria-labelledby={titleId} className="min-w-0 space-y-4 lg:space-y-6">
      <div>
        <h2 id={titleId} className="text-lg font-semibold">Projected month-end balances</h2>
        <p className="mt-1 wrap-anywhere text-sm text-muted-foreground">
          {accountName} · {currency} · {firstMonth === endMonth ? formattedEnd : `${formatYearMonth(firstMonth)} through ${formattedEnd}`}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:gap-4">
        <KpiTile
          title="Current plan"
          value={summary.currentEndBalance}
          currency={currency}
          icon={<Wallet size={18} aria-hidden />}
          subline={`End of ${formattedEnd}`}
        />
        <KpiTile
          title="With your changes"
          value={summary.modifiedEndBalance}
          currency={currency}
          icon={<ChartNoAxesCombined size={18} aria-hidden />}
          subline={<>Difference at the end <Difference amount={summary.difference} currency={currency} /></>}
        />
        <div className="col-span-2 sm:col-span-1 [&>section]:h-full">
          <KpiTile
            title="Lowest with changes"
            value={lowest.endingBalance}
            currency={currency}
            icon={<CalendarArrowDown size={18} aria-hidden />}
            severity={lowest.endingBalance < 0 ? 'danger' : 'info'}
            subline={`End of ${formatYearMonth(lowest.yearMonth)}`}
          />
        </div>
      </div>
      <Card>
        <h3 className="mb-3 font-semibold">Balance over time</h3>
        <ScenarioComparisonChart current={current} modified={modified} currency={currency} />
      </Card>
      <MonthlyComparison key={`${firstMonth}-${endMonth}`} current={current} modified={modified} currency={currency} />
    </section>
  );
}
