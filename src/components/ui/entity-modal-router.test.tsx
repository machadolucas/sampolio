// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EntityModalRouter } from './entity-modal-router';

// Stand-in for whichever lazy modal opens: one button cancels, one saves.
vi.mock('next/dynamic', () => ({
  default: () => function Modal({ onHide, onClose, onDataChange, onRefresh }: Record<string, (() => void) | undefined>) {
    return (
      <>
        <button onClick={() => (onHide ?? onClose)?.()}>Cancel</button>
        <button onClick={() => { (onDataChange ?? onRefresh)?.(); (onHide ?? onClose)?.(); }}>Save</button>
      </>
    );
  },
}));

const open = (entityType: string) => {
  const onClose = vi.fn();
  const onDataChange = vi.fn();
  render(
    <EntityModalRouter
      drawerState={{ isOpen: true, mode: 'create', entityType }}
      onClose={onClose} onDataChange={onDataChange} accounts={[]} selectedAccountId="" onAccountChange={vi.fn()}
    />,
  );
  return { onClose, onDataChange };
};

it.each(['expense', 'account'])('refreshes the app after saving a %s, never after cancelling', (entityType) => {
  const { onClose, onDataChange } = open(entityType);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onDataChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(onDataChange).toHaveBeenCalledTimes(1);
});
