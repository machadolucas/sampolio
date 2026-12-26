// @vitest-environment jsdom
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfirmationOptions } from '@/components/ui/confirmation';
import type { ScenarioChangeReview } from '@/lib/scenario-utils';
import { renderWithProviders } from '@/test/render';
import { ApplyChanges } from './apply-changes';

const h = vi.hoisted(() => ({
  apply: vi.fn(),
  openDrawer: vi.fn(),
  confirm: vi.fn<(options: ConfirmationOptions) => void>(),
  success: vi.fn(),
  error: vi.fn(),
  undo: vi.fn(),
  notify: vi.fn(),
  onApplied: vi.fn(),
  onBusyChange: vi.fn(),
}));
vi.mock('@/lib/actions/scenario-apply', () => ({ applyScenarioChange: h.apply }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => ({ openDrawer: h.openDrawer }) }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ success: h.success, error: h.error }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ confirmDialog: h.confirm }));
vi.mock('@/lib/hooks/use-undo-toast', () => ({ useUndoToast: () => h.undo }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: h.notify }));

const month = '2027-01';
const account = { accountId: 'acc', currency: 'EUR', month } as const;

const recurringTarget = {
  kind: 'recurring',
  name: 'Coffee',
  updatedAt: '2026-01-03T08:00:00.000Z',
  amount: 10,
  startMonth: '2026-01',
  once: false,
} satisfies NonNullable<ScenarioChangeReview['target']>;

const cancelCoffee: ScenarioChangeReview = {
  ...account,
  mod: { type: 'remove-item', itemId: 'coffee', changeId: 'change-cancel', name: 'Coffee' },
  target: recurringTarget,
};

const changeCoffee: ScenarioChangeReview = {
  ...account,
  mod: { type: 'modify-amount', itemId: 'coffee', changeId: 'change-amount', name: 'Coffee', newAmount: 9 },
  target: recurringTarget,
};

const addRaise: ScenarioChangeReview = {
  ...account,
  mod: { type: 'add-income', changeId: 'change-raise', name: 'Raise', amount: 200, frequency: 'monthly' },
};

function show(...changes: ScenarioChangeReview[]) {
  return renderWithProviders(
    <ApplyChanges changes={changes} accountName="Alex cash" onApplied={h.onApplied} onBusyChange={h.onBusyChange} />,
  );
}

function lastConfirmation() {
  const request = h.confirm.mock.lastCall?.[0];
  expect(request).toBeDefined();
  return request!;
}

async function acceptConfirmation() {
  await act(async () => { await lastConfirmation().accept?.(); });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.apply.mockResolvedValue({ success: true, data: { undoId: null } });
});
afterEach(cleanup);

it('asks before ending a repeating item and sends the reviewed end month', async () => {
  show(cancelCoffee);
  await userEvent.click(screen.getByRole('button', { name: 'End Coffee' }));
  expect(lastConfirmation().header).toBe('End Coffee?');
  expect(lastConfirmation().message).toContain('January 2027 is the last month on Alex cash');
  expect(h.apply).not.toHaveBeenCalled();

  await act(async () => { await lastConfirmation().reject?.(); });
  expect(h.apply).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'End Coffee' }));
  await acceptConfirmation();

  expect(h.apply).toHaveBeenCalledExactlyOnceWith(cancelCoffee);
  expect(h.onApplied).toHaveBeenCalledExactlyOnceWith(cancelCoffee);
  expect(h.notify).toHaveBeenCalledOnce();
});

it('offers Undo for a removed one-off', async () => {
  const sofa: ScenarioChangeReview = {
    ...account,
    mod: { type: 'remove-item', itemId: 'sofa', changeId: 'change-sofa', name: 'Sofa' },
    target: { ...recurringTarget, kind: 'planned', name: 'Sofa', once: true, startMonth: month },
  };
  h.apply.mockResolvedValueOnce({ success: true, data: { undoId: 'undo-sofa' } });
  show(sofa);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Sofa' }));
  expect(lastConfirmation().severity).toBe('danger');
  await acceptConfirmation();

  expect(h.apply).toHaveBeenCalledExactlyOnceWith(sofa);
  expect(h.undo).toHaveBeenCalledExactlyOnceWith('Sofa', 'undo-sofa');
  expect(h.onApplied).toHaveBeenCalledExactlyOnceWith(sofa);
});

it('offers removal when a repeating item has not started yet', async () => {
  const gym: ScenarioChangeReview = {
    ...account,
    mod: { type: 'remove-item', itemId: 'gym', changeId: 'change-gym', name: 'Gym' },
    target: { ...recurringTarget, name: 'Gym', startMonth: '2027-04' },
  };
  show(gym);
  await userEvent.click(screen.getByRole('button', { name: 'Remove Gym' }));
  await acceptConfirmation();

  expect(h.apply).toHaveBeenCalledExactlyOnceWith(gym);
  expect(h.onApplied).toHaveBeenCalledExactlyOnceWith(gym);
});

it('confirms both an amount change and a new addition before writing', async () => {
  show(changeCoffee, addRaise);
  await userEvent.click(screen.getByRole('button', { name: 'Change Coffee to €9,00' }));
  expect(lastConfirmation().acceptLabel).toBe('Change amount');
  expect(h.apply).not.toHaveBeenCalled();
  await acceptConfirmation();
  expect(h.apply).toHaveBeenNthCalledWith(1, changeCoffee);

  await userEvent.click(screen.getByRole('button', { name: 'Add Raise' }));
  expect(lastConfirmation().acceptLabel).toBe('Add to plan');
  expect(h.apply).toHaveBeenCalledOnce();
  await acceptConfirmation();
  expect(h.apply).toHaveBeenNthCalledWith(2, addRaise);
  expect(h.onApplied.mock.calls).toEqual([[changeCoffee], [addRaise]]);
});

it('sends salaries to their own form', async () => {
  show({
    ...changeCoffee,
    mod: { type: 'modify-amount', itemId: 'pay', changeId: 'change-pay', name: 'Salary', newAmount: 5000 },
    target: { ...recurringTarget, name: 'Salary', salaryId: 'salary-1' },
  });
  await userEvent.click(screen.getByRole('button', { name: 'Open Salary' }));
  expect(h.openDrawer).toHaveBeenCalledWith({ mode: 'edit', entityType: 'salary', entityId: 'salary-1', accountId: 'acc' });
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.apply).not.toHaveBeenCalled();
});

it('can retry a failed write with the same reviewed change', async () => {
  let interrupt!: (reason: Error) => void;
  h.apply.mockReturnValueOnce(new Promise((_, reject) => { interrupt = reject; }));
  show(addRaise, changeCoffee);
  await userEvent.click(screen.getByRole('button', { name: 'Add Raise' }));
  act(() => { void lastConfirmation().accept?.(); });

  expect(h.onBusyChange).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: 'Change Coffee to €9,00' })).toBeDisabled();
  await act(async () => interrupt(new Error('Connection interrupted')));

  expect(h.error).toHaveBeenCalledOnce();
  expect(h.onApplied).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
  expect(h.onBusyChange).toHaveBeenLastCalledWith(false);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add Raise' })).toBeEnabled());

  await userEvent.click(screen.getByRole('button', { name: 'Add Raise' }));
  await acceptConfirmation();
  expect(h.apply.mock.calls).toEqual([[addRaise], [addRaise]]);
  expect(h.onApplied).toHaveBeenCalledExactlyOnceWith(addRaise);
});

it('surfaces a stale review without treating it as an applied change', async () => {
  const staleReview = 'This item has changed or is no longer available. Run What If again to review it.';
  h.apply.mockResolvedValueOnce({ success: false, error: staleReview });
  show(changeCoffee);
  await userEvent.click(screen.getByRole('button', { name: 'Change Coffee to €9,00' }));
  await acceptConfirmation();

  expect(h.error.mock.lastCall).toContain(staleReview);
  expect(h.onApplied).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
});

it('ignores acceptance of a deferred confirmation after the reviewed result unmounts', async () => {
  const { unmount } = show(addRaise);
  await userEvent.click(screen.getByRole('button', { name: 'Add Raise' }));
  expect(h.confirm).toHaveBeenCalledOnce();
  expect(h.apply).not.toHaveBeenCalled();

  unmount();
  await acceptConfirmation();

  expect(h.apply).not.toHaveBeenCalled();
  expect(h.onApplied).not.toHaveBeenCalled();
});
