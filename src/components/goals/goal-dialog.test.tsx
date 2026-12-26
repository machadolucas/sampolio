// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { createGoal, updateGoal } from '@/lib/actions/goals';
import { ThemeProvider } from '@/components/providers/theme-provider';
import type { FinancialAccount, Goal } from '@/types';
import { GoalDialog } from './goal-dialog';

vi.mock('@/lib/actions/goals', () => ({ createGoal: vi.fn(), updateGoal: vi.fn() }));

const euroAccount: FinancialAccount = {
  id: 'eur', userId: 'alex', name: 'Everyday account', currency: 'EUR', startingBalance: 0,
  startingDate: '2026-01', planningHorizonMonths: 12, isArchived: false, createdAt: '', updatedAt: '',
};
const dollarAccount: FinancialAccount = { ...euroAccount, id: 'usd', name: 'Dollar account', currency: 'USD' };
const goal: Goal = {
  id: 'goal-1', userId: 'alex', name: 'Rainy day', targetAmount: 375.5, currency: 'EUR',
  trackingMethod: 'account-balance', linkedAccountId: euroAccount.id, createdAt: '', updatedAt: '',
};

const dialog = (record: Goal | null, accounts = [euroAccount, dollarAccount]) => (
  <GoalDialog visible goal={record} accounts={accounts} onHide={vi.fn()} onSaved={vi.fn()} />
);

async function selectDollarAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('combobox', { name: 'Account' }));
  await user.click(await screen.findByRole('option', { name: 'Dollar account · USD' }));
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('uses the selected account currency for a blank new target', async () => {
  const user = userEvent.setup();
  vi.mocked(createGoal).mockResolvedValue({ success: true });
  render(dialog(null), { wrapper: ThemeProvider });

  await selectDollarAccount(user);
  expect(screen.getByText('Amount in USD')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Use USD for target' })).not.toBeInTheDocument();

  await user.type(screen.getByLabelText('Name', { exact: true }), 'Rainy day');
  await user.type(screen.getByLabelText('Target amount'), '375,5');
  await user.click(screen.getByRole('button', { name: 'Create goal' }));
  await waitFor(() => expect(createGoal).toHaveBeenCalledWith(expect.objectContaining({
    currency: 'USD', linkedAccountId: dollarAccount.id, targetAmount: 375.5,
  })));
});

it('preserves a target and its draft currency until the new account currency is accepted', async () => {
  const user = userEvent.setup();
  vi.mocked(updateGoal).mockResolvedValue({ success: true });
  const { rerender } = render(dialog(goal), { wrapper: ThemeProvider });

  await selectDollarAccount(user);
  expect(screen.getByRole('alert')).toHaveTextContent('Your target is in EUR. This account uses USD.');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.getByLabelText('Target amount')).toHaveValue('375,5');

  rerender(dialog({ ...goal }, [{ ...euroAccount }, { ...dollarAccount }]));
  expect(screen.getByRole('combobox', { name: 'Account' })).toHaveTextContent('Dollar account · USD');
  expect(screen.getByText('Amount in EUR')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Use USD for target' }));
  expect(screen.getByText('Amount in USD')).toBeInTheDocument();
  expect(screen.getByLabelText('Target amount')).toHaveValue('375,5');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateGoal).toHaveBeenCalledWith(goal.id, expect.objectContaining({
    currency: 'USD', linkedAccountId: dollarAccount.id, targetAmount: goal.targetAmount,
  })));
});

it('blocks direct submission for a saved mismatch and gives net-worth goals a currency picker', async () => {
  const user = userEvent.setup();
  render(dialog({ ...goal, linkedAccountId: dollarAccount.id }), { wrapper: ThemeProvider });
  const target = screen.getByLabelText('Target amount');

  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  await act(async () => {
    fireEvent.submit(target.closest('form')!);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(updateGoal).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Net worth' }));
  expect(screen.getByText('Progress uses only net worth in EUR.')).toBeInTheDocument();
  await user.click(screen.getByRole('combobox', { name: 'Currency' }));
  await user.click(await screen.findByRole('option', { name: 'USD — US Dollar' }));
  expect(screen.getByText('Progress uses only net worth in USD.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});
