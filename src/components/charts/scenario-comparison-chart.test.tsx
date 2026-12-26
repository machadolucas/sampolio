// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { isDemoMasked, setDemoMask } from '@/lib/demo-mode';
import { ScenarioComparisonChart } from './scenario-comparison-chart';

type Option = {
  series: { name: string; data: (number | null)[]; symbol?: string; showSymbol: boolean; showAllSymbol?: boolean }[];
  tooltip: { formatter: (items: { axisValue: string; dataIndex: number }[]) => string };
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

const current = [
  { yearMonth: '2027-01', endingBalance: 100 },
  { yearMonth: '2027-02', endingBalance: 100 },
  { yearMonth: '2027-03', endingBalance: 0 },
];
const modified = [current[0], { yearMonth: '2027-02', endingBalance: -25 }, current[2]];

function renderChart() {
  return <ThemeProvider><ScenarioComparisonChart current={current} modified={modified} currency="EUR" /></ThemeProvider>;
}

afterEach(() => setDemoMask(false));

it('marks a single negative month among positive and zero months', () => {
  render(renderChart());
  expect(option.series.find((series) => series.name === 'Below zero')).toMatchObject({
    symbol: 'diamond',
    showSymbol: true,
    showAllSymbol: true,
    data: [null, -25, null],
  });
  expect(screen.getByRole('img', {
    description: /first month projected to end below zero with the changes is February 2027/,
  })).toBeInTheDocument();
});

it('masks projected values in tooltips after Demo mode changes', () => {
  const { rerender } = render(renderChart());
  const tooltipPoints = [{ axisValue: '2027-02', dataIndex: 1 }];
  expect(option.tooltip.formatter(tooltipPoints)).toContain('With changes: −€25,00');

  setDemoMask(true);
  rerender(renderChart());

  const tooltip = option.tooltip.formatter(tooltipPoints);
  expect(tooltip).toContain('End of February 2027');
  expect(tooltip).toContain('With changes: −€✱✱✱,✱✱');
  expect(tooltip).not.toContain('25,00');
});
