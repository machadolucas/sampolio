// @vitest-environment jsdom
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import type { OnboardingBankAccount } from '@/lib/actions/onboarding';
import { OnboardingWizard } from './onboarding-wizard';

const h = vi.hoisted(() => ({ bank: vi.fn(), createAccount: vi.fn(), createItem: vi.fn(), link: vi.fn(), banks: vi.fn(), complete: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ setDisplayMode: vi.fn() }) }));
vi.mock('@/components/providers/toast-provider', () => { const toast = { error: vi.fn(), success: vi.fn() }; return { useToast: () => toast }; });
vi.mock('@/lib/actions/onboarding', () => ({ getOnboardingBank: h.bank }));
vi.mock('@/lib/actions/accounts', () => ({ createAccount: h.createAccount }));
vi.mock('@/lib/actions/recurring', () => ({ createRecurringItem: h.createItem }));
vi.mock('@/lib/actions/salary', () => ({ createSalaryConfig: vi.fn() }));
vi.mock('@/lib/actions/user-preferences', () => ({ completeOnboarding: h.complete, getUserPreferences: async () => ({ success: true, data: {} }) }));
vi.mock('@/lib/actions/bank', () => ({ updateBankAccountLink: h.link, listBankAspsps: h.banks, startBankConnection: vi.fn() }));

const account: OnboardingBankAccount = {
  connectionId: 'conn', linkId: 'link', bankName: 'Synthetic Bank', label: 'Everyday', currency: 'EUR', balance: 1234,
  suggestions: [
    { key: 'income:employer', name: 'Employer', type: 'income', amount: 2500, category: 'Salary', monthsSeen: [], dayOfMonth: 15 },
    { key: 'expense:gym', name: 'Gym', type: 'expense', amount: 30, category: null, monthsSeen: [], dayOfMonth: 3 },
  ],
};
const show = () => renderWithProviders(<OnboardingWizard visible onComplete={() => {}} />);

beforeEach(() => {
  vi.clearAllMocks();
  h.createAccount.mockResolvedValue({ success: true, data: { id: 'acc' } });
  h.createItem.mockResolvedValue({ success: true });
  h.link.mockResolvedValue({ success: true });
  h.banks.mockResolvedValue({ success: true, data: [{ name: 'Synthetic Bank', country: 'FI' }] });
});
afterEach(cleanup);

it('goes on from the bank after connecting, with only what the user keeps', async () => {
  h.bank.mockResolvedValue({ success: true, data: { configured: true, accounts: [account] } });
  show();
  expect(await screen.findByText(/what your bank shows/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('checkbox', { name: /Gym/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByText(/all set/)).toBeInTheDocument();
  expect(h.createAccount).toHaveBeenCalledWith(expect.objectContaining({ name: 'Everyday', startingBalance: 1234 }));
  expect(h.link).toHaveBeenCalledWith('conn', 'link', { linkedFinancialAccountId: 'acc' });
  expect(h.createItem.mock.calls.map(([, item]) => item.name)).toEqual(['Employer']);
});

it('offers the bank only where bank sync is set up', async () => {
  h.bank.mockResolvedValue({ success: true, data: { configured: true, accounts: [] } });
  const { unmount } = show();
  await userEvent.click(await screen.findByRole('button', { name: 'Connect my bank' }));
  expect(await screen.findByRole('button', { name: 'Continue to bank' })).toBeInTheDocument();
  unmount();

  h.bank.mockResolvedValue({ success: true, data: { configured: false, accounts: [] } });
  show();
  await waitFor(() => expect(h.bank).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button', { name: 'Connect my bank' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Get started' }));
  expect(screen.getByRole('heading', { name: /first cash account/ })).toBeInTheDocument();
});
