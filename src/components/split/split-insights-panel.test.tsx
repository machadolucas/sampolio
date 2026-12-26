// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SplitBalanceSummary } from './split-balance-summary';
import { SplitInsightsPanel } from './split-insights-panel';
import type { SplitInsights } from '@/lib/split-insights';

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ demoMasked: false }) }));
vi.mock('@/components/providers/theme-provider', () => ({ useTheme: () => ({ theme: 'light' }) }));

afterEach(cleanup);

const reports: SplitInsights[] = [{
  currency: 'EUR', through: '2026-03-16', months: ['2026-02', '2026-03'],
  groups: [{ id: 'group', name: 'Rent', currency: 'EUR' }], members: [],
  spendByGroup: { '2026-02': {}, '2026-03': {} }, spendByCategory: {}, categories: [],
  paidByMember: {}, unknownPaidByMonth: { '2026-02': 0, '2026-03': 0 }, formerPaidByMonth: {},
  viewerNetBaseline: -10000, viewerNetByMonth: { '2026-02': -10000, '2026-03': 0 },
}];

it('offers a retry with or without a previous chart and keeps a payment-only net visible', async () => {
  const retry = vi.fn(async () => {});
  const view = render(<SplitInsightsPanel reports={[]} failed archived={false} retry={retry} />);
  expect(screen.getByText(/couldn’t load|couldn't load/i)).toBeVisible();
  expect(screen.queryByText(/showing what loaded last/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  view.rerender(<SplitInsightsPanel reports={reports} failed archived retry={retry} />);
  expect(screen.getByText(/showing what loaded last/i)).toBeVisible();
  expect(screen.getByText(/includes archived groups/i)).toBeVisible();
  expect(screen.getByRole('img', { name: 'Your running balance' })).toBeVisible();
  expect(screen.queryByRole('img', { name: 'Monthly shared spending' })).toBeNull();
  view.rerender(<SplitInsightsPanel reports={reports} failed={false} archived retry={retry} />);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('does not imply that opposite group balances in the same currency have been paid', () => {
  const group = { currency: 'EUR', isArchived: false } as const;
  const view = render(<SplitBalanceSummary lines={[
    { group, myNetCents: 3000 }, { group: { ...group, isArchived: true }, myNetCents: -3000 },
    { group: { ...group, currency: 'USD' }, myNetCents: 9000 },
  ]} />);
  expect(screen.getByText('You’re owed €30,00')).toBeVisible();
  expect(screen.getByText('You owe €30,00')).toBeVisible();
  expect(screen.getByText('You’re owed $90,00')).toBeVisible();
  expect(screen.getByText(/Net €0,00/)).toBeVisible();
  expect(screen.getByText(/archived/)).toBeVisible();
  expect(screen.queryByText(/All settled/)).toBeNull();
  view.rerender(<SplitBalanceSummary lines={[{ group, myNetCents: 0 }]} />);
  expect(screen.getByText('All settled up')).toBeVisible();
});
