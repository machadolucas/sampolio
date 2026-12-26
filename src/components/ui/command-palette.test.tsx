// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createContext, useContext, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SearchResult } from '@/lib/actions/search';
import { __resetDataRefreshForTests, notifyRemoteDataChanged } from '@/lib/hooks/use-data-refresh';
import { CommandPalette } from './command-palette';

type SearchReply = { success: true; data: SearchResult[]; partial?: boolean };

const mocks = vi.hoisted(() => ({
  search: vi.fn<(query: string) => Promise<SearchReply>>(),
  push: vi.fn(),
}));

vi.mock('@/lib/actions/search', () => ({ searchEverything: mocks.search }));
vi.mock('@/components/providers/theme-provider', () => ({ useTheme: () => ({ theme: 'light' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));

const DemoContext = createContext<{ demoMode: boolean; demoMasked: boolean; setDemoMode: (enabled: boolean) => void }>({
  demoMode: false,
  demoMasked: false,
  setDemoMode: () => {},
});

vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => useContext(DemoContext) }));

function DemoPalette() {
  const [demoMode, setDemoMode] = useState(false);
  return (
    <DemoContext.Provider value={{ demoMode, demoMasked: demoMode, setDemoMode }}>
      <CommandPalette isOpen onClose={() => {}} />
    </DemoContext.Provider>
  );
}

const artsFund: SearchResult = {
  key: 'goal-arts', title: 'Arts fund', kind: 'Goal', href: '/goals?goal=arts',
};
const arborFund: SearchResult = {
  key: 'goal-arbor', title: 'Arbor fund', kind: 'Goal', href: '/goals?goal=arbor',
};

afterEach(() => {
  cleanup();
  __resetDataRefreshForTests();
  mocks.search.mockReset();
  mocks.push.mockReset();
});

it('hides a previous result and prevents Enter from opening it while a same-prefix query loads', async () => {
  const pending = Promise.withResolvers<SearchReply>();
  mocks.search.mockResolvedValueOnce({ success: true, data: [artsFund] }).mockReturnValueOnce(pending.promise);
  const user = userEvent.setup();
  const onClose = vi.fn();
  render(<CommandPalette isOpen onClose={onClose} />);

  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'arts');
  await screen.findByRole('option', { name: /Arts fund/i });

  await user.clear(input);
  await user.type(input, 'arbor');
  expect(input).toHaveFocus();
  expect(screen.queryByRole('option', { name: /Arts fund/i })).not.toBeInTheDocument();
  await user.keyboard('{Enter}');
  expect(mocks.push).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await waitFor(() => expect(mocks.search).toHaveBeenLastCalledWith('arbor'));
  await act(async () => pending.resolve({ success: true, data: [arborFund] }));
  expect(await screen.findByRole('option', { name: /Arbor fund/i })).toBeVisible();
});

it('ignores a response that arrives after the query changes', async () => {
  const older = Promise.withResolvers<SearchReply>();
  const newer = Promise.withResolvers<SearchReply>();
  mocks.search.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const user = userEvent.setup();
  render(<CommandPalette isOpen onClose={vi.fn()} />);

  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'arts');
  await waitFor(() => expect(mocks.search).toHaveBeenCalledWith('arts'));
  await user.clear(input);
  await user.type(input, 'arbor');

  await act(async () => older.resolve({ success: true, data: [artsFund] }));
  expect(screen.queryByRole('option', { name: /Arts fund/i })).not.toBeInTheDocument();
  await waitFor(() => expect(mocks.search).toHaveBeenLastCalledWith('arbor'));
  await act(async () => newer.resolve({ success: true, data: [arborFund] }));
  expect(await screen.findByRole('option', { name: /Arbor fund/i })).toBeVisible();
});

it('keeps matches available during a partial failure and lets the user retry the held query', async () => {
  const budget: SearchResult = { key: 'budget-cabin', title: 'Cabin budget', kind: 'Budget', href: '/budgets/cabin' };
  const bank: SearchResult = { key: 'tx-cabin', title: 'Cabin budget deposit', kind: 'Bank', href: '/bank?account=home&tx=cabin' };
  mocks.search
    .mockResolvedValueOnce({ success: true, data: [budget], partial: true })
    .mockResolvedValueOnce({ success: true, data: [budget, bank] });
  const user = userEvent.setup();
  render(<CommandPalette isOpen onClose={vi.fn()} />);

  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'budget');
  const retry = await screen.findByRole('button', { name: /retry/i });
  expect(screen.getByText('Some results may be missing.')).toBeVisible();
  expect(screen.getByRole('option', { name: /Go to Trips & Budgets/i })).toBeVisible();
  expect(screen.getByRole('option', { name: /Cabin budget Budget/i })).toBeVisible();

  await user.click(retry);
  expect(await screen.findByRole('option', { name: /Cabin budget deposit/i })).toBeVisible();
  expect(mocks.search.mock.calls).toEqual([['budget'], ['budget']]);
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  expect(screen.queryByText('Some results may be missing.')).not.toBeInTheDocument();
});

it('refreshes an open query after a remote edit', async () => {
  const renamedFund: SearchResult = { ...artsFund, title: 'Arts membership fund' };
  mocks.search
    .mockResolvedValueOnce({ success: true, data: [artsFund] })
    .mockResolvedValueOnce({ success: true, data: [renamedFund] });
  const user = userEvent.setup();
  render(<CommandPalette isOpen onClose={vi.fn()} />);

  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'arts');
  await screen.findByRole('option', { name: /Arts fund/i });

  await act(async () => notifyRemoteDataChanged());
  expect(await screen.findByRole('option', { name: /Arts membership fund/i })).toBeVisible();
  expect(screen.queryByRole('option', { name: /Arts fund/i })).not.toBeInTheDocument();
  expect(input).toHaveValue('arts');
  expect(mocks.search.mock.calls).toEqual([['arts'], ['arts']]);
});

it('labels the Demo command with the change it will make', async () => {
  const user = userEvent.setup();
  render(<DemoPalette />);

  const enable = screen.getByRole('option', { name: /Toggle demo mode/i });
  await user.click(enable);

  const disable = screen.getByRole('option', { name: /Exit demo mode/i });
  expect(disable).toHaveTextContent(/show amounts/i);
  expect(screen.queryByRole('option', { name: /Toggle demo mode/i })).not.toBeInTheDocument();
  await user.click(disable);
  expect(screen.getByRole('option', { name: /Toggle demo mode/i })).toBeVisible();
});

it('waits for the running request and skips intermediate debounced terms', async () => {
  const running = Promise.withResolvers<SearchReply>();
  mocks.search.mockReturnValueOnce(running.promise).mockResolvedValueOnce({ success: true, data: [arborFund] });
  const user = userEvent.setup();
  render(<CommandPalette isOpen onClose={vi.fn()} />);
  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'ar');
  await waitFor(() => expect(mocks.search).toHaveBeenCalledWith('ar'));
  await user.type(input, 'b');
  // Keep the first request pending across an entire 200ms debounce period.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 260)); });
  await user.type(input, 'or');
  await act(async () => running.resolve({ success: true, data: [artsFund] }));
  expect(await screen.findByRole('option', { name: /Arbor fund/i })).toBeVisible();
  expect(mocks.search.mock.calls).toEqual([['ar'], ['arbor']]);
});

it('does not silently activate a replacement when the selected result disappears', async () => {
  mocks.search.mockResolvedValueOnce({ success: true, data: [artsFund, arborFund] })
    .mockResolvedValueOnce({ success: true, data: [artsFund] });
  const user = userEvent.setup();
  render(<CommandPalette isOpen onClose={vi.fn()} />);
  const input = screen.getByRole('combobox', { name: 'Search' });
  await user.type(input, 'fund');
  await screen.findByRole('option', { name: /Arbor fund/i });
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('option', { name: /Arbor fund/i, selected: true })).toBeVisible();
  await act(async () => notifyRemoteDataChanged());
  await screen.findByRole('option', { name: /Arts fund/i });
  await user.keyboard('{Enter}');
  expect(mocks.push).not.toHaveBeenCalled();
  await user.keyboard('{ArrowDown}{Enter}');
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith(artsFund.href);
});
