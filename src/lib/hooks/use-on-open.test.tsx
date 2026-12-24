// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useOnOpen } from './use-on-open';

function setup(initial: { visible: boolean; id?: string | null }) {
  const onOpen = vi.fn();
  // A new callback per render, as components pass one that closes over fresh props.
  const view = renderHook(({ visible, id }) => useOnOpen(visible, () => onOpen(), id), { initialProps: initial });
  return { onOpen, view };
}

describe('useOnOpen', () => {
  it('does nothing while closed and runs once on opening', () => {
    const { onOpen, view } = setup({ visible: false });
    expect(onOpen).not.toHaveBeenCalled();
    view.rerender({ visible: true });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('does not run again when refreshed data re-renders the open dialog', () => {
    const { onOpen, view } = setup({ visible: true, id: 'goal-1' });
    view.rerender({ visible: true, id: 'goal-1' });
    view.rerender({ visible: true, id: 'goal-1' });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('runs again after closing and reopening', () => {
    const { onOpen, view } = setup({ visible: true });
    view.rerender({ visible: false });
    view.rerender({ visible: true });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('runs again when the open dialog switches to another record', () => {
    const { onOpen, view } = setup({ visible: true, id: 'goal-1' });
    view.rerender({ visible: true, id: 'goal-2' });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('calls the latest callback', () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = renderHook(({ visible, cb }) => useOnOpen(visible, cb), {
      initialProps: { visible: false, cb: first },
    });
    view.rerender({ visible: true, cb: second });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
