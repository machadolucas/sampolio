// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { createReceivable, createRepayment, getReceivableDetails, updateReceivable } from '@/lib/actions/receivables';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { getCashAccountDetails, updateAccount } from '@/lib/actions/accounts';
import { getInvestmentDetails, updateInvestmentAccount } from '@/lib/actions/investments';
import { getDebtDetails, updateDebt } from '@/lib/actions/debts';
import { calculateDebtAmortization } from '@/lib/wealth-projection';
import { createMockAccount, createMockDebt, createMockInvestment, createMockSnapshot, createMockReceivable } from '@/test/mocks';
import type { ReceivableDetail } from '@/types';
import { EntityListDrawer } from './entity-list-drawer';

vi.mock('@/lib/actions/accounts', () => ({ getCashAccountDetails: vi.fn(), updateAccount: vi.fn() }));
vi.mock('@/lib/actions/debts', () => ({ getDebtDetails: vi.fn(), updateDebt: vi.fn() }));
vi.mock('@/lib/actions/investments', () => ({ getInvestmentDetails: vi.fn(), updateInvestmentAccount: vi.fn() }));
vi.mock('@/lib/wealth-projection', async importOriginal => {
    const actual = await importOriginal<typeof import('@/lib/wealth-projection')>();
    return { ...actual, calculateDebtAmortization: vi.fn(actual.calculateDebtAmortization) };
});
vi.mock('@/lib/actions/receivables', () => ({
    createReceivable: vi.fn(),
    createRepayment: vi.fn(),
    deleteReceivable: vi.fn(),
    deleteRepayment: vi.fn(),
    getReceivableDetails: vi.fn(),
    updateReceivable: vi.fn(),
}));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => undefined }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/hooks/use-undo-toast', () => ({ useUndoToast: () => vi.fn() }));

const currentMonth = getCurrentYearMonth();
const startDate = addMonths(currentMonth, -2);
const openingMonth = addMonths(currentMonth, -1);
const receivable: ReceivableDetail = {
    ...createMockReceivable({
        id: 'loan', name: 'Loan to Alex', initialPrincipal: 1_000, currentBalance: 500, startDate,
        description: 'Old description', note: 'Old note', expectedMonthlyRepayment: 100,
        hasInterest: true, annualInterestRate: 5,
    }),
    hasCheckIns: true,
    openingMonth,
    repayments: [],
};

function renderDrawer(visible = true) {
    return (
        <ThemeProvider>
            <EntityListDrawer category="receivables" visible={visible} onClose={vi.fn()} />
        </ThemeProvider>
    );
}

function changeNumber(input: HTMLElement, value: string) {
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getReceivableDetails).mockResolvedValue({ success: true, data: [receivable] });
});

describe('receivables in EntityListDrawer', () => {
    it('offers retry on first load and preserves the last balance on refresh failure', async () => {
        const getDetails = vi.mocked(getReceivableDetails);
        getDetails.mockResolvedValueOnce({ success: false, error: 'Could not load' });
        const { rerender } = render(renderDrawer());
        const firstRetry = await screen.findByRole('button', { name: 'Retry' });
        expect(screen.queryByText('No receivables yet')).not.toBeInTheDocument();
        fireEvent.click(firstRetry);

        const balance = `${formatCurrency(500, 'EUR')} remaining · Based on the ${formatYearMonth(openingMonth)} check-in`;
        expect(await screen.findByText(balance)).toBeInTheDocument();
        getDetails.mockResolvedValueOnce({ success: false, error: 'Could not refresh' });
        rerender(renderDrawer(false));
        rerender(renderDrawer());

        expect(await screen.findByText(/Showing what loaded last/)).toBeInTheDocument();
        expect(screen.getByText(balance)).toBeInTheDocument();
        expect(getDetails).toHaveBeenCalledTimes(3);
    });

    it('records from the labeled action and keeps a historical repayment draft on save failure', async () => {
        vi.mocked(createRepayment).mockResolvedValue({ success: false, error: 'This receivable changed. Please try again.' });
        render(renderDrawer());
        fireEvent.click(await screen.findByRole('button', { name: 'Record repayment for Loan to Alex' }));

        const month = await screen.findByLabelText('Month received');
        expect(month).toHaveAttribute('min', startDate);
        expect(month).toHaveAttribute('max', currentMonth);
        fireEvent.change(month, { target: { value: startDate } });
        expect(screen.getByText(/This repayment will appear in history/)).toBeInTheDocument();

        const amount = screen.getByLabelText('Amount Received');
        changeNumber(amount, '150');
        const description = screen.getByLabelText('Description (optional)');
        fireEvent.change(description, { target: { value: 'Bank transfer' } });
        fireEvent.click(screen.getByRole('button', { name: 'Record repayment' }));

        expect(await screen.findByRole('alert')).toHaveTextContent('This receivable changed');
        expect(createRepayment).toHaveBeenCalledWith('loan', { date: startDate, currency: 'EUR', amount: 150, description: 'Bank transfer' });
        expect(month).toHaveValue(startDate);
        expect(amount).toHaveDisplayValue(/150,00/);
        expect(description).toHaveValue('Bank transfer');
    });

    it('locks currency with check-in history and explicitly clears optional edit values', async () => {
        vi.mocked(updateReceivable).mockResolvedValue({ success: true, data: receivable });
        render(renderDrawer());
        fireEvent.click(await screen.findByRole('button', { name: 'Edit Loan to Alex' }));
        expect(await screen.findByLabelText('Currency')).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Description (optional)'), { target: { value: '' } });
        fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '' } });
        changeNumber(screen.getByLabelText('Expected Monthly Repayment'), '');
        fireEvent.click(screen.getByRole('checkbox', { name: 'Earns Interest' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

        await waitFor(() => expect(updateReceivable).toHaveBeenCalledWith('loan', expect.objectContaining({
            description: '', note: '', expectedMonthlyRepayment: 0, hasInterest: false, annualInterestRate: 0,
        })));
    });

    it('refreshes a receivable balance and currency lock without losing an open name edit', async () => {
        vi.mocked(getReceivableDetails).mockResolvedValueOnce({ success: true, data: [
            { ...receivable, hasCheckIns: false, openingMonth: null, currentBalance: 1000 },
        ] });
        vi.mocked(updateReceivable).mockResolvedValue({ success: true });
        render(renderDrawer());
        fireEvent.click(await screen.findByRole('button', { name: 'Edit Loan to Alex' }));
        fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Shared deposit' } });
        expect(screen.getByLabelText('Currency')).toBeEnabled();
        await act(async () => notifyDataChanged());
        await waitFor(() => expect(screen.getByLabelText('Currency')).toBeDisabled());
        expect(screen.getByRole('dialog', { name: 'Edit Receivable' })).toHaveTextContent(
            `${formatCurrency(500, 'EUR')} remaining · Based on the ${formatYearMonth(openingMonth)} check-in`,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(updateReceivable).toHaveBeenCalledWith('loan', { name: 'Shared deposit' }));
    });

    it('only offers to record a repayment for a started, active receivable', async () => {
        const futureMonth = addMonths(currentMonth, 1);
        vi.mocked(getReceivableDetails).mockResolvedValue({ success: true, data: [
            { ...receivable, startDate: futureMonth, openingMonth: null, hasCheckIns: false },
            { ...receivable, id: 'archived-loan', name: 'Loan to Sam', isArchived: true },
        ] });
        render(renderDrawer());
        expect(await screen.findByText(`Starts ${formatYearMonth(futureMonth)}`)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /record repayment/i })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
        expect(screen.getByText('Loan to Sam')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /record repayment/i })).not.toBeInTheDocument();
    });
});

describe('direct entity creation', () => {
    it.each([
        ['cash', 'New Account'],
        ['investments', 'New Investment'],
        ['receivables', 'New Receivable'],
        ['debts', 'New Debt'],
    ] as const)('opens the %s form without a list', async (category, title) => {
        const close = vi.fn();
        const refresh = vi.fn();
        render(<ThemeProvider><EntityListDrawer category={category} visible createOnly onClose={close} onRefresh={refresh} /></ThemeProvider>);
        expect(await screen.findByRole('dialog', { name: title })).toBeVisible();
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        expect(getReceivableDetails).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(close).toHaveBeenCalledOnce();
        expect(refresh).not.toHaveBeenCalled();
    });

    it('sends one pending mutation, keeps a rejected draft and refreshes only on success', async () => {
        const close = vi.fn();
        const refresh = vi.fn();
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof createReceivable>>>();
        vi.mocked(createReceivable).mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ success: true, data: receivable });
        render(<ThemeProvider><EntityListDrawer category="receivables" visible createOnly onClose={close} onRefresh={refresh} /></ThemeProvider>);
        const name = await screen.findByLabelText('Name');
        fireEvent.change(name, { target: { value: 'Deposit' } });
        changeNumber(screen.getByLabelText('Original amount owed'), '180');
        const submit = screen.getByRole('button', { name: 'Create Receivable' });
        fireEvent.click(submit);
        fireEvent.click(submit);
        await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled());
        expect(screen.queryByRole('button', { name: 'Close dialog' })).not.toBeInTheDocument();
        expect(createReceivable).toHaveBeenCalledOnce();
        pending.resolve({ success: false, error: 'Could not save your balance.' });
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not save your balance.');
        expect(name).toHaveValue('Deposit');
        expect(close).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Create Receivable' }));
        await waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(createReceivable).toHaveBeenCalledTimes(2);
        expect(refresh).toHaveBeenCalledOnce();
        expect(getReceivableDetails).not.toHaveBeenCalled();
    });
});

describe('scoped entity lists', () => {
    const cash = {
        ...createMockAccount({ id: 'cash', name: 'Everyday', startingBalance: 900 }),
        latestSnapshotMonth: currentMonth,
        balance: { amount: 0, asOf: currentMonth, source: 'check-in' as const },
    };
    const list = (category: 'cash' | 'debts' | 'investments', editEntityId?: string) =>
        <ThemeProvider><EntityListDrawer category={category} visible editEntityId={editEntityId} onClose={vi.fn()} /></ThemeProvider>;

    it('never substitutes starting cash for a failed read and preserves the last complete balance', async () => {
        vi.mocked(getCashAccountDetails)
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ success: true, data: [cash] })
            .mockResolvedValueOnce({ success: false });
        render(list('cash'));
        const retry = await screen.findByRole('button', { name: 'Retry' });
        expect(screen.queryByText(/No cash accounts yet/i)).not.toBeInTheDocument();
        fireEvent.click(retry);
        const expected = `${formatCurrency(0, 'EUR')} · Check-in, ${formatYearMonth(currentMonth)}`;
        expect(await screen.findByText(expected)).toBeVisible();
        await act(async () => notifyDataChanged());
        expect(await screen.findByText(/Showing what loaded last/)).toBeVisible();
        expect(screen.getByText(expected)).toBeVisible();
        expect(getCashAccountDetails).toHaveBeenCalledTimes(3);
    });

    it('keeps the edit draft while refreshing the underlying list', async () => {
        vi.mocked(getCashAccountDetails)
            .mockResolvedValueOnce({ success: true, data: [cash] })
            .mockResolvedValueOnce({ success: true, data: [{ ...cash, name: 'Updated elsewhere' }] });
        render(list('cash', 'cash'));
        const input = await screen.findByLabelText('Account Name');
        fireEvent.change(input, { target: { value: 'Unsaved name' } });
        await act(async () => notifyDataChanged());
        await waitFor(() => expect(getCashAccountDetails).toHaveBeenCalledTimes(2));
        expect(input).toHaveValue('Unsaved name');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByRole('button', { name: 'Edit Updated elsewhere' })).toBeVisible();
        expect(screen.queryByLabelText('Account Name')).not.toBeInTheDocument();
    });

    it('saves only the rename when a new cash opening arrives while editing', async () => {
        const original = {
            ...cash, startingDate: startDate, latestSnapshotMonth: null,
            balance: { amount: 900, asOf: startDate, source: 'starting' as const },
        };
        vi.mocked(getCashAccountDetails)
            .mockResolvedValueOnce({ success: true, data: [original] })
            .mockResolvedValue({ success: true, data: [{ ...cash, startingDate: startDate, startingBalance: 0 }] });
        vi.mocked(updateAccount).mockResolvedValue({ success: true });
        render(list('cash', cash.id));
        fireEvent.change(await screen.findByLabelText('Account Name'), { target: { value: 'Shared bills' } });
        expect(screen.getByLabelText('Starting Balance')).toBeEnabled();
        await act(async () => notifyDataChanged());
        await waitFor(() => expect(getCashAccountDetails).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(updateAccount).toHaveBeenCalledWith(cash.id, { name: 'Shared bills' }));
    });

    it('keeps the edited cash amount visible until the user accepts a newer opening', async () => {
        const original = {
            ...cash, startingDate: startDate, latestSnapshotMonth: null,
            balance: { amount: 900, asOf: startDate, source: 'starting' as const },
        };
        vi.mocked(getCashAccountDetails)
            .mockResolvedValueOnce({ success: true, data: [original] })
            .mockResolvedValue({ success: true, data: [{ ...cash, startingDate: startDate, startingBalance: 0 }] });
        vi.mocked(updateAccount).mockResolvedValue({ success: true });
        render(list('cash', cash.id));
        fireEvent.change(await screen.findByLabelText('Account Name'), { target: { value: 'My bank' } });
        changeNumber(screen.getByLabelText('Starting Balance'), '750');
        await act(async () => notifyDataChanged());
        const keep = await screen.findByRole('button', { name: 'Keep recorded balance' });
        expect(screen.getByLabelText('Starting Balance')).toHaveDisplayValue(/750,00/);
        expect(screen.getByLabelText('Currency')).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Keep the recorded balance');
        expect(updateAccount).not.toHaveBeenCalled();
        fireEvent.click(keep);
        expect(screen.queryByLabelText('Starting Balance')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(updateAccount).toHaveBeenCalledWith(cash.id, { name: 'My bank' }));
    });

    it('distinguishes a checked investment from its starting valuation and preserves untouched precision', async () => {
        const fund = {
            ...createMockInvestment({ id: 'fund', startingValuation: 1000.125, valuationDate: startDate,
                currentValuation: 1300, annualGrowthRate: 4.125 }),
            latestOpening: { yearMonth: openingMonth, actualBalance: 1300 }, contributions: [],
        };
        vi.mocked(getInvestmentDetails).mockResolvedValue({ success: true, data: [fund] });
        vi.mocked(updateInvestmentAccount).mockResolvedValue({ success: true });
        render(list('investments', fund.id));
        fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Index fund' } });
        for (const label of ['Expected Annual Growth Rate', 'Starting Valuation']) {
            const field = screen.getByLabelText(label);
            fireEvent.focus(field);
            fireEvent.blur(field);
        }
        expect(screen.getByLabelText('Starting Valuation')).toHaveDisplayValue(/1\s?000,125/);
        expect(screen.getByLabelText('Expected Annual Growth Rate')).toHaveDisplayValue('4,125');
        expect(screen.getByText(/Latest check-in/)).toHaveTextContent(formatYearMonth(openingMonth));
        expect(screen.getByLabelText('Currency')).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(updateInvestmentAccount).toHaveBeenCalledWith('fund', { name: 'Index fund' }));
    });

    it('can rename a paid-off debt without sending a zero principal or changing any terms', async () => {
        const debt = {
            ...createMockDebt({ id: 'debt', name: 'Loan', initialPrincipal: 0, startDate }),
            extraPayments: [], referenceRates: [], principalBase: 900,
            latestSnapshot: createMockSnapshot({ entityType: 'debt', entityId: 'debt', yearMonth: currentMonth, actualBalance: 0 }),
        };
        vi.mocked(getDebtDetails).mockResolvedValue({ success: true, data: [debt] });
        vi.mocked(updateDebt).mockResolvedValue({ success: true });
        render(list('debts', 'debt'));
        fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Paid loan' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(updateDebt).toHaveBeenCalledWith('debt', { name: 'Paid loan' }));
    });

    it('retries a searched investment and explains an unavailable hit after a successful read', async () => {
        vi.mocked(getInvestmentDetails).mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({
            success: true,
            data: [{ ...createMockInvestment({ name: 'Other portfolio', currentValuation: 0 }), contributions: [], latestOpening: null }],
        });
        render(list('investments', 'missing'));
        const retry = await screen.findByRole('button', { name: 'Retry' });
        expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
        fireEvent.click(retry);
        expect(await screen.findByText(/no longer available/)).toBeVisible();
        expect(screen.getByText('Other portfolio')).toBeVisible();
        expect(screen.getByText(/% annual/)).toHaveTextContent(formatCurrency(0, 'EUR').replace(/\s/g, ' '));
        expect(getCashAccountDetails).not.toHaveBeenCalled();
    });

    it('discards late results from a different category', async () => {
        const first = Promise.withResolvers<Awaited<ReturnType<typeof getCashAccountDetails>>>();
        vi.mocked(getCashAccountDetails).mockReturnValueOnce(first.promise);
        vi.mocked(getDebtDetails).mockResolvedValue({ success: true, data: [] });
        const view = render(list('cash'));
        await waitFor(() => expect(getCashAccountDetails).toHaveBeenCalledOnce());
        view.rerender(list('debts'));
        await act(async () => first.resolve({ success: true, data: [cash] }));
        expect(await screen.findByText('No debts yet')).toBeVisible();
        expect(screen.queryByText('Everyday')).not.toBeInTheDocument();
    });

    it('does no amortization for collapsed Advanced debts and respects a confirmed zero', async () => {
        const debt = {
            ...createMockDebt({ id: 'debt', name: 'Loan', initialPrincipal: 250, startDate }),
            extraPayments: [], referenceRates: [], principalBase: 900,
            latestSnapshot: createMockSnapshot({ entityType: 'debt', entityId: 'debt', yearMonth: currentMonth, actualBalance: 0 }),
        };
        vi.mocked(getDebtDetails).mockResolvedValue({ success: true, data: [
            debt, { ...debt, id: 'other', name: 'Other loan', latestSnapshot: null },
        ] });
        render(list('debts'));
        const expand = await screen.findByRole('button', { name: 'Show Details for Loan' });
        expect(calculateDebtAmortization).not.toHaveBeenCalled();
        fireEvent.click(expand);
        expect(calculateDebtAmortization).toHaveBeenCalledOnce();
        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
        expect(screen.getByText(/remaining of/)).toHaveTextContent(
            `${formatCurrency(0, 'EUR')} remaining of ${formatCurrency(900, 'EUR')}`,
        );
        expect(document.getElementById(expand.getAttribute('aria-controls')!)).toContainElement(screen.getByRole('progressbar'));
        expect(getDebtDetails).toHaveBeenCalledOnce();
    });
});
