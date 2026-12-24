// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { calculateMortgageProjection } from '@/lib/mortgage-projection';
import {
  createMockMortgageActual, createMockMortgageExtraPayment, createMockMortgageLoan, createMockMortgageRate, createMockSharedMortgage,
} from '@/test/mocks';
import { ExtraPaymentDialog } from './mortgage-dialogs';
import { MortgageReconcileDialog } from './mortgage-reconcile-dialog';
import { MortgageMonthExplainer } from './mortgage-month-explainer';

vi.mock('@/lib/actions/shared-mortgages', () => ({}));
vi.mock('@/lib/actions/euribor', () => ({}));
vi.mock('@/lib/actions/accounts', () => ({}));
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({}) }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, visible }: { children: React.ReactNode; visible: boolean }) => (visible ? <div role="dialog">{children}</div> : null),
}));

const mortgage = createMockSharedMortgage({
  rateResetMonth: 12,
  rateResetDay: 15,
  loans: [createMockMortgageLoan({ id: 'loan', label: 'Home loan', initialPrincipal: 100000, startDate: '2026-06', originalTermMonths: 240, paymentDayOfMonth: 1 })],
});
const months = calculateMortgageProjection({
  mortgage,
  rates: [['2026-06', 2.5], ['2027-02', 3.5]].map(([effectiveDate, euriborRate]) =>
    createMockMortgageRate({ effectiveDate: String(effectiveDate), euriborRate: Number(euriborRate) })),
  costs: [],
  extraPayments: [createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-09', amount: 20000, mode: 'shorten-term' })],
  snapshots: [],
}, '2050-12');
const month = (yearMonth: string) => months.find((m) => m.yearMonth === yearMonth)!;
const noop = () => {};

describe('extra payment texts', () => {
  it('says from when a payment counts in a month that is already recorded', () => {
    const actuals = [createMockMortgageActual({ loanId: 'loan', yearMonth: '2026-09' })];
    render(<ExtraPaymentDialog visible mortgageId="m" loans={mortgage.loans} actuals={actuals} currency="EUR" onClose={noop} onSaved={noop} />);
    const field = screen.getByLabelText('Month');
    fireEvent.change(field, { target: { value: '2026-09' } });
    expect(screen.getByText(/September 2026 is already recorded.*it counts from October 2026/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '2026-10' } });
    expect(screen.queryByText(/already recorded/)).not.toBeInTheDocument();
  });

  it('says when the estimated charge of a month includes one', () => {
    const { rerender } = render(<MortgageReconcileDialog visible month={month('2026-09')} mortgage={mortgage} currency="EUR" onClose={noop} onSaved={noop} />);
    expect(screen.getByText(/including your extra payment of €20.000,00/)).toBeInTheDocument();
    rerender(<MortgageReconcileDialog visible month={month('2026-10')} mortgage={mortgage} currency="EUR" onClose={noop} onSaved={noop} />);
    expect(screen.queryByText(/including your extra payment/)).not.toBeInTheDocument();
  });

  it.each([
    ['2026-08', /smallest payment that clears the loan by May 2046\./],
    ['2026-10', /was set to clear the loan by May 2046\. Your extra payment didn't change it, so the loan ends in \w+ 2041 instead\./],
    ['2027-02', /smallest payment that clears the loan by \w+ 2041\./],
  ])('explains the payment of %s by the end it was set for', (yearMonth, text) => {
    render(<MortgageMonthExplainer target={{ yearMonth, loanId: 'loan' }} months={months} mortgage={mortgage} currency="EUR" onClose={noop} onReconcile={noop} onOpenTerms={noop} />);
    fireEvent.click(document.querySelector('[data-step="split"]')!);
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});
