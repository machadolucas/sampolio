// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any -- simple UI boundary mocks */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BankRepaymentDialog } from './bank-repayment-dialog';
import type { BankRepaymentReview, BankTransaction, SplitGroup } from '@/types';

const mocks = vi.hoisted(() => ({
  groups: vi.fn(), preferences: vi.fn(), review: vi.fn(), record: vi.fn(),
  success: vi.fn(), error: vi.fn(), notify: vi.fn(), refresh: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: { user: { id: 'alex' } } }) }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => null }));
vi.mock('@/lib/actions/split-groups', () => ({ getMySplitGroups: mocks.groups, reviewBankRepayment: mocks.review, recordBankRepayment: mocks.record }));
vi.mock('@/lib/actions/user-preferences', () => ({ getUserPreferences: mocks.preferences }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ success: mocks.success, error: mocks.error }) }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: mocks.notify, useDataRefresh: (callback: () => Promise<void>) => { mocks.refresh = callback; } }));
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ children, footer, onHide }: any) => <div role="dialog"><button onClick={onHide}>Close dialog</button>{children}<footer>{footer}</footer></div> }));
vi.mock('@/components/ui/button', () => ({ Button: ({ label, disabled, loading, onClick }: any) => <button disabled={disabled || loading} onClick={onClick}>{label}</button> }));
vi.mock('@/components/ui/dropdown', () => ({ Dropdown: ({ inputId, value, options, disabled, onChange }: any) => <select id={inputId} value={value ?? ''} disabled={disabled} onChange={event => onChange({ value: event.target.value })}><option value="">Choose</option>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@/components/ui/message', () => ({ Message: ({ text }: any) => <p role="alert">{text}</p> }));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: any) => <a href={href} {...props}>{children}</a> }));

const member = (userId: string, name: string) => ({ userId, name, email: `${userId}@example.com`, role: 'member' as const });
const group: SplitGroup = {
  id: 'g1', name: 'Household', currency: 'EUR', isArchived: false,
  members: [member('alex', 'Alex'), member('sam', 'Sam')], recurrenceRules: [],
  createdBy: 'alex', createdAt: '2026-05-01T00:00:00Z', updatedAt: '2026-05-01T00:00:00Z', updatedBy: 'alex',
};
const transaction: BankTransaction = {
  id: 'tx1', linkedAccountId: 'a1', dedupKey: 'bank-tx1', amount: 24.5, currency: 'EUR', status: 'booked',
  bookingDate: '2026-05-12', transactionDate: '2026-05-08', counterpartyName: 'Sam', firstSeenAt: '', lastSeenAt: '',
};
const payment = { id: 'payment1', kind: 'payment' };
const review = (candidates: BankRepaymentReview['candidates'] = [], outstandingCents = 5000, amount = 24.5) => ({
  success: true,
  data: { candidates, outstandingCents, bankLink: { ...transaction, txId: transaction.id, ownerUserId: 'alex', amount } },
});
function open(props: Partial<React.ComponentProps<typeof BankRepaymentDialog>> = {}) {
  const onHide = vi.fn();
  const onSaved = vi.fn();
  return { onHide, onSaved, ...render(<BankRepaymentDialog transaction={transaction} onHide={onHide} onSaved={onSaved} {...props} />) };
}
const recordButton = () => screen.getByRole('button', { name: 'Record repayment' });
async function ready() { await waitFor(() => expect(recordButton()).not.toBeDisabled()); }

beforeEach(() => {
  vi.clearAllMocks();
  mocks.groups.mockResolvedValue({ success: true, data: [group] });
  mocks.preferences.mockResolvedValue({ success: true, data: {} });
  mocks.review.mockResolvedValue(review());
  mocks.record.mockResolvedValue({ success: true, data: payment });
});

describe('BankRepaymentDialog', () => {
  it('uses the source display date, auto-selects the only other member, and announces a successful save', async () => {
    const view = open();
    await ready();
    expect(screen.getByText('8.5.2026')).toBeInTheDocument();
    expect(screen.queryByText('12.5.2026')).not.toBeInTheDocument();
    expect(screen.getByText('Booked')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(mocks.review).toHaveBeenCalledWith('g1', { linkedAccountId: 'a1', txId: 'tx1', fromUserId: 'sam' });
    fireEvent.click(recordButton());
    await waitFor(() => expect(view.onHide).toHaveBeenCalledOnce());
    expect(mocks.record).toHaveBeenCalledWith('g1', { linkedAccountId: 'a1', txId: 'tx1', fromUserId: 'sam', expectedAmountCents: 2450 });
    expect(view.onSaved).toHaveBeenCalledWith(payment, { id: 'g1', name: 'Household' });
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.success).toHaveBeenCalledOnce();
  });

  it('only offers active member groups in the bank currency and prefers an eligible saved default', async () => {
    const preferred = { ...group, id: 'g2', name: 'Trip' };
    mocks.groups.mockResolvedValue({ success: true, data: [group, preferred, { ...group, id: 'archived', isArchived: true }, { ...group, id: 'usd', currency: 'USD' }, { ...group, id: 'other', members: [member('sam', 'Sam')] }] });
    mocks.preferences.mockResolvedValue({ success: true, data: { defaultSplitGroupId: 'g2' } });
    open({ initialGroupId: 'missing' });
    await ready();
    expect(screen.getByLabelText('Split group')).toHaveValue('g2');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(mocks.review).toHaveBeenLastCalledWith('g2', expect.anything());
  });

  it('requires a payer choice in a group with several other members', async () => {
    mocks.groups.mockResolvedValue({ success: true, data: [{ ...group, members: [...group.members, member('taylor', 'Taylor')] }] });
    open();
    const payer = await screen.findByLabelText('Who paid you?');
    expect(recordButton()).toBeDisabled();
    expect(mocks.review).not.toHaveBeenCalled();
    fireEvent.change(payer, { target: { value: 'sam' } });
    await ready();
    expect(mocks.review).toHaveBeenCalledWith('g1', expect.objectContaining({ fromUserId: 'sam' }));
  });

  it('honors an explicit valid group and payer preselection', async () => {
    mocks.groups.mockResolvedValue({ success: true, data: [group, { ...group, id: 'g2', members: [...group.members, member('taylor', 'Taylor')] }] });
    open({ initialGroupId: 'g2', initialFromUserId: 'taylor' });
    await ready();
    expect(screen.getByLabelText('Who paid you?')).toHaveValue('taylor');
    expect(mocks.review).toHaveBeenCalledWith('g2', expect.objectContaining({ fromUserId: 'taylor' }));
  });

  it('never enables saving from an old payer review that finishes after the new one', async () => {
    let finishOld!: (value: unknown) => void;
    mocks.groups.mockResolvedValue({ success: true, data: [{ ...group, members: [...group.members, member('taylor', 'Taylor')] }] });
    mocks.review.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }));
    open();
    const payer = await screen.findByLabelText('Who paid you?');
    fireEvent.change(payer, { target: { value: 'sam' } });
    await waitFor(() => expect(mocks.review).toHaveBeenCalledOnce());
    fireEvent.change(payer, { target: { value: 'taylor' } });
    await ready();
    await act(async () => finishOld(review([{ id: 'old', date: '2026-05-08', amountCents: 2450, kind: 'manual' }])));
    expect(screen.queryByText('This transfer may already be recorded. Choose how to continue.')).not.toBeInTheDocument();
    expect(payer).toHaveValue('taylor');
    fireEvent.click(recordButton());
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('g1', expect.objectContaining({ fromUserId: 'taylor' })));
  });

  it('requires a current review after the bank amount changes', async () => {
    const view = open();
    await ready();
    let finish!: (value: unknown) => void;
    mocks.review.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    view.rerender(<BankRepaymentDialog transaction={{ ...transaction, amount: 30 }} onHide={view.onHide} onSaved={view.onSaved} />);
    expect(recordButton()).toBeDisabled();
    fireEvent.click(recordButton());
    expect(mocks.record).not.toHaveBeenCalled();
    // The bank may book a different amount even before the Bank list refreshes.
    await act(async () => finish(review([], 5000, 30.5)));
    await ready();
    expect(screen.getByText('€30,50')).toBeInTheDocument();
    fireEvent.click(recordButton());
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('g1', expect.objectContaining({ expectedAmountCents: 3050 })));
  });

  it('warns explicitly when the repayment exceeds the outstanding balance', async () => {
    mocks.review.mockResolvedValue(review([], 1200));
    open();
    await ready();
    expect(screen.getByText(/This repayment exceeds the outstanding amount/)).toBeInTheDocument();
  });

  it.each(['manual', 'pending'] as const)('links an existing %s payment without creating another payment', async kind => {
    mocks.review.mockResolvedValue(review([{ id: 'existing', date: '2026-05-08', amountCents: 2450, kind }]));
    open();
    const choice = await screen.findByRole('radio', { name: kind === 'pending' ? 'Reconnect existing pending payment' : 'Link existing payment' });
    expect(recordButton()).toBeDisabled();
    fireEvent.click(choice);
    fireEvent.click(screen.getByRole('button', { name: 'Link repayment' }));
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('g1', expect.objectContaining({ existingPaymentId: 'existing' })));
    expect(mocks.record.mock.calls[0][1]).not.toHaveProperty('acknowledgedPaymentIds');
  });

  it('acknowledges the exact reviewed candidates only after explicitly choosing a separate payment', async () => {
    mocks.review.mockResolvedValue(review([{ id: 'manual', date: '2026-05-08', amountCents: 2450, kind: 'manual' }, { id: 'pending', date: '2026-05-08', amountCents: 2450, kind: 'pending' }]));
    open();
    fireEvent.click(await screen.findByRole('radio', { name: 'Record a separate payment anyway' }));
    fireEvent.click(recordButton());
    await waitFor(() => expect(mocks.record).toHaveBeenCalledWith('g1', expect.objectContaining({ acknowledgedPaymentIds: ['manual', 'pending'] })));
    expect(mocks.record.mock.calls[0][1]).not.toHaveProperty('existingPaymentId');
  });

  it('never offers linking an amount-changed payment and offers its Split entry for correction', async () => {
    mocks.review.mockResolvedValue(review([{ id: 'changed', date: '2026-05-08', amountCents: 2000, kind: 'amount-changed', sameTransaction: true }]));
    open();
    const link = await screen.findByRole('link', { name: 'Open payment in Split' });
    expect(link).toHaveAttribute('href', '/split/g1?expense=changed&month=2026-05');
    expect(screen.queryByRole('radio', { name: 'Link existing payment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /separate payment/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record repayment' })).not.toBeInTheDocument();
  });

  it('keeps the selected group and payer after a failed save, and requires a new review', async () => {
    mocks.record.mockResolvedValueOnce({ success: false, error: 'Bank transaction changed. Review again.' });
    const view = open();
    await ready();
    fireEvent.click(recordButton());
    expect(await screen.findByText('Bank transaction changed. Review again.')).toBeInTheDocument();
    expect(recordButton()).toBeDisabled();
    expect(view.onHide).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Split group')).toHaveValue('g1');
    fireEvent.click(screen.getByRole('button', { name: 'Retry review' }));
    await ready();
    expect(mocks.review).toHaveBeenCalledTimes(2);
    expect(mocks.error).toHaveBeenCalledOnce();
  });

  it('guards duplicate clicks and dismissal while saving', async () => {
    let finish!: (value: unknown) => void;
    mocks.record.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = open();
    await ready();
    fireEvent.click(recordButton());
    fireEvent.click(recordButton());
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(mocks.record).toHaveBeenCalledOnce();
    expect(view.onHide).not.toHaveBeenCalled();
    await act(async () => finish({ success: true, data: payment }));
    await waitFor(() => expect(view.onHide).toHaveBeenCalledOnce());
  });

  it('retains the payer draft while refreshing external data and waits for that review', async () => {
    mocks.groups.mockResolvedValue({ success: true, data: [{ ...group, members: [...group.members, member('taylor', 'Taylor')] }] });
    open({ initialFromUserId: 'taylor' });
    await ready();
    let finish!: (value: unknown) => void;
    mocks.review.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let refresh!: Promise<void>;
    act(() => { refresh = mocks.refresh!(); });
    expect(recordButton()).toBeDisabled();
    expect(screen.getByLabelText('Who paid you?')).toHaveValue('taylor');
    await act(async () => { finish(review()); await refresh; });
    await ready();
  });

  it('supports cancellation during loading and an empty eligible group list', async () => {
    mocks.groups.mockReturnValueOnce(new Promise(() => {}));
    const view = open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(view.onHide).toHaveBeenCalledOnce();
    view.unmount();
    mocks.groups.mockResolvedValueOnce({ success: true, data: [] });
    open();
    expect(await screen.findByText(/No active EUR split groups/)).toBeInTheDocument();
    expect(recordButton()).toBeDisabled();
  });

  it('keeps review failures visible and retries without changing the draft', async () => {
    mocks.review.mockRejectedValueOnce(new Error('Review unavailable'));
    open();
    expect(await screen.findByText('Review unavailable')).toBeInTheDocument();
    expect(recordButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry review' }));
    await ready();
    expect(mocks.review).toHaveBeenLastCalledWith('g1', expect.objectContaining({ fromUserId: 'sam' }));
  });
});
