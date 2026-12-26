// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { calculateMortgageProjection } from '@/lib/mortgage-projection';
import {
  createMockMortgageActual, createMockMortgageExtraPayment, createMockMortgageLoan, createMockMortgageRate, createMockSharedMortgage,
} from '@/test/mocks';
import type { MortgageActualEntry, MortgageExtraPayment } from '@/types';
import { ExtraPaymentDialog } from './mortgage-dialogs';
import { MortgageExtraPayments } from './mortgage-extra-payments';
import { MortgageReconcileDialog } from './mortgage-reconcile-dialog';
import { MortgageMonthExplainer } from './mortgage-month-explainer';

const mocks = vi.hoisted(() => ({ remove: vi.fn(), confirm: vi.fn(), error: vi.fn(), notify: vi.fn() }));
vi.mock('@/lib/actions/shared-mortgages', () => ({ deleteMortgageExtraPayment: mocks.remove }));
vi.mock('@/components/ui/confirm-dialog', () => ({ confirmDialog: mocks.confirm }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ error: mocks.error }) }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: mocks.notify }));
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
const project = (extraPayments: MortgageExtraPayment[], actuals: MortgageActualEntry[] = []) => {
  const inputs = {
    mortgage,
    rates: [['2026-06', 2.5], ['2027-02', 3.5]].map(([effectiveDate, euriborRate]) =>
      createMockMortgageRate({ effectiveDate: String(effectiveDate), euriborRate: Number(euriborRate) })),
    costs: [], extraPayments, snapshots: [], actuals,
  };
  return { inputs, months: calculateMortgageProjection(inputs, '2050-12') };
};
const extra = (over: Partial<MortgageExtraPayment> = {}) =>
  createMockMortgageExtraPayment({ loanId: 'loan', date: '2026-09', amount: 20000, mode: 'shorten-term', ...over });
const { months } = project([extra()]);
const month = (yearMonth: string) => months.find((m) => m.yearMonth === yearMonth)!;
const noop = () => {};

beforeEach(() => vi.clearAllMocks());

describe('the list of saved extra payments', () => {
  const show = (payments: MortgageExtraPayment[], actuals?: MortgageActualEntry[]) => {
    const onChanged = vi.fn();
    render(<MortgageExtraPayments {...project(payments, actuals)} onAdd={noop} onChanged={onChanged} />);
    return onChanged;
  };

  it('says what each payment does, and why one is not counted', () => {
    show([extra({ date: '2020-01' }), extra(), extra({ date: '2027-05', amount: 1500.5, mode: 'lower-payment' })]);
    expect(screen.getAllByText(/Home loan/).map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^€20.000,00 \(Home loan\)$/), expect.stringMatching(/^€20.000,00 \(Home loan\)$/), expect.stringMatching(/^€1.500,50 \(Home loan\)$/),
    ]);
    expect(screen.getByText("Jan 2020 · not counted: the loan isn't running then")).toBeInTheDocument();
    expect(screen.getByText('Sep 2026 · ends the loan sooner')).toBeInTheDocument();
    expect(screen.getByText('May 2027 · lowers the monthly payment')).toBeInTheDocument();
  });

  it('says from when a payment counts, or that the recorded months lack it', () => {
    const plain = project([]).months;
    const recorded = (yearMonth: string) => {
      const row = plain.find((m) => m.yearMonth === yearMonth)!.loans[0];
      return createMockMortgageActual({ loanId: 'loan', yearMonth, remaining: row.endingPrincipal, repayment: row.monthlyCharge, interest: row.interestPaid });
    };
    show([extra()], [recorded('2026-09')]);
    expect(screen.getByText('Sep 2026 · ends the loan sooner · counts from Oct 2026')).toBeInTheDocument();
    show([extra()], [recorded('2026-09'), recorded('2026-10')]);
    expect(screen.getByText("Sep 2026 · not counted: the recorded months don't show it")).toBeInTheDocument();
  });

  it('names both end dates before deleting, then deletes', async () => {
    mocks.remove.mockResolvedValue({ success: true });
    const payment = extra();
    const onChanged = show([payment, extra({ date: '2027-05', amount: 100, mode: 'lower-payment' })]);
    fireEvent.click(screen.getByRole('button', { name: /^Delete €20.000,00 \(Home loan\)/ }));
    const { message, accept } = mocks.confirm.mock.calls[0][0];
    expect(render(message).container).toHaveTextContent(/^Delete the €20.000,00 extra payment \(Home loan\) from Sep 2026\? The loan then ends in May 2046 instead of \w+ 2041, for every member\.$/);
    expect(mocks.remove).not.toHaveBeenCalled();
    await accept();
    expect(mocks.remove).toHaveBeenCalledWith(mortgage.id, payment.id);
    expect(mocks.notify).toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledWith('Extra payment removed.');
  });

  it('keeps the list and says so when deleting fails', async () => {
    mocks.remove.mockResolvedValue({ success: false, error: 'Offline' });
    const onChanged = show([extra({ mode: 'lower-payment' })]);
    fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
    const { message, accept } = mocks.confirm.mock.calls[0][0];
    expect(render(message).container).toHaveTextContent(/projection is recalculated without it\.$/);
    await accept();
    expect(mocks.error).toHaveBeenCalledWith('Could not delete the extra payment', 'Offline');
    expect(onChanged).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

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
