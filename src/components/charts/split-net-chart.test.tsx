// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import type { SplitInsights } from '@/lib/split-insights';

interface ChartOption {
  yAxis: { type: string };
  series: unknown[];
  tooltip: {
    confine: boolean;
    formatter: (params: { dataIndex: number }[]) => string;
  };
}

const captured: { option?: ChartOption } = {};
vi.mock('echarts-for-react/lib/core', () => ({
  default: (props: { option: ChartOption }) => {
    captured.option = props.option;
    return null;
  },
}));

import { SplitNetChart } from './split-net-chart';

const insights: SplitInsights = {
  months: ['2026-07', '2026-08'],
  groups: [],
  members: [],
  currency: 'EUR',
  through: '2026-08-12',
  spendByGroup: {},
  paidByMember: {},
  unknownPaidByMonth: {},
  formerPaidByMonth: {},
  spendByCategory: {},
  categories: [],
  viewerNetByMonth: { '2026-07': -2000, '2026-08': 0 },
  viewerNetBaseline: 5000,
};

describe('SplitNetChart', () => {
  it('plots monthly balance points on one axis with a zero reference', () => {
    renderWithProviders(<SplitNetChart insights={insights} currency="EUR" />);
    expect(captured.option?.yAxis).toEqual(expect.objectContaining({ type: 'value' }));
    expect(captured.option?.series).toEqual([expect.objectContaining({
      type: 'line',
      data: [-2000, 0],
      showSymbol: true,
      smooth: false,
      markLine: expect.objectContaining({ data: [{ yAxis: 0 }] }),
    })]);
  });

  it('computes the first monthly change from the opening net and describes zero as net zero', () => {
    renderWithProviders(<SplitNetChart insights={insights} currency="EUR" />);
    const tooltip = captured.option!.tooltip;
    expect(tooltip.confine).toBe(true);
    const first = tooltip.formatter([{ dataIndex: 0 }]);
    expect(first).toContain('Net you owe: €20,00');
    expect(first).toContain('Monthly change: −€70,00');
    const last = tooltip.formatter([{ dataIndex: 1 }]);
    expect(last).toContain('Net balance: €0,00');
    expect(last).toContain('Monthly change: +€20,00');
    expect(last).not.toContain('settled');
  });
});
