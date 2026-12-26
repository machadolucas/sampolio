// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import type { DebtPayoffInfo } from '@/lib/debt-utils';
import { createMockDebt } from '@/test/mocks';
import { DebtProgressCard, displayPaidPercent } from './debt-progress-card';

const debt = createMockDebt({ name: 'Car loan', startDate: '2025-01' });
const currentMonth = '2026-12';
const almostPaid: DebtPayoffInfo = {
  percentPaid: 99.96,
  amountPaid: 999.6,
  remaining: 0.4,
  principalBase: 1_000,
  monthlyPayment: 100,
  estimatedPayoffDate: '2027-01',
};

describe('DebtProgressCard', () => {
  it('states that repayment and remaining balance are projected, with an estimated payoff month', () => {
    render(<ThemeProvider><DebtProgressCard debt={debt} payoffInfo={almostPaid} currentMonth={currentMonth} /></ThemeProvider>);

    const forecast = `Projected at the end of ${formatYearMonth(currentMonth)}`;
    const bar = screen.getByRole('progressbar', { name: `${debt.name}. ${forecast}` });
    expect(bar).toHaveAttribute('aria-valuenow', '99.9');
    expect(bar).toHaveAttribute('aria-valuetext', '99,9 % paid off');
    expect(screen.getByText('99,9 % paid off')).toBeVisible();
    expect(screen.getByText(new RegExp(`${formatCurrency(almostPaid.remaining, debt.currency)} remaining of`))).toBeVisible();
    expect(screen.getByText(`Estimated payoff ${formatYearMonth('2027-01')}`)).toBeVisible();
  });

  it('shows no progress bar when there is no principal to measure', () => {
    const payoffInfo = { ...almostPaid, percentPaid: 0, amountPaid: 0, remaining: 0, principalBase: 0, monthlyPayment: 0, estimatedPayoffDate: null };
    render(<ThemeProvider><DebtProgressCard debt={debt} payoffInfo={payoffInfo} /></ThemeProvider>);

    expect(displayPaidPercent(payoffInfo)).toBe(0);
    expect(screen.getByText('Projected at month end')).toBeVisible();
    expect(screen.getByText('No balance remaining')).toBeVisible();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows 100 percent when a known principal has no projected remainder', () => {
    const payoffInfo = { ...almostPaid, percentPaid: 100, amountPaid: 1_000, remaining: 0 };
    render(<ThemeProvider><DebtProgressCard debt={debt} payoffInfo={payoffInfo} currentMonth={currentMonth} /></ThemeProvider>);

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByText('100 % paid off')).toBeVisible();
  });

  it('shows the start month in lieu of progress before the loan starts and keeps the schedule visible', () => {
    const startDate = '2027-01';
    const futureDebt = { ...debt, startDate };
    const payoffInfo = { ...almostPaid, percentPaid: 0, amountPaid: 0, remaining: 1_000, estimatedPayoffDate: '2027-10' };
    render(<ThemeProvider><DebtProgressCard debt={futureDebt} payoffInfo={payoffInfo} currentMonth={currentMonth} isSimpleMode /></ThemeProvider>);

    expect(screen.getByText(`Starts ${formatYearMonth(startDate)}`)).toBeVisible();
    expect(screen.getByText(`Scheduled monthly payment ${formatCurrency(100, debt.currency)}`)).toBeVisible();
    expect(screen.getByText(`Estimated payoff ${formatYearMonth('2027-10')}`)).toBeVisible();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});
