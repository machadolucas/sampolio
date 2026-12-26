// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import type { SplitInsights } from '@/lib/split-insights';

interface ChartOption {
  series: { id: string; name: string; data: number[] }[];
  tooltip: {
    confine: boolean;
    formatter: (params: { seriesIndex: number; marker: string; dataIndex: number }[]) => string;
  };
}

const captured: { option?: ChartOption } = {};
vi.mock('echarts-for-react/lib/core', () => ({
  default: (props: { option: ChartOption }) => {
    captured.option = props.option;
    return null;
  },
}));

import { SplitSpendChart } from './split-spend-chart';

const XSS = '<img src=x onerror="alert(1)">';

const insights: SplitInsights = {
  months: ['2026-08'],
  groups: [{ id: 'g1', name: 'Flat', currency: 'EUR' }],
  members: [
    { userId: 'alex', name: 'Alex' },
    { userId: 'sam', name: XSS },
  ],
  currency: 'EUR',
  through: '2026-08-12',
  spendByGroup: { '2026-08': { g1: 4000 } },
  paidByMember: { '2026-08': { alex: 1000, sam: 1000 } },
  unknownPaidByMonth: { '2026-08': 1500 },
  formerPaidByMonth: { '2026-08': 500 },
  spendByCategory: { '2026-08': [[XSS, 4000]] },
  categories: [XSS],
  viewerNetByMonth: { '2026-08': 0 },
  viewerNetBaseline: 0,
};

function tooltipHtml() {
  const option = captured.option!;
  return option.tooltip.formatter(option.series.map((_, seriesIndex) => ({
    seriesIndex,
    marker: '',
    dataIndex: 0,
  })));
}

describe('SplitSpendChart tooltip', () => {
  it.each(['member', 'category'] as const)('escapes user-controlled series names (%s mode)', (mode) => {
    renderWithProviders(<SplitSpendChart insights={insights} mode={mode} currency="EUR" />);
    const html = tooltipHtml();
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  });

  it('uses the full expense amount for all payer segments and percentages', () => {
    renderWithProviders(<SplitSpendChart insights={insights} mode="member" currency="EUR" />);
    const option = captured.option!;
    expect(option.tooltip.confine).toBe(true);
    expect(option.series.map(({ id, data }) => [id, data[0]])).toEqual([
      ['member:alex', 1000],
      ['member:sam', 1000],
      ['unknown:unknown', 1500],
      ['former:former', 500],
    ]);
    const html = tooltipHtml();
    expect(html).toContain('Total spending: €40,00');
    expect(html).toContain('Alex: €10,00 (25%)');
    expect(html).toContain('Payer unknown: €15,00 (38%)');
    expect(html).toContain('Former members: €5,00 (13%)');
  });
});
