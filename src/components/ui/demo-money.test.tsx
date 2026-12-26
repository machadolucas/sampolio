// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createContext, useContext, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApplyChanges } from '@/components/playground/apply-changes';
import { ToastProvider, useToast } from '@/components/providers/toast-provider';
import { DEMO_MODE_STORAGE_KEY, setDemoMask } from '@/lib/demo-mode';
import { useDeviceBoolean } from '@/lib/hooks/use-device-boolean';
import { createMockRecurringItem } from '@/test/mocks';
import { ConfirmDialog, requestConfirmation } from './confirmation';
import { DemoMoney } from './demo-money';

const TestDemoContext = createContext(false);
vi.mock('@/components/layout/app-layout', () => ({
  useAppContext: () => ({ demoMasked: useContext(TestDemoContext) }),
}));
const updateRecurring = vi.hoisted(() => vi.fn());
vi.mock('@/lib/actions/recurring', () => ({
  createRecurringItem: vi.fn(),
  updateRecurringItem: updateRecurring,
}));
vi.mock('@/lib/actions/planned', () => ({
  createPlannedItem: vi.fn(),
  deletePlannedItem: vi.fn(),
  updatePlannedItem: vi.fn(),
}));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: vi.fn() }));

function DemoHarness({ children }: { children?: ReactNode }) {
  const [demoMasked] = useDeviceBoolean(DEMO_MODE_STORAGE_KEY, '1');
  setDemoMask(demoMasked);
  return (
    <TestDemoContext.Provider value={demoMasked}>
      <ToastProvider>
        <ConfirmDialog />
        {children}
      </ToastProvider>
    </TestDemoContext.Provider>
  );
}

function changeDemoFromAnotherTab(on: boolean) {
  const value = on ? '1' : '0';
  act(() => {
    localStorage.setItem(DEMO_MODE_STORAGE_KEY, value);
    window.dispatchEvent(new StorageEvent('storage', { key: DEMO_MODE_STORAGE_KEY, newValue: value }));
  });
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(DEMO_MODE_STORAGE_KEY);
  setDemoMask(false);
});

it('updates the accessible description of open and queued confirmations', async () => {
  render(<DemoHarness />);
  let first!: Promise<boolean>;
  let second!: Promise<boolean>;
  act(() => {
    first = requestConfirmation({
      header: 'Delete deposit?',
      message: <>Delete Savings from May 2026 (<DemoMoney amount={42.75} currency="EUR" />)?</>,
    });
    second = requestConfirmation({
      header: 'Delete repayment?',
      message: <>Delete repayment (<DemoMoney amountCents={-1425} currency="EUR" />)?</>,
    });
  });
  const dialog = screen.getByRole('alertdialog', { name: 'Delete deposit?' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  await waitFor(() => expect(cancel).toHaveFocus());
  expect(dialog).toHaveAccessibleDescription('Delete Savings from May 2026 (€42,75)?');

  changeDemoFromAnotherTab(true);
  expect(screen.getByRole('alertdialog', { name: 'Delete deposit?' })).toBe(dialog);
  expect(dialog).toHaveAccessibleDescription('Delete Savings from May 2026 (€✱✱✱,✱✱)?');
  expect(cancel).toHaveFocus();
  fireEvent.click(cancel);
  expect(await first).toBe(false);

  const queued = await screen.findByRole('alertdialog', { name: 'Delete repayment?' });
  expect(queued).toHaveAccessibleDescription('Delete repayment (−€✱✱✱,✱✱)?');
  changeDemoFromAnotherTab(false);
  expect(queued).toHaveAccessibleDescription('Delete repayment (−€14,25)?');
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  expect(await second).toBe(true);
});

it('updates visible and announced toast amounts in place and retains the follow-up action', () => {
  const retry = vi.fn();
  function Trigger() {
    const toast = useToast();
    return (
      <button type="button" onClick={() => toast.show({
        severity: 'error',
        sticky: true,
        summary: 'Save failed',
        detail: <>Savings: <DemoMoney amountCents={4275} currency="EUR" /></>,
        action: { label: 'Retry', onClick: retry },
      })}>Notify</button>
    );
  }

  render(<DemoHarness><Trigger /></DemoHarness>);
  fireEvent.click(screen.getByRole('button', { name: 'Notify' }));
  const viewport = screen.getByRole('region', { name: 'Notifications' });
  const announcement = screen.getByRole('alert');
  expect(viewport).toHaveTextContent('Savings: €42,75');
  expect(announcement).toHaveTextContent('Savings: €42,75');

  changeDemoFromAnotherTab(true);
  expect(screen.getByRole('alert')).toBe(announcement);
  expect(viewport).toHaveTextContent('Savings: €✱✱✱,✱✱');
  expect(announcement).toHaveTextContent('Savings: €✱✱✱,✱✱');
  expect(document.body).not.toHaveTextContent('€42,75');
  // Base UI keeps high-priority toast controls out of the accessibility tree
  // when its live-region announcement is active.
  const retryButton = screen.getByText('Retry');
  fireEvent.click(retryButton);
  expect(retry).toHaveBeenCalledOnce();
});

it('formats a deferred What If save using the Demo mode at completion', async () => {
  const recurring = createMockRecurringItem({ id: 'coffee', name: 'Coffee' });
  let finish!: (value: { success: true }) => void;
  updateRecurring.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  render(
    <DemoHarness>
      <ApplyChanges accountId="account" currency="EUR"
        items={{ recurring: [recurring], planned: [], salaryByItemId: {} }}
        mods={[{ type: 'modify-amount', itemId: recurring.id, newAmount: 42.75 }]}
      />
    </DemoHarness>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Change Coffee to €42,75' }));
  fireEvent.click(screen.getByRole('button', { name: 'Change amount' }));
  await waitFor(() => expect(updateRecurring).toHaveBeenCalledOnce());
  changeDemoFromAnotherTab(true);
  await act(async () => finish({ success: true }));
  const viewport = screen.getByRole('region', { name: 'Notifications' });
  expect(viewport).toHaveTextContent('Coffee is now €✱✱✱,✱✱');
  expect(document.body).not.toHaveTextContent('€42,75');
});
