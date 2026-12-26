// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHighlightParam } from './use-highlight-param';

const { prefersReducedMotion } = vi.hoisted(() => ({ prefersReducedMotion: vi.fn(() => false) }));
vi.mock('@/lib/hooks/use-reduced-motion', () => ({ useReducedMotion: prefersReducedMotion }));
vi.mock('next/navigation', async () => {
  const { useMemo, useSyncExternalStore } = await import('react');
  return {
    usePathname: () => '/budgets',
    useSearchParams: () => {
      const query = useSyncExternalStore((listener) => {
        window.addEventListener('sampolio-url-param', listener);
        return () => window.removeEventListener('sampolio-url-param', listener);
      }, () => window.location.search);
      return useMemo(() => new URLSearchParams(query), [query]);
    },
  };
});

const scroll = vi.fn();
const onMissing = vi.fn();
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');

function View({ ready, canReportMissing }: { ready: boolean; canReportMissing?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const requested = useHighlightParam('trip', {
    ready,
    canReportMissing,
    container,
    onMissing,
    onHighlighted: (id) => { if (id === 'past-trip') setExpanded(true); },
  });
  return (
    <div ref={container}>
      <button onClick={() => setExpanded(false)}>Hide history</button>
      {ready && <div tabIndex={-1} data-highlight-id="planned-trip">Planned trip</div>}
      {ready && (expanded || requested === 'past-trip') && <div data-highlight-id="past-trip">Past trip</div>}
    </div>
  );
}

function navigate(url: string) {
  act(() => {
    window.history.pushState(null, '', url);
    window.dispatchEvent(new Event('sampolio-url-param'));
  });
}

function advance(ms = 20) {
  act(() => { vi.advanceTimersByTime(ms); });
}

it.each([
  ['toast', <div role="dialog" aria-modal="false" key="toast" />, true],
  ['editing', <div role="dialog" data-open="" key="form" />, false],
  ['confirming', <div role="alertdialog" data-open="" key="confirm" />, false],
] as const)('handles a %s while focusing a linked result', (_, overlay, focus) => {
  navigate('/budgets?trip=planned-trip');
  render(<>{overlay}<View ready /></>);
  advance();
  const card = screen.getByText('Planned trip');
  expect(document.activeElement === card).toBe(focus);
});

beforeEach(() => {
  vi.useFakeTimers();
  prefersReducedMotion.mockReturnValue(false);
  scroll.mockClear();
  onMissing.mockClear();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
  window.history.replaceState(null, '', '/budgets');
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

it('waits for the data, highlights the revealed card, and consumes only its query parameter', () => {
  navigate('/budgets?trip=past-trip&view=details#trips');
  const { rerender } = render(<View ready={false} />);
  advance();
  expect(window.location.search).toContain('trip=past-trip');
  expect(onMissing).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();

  rerender(<View ready />);
  advance();
  const card = screen.getByText('Past trip');
  expect(scroll.mock.instances).toEqual([card]);
  expect(card).toHaveClass('flash-highlight');
  expect(window.location.search).toBe('?view=details');
  expect(window.location.hash).toBe('#trips');

  fireEvent.click(screen.getByRole('button', { name: 'Hide history' }));
  expect(screen.queryByText('Past trip')).not.toBeInTheDocument();
});

it('scrolls to new results and restarts the flash when the same result is selected again', () => {
  render(<View ready />);
  navigate('/budgets?trip=planned-trip');
  advance();
  const planned = screen.getByText('Planned trip');
  advance(1000);

  navigate('/budgets?trip=past-trip');
  advance();
  const past = screen.getByText('Past trip');
  navigate('/budgets?trip=planned-trip');
  advance();
  advance(1000);
  expect(scroll.mock.instances).toEqual([planned, past, planned]);
  expect(planned).toHaveClass('flash-highlight');
  expect(past).not.toHaveClass('flash-highlight');
  expect(planned).toHaveFocus();
  advance(1000);
  expect(planned).not.toHaveClass('flash-highlight');
});

it('does not consume an old link when navigation changes before the frame runs', () => {
  navigate('/budgets?trip=missing');
  render(<View ready />);
  window.history.replaceState(null, '', '/budgets?trip=planned-trip');
  advance();
  expect(onMissing).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
  expect(window.location.search).toBe('?trip=planned-trip');
});

it('waits for a successful refresh before reporting an absent trip and honors reduced motion', () => {
  prefersReducedMotion.mockReturnValue(true);
  navigate('/budgets?trip=missing#trips');
  const { rerender } = render(<View ready canReportMissing={false} />);
  advance();
  expect(onMissing).not.toHaveBeenCalled();
  expect(window.location.search).toBe('?trip=missing');
  rerender(<View ready />);
  advance();
  expect(onMissing).toHaveBeenCalledTimes(1);
  expect(window.location.search).toBe('');
  expect(window.location.hash).toBe('#trips');

  navigate('/budgets?trip=planned-trip');
  advance();
  expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  expect(screen.getByText('Planned trip')).toHaveClass('flash-highlight');
});
