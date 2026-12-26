// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEMO_MODE_STORAGE_KEY, setDemoMask } from '@/lib/demo-mode';
import type { FinancialAccount } from '@/types';
import { CashflowHeader } from './cashflow-header';

vi.mock('@/components/layout/app-layout', async () => {
  const { useDeviceBoolean } = await import('@/lib/hooks/use-device-boolean');
  return {
    useAppContext: () => ({
      demoMasked: useDeviceBoolean(DEMO_MODE_STORAGE_KEY, '1')[0],
    }),
  };
});
vi.mock('./month-strip', () => ({ MonthStrip: () => null }));

afterEach(() => {
  cleanup();
  setDemoMask(false);
  localStorage.removeItem(DEMO_MODE_STORAGE_KEY);
});

it('reformats the selected balance and open account options in place', async () => {
  const month = '2026-03';
  const account: FinancialAccount = {
    id: 'everyday', name: 'Everyday', userId: 'alex', currency: 'EUR',
    startingBalance: 571.42, startingDate: month, planningHorizonMonths: 12,
    isArchived: false, createdAt: '', updatedAt: '',
  };
  render(
    <CashflowHeader
      accounts={[account]}
      selectedAccountId={account.id}
      onSelectAccount={vi.fn()}
      accountBalances={new Map([[account.id, account.startingBalance]])}
      months={[month]}
      selectedMonth={month}
      onSelectMonth={vi.fn()}
      reconciledMonths={new Set()}
      actualMonths={new Set()}
      addDisabled={false}
      onAddItem={vi.fn()}
      onManageItems={vi.fn()}
    />,
  );

  const picker = screen.getByLabelText('Cash account');
  expect(picker).toHaveTextContent('€571,42');
  fireEvent.click(picker);
  const option = await screen.findByRole('option', { name: /Everyday/ });
  expect(option).toHaveTextContent('€571,42');

  act(() => {
    setDemoMask(true);
    localStorage.setItem(DEMO_MODE_STORAGE_KEY, '1');
    window.dispatchEvent(new StorageEvent('storage', { key: DEMO_MODE_STORAGE_KEY }));
  });

  expect(screen.getByLabelText('Cash account')).toBe(picker);
  expect(picker).toHaveAttribute('aria-expanded', 'true');
  expect(picker).toHaveTextContent('€✱✱✱,✱✱');
  expect(screen.getByRole('option', { name: /Everyday/ })).toHaveTextContent('€✱✱✱,✱✱');
});
