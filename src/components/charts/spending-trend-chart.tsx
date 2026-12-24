'use client';

import { useMemo } from 'react';
import { Chart } from '@/components/ui/chart';
import { ChartExplain, type ReadCue } from '@/components/ui/chart-explain';
import { useAppContext } from '@/components/layout/app-layout';
import { describeSpendingTrend, type SpendingMonthPoint } from '@/lib/chart-descriptions';
import { formatCurrency, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import type { Currency, YearMonth } from '@/types';

/** Spending per month; tap a bar to look at that month. */
export function SpendingTrendChart({
  points,
  selectedMonth,
  onSelectMonth,
  usual,
  what,
  color,
  currency,
}: {
  points: SpendingMonthPoint[];
  selectedMonth: YearMonth;
  onSelectMonth: (month: YearMonth) => void;
  /** A usual month, drawn as a line; 0 hides it. */
  usual: number;
  /** What the money went to, as in "you spent … on groceries". */
  what: string;
  /** '#rrggbb'; other months are drawn see-through. */
  color: string;
  currency: Currency;
}) {
  const { demoMasked } = useAppContext() ?? {};
  const description = useMemo(
    () => describeSpendingTrend(points, usual, what, (n) => formatCurrency(n, currency)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCurrency output depends on demo mode
    [points, usual, what, currency, demoMasked],
  );
  const howToRead: ReadCue[] = [
    { shape: 'square', color, text: 'Each bar is one month. The solid one is the month shown below; tap another to switch.' },
    ...(usual > 0 ? [{ shape: 'line' as const, dashed: true, color: 'rgb(148, 163, 184)', text: 'The dashed line is a usual month.' }] : []),
  ];

  const data = {
    labels: points.map((p) => formatYearMonthShort(p.month)),
    datasets: [
      ...(usual > 0
        ? [{ type: 'line' as const, label: 'Usual month', data: points.map(() => usual), borderColor: 'rgb(148, 163, 184)', borderDash: [5, 5], borderWidth: 1.5, pointRadius: 0, pointHitRadius: 0 }]
        : []),
      {
        type: 'bar' as const,
        label: 'Spent',
        data: points.map((p) => p.total),
        backgroundColor: points.map((p) => (p.month === selectedMonth ? color : `${color}73`)),
        borderRadius: 4,
        maxBarThickness: 36,
      },
    ],
  };
  const options = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    onClick: (_: unknown, hits: { index: number }[]) => {
      const point = hits[0] && points[hits[0].index];
      if (point) onSelectMonth(point.month);
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          title: (items: { dataIndex: number }[]) => (items[0] ? formatYearMonth(points[items[0].dataIndex].month) : ''),
          label: (item: { dataset: { label?: string }; parsed: { y: number } }) => `${item.dataset.label}: ${formatCurrency(item.parsed.y, currency)}`,
        },
      },
    },
    scales: {
      x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkipPadding: 12 } },
      y: { beginAtZero: true, ticks: { maxTicksLimit: 5, callback: (value: number | string) => formatCurrency(Number(value), currency) } },
    },
  };

  return (
    <ChartExplain chartLabel="Spending month by month" howToRead={howToRead} description={description} plainWordsLabel="In plain words">
      <div className="h-52 lg:h-64">
        <Chart key={demoMasked ? 'masked' : 'plain'} type="bar" data={data} options={options} className="!h-full" />
      </div>
    </ChartExplain>
  );
}
