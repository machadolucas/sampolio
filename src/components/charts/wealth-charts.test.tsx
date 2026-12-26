// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { formatCurrency } from '@/lib/constants';
import { computeScopedNetWorth, wealthCategoriesForScope } from '@/lib/wealth-chart-style';
import type { WealthProjectionMonth } from '@/types';
import { WealthChart } from './wealth-chart';
import { NetWorthChart } from './net-worth-chart';

type Dataset = { data: number[]; label: string; type?: string; order: number };
type Tooltip = { dataset: Dataset; datasetIndex: number; raw: number; dataIndex: number };
let series: Dataset[];
let label: (input: Tooltip) => string | string[];
vi.mock('@/components/ui/chart', () => ({
  Chart: (props: {
    data: { datasets: Dataset[] };
    options: { plugins: { tooltip: { callbacks: { label: typeof label } } } };
  }) => {
    series = props.data.datasets;
    label = props.options.plugins.tooltip.callbacks.label;
    return null;
  },
}));

function month(split: number): WealthProjectionMonth {
  return {
    yearMonth: '2026-03', year: 2026, month: 3,
    cashAccountsTotal: -200, cashAccountsBreakdown: [],
    investmentsTotal: 1000, investmentsBreakdown: [],
    receivablesTotal: 300, receivablesBreakdown: [],
    debtsTotal: 140, debtsBreakdown: [], cardLiabilitiesTotal: 60,
    mortgageStakeTotal: 900, mortgageLiabilityTotal: 400, mortgageEquityTotal: 500,
    splitNetTotal: split, netWorth: 1400 + split,
  };
}

describe('wealth charts', () => {
  it.each([-120, 0, 120])('reconciles all signed values in both scopes for Split %i', (split) => {
    const point = month(split);
    for (const scope of ['liquid', 'total'] as const) {
      const sum = wealthCategoriesForScope(scope).reduce((n, c) => n + c.value(point), 0);
      expect(sum).toBe(scope === 'liquid' ? 600 : 1400 + split);
      expect(sum).toBe(computeScopedNetWorth(point, scope));
    }
  });

  it('draws the line above the bars and retains the sign on Split tooltips', () => {
    renderWithProviders(<WealthChart scope="total" currency="EUR" data={[month(-120)]} />);
    const index = series.findIndex((s) => s.label === 'Split balance');
    const dataset = series[index];
    expect(dataset.data).toEqual([-120]);
    expect(series.find((s) => s.type === 'line')!.order).toBeLessThan(dataset.order);
    expect(label({ dataset, datasetIndex: index, raw: dataset.data[0], dataIndex: 0 }))
      .toBe(`Split balance: ${formatCurrency(-120, 'EUR')}`);
  });

  it.each(['liquid', 'total'] as const)('explains history omissions and uses scoped history in %s mode', (scope) => {
    const past = { ...month(-50), yearMonth: '2026-02', month: 2, cardLiabilitiesTotal: 0, netWorth: 1410, estimated: true };
    renderWithProviders(<NetWorthChart scope={scope} currency="EUR" data={[month(120)]} history={[past]} historyOmitsCards />);
    expect(series[0].data).toEqual(scope === 'liquid' ? [660, 600] : [1410, 1520]);
    const tooltip = label({ dataset: series[0], datasetIndex: 0, raw: series[0].data[0], dataIndex: 0 });
    expect(tooltip).toContain('Estimated month end');
    expect(tooltip.includes(`Split balance: ${formatCurrency(-50, 'EUR')}`)).toBe(scope === 'total');
    expect(screen.getByRole('img')).toHaveAccessibleDescription(/Past months exclude credit-card debt.*estimates/);
  });
});
