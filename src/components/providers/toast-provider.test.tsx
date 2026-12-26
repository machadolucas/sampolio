// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Dialog } from '../ui/dialog';
import { ToastProvider, useToast } from './toast-provider';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function Trigger() {
  const toast = useToast();
  const [first] = useState(toast);
  return (
    <>
      <button
        type="button"
        onClick={() =>
          toast.show([
            { severity: 'success', summary: 'Short notice', life: 100 },
            { severity: 'warn', summary: 'Keep this notice', sticky: true },
          ])
        }
      >
        Notify
      </button>
      <output>{first === toast ? 'Stable API' : 'Changed API'}</output>
    </>
  );
}
describe('global toast facade', () => {
  it('renders message arrays, keeps its API stable and retains sticky notices', async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Notify' }));
    expect(screen.getByText('Short notice')).toBeInTheDocument();
    expect(screen.getByText('Keep this notice')).toBeInTheDocument();
    expect(screen.getByText('Stable API')).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('Short notice')).not.toBeInTheDocument();
    expect(screen.getByText('Keep this notice')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Dismiss notification'));
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    expect(screen.queryByText('Keep this notice')).not.toBeInTheDocument();
  });
});

it.each([true, false])('only pauses for hover on a device with a hovering pointer (touch only: %s)', async (touchOnly) => {
  vi.useFakeTimers();
  const media = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    query === '(hover: none)' ? { ...media(query), matches: touchOnly } : media(query));
  render(<ToastProvider><Trigger /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Notify' }));
  const notice = screen.getByText('Short notice');
  fireEvent.mouseEnter(notice);
  fireEvent.mouseMove(notice);
  await act(async () => vi.advanceTimersByTime(600));
  if (touchOnly) expect(notice).not.toBeInTheDocument();
  else expect(notice).toBeVisible();
});

it('replaces only routine successes and restarts the two-second lifetime', async () => {
  vi.useFakeTimers();
  function Notices() {
    const toast = useToast();
    return (
      <>
        <button onClick={() => {
          toast.show({ severity: 'success', summary: 'Goal reached', life: 5000 });
          toast.error('Could not refresh');
          toast.success('Created investment', 'Older detail');
        }}>First save</button>
        <button onClick={() => toast.success('Investment updated')}>Second save</button>
      </>
    );
  }
  render(<ToastProvider><Notices /></ToastProvider>);
  const notices = screen.getByRole('region', { name: 'Notifications' });
  fireEvent.click(screen.getByRole('button', { name: 'First save' }));
  await act(async () => vi.advanceTimersByTime(1500));
  fireEvent.click(screen.getByRole('button', { name: 'Second save' }));
  expect(notices).not.toHaveTextContent('Created investment');
  expect(notices).not.toHaveTextContent('Older detail');
  expect(notices).toHaveTextContent('Goal reached');
  expect(notices).toHaveTextContent('Could not refresh');
  await act(async () => vi.advanceTimersByTime(1000));
  expect(notices).toHaveTextContent('Investment updated');
  await act(async () => vi.advanceTimersByTime(1250));
  expect(notices).not.toHaveTextContent('Investment updated');
  expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh');
});

it('clears only earlier routine success when a dialog opens', async () => {
  function FormOpener() {
    const toast = useToast();
    const [open, setOpen] = useState(false);
    const [description, setDescription] = useState('');
    return (
      <>
        <button onClick={() => {
          toast.show({ severity: 'warn', summary: 'Import note', sticky: true });
          toast.show({ severity: 'success', summary: 'Goal deleted', action: { label: 'Undo', onClick: () => {} } });
          toast.error('Could not refresh');
          toast.success('Investment saved');
          setOpen(true);
        }}>Open entry</button>
        <Dialog header="Add expense" visible={open} onHide={() => setOpen(false)}>
          <input aria-label="Description" value={description} onChange={(event) => setDescription(event.target.value)} />
          <button onClick={() => {
            toast.success('Expense added');
            setDescription('');
          }}>Save and add another</button>
        </Dialog>
      </>
    );
  }
  render(<ToastProvider><FormOpener /></ToastProvider>);
  const notices = screen.getByRole('region', { name: 'Notifications' });
  fireEvent.click(screen.getByRole('button', { name: 'Open entry' }));
  await waitFor(() => expect(notices).not.toHaveTextContent('Investment saved'));
  expect(notices).toHaveTextContent('Import note');
  expect(notices).toHaveTextContent('Could not refresh');
  expect(notices).toHaveTextContent('Goal deleted');
  const input = screen.getByRole('textbox', { name: 'Description' });
  fireEvent.change(input, { target: { value: 'Lunch' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save and add another' }));
  expect(notices).toHaveTextContent('Expense added');
  fireEvent.change(input, { target: { value: 'Coffee' } });
  expect(notices).toHaveTextContent('Expense added');
});

it('runs each follow-up once even when clicked twice before removal', async () => {
  const undoFirst = vi.fn();
  const undoSecond = vi.fn();
  function Deleter() {
    const toast = useToast();
    return <button type="button" onClick={() => toast.show([
      { severity: 'success', summary: 'First goal deleted', action: { label: 'Undo', onClick: undoFirst } },
      { severity: 'success', summary: 'Second goal deleted', action: { label: 'Undo', onClick: undoSecond } },
    ])}>Delete</button>;
  }
  render(<ToastProvider><Deleter /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const first = screen.getByRole('dialog', { name: 'First goal deleted' });
  const undo = within(first).getByRole<HTMLButtonElement>('button', { name: 'Undo' });
  act(() => {
    undo.click();
    undo.click();
  });
  expect(undoFirst).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(first).not.toBeInTheDocument());
  const second = screen.getByRole('dialog', { name: 'Second goal deleted' });
  fireEvent.click(within(second).getByRole('button', { name: 'Undo' }));
  expect(undoSecond).toHaveBeenCalledTimes(1);
});

it('reaches and invokes Undo from the keyboard notification shortcut', async () => {
  const undo = vi.fn();
  function Deleter() {
    const toast = useToast();
    return <button onClick={() => toast.show({
      severity: 'success',
      summary: 'Goal deleted',
      action: { label: 'Undo', onClick: undo },
    })}>Delete</button>;
  }
  const user = userEvent.setup();
  render(<ToastProvider><Deleter /></ToastProvider>);
  const remove = screen.getByRole('button', { name: 'Delete' });
  await user.tab();
  expect(remove).toHaveFocus();
  await user.keyboard('{Enter}{F6}');
  expect(screen.getByRole('region', { name: 'Notifications' })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('dialog', { name: 'Goal deleted' })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(undo).toHaveBeenCalledTimes(1);
  expect(remove).toHaveFocus();
});
