// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { renderWithProviders } from '@/test/render';
import { createMockAccount, createMockPlannedItem, createMockRecurringItem, createMockTaxedIncome } from '@/test/mocks';
import { DEMO_MODE_STORAGE_KEY, setDemoMask } from '@/lib/demo-mode';
import { getCashflowItems, type CashflowItemsData } from '@/lib/actions/cashflow-page';
import { deleteRecurringItemOccurrenceOverride, updatePlannedItem, upsertRecurringItemOccurrenceOverride } from '@/lib/actions/planned';
import { createRecurringItem, updateRecurringItem } from '@/lib/actions/recurring';
import { CashflowItemModal } from './cashflow-item-modal';

const ok = <T,>(data: T) => Promise.resolve({ success: true, data });

vi.mock('@/components/layout/app-layout', async () => {
  const { useDeviceBoolean } = await import('@/lib/hooks/use-device-boolean');
  return { useAppContext: () => ({ demoMasked: useDeviceBoolean(DEMO_MODE_STORAGE_KEY, '1')[0] }) };
});

vi.mock('@/lib/actions/recurring', () => ({
  createRecurringItem: vi.fn(() => ok({})),
  updateRecurringItem: vi.fn(() => ok({})),
  deleteRecurringItem: vi.fn(() => ok(undefined)),
}));
vi.mock('@/lib/actions/planned', () => ({
  createPlannedItem: vi.fn(() => ok({})),
  updatePlannedItem: vi.fn(() => ok({})),
  deletePlannedItem: vi.fn(() => ok(undefined)),
  upsertRecurringItemOccurrenceOverride: vi.fn(() => ok({})),
  deleteRecurringItemOccurrenceOverride: vi.fn(() => ok(null)),
}));
vi.mock('@/lib/actions/salary', () => ({
  createSalaryConfig: vi.fn(() => ok({})),
  updateSalaryConfig: vi.fn(() => ok({})),
  deleteSalaryConfig: vi.fn(() => ok(undefined)),
}));
vi.mock('@/lib/actions/taxed-income', () => ({
  createTaxedIncome: vi.fn(() => ok({})),
  updateTaxedIncome: vi.fn(() => ok({})),
  deleteTaxedIncome: vi.fn(() => ok(undefined)),
}));
const noItems: CashflowItemsData = { recurring: [], planned: [], salaries: [], taxedIncomes: [], preferences: null, cards: [] };
vi.mock('@/lib/actions/cashflow-page', () => ({ getCashflowItems: vi.fn() }));
vi.mock('@/lib/actions/undo', () => ({ undoDelete: vi.fn() }));
vi.mock('@/components/providers/toast-provider', () => {
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn(), show: vi.fn() };
  return { useToast: () => toast };
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: noItems });
});

function renderModal(
  initialType: 'income' | 'expense' = 'expense',
  extra: Partial<ComponentProps<typeof CashflowItemModal>> = {},
) {
  const account = createMockAccount({ id: 'acc-1', name: 'Main Account' });
  return renderWithProviders(
    <CashflowItemModal
      visible
      onHide={vi.fn()}
      selectedAccountId="acc-1"
      accounts={[account]}
      onAccountChange={vi.fn()}
      initialType={initialType}
      initialRecurrence="recurring"
      autoOpenForm
      {...extra}
    />,
  );
}

it('refreshes gross schedules in the open item list without reloading income', async () => {
  vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: {
    ...noItems,
    taxedIncomes: [createMockTaxedIncome({ kind: 'recurring', frequency: 'monthly', grossAmount: 485.26 })],
    salaries: [{
      id: 'salary', name: 'Salary', accountId: 'acc-1', grossSalary: 815.67, netSalary: 650,
      benefits: [], taxRate: 20, contributionsRate: 0, otherDeductions: 0, isLinkedToRecurring: false,
      startDate: '2026-03', isActive: true, createdAt: '', updatedAt: '',
    }],
  } });
  renderModal('income', { autoOpenForm: false });
  await screen.findByText(/Gross: €815,67/);
  expect(screen.getByText(/Gross €485,26/)).toBeInTheDocument();
  const calls = vi.mocked(getCashflowItems).mock.calls.length;
  try {
    act(() => {
      setDemoMask(true);
      localStorage.setItem(DEMO_MODE_STORAGE_KEY, '1');
      window.dispatchEvent(new StorageEvent('storage', { key: DEMO_MODE_STORAGE_KEY }));
    });
    expect(screen.getAllByText(/Gross:? €✱✱✱,✱✱/)).toHaveLength(2);
    expect(screen.queryByText(/815,67|485,26/)).not.toBeInTheDocument();
    expect(getCashflowItems).toHaveBeenCalledTimes(calls);
  } finally {
    setDemoMask(false);
    localStorage.removeItem(DEMO_MODE_STORAGE_KEY);
  }
});

describe('CashflowItemModal (quick-add create form)', () => {
  it('opens the create form with the essential fields and hides secondary ones', async () => {
    renderModal();
    // Form dialog header
    expect(await screen.findByText('Add Item')).toBeInTheDocument();

    // Essential fields
    expect(screen.getByText('Type')).toBeInTheDocument();
    expect(screen.getByText('How often')).toBeInTheDocument();
    expect(screen.getByText('Name')).toBeInTheDocument();
    expect(screen.getByText('Amount (EUR)')).toBeInTheDocument();
    expect(screen.getByText('Category')).toBeInTheDocument();
    expect(screen.getByText('Frequency')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /More options/i }),
    ).toBeInTheDocument();

    // Secondary fields hidden behind "More options"
    expect(screen.queryByText('Start Month')).not.toBeInTheDocument();
    expect(screen.queryByText('Active')).not.toBeInTheDocument();
  });

  it('reveals Start Month and Active after clicking More options', async () => {
    renderModal();
    const moreBtn = await screen.findByRole('button', {
      name: /More options/i,
    });
    fireEvent.click(moreBtn);

    expect(await screen.findByText('Start Month')).toBeInTheDocument();
    expect(screen.getByText('End Month (opt)')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    // The button collapses once opened
    expect(
      screen.queryByRole('button', { name: /More options/i }),
    ).not.toBeInTheDocument();
  });

  it('auto-suggests the Entertainment category when the name is Netflix', async () => {
    renderModal();
    const nameInput = await screen.findByPlaceholderText(
      /Rent, Groceries, Netflix/,
    );
    fireEvent.change(nameInput, { target: { value: 'Netflix' } });

    expect(await screen.findByText('(suggested)')).toBeInTheDocument();
    expect(screen.getByLabelText(/Category/)).toHaveTextContent(
      'Entertainment',
    );
  });

  it('shows the Scheduled Month field when it happens once', async () => {
    renderModal();
    await screen.findByText('Add Item');
    expect(screen.queryByText('Scheduled Month')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Once'));

    expect(await screen.findByText('Scheduled Month')).toBeInTheDocument();
    // Recurring-only field disappears
    expect(screen.queryByText('Frequency')).not.toBeInTheDocument();
  });

  it('offers the Gross income recurrence for income but not for expense', async () => {
    const { unmount } = renderModal('income');
    await screen.findByText('Add Item');
    expect(screen.getByText('Gross income')).toBeInTheDocument();
    unmount();

    renderModal('expense');
    await screen.findByText('Add Item');
    expect(screen.queryByText('Gross income')).not.toBeInTheDocument();
  });

  it('shows gross-amount, salary-settings toggle and a net preview for Gross income', async () => {
    renderModal('income');
    await screen.findByText('Add Item');

    fireEvent.click(screen.getByText('Gross income'));

    expect(await screen.findByText('Gross Amount (EUR)')).toBeInTheDocument();
    expect(
      screen.getByText(/Use my salary.s tax settings/),
    ).toBeInTheDocument();
    expect(screen.getByText('Calculated Net')).toBeInTheDocument();
    // The recurring/one-off amount field is hidden for gross income
    expect(screen.queryByText('Amount (EUR)')).not.toBeInTheDocument();
  });
});

it('connects required field errors to their actual named inputs', async () => {
  renderModal();
  await screen.findByText('Add Item');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const name = screen.getByLabelText('Name', { exact: true });
  await screen.findByText('Name is required');
  expect(name).toHaveAttribute('aria-invalid', 'true');
  const errorId = name.getAttribute('aria-describedby');
  expect(errorId).toBeTruthy();
  expect(document.getElementById(errorId!)).toHaveTextContent(/required/i);
});

describe('CashflowItemModal (prefill and categories)', () => {
  it('fills in what was typed in the search box', async () => {
    renderModal('expense', {
      initialRecurrence: 'one-off', prefill: { name: 'Lunch', amount: 12.5 }, initialYearMonth: '2099-02',
    });
    expect(await screen.findByDisplayValue('Lunch')).toBeInTheDocument();
    expect((screen.getByLabelText('Amount (EUR)') as HTMLInputElement).value).toContain('12,50');
    expect(screen.getByLabelText(/Category/)).toHaveTextContent('Food & Groceries');
    expect((screen.getByLabelText('Scheduled Month') as HTMLInputElement).value).toContain('2099');
  });

  it('starts a recurring item in the month it was added from, and says so', async () => {
    renderModal('expense', { initialYearMonth: '2099-03' });
    expect(await screen.findByText(/Starts in .*2099/)).toBeInTheDocument();
  });

  it('never starts a new item in a past month', async () => {
    renderModal('expense', { initialYearMonth: '2001-03' });
    await screen.findByText('Add Item');
    expect(screen.queryByText(/Starts in/)).not.toBeInTheDocument();
  });

  it("offers the user's own categories and hides the ones they removed", async () => {
    vi.mocked(getCashflowItems).mockResolvedValue({
      success: true,
      data: { ...noItems, preferences: { hasCompletedOnboarding: true, customCategories: ['Pets'], removedDefaultCategories: ['Entertainment'], updatedAt: '' } },
    });
    renderModal();
    fireEvent.click(await screen.findByLabelText(/Category/));
    expect(await screen.findByRole('option', { name: 'Pets' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Entertainment' })).not.toBeInTheDocument();
  });
});

describe('cashflow card selection', () => {
  const savedExpense = createMockRecurringItem({
    id: 'gym', accountId: 'acc-1', type: 'expense', name: 'Gym', paidByCardLinkId: 'old-card',
  });
  const savedOneOff = createMockPlannedItem({
    id: 'repair', accountId: 'acc-1', type: 'expense', kind: 'one-off', name: 'Repair',
    scheduledDate: '2099-03', paidByCardLinkId: 'old-card',
  });
  const accounts = [
    createMockAccount({ id: 'acc-1', name: 'Daily spending' }),
    createMockAccount({ id: 'acc-2', name: 'Household bills' }),
  ];
  const modalProps = { visible: true, accounts, onHide: vi.fn(), onAccountChange: vi.fn() };

  it('shows an unavailable saved card and leaves its tag alone on an unrelated edit', async () => {
    vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: { ...noItems, recurring: [savedExpense] } });
    renderModal('expense', { autoOpenForm: false, editItemId: savedExpense.id });

    expect(await screen.findByLabelText('Paid by card')).toHaveTextContent('Card unavailable');
    expect(screen.getByText('Main Account (EUR)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Gym membership' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateRecurringItem).toHaveBeenCalledWith(
      'acc-1', savedExpense.id, expect.objectContaining({ name: 'Gym membership' }),
    ));
    expect(vi.mocked(updateRecurringItem).mock.calls[0][2]).not.toHaveProperty('paidByCardLinkId');
  });

  it('can explicitly remove an unavailable one-off card tag with no replacement cards', async () => {
    vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: { ...noItems, planned: [savedOneOff] } });
    renderModal('expense', { autoOpenForm: false, editItemId: savedOneOff.id });

    await userEvent.click(await screen.findByLabelText('Paid by card'));
    await userEvent.click(await screen.findByRole('option', { name: 'Paid from cash' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updatePlannedItem).toHaveBeenCalledWith(
      'acc-1', savedOneOff.id, expect.objectContaining({ paidByCardLinkId: null }),
    ));
  });

  it('requires an explicit payment choice when the subscription card is unavailable', async () => {
    renderModal('expense', { prefill: { name: 'Gym', amount: 30, paidByCardLinkId: 'old-card' } });
    const picker = await screen.findByLabelText('Paid by card');
    expect(await screen.findByText(/This card is unavailable for this account/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(createRecurringItem).not.toHaveBeenCalled();

    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole('option', { name: 'Paid from cash' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(createRecurringItem).toHaveBeenCalledWith(
      'acc-1', expect.objectContaining({ name: 'Gym', paidByCardLinkId: undefined }),
    ));
  });

  it('keeps a create draft and hides the previous account’s cards during and after a failed switch', async () => {
    let failNewAccount!: (value: Awaited<ReturnType<typeof getCashflowItems>>) => void;
    const newAccount = new Promise<Awaited<ReturnType<typeof getCashflowItems>>>((resolve) => { failNewAccount = resolve; });
    vi.mocked(getCashflowItems).mockImplementation((accountId) => accountId === 'acc-1'
      ? ok({ ...noItems, cards: [{ linkId: 'daily-visa', label: 'Daily Visa' }] })
      : newAccount);
    const createProps = { ...modalProps, initialType: 'expense' as const, autoOpenForm: true };
    const { rerender } = render(<CashflowItemModal {...createProps} selectedAccountId="acc-1" />, { wrapper: ThemeProvider });

    fireEvent.click(await screen.findByRole('button', { name: 'More options' }));
    await userEvent.click(await screen.findByLabelText('Paid by card'));
    await userEvent.click(await screen.findByRole('option', { name: 'Daily Visa' }));
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Gym membership' } });

    rerender(<CashflowItemModal {...createProps} selectedAccountId="acc-2" />);
    expect(screen.getByText('Household bills (EUR)')).toBeInTheDocument();
    expect(screen.getByLabelText('Name', { exact: true })).toHaveValue('Gym membership');
    expect(screen.getByLabelText('Paid by card')).toHaveTextContent('Checking card');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    await act(async () => failNewAccount({ success: false, error: 'Offline' }));
    expect(await screen.findByText(/Couldn’t load the cards for this account/)).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Paid by card'));
    expect(await screen.findByRole('option', { name: 'Paid from cash' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Daily Visa' })).not.toBeInTheDocument();
  });

  it('saves an open edit to its original payer after the shared account selection changes', async () => {
    vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: { ...noItems, recurring: [savedExpense] } });
    const editProps = { ...modalProps, editItemId: savedExpense.id };
    const { rerender } = render(<CashflowItemModal {...editProps} selectedAccountId="acc-1" />, { wrapper: ThemeProvider });

    const name = await screen.findByDisplayValue('Gym');
    fireEvent.change(name, { target: { value: 'Gym membership' } });
    rerender(<CashflowItemModal {...editProps} selectedAccountId="acc-2" />);
    expect(screen.getByText('Daily spending (EUR)')).toBeInTheDocument();
    expect(name).toHaveValue('Gym membership');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateRecurringItem).toHaveBeenCalledWith(
      'acc-1', savedExpense.id, expect.objectContaining({ name: 'Gym membership' }),
    ));
  });
});

describe('editing a repeating item from a month', () => {
  const rent = {
    id: 'rent', accountId: 'acc-1', type: 'expense' as const, name: 'Rent', amount: 800, frequency: 'monthly' as const,
    startDate: '2020-01', isActive: true, createdAt: '', updatedAt: '',
  };
  const changed = {
    id: 'o', accountId: 'acc-1', type: 'expense' as const, kind: 'one-off' as const, name: 'Rent', amount: 900, scheduledDate: '2099-03',
    isRecurringOverride: true, linkedRecurringItemId: 'rent', createdAt: '', updatedAt: '',
  };
  const open = (planned: (typeof changed)[] = []) => {
    vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: { ...noItems, recurring: [rent], planned } });
    return renderModal('expense', { autoOpenForm: undefined, editItemId: 'rent', initialYearMonth: '2099-03' });
  };

  it('changes every month by default, or only the one it was opened from', async () => {
    open();
    expect(await screen.findByDisplayValue('Rent')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Only March 2099' }));
    fireEvent.change(screen.getByLabelText(/Amount in/), { target: { value: '850' } });
    fireEvent.blur(screen.getByLabelText(/Amount in/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(upsertRecurringItemOccurrenceOverride).toHaveBeenCalledWith('acc-1', 'rent', '2099-03', expect.objectContaining({ amount: 850, skipOccurrence: false })));
    expect(updateRecurringItem).not.toHaveBeenCalled();
  });

  it('starts on the month when that month already differs, and can go back to usual', async () => {
    open([changed]);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to usual' }));
    await waitFor(() => expect(deleteRecurringItemOccurrenceOverride).toHaveBeenCalledWith('acc-1', 'rent', '2099-03'));
  });

  it('does not offer a past month', async () => {
    vi.mocked(getCashflowItems).mockResolvedValue({ success: true, data: { ...noItems, recurring: [rent] } });
    renderModal('expense', { autoOpenForm: undefined, editItemId: 'rent', initialYearMonth: '2020-03' });
    await screen.findByDisplayValue('Rent');
    expect(screen.queryByRole('button', { name: /^Only/ })).not.toBeInTheDocument();
  });
});

it('keeps the form open for the next item with "Save & add another"', async () => {
  const onHide = vi.fn();
  renderModal('expense', { onHide, prefill: { name: 'Gym', amount: 30 } });
  await screen.findByDisplayValue('Gym');
  fireEvent.click(screen.getByRole('button', { name: 'Save & add another' }));
  await waitFor(() => expect(createRecurringItem).toHaveBeenCalledWith('acc-1', expect.objectContaining({ name: 'Gym', amount: 30, type: 'expense' })));
  await waitFor(() => expect(screen.getByLabelText('Name', { exact: true })).toHaveValue(''));
  expect(onHide).not.toHaveBeenCalled();
});

it('saves and closes on Enter', async () => {
  const onHide = vi.fn();
  renderModal('expense', { onHide, prefill: { name: 'Gym', amount: 30 } });
  await userEvent.click(await screen.findByDisplayValue('Gym'));
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(createRecurringItem).toHaveBeenCalled());
  await waitFor(() => expect(onHide).toHaveBeenCalled());
});
