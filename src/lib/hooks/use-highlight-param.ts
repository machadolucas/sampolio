'use client';

import { useEffect, useEffectEvent, type RefObject } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useReducedMotion } from '@/lib/hooks/use-reduced-motion';
import { replaceUrlParam } from '@/lib/hooks/use-url-param';

// Base UI also gives non-modal toasts role="dialog". Only an open popup
// should keep focus, including a destructive confirmation above a form.
export function hasOpenDialog(): boolean {
  return !!document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]');
}

// A second navigation replaces the first marker immediately, even when
// the two cards remain on the same screen.
let activeHighlight: { element: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined;

export function scrollAndHighlight(element: HTMLElement, reducedMotion: boolean): void {
  if (activeHighlight) {
    clearTimeout(activeHighlight.timer);
    activeHighlight.element.classList.remove('flash-highlight');
    if (activeHighlight.element === element) void element.offsetWidth;
  }
  element.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  element.classList.add('flash-highlight');
  const timer = setTimeout(() => {
    element.classList.remove('flash-highlight');
    activeHighlight = undefined;
  }, 2000);
  activeHighlight = { element, timer };
}

interface HighlightOptions {
  ready: boolean;
  canReportMissing?: boolean;
  container: RefObject<HTMLElement | null>;
  onMissing: () => void;
  onHighlighted?: (id: string) => void;
}

/**
 * Returns the requested card ID so the caller can reveal its section. `ready`
 * means the cards can render. A stale list may locate a card but cannot rule
 * out an absent one when `canReportMissing` is false.
 */
export function useHighlightParam(name: string, {
  ready,
  canReportMissing = true,
  container,
  onMissing,
  onHighlighted,
}: HighlightOptions): string | null {
  const searchParams = useSearchParams();
  const id = searchParams.get(name);
  const pathname = usePathname();
  const reducedMotion = useReducedMotion();
  const handleTarget = useEffectEvent((targetId: string, scope: HTMLElement) => {
    const cards = scope.querySelectorAll<HTMLElement>('[data-highlight-id]');
    const card = Array.from(cards).find((element) => element.dataset.highlightId === targetId);
    if (card) {
      scrollAndHighlight(card, reducedMotion);
      if (!hasOpenDialog()) card.focus({ preventScroll: true });
      onHighlighted?.(targetId);
    } else {
      if (!canReportMissing) return;
      onMissing();
    }
    replaceUrlParam(name, '', '');
  });

  useEffect(() => {
    if (!ready || id === null) return;
    const frame = requestAnimationFrame(() => {
      const location = new URL(window.location.href);
      if (location.pathname !== pathname || location.searchParams.get(name) !== id) return;
      const scope = container.current;
      if (scope) handleTarget(id, scope);
    });
    return () => cancelAnimationFrame(frame);
  }, [canReportMissing, container, id, name, pathname, ready, searchParams]);

  return id;
}
