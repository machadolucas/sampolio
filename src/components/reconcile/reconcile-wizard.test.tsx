// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { getCheckInEntities, getCheckInExpected, saveMonthlyCheckIn } from '@/lib/actions/check-in';
import { formatCurrency } from '@/lib/constants';
import { getCurrentYearMonth } from '@/lib/projection';
import { createMockAccount, createMockDebt, createMockInvestment } from '@/test/mocks';
import type { ApiResponse, DisplayMode } from '@/types';
import { ReconcileWizard } from './reconcile-wizard';

const account = createMockAccount({ id: 'acc-1', name: 'Main Checking' });
const investment = createMockInvestment({ id: 'inv-1', name: 'Index Fund', currency: 'USD' });
const entities = { accounts: [account], investments: [investment], receivables: [], debts: [] };
const forecast = { 'cash-account:acc-1': { expected: 100 }, 'investment:inv-1': { expected: 200 } };
const openingLabel = 'Opening balance for Main Checking';

vi.mock('@/lib/actions/check-in', () => ({
  getCheckInEntities: vi.fn(),
  getCheckInExpected: vi.fn(),
  saveMonthlyCheckIn: vi.fn(),
}));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), show: vi.fn() }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => toast }));

let displayMode: DisplayMode;
vi.mock('@/components/layout/app-layout', () => ({
  useAppContext: () => ({ displayMode, openRecap: vi.fn() }),
}));

function ok<T>(data: T): ApiResponse<T> {
  return { success: true, data };
}

beforeEach(() => {
  vi.resetAllMocks();
  displayMode = 'advanced';
  vi.mocked(getCheckInEntities).mockResolvedValue(ok(entities));
  vi.mocked(getCheckInExpected).mockResolvedValue(ok(forecast));
  vi.mocked(saveMonthlyCheckIn).mockResolvedValue(ok(null));
});

afterEach(() => {
  vi.useRealTimers();
});

function renderWizard(mode: DisplayMode = 'advanced') {
  displayMode = mode;
  const onHide = vi.fn();
  const onComplete = vi.fn();
  const wizard = (visible: boolean) => (
    <ReconcileWizard visible={visible} onHide={onHide} onComplete={onComplete} />
  );
  const { rerender } = render(wizard(true), { wrapper: ThemeProvider });
  return { onHide, onComplete, setVisible: (visible: boolean) => rerender(wizard(visible)) };
}

function nextButton() {
  return screen.getByRole('button', { name: 'Continue' });
}

async function openBalances() {
  await screen.findByText('1 cash account');
  fireEvent.click(nextButton());
  return screen.findByLabelText(openingLabel);
}

function changeBalance(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

describe('ReconcileWizard', () => {
  it('ignores a late entity load after closing and reopening', async () => {
    const stale = Promise.withResolvers<Awaited<ReturnType<typeof getCheckInEntities>>>();
    vi.mocked(getCheckInEntities).mockReturnValueOnce(stale.promise);
    const { setVisible } = renderWizard();
    await waitFor(() => expect(getCheckInEntities).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('1 cash account')).not.toBeInTheDocument();

    setVisible(false);
    setVisible(true);
    await screen.findByText('1 cash account');
    await act(async () => stale.resolve(ok({ ...entities, accounts: [] })));

    expect(screen.getByText('1 cash account')).toBeInTheDocument();
    expect(saveMonthlyCheckIn).not.toHaveBeenCalled();
  });

  it('offers retry for a failed prefill and leaves the balances unavailable until retry succeeds', async () => {
    vi.mocked(getCheckInExpected).mockResolvedValueOnce({ success: false, error: 'Forecast unavailable' });
    renderWizard('simple');

    const retry = await screen.findByRole('button', { name: /retry|try again/i });
    expect(screen.queryByLabelText(openingLabel)).not.toBeInTheDocument();
    expect(saveMonthlyCheckIn).not.toHaveBeenCalled();

    fireEvent.click(retry);
    expect(await screen.findByLabelText(openingLabel)).toHaveDisplayValue(/100,00/);
    expect(vi.mocked(getCheckInExpected).mock.calls).toEqual([[getCurrentYearMonth()], [getCurrentYearMonth()]]);
  });

  it('keeps an edited balance when returning to the same month and writes only on Save', async () => {
    const { onComplete } = renderWizard();
    const openingBalance = await openBalances();
    changeBalance(openingBalance, '125,50');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(nextButton());
    expect(await screen.findByLabelText(openingLabel)).toHaveDisplayValue(/125,50/);

    fireEvent.click(nextButton());
    expect(await screen.findByText(/Your check-in for/)).toBeInTheDocument();
    expect(saveMonthlyCheckIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(saveMonthlyCheckIn).toHaveBeenCalledWith(getCurrentYearMonth(), expect.arrayContaining([
      expect.objectContaining({ entityType: 'cash-account', entityId: account.id, expectedBalance: 100, actualBalance: 125.5 }),
    ]));
  });

  it('reads and saves the new current month when Simple mode reopens after a rollover', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 31, 12));
    const { setVisible, onComplete } = renderWizard('simple');
    await screen.findByLabelText(openingLabel);
    expect(getCheckInExpected).toHaveBeenLastCalledWith('2026-12');
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();

    setVisible(false);
    vi.setSystemTime(new Date(2027, 0, 1, 12));
    setVisible(true);
    await waitFor(() => expect(getCheckInExpected).toHaveBeenLastCalledWith('2027-01'));
    await screen.findByLabelText(openingLabel);
    expect(saveMonthlyCheckIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(saveMonthlyCheckIn).toHaveBeenCalledWith('2027-01', expect.any(Array));
  });

  it('reviews variances in their own currencies', async () => {
    renderWizard();
    changeBalance(await openBalances(), '125');
    changeBalance(screen.getByLabelText('Opening balance for Index Fund'), '215');
    fireEvent.click(nextButton());
    await screen.findByText(/Your check-in for/);

    expect(screen.getByText(`+${formatCurrency(25, 'EUR')}`)).toBeInTheDocument();
    expect(screen.getByText(`+${formatCurrency(15, 'USD')}`)).toBeInTheDocument();
    expect(screen.queryByText(`+${formatCurrency(40, 'EUR')}`)).not.toBeInTheDocument();
  });

  it('ignores an earlier opening when the second prefill has already been edited', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof getCheckInExpected>>>();
    vi.mocked(getCheckInExpected).mockReturnValueOnce(pending.promise);
    const { setVisible } = renderWizard();
    await screen.findByText('1 cash account');
    fireEvent.click(nextButton());
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    setVisible(false);
    setVisible(true);
    changeBalance(await openBalances(), '246');
    await act(async () => pending.resolve(ok({ 'cash-account:acc-1': { expected: 500 } })));
    expect(screen.getByLabelText(openingLabel)).toHaveDisplayValue(/246,00/);
    expect(saveMonthlyCheckIn).not.toHaveBeenCalled();
  });

  it('shows installment-only edits, skipped balances and new openings in review', async () => {
    const debt = createMockDebt({ id: account.id, name: 'Bike loan', remainingInstallments: 8 });
    vi.mocked(getCheckInEntities).mockResolvedValue(ok({ ...entities, debts: [debt] }));
    vi.mocked(getCheckInExpected).mockResolvedValue(ok({
      'cash-account:acc-1': { expected: 100 },
      'debt:acc-1': { expected: 75, remainingInstallments: 7 },
    }));
    renderWizard();
    changeBalance(await openBalances(), '');
    changeBalance(screen.getByLabelText('Opening balance for Index Fund'), '215');
    changeBalance(screen.getByLabelText('Remaining Installments'), '6');
    fireEvent.click(nextButton());
    await screen.findByText(/Your check-in for/);
    expect(screen.getByText('6 installments remaining')).toBeInTheDocument();
    expect(screen.getByText(/Skipping Main Checking/)).toBeInTheDocument();
    expect(screen.getByText(formatCurrency(215, 'USD'))).toBeInTheDocument();
    expect(screen.getByText(formatCurrency(75, 'EUR'))).toBeInTheDocument();
  });

  it('skips blank rows, saves an entered zero, and submits debt balances as positive values', async () => {
    const debt = createMockDebt({ id: 'debt-1', name: 'Bike loan' });
    vi.mocked(getCheckInEntities).mockResolvedValue(ok({ ...entities, debts: [debt] }));
    vi.mocked(getCheckInExpected).mockResolvedValue(ok({
      'cash-account:acc-1': { expected: 100 },
      'debt:debt-1': { expected: 75 },
    }));
    const { onComplete } = renderWizard('simple');
    changeBalance(await screen.findByLabelText(openingLabel), '0');
    expect(screen.getByLabelText('Opening balance for Index Fund')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    const [, entries] = vi.mocked(saveMonthlyCheckIn).mock.calls[0];
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: 'cash-account', entityId: account.id, actualBalance: 0 }),
      expect.objectContaining({ entityType: 'debt', entityId: debt.id, actualBalance: 75, expectedBalance: 75 }),
    ]));
  });

  it('keeps the draft available on save failure and ignores a duplicate click while saving', async () => {
    const pending = Promise.withResolvers<ApiResponse<null>>();
    vi.mocked(saveMonthlyCheckIn).mockReturnValueOnce(pending.promise);
    const { onHide, onComplete } = renderWizard('simple');
    const input = await screen.findByLabelText(openingLabel);
    changeBalance(input, '125,50');
    const save = screen.getByRole('button', { name: 'Save check-in' });
    fireEvent.click(save);
    fireEvent.click(save);

    expect(save).toBeDisabled();
    expect(saveMonthlyCheckIn).toHaveBeenCalledOnce();
    await act(async () => pending.resolve({ success: false, error: 'Disk full' }));

    expect(await screen.findByText(/Disk full/)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalledWith(expect.objectContaining({ severity: 'success' }));
    expect(onComplete).not.toHaveBeenCalled();
    expect(onHide).not.toHaveBeenCalled();
    expect(input).toHaveDisplayValue(/125,50/);
    expect(screen.getByRole('button', { name: 'Save check-in' })).toBeEnabled();
  });

  it('does not close on a mask click', async () => {
    const { onHide } = renderWizard();
    await screen.findByText('1 cash account');
    const mask = document.querySelector('.ui-backdrop');
    expect(mask).not.toBeNull();
    fireEvent.mouseDown(mask!);
    fireEvent.click(mask!);
    expect(onHide).not.toHaveBeenCalled();
  });
});
