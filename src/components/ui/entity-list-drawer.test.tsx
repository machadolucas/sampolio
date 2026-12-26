// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/components/providers/theme-provider';
import { createRepayment, getReceivableDetails, updateReceivable } from '@/lib/actions/receivables';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { createMockReceivable } from '@/test/mocks';
import type { ReceivableDetail } from '@/types';
import { EntityListDrawer } from './entity-list-drawer';

vi.mock('@/lib/actions/accounts', () => ({}));
vi.mock('@/lib/actions/debts', () => ({}));
vi.mock('@/lib/actions/investments', () => ({}));
vi.mock('@/lib/actions/reconciliation', () => ({}));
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
