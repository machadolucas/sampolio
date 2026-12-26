// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { getCashflowPage, type CashflowPageData } from '@/lib/actions/cashflow-page';
import { formatCurrency } from '@/lib/constants';
import { __resetDataRefreshForTests, notifyRemoteDataChanged } from '@/lib/hooks/use-data-refresh';
import { renderWithProviders } from '@/test/render';
import type { ApiResponse, FinancialAccount } from '@/types';
import CashflowPage from './page';

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/actions/cashflow-page', () => ({ getCashflowPage: vi.fn() }));
vi.mock('@/lib/actions/bank', () => ({
  getCardStatementBreakdownForAccount: vi.fn().mockResolvedValue({ success: true, data: [] }),
}));
const openDrawer = vi.fn();
vi.mock('@/components/layout/app-layout', () => ({
  useAppContext: () => ({ accounts, accountsLoaded: true, openDrawer }),
}));
vi.mock('@/components/cashflow/month-strip', () => ({ MonthStrip: () => null }));
vi.mock('@/components/cashflow/projection-table', () => ({ ProjectionTable: () => null }));

// Keep the real header's selected-value template while giving jsdom a native
// account picker in place of the floating, portalled dropdown.
vi.mock('@/components/ui/dropdown', () => ({
  Dropdown: ({
    'aria-label': label,
    options,
    value,
    onChange,
    valueTemplate,
  }: {
    'aria-label': string;
    options: { value: string; label: string }[];
    value: string;
    onChange: (event: { value: string }) => void;
    valueTemplate: (option: { value: string; label: string } | undefined) => ReactNode;
  }) => (
    <>
      <select aria-label={label} value={value} onChange={(event) => onChange({ value: event.target.value })}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <div aria-label="Selected account summary">{valueTemplate(options.find((option) => option.value === value))}</div>
    </>
  ),
}));

const month = '2026-03';
const everydayBill = 'Everyday internet';
const travelBill = 'Travel insurance';
const everydayBalance = 571.42;
const travelBalance = 384.75;
const accountDefaults = {
  userId: 'alex',
  startingDate: month,
  planningHorizonMonths: 12,
  isArchived: false,
  createdAt: '2026-03-01T10:00:00Z',
  updatedAt: '2026-03-01T10:00:00Z',
};
const accounts: FinancialAccount[] = [
  { ...accountDefaults, id: 'everyday', name: 'Everyday', currency: 'EUR', startingBalance: everydayBalance },
  { ...accountDefaults, id: 'travel', name: 'Travel', currency: 'USD', startingBalance: travelBalance },
];

function forecast(startingBalance: number, bill: string): ApiResponse<CashflowPageData> {
  const amount = 87.25;
  return {
    success: true,
    data: {
      monthly: [{
        yearMonth: month,
        year: 2026,
        month: 3,
        startingBalance,
        totalIncome: 0,
        totalExpenses: amount,
        netChange: -amount,
        endingBalance: startingBalance - amount,
        incomeBreakdown: [],
        expenseBreakdown: [{ itemId: 'monthly-bill', name: bill, amount, source: 'recurring' }],
      }],
      retrospective: [],
      salaryConfigs: [],
      taxedIncomes: [],
      reconciledMonths: [],
      cardBreakdowns: [],
    },
  };
}

function deferForecast() {
  let resolve!: (result: ApiResponse<CashflowPageData>) => void;
  const promise = new Promise<ApiResponse<CashflowPageData>>((finish) => { resolve = finish; });
  return { promise, resolve };
}

const forecastRead = vi.mocked(getCashflowPage);
const failure = { success: false, error: 'Failed to calculate the forecast' };
const picker = () => screen.getByRole('combobox', { name: 'Cash account' });
const pickerSummary = () => within(screen.getByLabelText('Selected account summary'));
const addExpense = () => screen.getByRole('button', { name: 'Add Expense' });

describe('Cashflow account forecasts', () => {
  beforeEach(() => {
    forecastRead.mockReset();
    window.history.replaceState(null, '', `/cashflow?month=${month}`);
  });

  afterEach(() => {
    __resetDataRefreshForTests();
    window.history.replaceState(null, '', '/');
  });

  it('opens the affected item on its own account and clears its card warning when switching', async () => {
    const result = forecast(everydayBalance, everydayBill);
    result.data!.cardReview = { first: { entityType: 'recurring', id: 'gym', name: 'Gym' }, count: 2 };
    forecastRead.mockResolvedValueOnce(result).mockResolvedValueOnce(forecast(travelBalance, travelBill));
    renderWithProviders(<CashflowPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review payment' }));
    expect(screen.getByText('Gym')).toBeInTheDocument();
    expect(openDrawer).toHaveBeenCalledWith({ mode: 'edit', entityType: 'expense', entityId: 'gym', accountId: 'everyday' });
    fireEvent.change(picker(), { target: { value: 'travel' } });
    expect(screen.queryByRole('button', { name: 'Review payment' })).toBeNull();
    expect(await screen.findByText(travelBill)).toBeInTheDocument();
  });

  it('keeps the picker available and hides the old forecast while the selected account loads', async () => {
    const initial = deferForecast();
    const travel = deferForecast();
    forecastRead.mockReturnValueOnce(initial.promise).mockReturnValueOnce(travel.promise);
    renderWithProviders(<CashflowPage />);

    expect(picker()).toHaveValue('everyday');
    expect(addExpense()).toBeDisabled();
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeVisible();
    await act(async () => initial.resolve(forecast(everydayBalance, everydayBill)));
    expect(await screen.findByText(everydayBill)).toBeVisible();
    expect(addExpense()).toBeEnabled();

    fireEvent.change(picker(), { target: { value: 'travel' } });

    expect(picker()).toHaveValue('travel');
    expect(picker()).toBeEnabled();
    expect(addExpense()).toBeDisabled();
    expect(screen.queryByText(everydayBill)).not.toBeInTheDocument();
    expect(pickerSummary().queryByText(formatCurrency(everydayBalance, 'USD'), { exact: false })).not.toBeInTheDocument();
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeVisible();

    await act(async () => travel.resolve(forecast(travelBalance, travelBill)));
    expect(await screen.findByText(travelBill)).toBeVisible();
    expect(pickerSummary().getByText(formatCurrency(travelBalance, 'USD'), { exact: false })).toBeVisible();
    expect(addExpense()).toBeEnabled();
  });

  it('shows a retry for an account that failed to load without showing the previous account data', async () => {
    forecastRead
      .mockResolvedValueOnce(forecast(everydayBalance, everydayBill))
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(forecast(travelBalance, travelBill));
    renderWithProviders(<CashflowPage />);
    expect(await screen.findByText(everydayBill)).toBeVisible();

    fireEvent.change(picker(), { target: { value: 'travel' } });
    const retry = await screen.findByRole('button', { name: 'Retry' });

    expect(picker()).toHaveValue('travel');
    expect(addExpense()).toBeDisabled();
    expect(screen.queryByText(everydayBill)).not.toBeInTheDocument();
    expect(screen.queryByText(/Showing what loaded last/)).not.toBeInTheDocument();
    fireEvent.click(retry);

    expect(await screen.findByText(travelBill)).toBeVisible();
    expect(forecastRead).toHaveBeenLastCalledWith('travel', month);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(addExpense()).toBeEnabled();
  });

  it('retains the selected account forecast and marks it stale when a refresh fails', async () => {
    const refresh = deferForecast();
    forecastRead
      .mockResolvedValueOnce(forecast(everydayBalance, everydayBill))
      .mockReturnValueOnce(refresh.promise);
    renderWithProviders(<CashflowPage />);
    expect(await screen.findByText(everydayBill)).toBeVisible();

    await act(async () => notifyRemoteDataChanged());
    expect(forecastRead).toHaveBeenCalledTimes(2);
    expect(screen.getByText(everydayBill)).toBeVisible();
    await act(async () => refresh.resolve(failure));

    expect(await screen.findByText(/Showing what loaded last/)).toBeVisible();
    expect(screen.getByText(everydayBill)).toBeVisible();
    expect(pickerSummary().getByText(formatCurrency(everydayBalance, 'EUR'), { exact: false })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(addExpense()).toBeEnabled();
  });
});
