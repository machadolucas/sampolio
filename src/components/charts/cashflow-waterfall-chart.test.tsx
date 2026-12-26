// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { isDemoMasked, setDemoMask } from '@/lib/demo-mode';
import type { MonthlyProjection } from '@/types';
import { CashflowWaterfallChart } from './cashflow-waterfall-chart';

type Option = {
  yAxis: { axisLabel: { formatter: (amount: number) => string } };
  tooltip: { formatter: (items: { dataIndex: number }[]) => string };
};
let option: Option;
vi.mock('echarts-for-react/lib/core', () => ({
  default: (props: { option: Option }) => {
    option = props.option;
    return null;
  },
}));
vi.mock('@/components/layout/app-layout', () => ({
  useAppContext: () => ({ demoMasked: isDemoMasked() }),
}));

afterEach(() => setDemoMask(false));

it('masks waterfall ticks and tooltips when the same projection is kept open', () => {
  const data: MonthlyProjection[] = [{
    yearMonth: '2026-03', year: 2026, month: 3, startingBalance: 12000,
    totalIncome: 150, totalExpenses: 20, netChange: 130, endingBalance: 12130,
    incomeBreakdown: [], expenseBreakdown: [],
  }];
  const chart = () => <ThemeProvider><CashflowWaterfallChart data={data} currency="EUR" /></ThemeProvider>;
  const { rerender } = render(chart());
  expect(option.yAxis.axisLabel.formatter(12000)).toBe('12k');
  expect(option.yAxis.axisLabel.formatter(-20)).toBe('-20');

  setDemoMask(true);
  rerender(chart());
  expect(option.yAxis.axisLabel.formatter(12000)).toBe('€✱✱✱,✱✱');
  expect(option.yAxis.axisLabel.formatter(-20)).toBe('−€✱✱✱,✱✱');
  const tooltip = option.tooltip.formatter([{ dataIndex: 0 }]);
  expect(tooltip.match(/€✱✱✱,✱✱/g)).toHaveLength(5);
  expect(tooltip).not.toContain('150,00');

  setDemoMask(false);
  rerender(chart());
  expect(option.yAxis.axisLabel.formatter(12000)).toBe('12k');
});
