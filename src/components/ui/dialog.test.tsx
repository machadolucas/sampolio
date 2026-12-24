// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConfirmationOptions } from './confirmation';
import { Dialog } from './dialog';

const h = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock('./confirmation', () => ({ requestConfirmation: h.confirm }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function Form({ onHide }: { onHide: () => void }) {
  const [name, setName] = useState('');
  return (
    <Dialog
      header="Edit" visible onHide={onHide} draft={{ name }}
      footer={<button onClick={onHide}>Cancel</button>}
    >
      <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
    </Dialog>
  );
}
const close = () => userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));

it('closes at once when nothing changed', async () => {
  const onHide = vi.fn();
  render(<Form onHide={onHide} />);
  await userEvent.click(screen.getByLabelText('Name'));
  await close();
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(h.confirm).not.toHaveBeenCalled();
});

it('asks before throwing typed text away, with X and Escape', async () => {
  const onHide = vi.fn();
  render(<Form onHide={onHide} />);
  await userEvent.type(screen.getByLabelText('Name'), 'Rent');
  h.confirm.mockResolvedValueOnce(false);
  await close();
  expect((h.confirm.mock.lastCall![0] as ConfirmationOptions).acceptLabel).toBe('Discard');
  expect(onHide).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Name')).toHaveValue('Rent');
  h.confirm.mockResolvedValueOnce(true);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(onHide).toHaveBeenCalledTimes(1));
});

it('notices text that arrived without a key press', async () => {
  const onHide = vi.fn();
  render(<Form onHide={onHide} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Autofilled' } });
  h.confirm.mockResolvedValueOnce(false);
  await close();
  expect(h.confirm).toHaveBeenCalledTimes(1);
});

it('does not ask when the change was taken back, or on Cancel', async () => {
  const onHide = vi.fn();
  render(<Form onHide={onHide} />);
  await userEvent.type(screen.getByLabelText('Name'), 'a{Backspace}');
  await close();
  await userEvent.type(screen.getByLabelText('Name'), 'Rent');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onHide).toHaveBeenCalledTimes(2);
  expect(h.confirm).not.toHaveBeenCalled();
});
