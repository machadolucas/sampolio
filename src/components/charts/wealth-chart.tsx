'use client';

import { useMemo } from 'react';
import { Chart } from '@/components/ui/chart';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { useAppContext } from '@/components/layout/app-layout';
import { ChartExplain, type ReadCue } from '@/components/ui/chart-explain';
import { describeWealthForecast } from '@/lib/chart-descriptions';
import type { WealthProjectionMonth, Currency } from '@/types';

import { rgb, rgba, computeScopedNetWorth, wealthCategoriesForScope, WEALTH_SCOPE_TEXT, type WealthScope } from '@/lib/wealth-chart-style';

interface WealthChartProps {
    data: WealthProjectionMonth[];
    currency: Currency;
    scope: WealthScope;
}

export function WealthChart({ data: displayData, currency, scope }: WealthChartProps) {
    const { demoMasked } = useAppContext() ?? {};
    const description = useMemo(
        () => describeWealthForecast(displayData, scope, (n) => formatCurrency(n, currency)),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCurrency output depends on demo mode
        [displayData, scope, currency, demoMasked],
    );

    const howToRead: ReadCue[] = [
        { shape: 'band', color: rgb('cash'), text: 'Bars above zero add to your balance.' },
        { shape: 'band', color: rgb('debts'), text: 'Bars below zero reduce your balance.' },
        { shape: 'line', color: rgb('netWorth'), text: WEALTH_SCOPE_TEXT[scope] },
    ];

    if (displayData.length === 0) {
        return (
            <div className="flex items-center justify-center h-64 text-muted-foreground">
                No wealth projection data available.
            </div>
        );
    }

    const labels = displayData.map(m => formatYearMonth(m.yearMonth));

    // Build one series per category, then drop any that's 0 for every month
    // (e.g. no mortgage/cards/receivables) so the legend stays uncluttered.
    const visibleSeries = wealthCategoriesForScope(scope)
        .map((c) => ({ ...c, values: displayData.map(c.value) }))
        .filter((c) => c.values.some((v) => v !== 0));

    const netWorthLabel = scope === 'total' ? 'Net worth' : 'Liquid net worth';
    const netWorthValues = displayData.map((m) => computeScopedNetWorth(m, scope));

    const chartData = {
        labels,
        datasets: [
            ...visibleSeries.map((s) => ({
                label: s.label,
                data: s.values,
                backgroundColor: rgba(s.key, 0.7),
                borderColor: rgb(s.key),
                borderWidth: 1,
                // Chart.js separates positive and negative values on this stack.
                stack: 'balance',
                order: 1,
            })),
            // Chart.js draws lower orders on top. Keep the line off the bar stack.
            {
                type: 'line' as const,
                order: 0,
                label: netWorthLabel,
                data: netWorthValues,
                borderColor: rgb('netWorth'),
                backgroundColor: rgb('netWorth'),
                borderWidth: 3,
                tension: 0.4,
                pointRadius: 2,
                pointHoverRadius: 6,
                fill: false,
            },
        ],
    };

    const chartOptions = {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
            mode: 'index' as const,
            intersect: false,
        },
        plugins: {
            legend: {
                position: 'top' as const,
                labels: {
                    usePointStyle: true,
                    padding: 20,
                },
            },
            tooltip: {
                callbacks: {
                    title: function (context: { label: string }[]) {
                        return context[0]?.label || '';
                    },
                    label: function (context: { dataset: { label: string }, raw: number }) {
                        // The net worth line already gets its own footer line below.
                        if (context.dataset.label === netWorthLabel) return null;
                        if (context.raw === 0) return null;
                        return `${context.dataset.label}: ${formatCurrency(context.raw, currency)}`;
                    },
                    footer: function (context: { dataIndex: number }[]) {
                        const month = displayData[context[0].dataIndex];
                        return `${netWorthLabel}: ${formatCurrency(computeScopedNetWorth(month, scope), currency)}`;
                    },
                },
            },
        },
        scales: {
            x: {
                stacked: true,
                grid: {
                    display: false,
                },
                ticks: {
                    maxRotation: 45,
                    minRotation: 45,
                    maxTicksLimit: 12,
                },
            },
            y: {
                stacked: true,
                grid: {
                    color: 'rgba(0, 0, 0, 0.1)',
                },
                ticks: {
                    callback: function (value: number | string) {
                        if (typeof value === 'number') {
                            return formatCurrency(value, currency);
                        }
                        return value;
                    },
                },
            },
        },
    };

    return (
        <ChartExplain
            chartLabel={scope === 'total' ? 'Net worth projection' : 'Liquid net worth projection'}
            howToRead={howToRead}
            description={description}
            plainWordsLabel="In plain words"
        >
            <div className="h-72 lg:h-96">
                <Chart type="bar" data={chartData} options={chartOptions} className="!h-full" />
            </div>
        </ChartExplain>
    );
}
