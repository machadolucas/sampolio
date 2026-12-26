// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatCents } from '@/lib/constants';
import type { SplitExpenseItem, SplitGroup, SplitPayment } from '@/types';
import { GroupPeriodCard } from './group-period-card';

const { useUserProfiles } = vi.hoisted(() => ({ useUserProfiles: vi.fn(() => ({})) }));
vi.mock('@/lib/hooks/use-user-profiles', () => ({ useUserProfiles }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => undefined }));

afterEach(() => {
  cleanup();
  useUserProfiles.mockClear();
});

const through = '2026-07-30';
const timestamp = `${through}T12:00:00.000Z`;
const group: SplitGroup = {
  id: 'group', name: 'Flat', currency: 'EUR', isArchived: false, recurrenceRules: [],
  members: [{ userId: 'alex', name: 'Alex', email: 'alex@example.com', role: 'owner' }],
  createdBy: 'alex', updatedBy: 'alex', createdAt: timestamp, updatedAt: timestamp,
};
const row = {
  groupId: group.id, currency: group.currency, source: 'manual' as const,
  date: through, createdAt: timestamp, updatedAt: timestamp, createdByUserId: 'alex',
  netByUserId: {},
};

function expense(category: string, amountCents: number, paidBy?: SplitExpenseItem['paidBy']): SplitExpenseItem {
  return { ...row, kind: 'expense', id: category, title: `Purchase ${category}`, category, amountCents, paidBy };
}

it('shows unknown and former payers and retains exact amounts for categories beyond the treemap limit', () => {
  const expenses = [
    expense('Rent', 1000, [{ userId: 'alex', amountCents: 500 }, { userId: 'departed', amountCents: 500 }]),
    ...['Travel', 'Food', 'Utilities', 'Phone', 'Books'].map((category, i) => expense(category, 500 - i * 100)),
    { ...expense('Future', 10000), date: '2026-07-31' },
  ];
  render(<GroupPeriodCard group={group} expenses={expenses} through={through} myUserId="alex" onOpenExpense={vi.fn()} />);

  const payerChart = screen.getByRole('img', { name: /You 20%, Payer unknown 60%, Former members 20%/ });
  expect(payerChart).toBeTruthy();
  expect(useUserProfiles).toHaveBeenLastCalledWith(['alex']);
  const books = screen.getAllByText('Books').find((label) => label.closest('li'));
  expect(within(books!.closest('li')!).getByText(formatCents(100, 'EUR'))).toBeTruthy();
  expect(screen.queryByText('Future')).toBeNull();
});

it('shows a payment-only window as activity', () => {
  const payment: SplitPayment = {
    ...row, kind: 'payment', id: 'settled', fromUserId: 'sam', toUserId: 'alex', amountCents: 1000,
  };
  render(<GroupPeriodCard group={group} expenses={[payment]} through={through} myUserId="alex" onOpenExpense={vi.fn()} />);

  expect(screen.getByText(`Settle-up payments ${formatCents(1000, 'EUR')}`)).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();
});
