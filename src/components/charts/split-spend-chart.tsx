'use client';

import { useMemo } from 'react';
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { BarChart } from 'echarts/charts';
import { TooltipComponent, GridComponent, LegendComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { useTheme } from '@/components/providers/theme-provider';
import { useReducedMotion } from '@/lib/hooks/use-reduced-motion';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCents, formatYearMonth, formatYearMonthShort, getCategoryColor } from '@/lib/constants';
import { splitSpendSeries, type SplitInsights } from '@/lib/split-insights';
import type { Currency } from '@/types';
import { escapeHtml } from '@/lib/html-escape';

echarts.use([BarChart, TooltipComponent, GridComponent, LegendComponent, CanvasRenderer]);

// Stable colours for group and member series, independent of display order.
const PALETTE = [
  '#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#8b5cf6',
  '#06b6d4', '#ef4444', '#14b8a6', '#eab308', '#6366f1',
];

function colorForKey(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(hash) % PALETTE.length];
}

interface SplitSpendChartProps {
  insights: SplitInsights;
  mode: 'group' | 'member' | 'category';
  currency: Currency;
}

export function SplitSpendChart({ insights, mode, currency }: SplitSpendChartProps) {
  const { theme } = useTheme();
  const isDark = theme === 'dark';
  const reducedMotion = useReducedMotion();
  const { demoMasked } = useAppContext() ?? {};

  const option = useMemo(() => {
    const axisColor = isDark ? '#9ca3af' : '#6b7280';
    const splitColor = isDark ? 'rgba(148,163,184,0.15)' : 'rgba(148,163,184,0.25)';
    const series = splitSpendSeries(insights, mode);
    const monthTotals = insights.months.map((month) =>
      Object.values(insights.spendByGroup[month] ?? {}).reduce((sum, cents) => sum + cents, 0)
    );

    return {
      animation: !reducedMotion,
      backgroundColor: 'transparent',
      grid: { left: 8, right: 12, top: 34, bottom: 8, containLabel: true },
      legend: {
        top: 0,
        left: 8,
        right: 8,
        type: 'scroll' as const,
        selectedMode: false as const,
        textStyle: { color: isDark ? '#e5e7eb' : '#374151', width: 120, overflow: 'truncate' as const },
        pageTextStyle: { color: axisColor },
      },
      tooltip: {
        trigger: 'axis' as const,
        triggerOn: 'mousemove|click',
        confine: true,
        extraCssText: 'white-space:normal;overflow-wrap:anywhere;max-width:min(16rem,70vw)',
        axisPointer: { type: 'shadow' as const },
        formatter: (
          params: { seriesIndex: number; marker: string; dataIndex: number }[],
        ) => {
          if (!params.length) return '';
          const i = params[0].dataIndex;
          const month = insights.months[i];
          if (!month) return '';
          const heading = `<strong>${escapeHtml(formatYearMonth(month))}</strong>`;
          const total = monthTotals[i] ?? 0;
          if (!total) return `${heading}<br/>No shared spending`;
          const rows = params.flatMap(({ seriesIndex, marker }) => {
            const item = series[seriesIndex];
            const amount = item?.values[i] ?? 0;
            if (!item || !amount) return [];
            const pct = Math.round((amount / total) * 100);
            return [`${marker}${escapeHtml(item.label)}: ${formatCents(amount, currency)} (${pct}%)`];
          });
          return [heading, `Total spending: ${formatCents(total, currency)}`, ...rows].join('<br/>');
        },
      },
      xAxis: {
        type: 'category' as const,
        data: insights.months,
        axisLabel: {
          color: axisColor, fontSize: 11, formatter: (month: string) => formatYearMonthShort(month).split(' ')[0],
          showMinLabel: true,
          showMaxLabel: true,
          hideOverlap: true,
        },
        axisLine: { lineStyle: { color: splitColor } },
      },
      yAxis: {
        type: 'value' as const,
        axisLabel: { color: axisColor, fontSize: 11, formatter: (v: number) => formatCents(v, currency) },
        splitLine: { lineStyle: { color: splitColor } },
      },
      series: series.map(({ key, label, values, kind }) => {
        let color = colorForKey(key);
        if (kind === 'category') color = getCategoryColor(key);
        if (kind === 'unknown') color = isDark ? '#9ca3af' : '#6b7280';
        if (kind === 'former') color = isDark ? '#c4b5fd' : '#8b5cf6';
        return {
          id: `${kind}:${key}`,
          name: label,
          type: 'bar' as const,
          stack: 'total',
          data: values,
          itemStyle: { color },
        };
      }),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCents output depends on demo mode
  }, [insights, mode, currency, isDark, reducedMotion, demoMasked]);

  return (
    <ReactEChartsCore
      key={demoMasked ? 'masked' : 'plain'}
      echarts={echarts}
      option={option}
      style={{ height: '100%', width: '100%' }}
      notMerge
      theme={isDark ? 'dark' : undefined}
      opts={{ renderer: 'canvas' }}
    />
  );
}
