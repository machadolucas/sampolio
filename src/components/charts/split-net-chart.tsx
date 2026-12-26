'use client';

import { useMemo } from 'react';
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { TooltipComponent, GridComponent, MarkLineComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { useTheme } from '@/components/providers/theme-provider';
import { useReducedMotion } from '@/lib/hooks/use-reduced-motion';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCents, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import type { SplitInsights } from '@/lib/split-insights';
import type { Currency } from '@/types';
import { escapeHtml } from '@/lib/html-escape';

echarts.use([LineChart, TooltipComponent, GridComponent, MarkLineComponent, CanvasRenderer]);

interface SplitNetChartProps {
  insights: SplitInsights;
  currency: Currency;
}

export function SplitNetChart({ insights, currency }: SplitNetChartProps) {
  const { theme } = useTheme();
  const isDark = theme === 'dark';
  const reducedMotion = useReducedMotion();
  const { demoMasked } = useAppContext() ?? {};

  const option = useMemo(() => {
    const axisColor = isDark ? '#9ca3af' : '#6b7280';
    const splitColor = isDark ? 'rgba(148,163,184,0.15)' : 'rgba(148,163,184,0.25)';
    const months = insights.months;
    const nets = months.map((month) => insights.viewerNetByMonth[month] ?? 0);
    const lineColor = isDark ? '#60a5fa' : '#2563eb';

    return {
      animation: !reducedMotion,
      backgroundColor: 'transparent',
      grid: { left: 8, right: 12, top: 16, bottom: 8, containLabel: true },
      tooltip: {
        trigger: 'axis' as const,
        triggerOn: 'mousemove|click',
        confine: true,
        formatter: (params: { dataIndex: number }[]) => {
          if (!params.length) return '';
          const i = params[0].dataIndex;
          const month = months[i];
          if (!month) return '';
          const net = nets[i];
          const change = net - (i === 0 ? insights.viewerNetBaseline : nets[i - 1]);
          const label = net > 0 ? 'Net owed to you' : net < 0 ? 'Net you owe' : 'Net balance';
          const amount = formatCents(Math.abs(net), currency);
          const changeLabel = change === 0 ? 'No change' : `${change > 0 ? '+' : ''}${formatCents(change, currency)}`;
          return `<strong>${escapeHtml(formatYearMonth(month))}</strong><br/>${label}: ${amount}<br/>Monthly change: ${changeLabel}`;
        },
      },
      xAxis: {
        type: 'category' as const,
        data: months,
        axisLabel: {
          color: axisColor,
          fontSize: 11,
          formatter: (month: string) => formatYearMonthShort(month).split(' ')[0],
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
      series: [{
        name: 'Net balance',
        type: 'line' as const,
        data: nets,
        showSymbol: true,
        symbol: 'circle',
        symbolSize: 6,
        smooth: false,
        lineStyle: { color: lineColor, width: 2 },
        itemStyle: { color: lineColor },
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: axisColor, type: 'dashed' as const },
          data: [{ yAxis: 0 }],
          label: { show: false },
        },
      }],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCents output depends on demo mode
  }, [insights, currency, isDark, reducedMotion, demoMasked]);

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
