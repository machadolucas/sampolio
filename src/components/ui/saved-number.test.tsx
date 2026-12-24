// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SavedNumber } from './saved-number';

afterEach(cleanup);

describe('SavedNumber', () => {
  it('saves once with the finished number, not once per digit', async () => {
    const onSave = vi.fn();
    render(<SavedNumber aria-label="Limit" value={null} onSave={onSave} />);
    await userEvent.type(screen.getByLabelText('Limit'), '5000');
    expect(onSave).not.toHaveBeenCalled();
    await userEvent.tab();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(5000);
  });

  it('saves on Enter, once', async () => {
    const onSave = vi.fn();
    render(<SavedNumber aria-label="Due day" value={null} min={1} max={31} onSave={onSave} />);
    await userEvent.type(screen.getByLabelText('Due day'), '15{Enter}');
    expect(onSave.mock.calls).toEqual([[15]]);
  });

  it('does not save when nothing changed', async () => {
    const onSave = vi.fn();
    render(<SavedNumber aria-label="Due day" value={15} onSave={onSave} />);
    await userEvent.click(screen.getByLabelText('Due day'));
    await userEvent.tab();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('can be cleared', async () => {
    const onSave = vi.fn();
    render(<SavedNumber aria-label="Due day" value={15} onSave={onSave} />);
    await userEvent.clear(screen.getByLabelText('Due day'));
    await userEvent.tab();
    expect(onSave.mock.calls).toEqual([[null]]);
  });

  it('shows a value that was stored elsewhere', () => {
    const view = render(<SavedNumber aria-label="Closing day" value={null} onSave={vi.fn()} />);
    view.rerender(<SavedNumber aria-label="Closing day" value={20} onSave={vi.fn()} />);
    expect((screen.getByLabelText('Closing day') as HTMLInputElement).value).toBe('20');
  });
});
