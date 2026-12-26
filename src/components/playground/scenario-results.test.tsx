// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import type { ScenarioResult } from '@/lib/actions/scenario';
import { formatCurrency } from '@/lib/constants';
import { isDemoMasked, setDemoMask } from '@/lib/demo-mode';
import { ScenarioResults } from './scenario-results';

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/components/layout/app-layout', () => ({
  useAppContext: () => ({ demoMasked: isDemoMasked() }),
}));

const current = [
  ...Array.from({ length: 12 }, (_, index) => ({
    yearMonth: `2027-${String(index + 1).padStart(2, '0')}`,
    endingBalance: 1200,
  })),
  { yearMonth: '2028-01', endingBalance: 100 },
];
const result = {
  revision: 'original',
  accountId: 'account-1',
  month: '2027-01',
  changes: [],
  current,
  modified: [...current.slice(0, 12), { yearMonth: '2028-01', endingBalance: -100 }],
  currency: 'CHF',
  accountName: 'Alex savings',
  goalsFailed: false,
  rematched: [],
  goalShifts: [],
  summary: { currentEndBalance: 100, modifiedEndBalance: -100, difference: -200, monthsProjected: 13 },
} satisfies ScenarioResult;

function renderResults() {
  return <ThemeProvider><ScenarioResults result={result} /></ThemeProvider>;
}

afterEach(() => setDemoMask(false));

it('provides exact values for both plans and the signed delta beyond the first period', () => {
  render(renderResults());
  expect(screen.getByText('With your changes')).toBeInTheDocument();
  expect(screen.getByText('Alex savings · CHF · January 2027 through January 2028')).toBeInTheDocument();
  expect(screen.getByText('Lowest with changes')).toBeInTheDocument();
  const table = screen.getByRole('table');
  expect(within(table).getAllByRole('row')).toHaveLength(13);

  fireEvent.change(screen.getByLabelText('Forecast period'), { target: { value: '12' } });

  expect(within(table).getAllByRole('row')).toHaveLength(2);
  expect(within(table).getByRole('rowheader', { name: 'January 2028' })).toBeInTheDocument();
  const cells = within(table).getAllByRole('cell');
  expect(cells.map((cell) => cell.textContent)).toEqual([100, -100, -200].map((amount) => formatCurrency(amount, 'CHF')));
});

it('masks displayed balances while preserving the chosen table period', () => {
  const { rerender } = render(renderResults());
  fireEvent.change(screen.getByLabelText('Forecast period'), { target: { value: '12' } });

  setDemoMask(true);
  rerender(renderResults());

  expect(screen.getByLabelText('Forecast period')).toHaveValue('12');
  const cells = within(screen.getByRole('table')).getAllByRole('cell');
  expect(cells.map((cell) => cell.textContent)).toEqual([100, -100, -200].map((amount) => formatCurrency(amount, 'CHF')));
  expect(screen.queryByText('CHF100,00')).not.toBeInTheDocument();
});
