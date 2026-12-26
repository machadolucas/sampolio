// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { RecapDialog } from './recap-dialog';

const h = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ demoMasked: false }) }));
vi.mock('@/lib/actions/recap', () => ({ getRecapData: h.get }));

const entry = (id: string, month: string, amount: number) => ({
  txId: id, linkedAccountId: 'card', accountLabel: 'Visa', date: `${month}-10`, month, merchant: 'Alepa', merchantKey: 'alepa',
  amount, currency: 'EUR', category: 'Food & Groceries', source: 'guess', isPending: false,
});
const data = {
  currency: 'EUR', worthCurrency: 'EUR', otherCurrencyCount: 0, through: '2026-11', split: null, goals: [],
  history: [{ yearMonth: '2026-10', netWorth: 1000, estimated: false }, { yearMonth: '2026-11', netWorth: 1200, estimated: false }],
  entries: [entry('a', '2026-10', 100), entry('b', '2026-11', 60)],
};

afterEach(cleanup);

it('walks through the cards with buttons and arrow keys, then closes', async () => {
  h.get.mockResolvedValue({ success: true, data });
  const onHide = vi.fn();
  renderWithProviders(<RecapDialog request={{ kind: 'month', month: '2026-11' }} onHide={onHide} />);
  const first = (await screen.findByRole('status')).textContent;
  expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByRole('status').textContent).not.toBe(first);
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(screen.getByRole('status').textContent).toBe(first);
  while (!screen.queryByRole('button', { name: 'Done' })) await userEvent.click(screen.getByRole('button', { name: 'Next' }));
  await userEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(onHide).toHaveBeenCalled();
});

it('offers a retry after a failed load', async () => {
  h.get.mockResolvedValueOnce({ success: false, error: 'x' }).mockResolvedValueOnce({ success: true, data });
  renderWithProviders(<RecapDialog request={{ kind: 'month', month: '2026-11' }} onHide={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('status')).toBeInTheDocument();
});
