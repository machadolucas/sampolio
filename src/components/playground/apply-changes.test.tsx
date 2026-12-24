// @vitest-environment jsdom
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfirmationOptions } from '@/components/ui/confirmation';
import { formatYearMonth } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import type { ScenarioItems } from '@/lib/actions/scenario';
import type { ScenarioModification } from '@/lib/scenario-utils';
import { renderWithProviders } from '@/test/render';
import { ApplyChanges } from './apply-changes';

const h = vi.hoisted(() => ({
  createRecurring: vi.fn(), updateRecurring: vi.fn(), createPlanned: vi.fn(), updatePlanned: vi.fn(), deletePlanned: vi.fn(),
  openDrawer: vi.fn(), confirm: vi.fn(),
}));
vi.mock('@/lib/actions/recurring', () => ({ createRecurringItem: h.createRecurring, updateRecurringItem: h.updateRecurring }));
vi.mock('@/lib/actions/planned', () => ({ createPlannedItem: h.createPlanned, updatePlannedItem: h.updatePlanned, deletePlannedItem: h.deletePlanned }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ openDrawer: h.openDrawer }) }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ confirmDialog: h.confirm }));

const month = getCurrentYearMonth();
const items = {
  recurring: [
    { id: 'netflix', name: 'Netflix', type: 'expense', startDate: '2020-01' },
    { id: 'later', name: 'Gym', type: 'expense', startDate: addMonths(month, 3) },
    { id: 'pay', name: 'Salary', type: 'income', startDate: '2020-01' },
  ],
  planned: [{ id: 'sofa', name: 'Sofa', type: 'expense', kind: 'one-off', scheduledDate: month }],
  salaryByItemId: { pay: 'salary-1' },
} as unknown as ScenarioItems;
const show = (...mods: ScenarioModification[]) => renderWithProviders(<ApplyChanges accountId="acc" currency="EUR" mods={mods} items={items} />);

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of [h.createRecurring, h.updateRecurring, h.createPlanned, h.updatePlanned, h.deletePlanned]) fn.mockResolvedValue({ success: true });
  h.confirm.mockImplementation((o: ConfirmationOptions) => o.accept?.());
});
afterEach(cleanup);

it('asks before ending an item, and keeps its history', async () => {
  h.confirm.mockImplementationOnce(() => {}); // the user says no
  show({ type: 'remove-item', itemId: 'netflix', name: 'Netflix' });
  await userEvent.click(screen.getByRole('button', { name: 'End Netflix' }));
  expect(h.updateRecurring).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'End Netflix' }));
  expect(h.confirm.mock.lastCall![0].message).toContain(formatYearMonth(month));
  expect(h.updateRecurring).toHaveBeenCalledExactlyOnceWith('acc', 'netflix', { endDate: month });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled());
});

it('removes what has not happened yet', async () => {
  show({ type: 'remove-item', itemId: 'sofa' }, { type: 'remove-item', itemId: 'later' });
  await userEvent.click(screen.getByRole('button', { name: 'Remove Sofa' }));
  expect(h.deletePlanned).toHaveBeenCalledWith('acc', 'sofa');
  await userEvent.click(await screen.findByRole('button', { name: 'Remove Gym' }));
  expect(h.updateRecurring).toHaveBeenCalledWith('acc', 'later', { isActive: false });
});

it('changes an amount and adds a new item', async () => {
  show({ type: 'modify-amount', itemId: 'netflix', newAmount: 9 }, { type: 'add-income', name: 'Raise', amount: 200, frequency: 'monthly' });
  await userEvent.click(screen.getByRole('button', { name: /Change Netflix to/ }));
  expect(h.updateRecurring).toHaveBeenCalledWith('acc', 'netflix', { amount: 9 });
  await userEvent.click(await screen.findByRole('button', { name: 'Add Raise' }));
  expect(h.createRecurring).toHaveBeenCalledWith('acc', expect.objectContaining({ type: 'income', name: 'Raise', amount: 200, startDate: month }));
});

it('sends salaries to their own form', async () => {
  show({ type: 'modify-amount', itemId: 'pay', newAmount: 5000 });
  await userEvent.click(screen.getByRole('button', { name: 'Open Salary' }));
  expect(h.openDrawer).toHaveBeenCalledWith({ mode: 'edit', entityType: 'salary', entityId: 'salary-1', accountId: 'acc' });
  expect(h.updateRecurring).not.toHaveBeenCalled();
});
