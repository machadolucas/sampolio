// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BankPage from '@/app/(dashboard)/bank/page';
import { renderWithProviders } from '@/test/render';
import { formatDateTime } from '@/lib/constants';
import { DEMO_MODE_STORAGE_KEY, setDemoMask } from '@/lib/demo-mode';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import type { SpendingEntry } from '@/lib/spending';
import type { SubscriptionRow } from '@/lib/actions/spending';
import type { BankConnection, BankTransaction } from '@/types';

const h = vi.hoisted(() => ({
  show: vi.fn(), removeRule: vi.fn(), params: '', replace: vi.fn(), push: vi.fn(), openDrawer: vi.fn(), info: vi.fn(), success: vi.fn(),
  pageData: vi.fn(), ledger: vi.fn(), spending: vi.fn(), subscriptions: vi.fn(), categorize: vi.fn(), error: vi.fn(), addToBudget: vi.fn(),
}));
const router = { replace: h.replace, push: h.push };
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams(h.params) }));
// Loads the real view, but no canvas chart.
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense, createElement } = await import('react');
  return {
    default: (load: () => Promise<React.ComponentType>) => {
      if (load.toString().includes('charts/')) return () => null;
      const View = lazy(async () => ({ default: await load() }));
      return (props: object) => createElement(Suspense, { fallback: null }, createElement(View, props));
    },
  };
});
vi.mock('@/components/layout/app-layout', async () => {
  const { useDeviceBoolean } = await import('@/lib/hooks/use-device-boolean');
  return {
    useAppContext: () => ({
      demoMasked: useDeviceBoolean(DEMO_MODE_STORAGE_KEY, '1')[0],
      openDrawer: h.openDrawer,
    }),
  };
});
vi.mock('@/components/providers/toast-provider', () => {
  const toast = { show: h.show, success: h.success, error: h.error, info: h.info };
  return { useToast: () => toast };
});
vi.mock('@/lib/actions/bank-page', () => ({ getBankPageData: h.pageData, getBankLedger: h.ledger }));
vi.mock('@/lib/actions/bank', () => ({ refreshBankConnection: vi.fn(), reconnectBankConnection: vi.fn() }));
vi.mock('@/lib/actions/spending', () => ({
  getSpendingData: h.spending, getSubscriptions: h.subscriptions, categorizeTransaction: h.categorize, removeMerchantRule: h.removeRule,
}));
vi.mock('@/lib/actions/budgets', () => ({ addTransactionToBudget: h.addToBudget }));
vi.mock('@/lib/actions/recurring', () => ({ createRecurringItem: vi.fn() }));
vi.mock('@/lib/actions/user-preferences', () => ({ updateBankAccountOrder: vi.fn() }));
vi.mock('@/lib/actions/split-groups', () => ({
  confirmSplitBankLink: vi.fn(), getMySplitLinkCandidates: vi.fn(), getSplitExpenseExists: vi.fn(),
}));
vi.mock('@/components/split/quick-add-split-modal', () => ({ QuickAddSplitModal: () => null }));
vi.mock('@/components/split/bank-repayment-dialog', () => ({ BankRepaymentDialog: () => null }));

const month = getCurrentYearMonth();
const tx = (id: string, linkedAccountId: string, counterpartyName: string, amount = -10): BankTransaction => ({
  id, linkedAccountId, dedupKey: id, bookingDate: `${month}-02`, amount, currency: 'EUR', status: 'booked', counterpartyName, firstSeenAt: '', lastSeenAt: '',
});
const connection = {
  id: 'conn', userId: 'alex', aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active', psuType: 'personal', createdAt: '', updatedAt: '',
  linkedAccounts: [
    { id: 'daily', connectionId: 'conn', accountUid: 'a', currency: 'EUR', accountRole: 'cash', name: 'Daily', lastBalance: 100 },
    { id: 'visa', connectionId: 'conn', accountUid: 'b', currency: 'EUR', accountRole: 'credit-card', name: 'Visa', lastBalance: -5 },
  ],
} satisfies BankConnection;
const rows: Record<string, BankTransaction[]> = {
  daily: [tx('t1', 'daily', 'Alepa'), tx('t2', 'daily', 'Employer', 2000)],
  visa: [tx('t3', 'visa', 'Bookshop')],
};
rows.all = [...rows.daily, ...rows.visa];
const ledgerOf = (linkId: string) => ({ linkId, transactions: rows[linkId], splitCandidates: [] });

beforeEach(() => {
  vi.clearAllMocks();
  h.params = '';
  Element.prototype.scrollIntoView = vi.fn();
  // The phone layout; a missing IntersectionObserver would break its paging.
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener() {}, removeEventListener() {} }));
  h.pageData.mockImplementation(async (linkId: string | null) => ({
    success: true, data: { connections: [connection], suggestions: [], budgets: [], ledger: ledgerOf(linkId && rows[linkId] ? linkId : 'daily') },
  }));
  h.ledger.mockImplementation(async (linkId: string) => ({ success: true, data: ledgerOf(linkId) }));
});
afterEach(() => {
  cleanup();
  setDemoMask(false);
  localStorage.removeItem(DEMO_MODE_STORAGE_KEY);
  vi.unstubAllGlobals();
});

describe('transactions', () => {
  it('distinguishes a transaction refresh with an unavailable balance from a complete refresh', async () => {
    const { refreshBankConnection } = await import('@/lib/actions/bank');
    const run = {
      id: 'run', connectionId: 'conn', trigger: 'manual' as const, startedAt: '2026-01-01', status: 'ok' as const,
      psuPresent: true, perAccount: [{ linkedAccountId: 'daily', balanceFetched: false, txAdded: 1, txUpdated: 0 }],
    };
    vi.mocked(refreshBankConnection).mockResolvedValueOnce({ success: true, data: run }).mockResolvedValueOnce({
      success: true, data: { ...run, perAccount: [{ ...run.perAccount[0], balanceFetched: true }] },
    });
    const user = userEvent.setup();
    renderWithProviders(<BankPage />);
    await screen.findByText('Alepa');
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    await user.click(refresh);
    await waitFor(() => expect(h.info).toHaveBeenCalledWith('Transactions refreshed', expect.stringContaining('balances were unavailable')));
    expect(h.success).not.toHaveBeenCalled();
    await user.click(refresh);
    await waitFor(() => expect(h.success).toHaveBeenCalledWith('Up to date', expect.any(String)));
  });

  it('shows when the selected account balance was fetched', async () => {
    const timestamp = '2026-01-02T10:00:00.000Z';
    h.pageData.mockResolvedValueOnce({ success: true, data: {
      connections: [{ ...connection, linkedAccounts: [
        { ...connection.linkedAccounts[0], lastBalanceAt: timestamp, lastSyncedAt: timestamp },
      ] }],
      suggestions: [], budgets: [], ledger: ledgerOf('daily'),
    } });
    renderWithProviders(<BankPage />);

    expect(await screen.findByText(`Account last synced ${formatDateTime(timestamp)} (balance fetched)`))
      .toBeInTheDocument();
  });

  it('updates desktop ledger amounts in place while the column controls are in use', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    renderWithProviders(<BankPage />);

    const table = await screen.findByRole('table');
    const scrollViewport = table.closest<HTMLElement>('[data-slot="table-scroll"]')!;
    scrollViewport.scrollTop = 42;
    const amount = within(table).getByText('−€10,00');
    await userEvent.click(screen.getByRole('button', { name: 'Choose optional columns' }));
    const date = screen.getByRole('checkbox', { name: 'Date' });
    await userEvent.click(date);
    expect(date).toHaveFocus();
    expect(date).not.toBeChecked();
    expect(within(table).queryByRole('columnheader', { name: 'Date' })).not.toBeInTheDocument();

    function toggleDemo(on: boolean) {
      act(() => {
        setDemoMask(on);
        localStorage.setItem(DEMO_MODE_STORAGE_KEY, on ? '1' : '0');
        window.dispatchEvent(new StorageEvent('storage', { key: DEMO_MODE_STORAGE_KEY }));
      });
    }

    toggleDemo(true);
    expect(amount).toHaveTextContent('−€✱✱✱,✱✱');
    expect(screen.getByRole('table')).toBe(table);
    expect(scrollViewport.scrollTop).toBe(42);
    expect(date).toHaveFocus();
    expect(date).not.toBeChecked();
    expect(within(table).queryByRole('columnheader', { name: 'Date' })).not.toBeInTheDocument();

    toggleDemo(false);
    expect(amount).toHaveTextContent('−€10,00');
    expect(date).toHaveFocus();
  });

  it('loads the page and the first account in one request, others when chosen', async () => {
    renderWithProviders(<BankPage />);
    expect(await screen.findByText('Alepa')).toBeInTheDocument();
    expect(h.pageData).toHaveBeenCalledTimes(1);
    expect(h.ledger).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /Visa/ }));
    expect(await screen.findByText('Bookshop')).toBeInTheDocument();
    expect(h.ledger).toHaveBeenCalledExactlyOnceWith('visa');
    expect(h.replace).toHaveBeenLastCalledWith('/bank?account=visa', { scroll: false });
  });

  it('searches every account and leads to the right one', async () => {
    renderWithProviders(<BankPage />);
    await screen.findByText('Alepa');
    await userEvent.click(screen.getByRole('button', { name: 'All accounts' }));
    await screen.findByText('Bookshop');
    await userEvent.type(screen.getByRole('textbox', { name: 'Search transactions' }), 'book');
    expect(screen.getByRole('status')).toHaveTextContent('1 of 3 transactions match');
    expect(h.replace).toHaveBeenLastCalledWith('/bank?account=all', { scroll: false }); // never the search text
    await userEvent.click(screen.getByRole('button', { name: 'Open in Visa' }));
    expect(h.push).toHaveBeenCalledWith('/bank?account=visa&tx=t3', { scroll: false });
  });

  const splitOf = (txId: string, linkedAccountId: string) => ({
    expenseId: `split-${txId}`, groupId: 'home', groupName: 'Home', title: 'Books', date: `${month}-02`, amountCents: 1000, currency: 'EUR',
    bankLink: { txId, linkedAccountId, ownerUserId: 'alex' },
  });

  it('says what is already split in the view of all accounts too', async () => {
    h.ledger.mockImplementation(async (linkId: string) => ({ success: true, data: { ...ledgerOf(linkId), splitCandidates: [splitOf('t3', 'visa')] } }));
    renderWithProviders(<BankPage />);
    await screen.findByText('Alepa');
    await userEvent.click(screen.getByRole('button', { name: 'All accounts' }));
    await userEvent.click(await screen.findByRole('button', { name: 'split' }));
    expect(h.push).toHaveBeenCalledWith(`/split/home?expense=split-t3&month=${month}`, { scroll: false });
  });

  it('admits when it could not check what is split, instead of showing nothing', async () => {
    h.pageData.mockResolvedValue({ success: true, data: { connections: [connection], suggestions: [], budgets: [], ledger: { ...ledgerOf('daily'), splitCandidates: null } } });
    h.ledger.mockResolvedValue({ success: true, data: { ...ledgerOf('daily'), splitCandidates: [splitOf('t1', 'daily')] } });
    renderWithProviders(<BankPage />);
    expect(await screen.findByText(/Couldn't load which purchases are already split/)).toBeInTheDocument();
    expect(screen.getByText('Alepa')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'split' })).toBeInTheDocument();
    expect(screen.queryByText(/already split\./)).not.toBeInTheDocument();
  });

  it('checks an account again when it is opened after a change elsewhere', async () => {
    renderWithProviders(<BankPage />);
    await screen.findByText('Alepa');
    await userEvent.click(screen.getByRole('button', { name: /Visa/ }));
    await screen.findByText('Bookshop');
    await act(async () => { notifyDataChanged(); });
    await waitFor(() => expect(h.pageData).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: /Daily/ }));
    await waitFor(() => expect(h.ledger).toHaveBeenLastCalledWith('daily'));
  });

  it('filters by direction', async () => {
    renderWithProviders(<BankPage />);
    await screen.findByText('Alepa');
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    await userEvent.click(screen.getByRole('button', { name: 'Money in' }));
    expect(screen.getByText('Employer')).toBeInTheDocument();
    expect(screen.queryByText('Alepa')).not.toBeInTheDocument();
  });

  it('adds a payment to the budget of its month, and shows where it already is', async () => {
    const budget = (id: string, name: string, over = {}) => ({ id, name, currency: 'EUR', startMonth: '2020-01', endMonth: '2020-02', txIds: [], ...over });
    h.addToBudget.mockResolvedValue({ success: true });
    h.pageData.mockResolvedValue({ success: true, data: {
      connections: [connection], suggestions: [], ledger: ledgerOf('daily'),
      budgets: [budget('old', 'Old trip'), budget('now', 'Cabin', { startMonth: month, endMonth: month }), budget('usd', 'Dollars', { currency: 'USD' })],
    } });
    const { unmount } = renderWithProviders(<BankPage />);
    await userEvent.click(await screen.findByRole('button', { name: /details for Alepa/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to a budget' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Add' }));
    expect(h.addToBudget).toHaveBeenCalledWith({ budgetId: 'now', category: 'Food', linkedAccountId: 'daily', txId: 't1' });
    unmount();

    h.pageData.mockResolvedValue({ success: true, data: { connections: [connection], suggestions: [], ledger: ledgerOf('daily'), budgets: [budget('now', 'Cabin', { txIds: ['t1'] })] } });
    renderWithProviders(<BankPage />);
    await userEvent.click(await screen.findByRole('button', { name: /details for Alepa/ }));
    await userEvent.click(screen.getByRole('button', { name: 'In Cabin' }));
    expect(h.push).toHaveBeenCalledWith('/budgets/now');
  });

  it('falls back to a real account when the link points to one that is gone', async () => {
    h.params = 'account=removed';
    renderWithProviders(<BankPage />);
    expect(await screen.findByText('Alepa')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Daily/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('offers a retry instead of "no bank" when loading fails', async () => {
    h.pageData.mockResolvedValueOnce({ success: false, error: 'x' });
    renderWithProviders(<BankPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Alepa')).toBeInTheDocument();
    expect(screen.queryByText('No bank connected yet')).not.toBeInTheDocument();
  });
});

const entry = (id: string, merchant: string, category: string, amount: number, over: Partial<SpendingEntry> = {}): SpendingEntry => ({
  txId: id, linkedAccountId: 'visa', accountLabel: 'Visa', date: `${month}-02`, month, merchant, merchantKey: merchant.toLowerCase(),
  amount, currency: 'EUR', category, source: 'guess', isPending: false, ...over,
});

describe('spending', () => {
  const show = async (entries: SpendingEntry[]) => {
    h.params = 'view=spending';
    h.spending.mockResolvedValue({ success: true, data: { entries, rules: [], categories: ['Food & Groceries', 'Pets'], hasBank: true } });
    renderWithProviders(<BankPage />);
    await screen.findByText('You spent so far');
  };
  const total = () => screen.getByText('You spent so far').nextElementSibling!.textContent!.replace(/\s/g, ' ');

  it('counts only the viewer\'s share of split purchases until told otherwise', async () => {
    localStorage.clear();
    await show([entry('a', 'Alepa', 'Food & Groceries', 100, { myShare: 40 }), entry('b', 'Zoo', 'Pets', 10)]);
    expect(total()).toMatch(/50,00/);
    await userEvent.click(screen.getByRole('switch', { name: /my share/ }));
    expect(total()).toMatch(/110,00/);
  });

  it('goes from a category to its shops and purchases, and sorts a shop again', async () => {
    h.categorize.mockResolvedValue({ success: true, data: { merchantName: 'Zoo' } });
    await show([entry('a', 'Alepa', 'Food & Groceries', 100), entry('b', 'Zoo', 'Pets', 10)]);
    await userEvent.click(screen.getByRole('button', { name: /^Pets/ }));
    expect(screen.queryByText('Alepa')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Zoo/ }));
    await userEvent.click(screen.getByRole('button', { name: /Change category of Zoo/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change category' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.categorize).toHaveBeenCalledWith({ linkedAccountId: 'visa', txId: 'b', category: 'Pets', applyToShop: true }));
  });

  it('shows the full and shared amounts and limits a generic bank label to one purchase', async () => {
    h.categorize.mockResolvedValue({ success: true, data: { merchantName: 'Card' } });
    await show([entry('a', 'Card', 'Pets', 100, { myShare: 40, unidentifiedMerchant: true })]);
    await userEvent.click(screen.getByRole('button', { name: /^Pets/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Card/ }));
    await userEvent.click(screen.getByRole('button', { name: /Change category of Card/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change category' });
    expect(dialog).toHaveTextContent(/€100,00.*Your share €40,00/);
    expect(dialog).toHaveTextContent('Only this purchase will change');
    expect(dialog).not.toHaveTextContent('All at this shop');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(h.categorize).toHaveBeenCalledWith({ linkedAccountId: 'visa', txId: 'a', category: 'Pets', applyToShop: false });
  });

  const rule = { id: 'saved', merchantKey: 'zoo', merchantName: 'Zoo', category: 'Pets', updatedAt: '2026-03-01' };

  it('offers Undo for rules even after the last disconnect', async () => {
    const data = { connections: [], ledger: null, suggestions: [], budgets: [], savedRules: [rule] };
    h.pageData.mockResolvedValueOnce({ success: true, data }).mockResolvedValue({ success: true, data: { ...data, savedRules: [] } });
    h.removeRule.mockResolvedValueOnce({ success: true, data: { undoId: 'undo-id' } });
    renderWithProviders(<BankPage />);
    await userEvent.click(await screen.findByText('Shops you sorted (1)'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove rule for Zoo, Pets' }));
    expect(h.removeRule).toHaveBeenCalledWith('saved', { merchantKey: 'zoo', category: 'Pets', updatedAt: rule.updatedAt });
    expect(h.show).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({ label: 'Undo' }) }));
    await waitFor(() => expect(screen.queryByText('Shops you sorted (1)')).not.toBeInTheDocument());
    expect(screen.getByText('No bank connected yet')).toBeInTheDocument();
  });

  it('reloads a stale rule on an empty ledger before letting the user try again', async () => {
    h.params = 'view=spending';
    const data = { entries: [], rules: [rule], categories: ['Education', 'Pets'], hasBank: true };
    h.spending.mockResolvedValueOnce({ success: true, data })
      .mockResolvedValue({ success: true, data: { ...data, rules: [{ ...rule, category: 'Education' }] } });
    h.removeRule.mockResolvedValueOnce({ success: false, error: 'Rule changed' });
    renderWithProviders(<BankPage />);
    await userEvent.click(await screen.findByText('Shops you sorted (1)'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove rule for Zoo, Pets' }));
    expect(h.error).toHaveBeenCalledWith("Couldn't remove the rule", 'Rule changed');
    expect(await screen.findByRole('button', { name: 'Remove rule for Zoo, Education' })).toBeVisible();
    expect(h.show).not.toHaveBeenCalled();
  });

  it('keeps the month in the address', async () => {
    await show([entry('a', 'Alepa', 'Food & Groceries', 100), entry('old', 'Alepa', 'Food & Groceries', 90, { month: addMonths(month, -1), date: `${addMonths(month, -1)}-05` })]);
    await userEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    expect(h.replace).toHaveBeenLastCalledWith(`/bank?view=spending&month=${addMonths(month, -1)}`, { scroll: false });
  });
});

describe('subscriptions', () => {
  const row = (merchant: string, over: Partial<SubscriptionRow> = {}): SubscriptionRow => ({
    merchantKey: merchant.toLowerCase(), merchant, category: 'Entertainment', linkedAccountId: 'visa', accountLabel: 'Visa', currency: 'EUR',
    interval: 'monthly', amount: 12, yearlyCost: 144, lastDate: `${month}-15`, nextDate: `${addMonths(month, 1)}-15`, priceChange: null,
    planItem: null, cashAccountId: 'acc', cardLinkId: 'visa', ...over,
  });

  it('opens What If for planned ones and prefills the form for the rest', async () => {
    h.params = 'view=subscriptions';
    h.subscriptions.mockResolvedValue({ success: true, data: { hasBank: true, subscriptions: [
      row('Streamflix', { planItem: { accountId: 'acc', itemId: 'item' }, priceChange: { from: 10, since: `${month}-15` } }),
      row('Newspaper'), row('Insurer', { category: 'Insurance' }),
    ] } });
    renderWithProviders(<BankPage />);
    expect(await screen.findByText(/Price went up/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Household bills' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try cancelling Streamflix' }));
    expect(h.push).toHaveBeenCalledWith('/playground?account=acc&cancel=item');
    await userEvent.click(screen.getByRole('button', { name: 'Add to plan: Newspaper' }));
    expect(h.openDrawer).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'expense', accountId: 'acc', prefill: expect.objectContaining({ name: 'Newspaper', amount: 12, frequency: 'monthly', dueDay: 15, paidByCardLinkId: 'visa' }),
    }));
  });
});
