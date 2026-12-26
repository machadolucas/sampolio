'use client';

import { useMemo } from 'react';
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import {
    TooltipComponent,
    GridComponent,
    LegendComponent,
    MarkLineComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { useTheme } from '@/components/providers/theme-provider';
import { useReducedMotion } from '@/lib/hooks/use-reduced-motion';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCurrency, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import { ChartExplain, type ReadCue } from '@/components/ui/chart-explain';
import { describeScenario, type ScenarioPointLike } from '@/lib/chart-descriptions';
import type { Currency } from '@/types';
import { escapeHtml } from '@/lib/html-escape';

echarts.use([
    LineChart,
    TooltipComponent,
    GridComponent,
    LegendComponent,
    MarkLineComponent,
    CanvasRenderer,
]);

interface ScenarioComparisonChartProps {
    current: readonly ScenarioPointLike[];
    modified: readonly ScenarioPointLike[];
    currency: Currency;
}

const LIGHT_COLORS = { plan: '#1d4ed8', changed: '#047857', negative: '#b91c1c' };
const DARK_COLORS = { plan: '#93c5fd', changed: '#6ee7b7', negative: '#fca5a5' };

/**
 * The two plans share a month-end timeline. Mark each negative month so a
 * single below-zero result remains visible without implying a daily balance.
 */
export function ScenarioComparisonChart({ current, modified, currency }: ScenarioComparisonChartProps) {
    const { theme } = useTheme();
    const isDark = theme === 'dark';
    const colors = isDark ? DARK_COLORS : LIGHT_COLORS;
    const reducedMotion = useReducedMotion();
    const { demoMasked } = useAppContext() ?? {};

    const option = useMemo(() => {
        const months = current.map((month) => month.yearMonth);
        const singleMonth = months.length === 1;
        const axisColor = isDark ? '#9ca3af' : '#6b7280';
        const splitColor = isDark ? 'rgba(148,163,184,0.15)' : 'rgba(148,163,184,0.25)';

        return {
            animation: !reducedMotion,
            backgroundColor: 'transparent', // the dark theme would paint its own navy box
            // ECharts 6 dropped `containLabel` — its default outerBounds already
            // keeps axis labels inside the grid.
            grid: { left: 8, right: 16, top: 40, bottom: 8 },
            legend: {
                top: 0,
                data: ['Current plan', 'With changes', 'Below zero'],
                selectedMode: false,
                textStyle: { color: isDark ? '#e5e7eb' : '#374151' },
            },
            tooltip: {
                trigger: 'axis' as const,
                confine: true,
                formatter: (params: { axisValue: string; dataIndex: number }[]) => {
                    if (!params.length) return '';
                    const idx = params[0].dataIndex;
                    const cur = current[idx]?.endingBalance;
                    const mod = modified[idx]?.endingBalance;
                    let html = `<strong>End of ${escapeHtml(formatYearMonth(params[0].axisValue))}</strong>`;
                    if (typeof cur === 'number') {
                        html += `<br/>Current plan: ${formatCurrency(cur, currency)}`;
                    }
                    if (typeof mod === 'number') {
                        html += `<br/>With changes: ${formatCurrency(mod, currency)}`;
                    }
                    if (typeof cur === 'number' && typeof mod === 'number') {
                        const rawDifference = mod - cur;
                        const difference = Math.abs(rawDifference) < 0.005 ? 0 : rawDifference;
                        html += `<br/>Difference: ${difference > 0 ? '+' : ''}${formatCurrency(difference, currency)}`;
                    }
                    return html;
                },
            },
            xAxis: {
                type: 'category' as const,
                data: months,
                boundaryGap: singleMonth,
                axisLabel: {
                    color: axisColor,
                    fontSize: 10,
                    formatter: (v: string) => formatYearMonthShort(v),
                    hideOverlap: true,
                },
                axisLine: { lineStyle: { color: splitColor } },
            },
            yAxis: {
                type: 'value' as const,
                axisLabel: {
                    color: axisColor,
                    fontSize: 10,
                    formatter: (v: number) => formatCurrency(v, currency),
                },
                splitLine: { lineStyle: { color: splitColor } },
            },
            series: [
                {
                    name: 'Current plan',
                    type: 'line' as const,
                    data: current.map((m) => m.endingBalance),
                    showSymbol: singleMonth,
                    lineStyle: { color: colors.plan, width: 2, type: 'dashed' as const },
                    itemStyle: { color: colors.plan },
                    z: 2,
                },
                {
                    name: 'With changes',
                    type: 'line' as const,
                    data: modified.map((m) => m.endingBalance),
                    showSymbol: singleMonth,
                    lineStyle: { color: colors.changed, width: 2.5 },
                    itemStyle: { color: colors.changed },
                    z: 3,
                    markLine: {
                        silent: true,
                        symbol: 'none',
                        lineStyle: { color: axisColor, type: 'dashed' as const, opacity: 0.7 },
                        data: [{ yAxis: 0 }],
                        label: { show: false },
                    },
                },
                // This point-only series shares the same index as both balance lines.
                {
                    name: 'Below zero',
                    type: 'line' as const,
                    data: modified.map((m) => (m.endingBalance < 0 ? m.endingBalance : null)),
                    showSymbol: true,
                    showAllSymbol: true,
                    symbol: 'diamond',
                    symbolSize: 8,
                    lineStyle: { width: 0 },
                    itemStyle: { color: colors.negative },
                    silent: true,
                    z: 4,
                    tooltip: { show: false },
                },
            ],
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCurrency output depends on demo mode
    }, [current, modified, currency, colors, isDark, reducedMotion, demoMasked]);

    const description = useMemo(
        () => describeScenario(current, modified, (n) => formatCurrency(n, currency)),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCurrency output depends on demo mode
        [current, modified, currency, demoMasked]
    );

    const howToRead: ReadCue[] = [
        { shape: 'line', color: colors.plan, dashed: true, text: 'The dashed blue line shows the current plan at each month-end.' },
        { shape: 'line', color: colors.changed, text: 'The solid green line shows the plan with your changes.' },
        { shape: 'dot', color: colors.negative, text: 'A red diamond marks a month projected to end below zero with your changes.' },
    ];

    return (
        <ChartExplain
            chartLabel="Projected month-end balances, current plan and with changes"
            howToRead={howToRead}
            description={description}
            plainWordsLabel="In plain words"
        >
            <div className="h-72 lg:h-96 w-full">
                <ReactEChartsCore
                    key={demoMasked ? 'masked' : 'plain'}
                    echarts={echarts}
                    option={option}
                    style={{ height: '100%', width: '100%' }}
                    notMerge
                    theme={isDark ? 'dark' : undefined}
                    opts={{ renderer: 'canvas' }}
                />
            </div>
        </ChartExplain>
    );
}
