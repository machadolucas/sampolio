'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/**
 * Deep link to one card: `?goal=<id>` scrolls to `[data-highlight-id="<id>"]`,
 * flashes it and drops the parameter. `ready` turns true once the cards are on
 * screen. The calling page needs a Suspense boundary (`useSearchParams`).
 */
export function useHighlightParam(name: string, ready: boolean): void {
  const id = useSearchParams().get(name);
  const router = useRouter();
  const pathname = usePathname();
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (!id) {
      handled.current = null;
      return;
    }
    if (!ready || handled.current === id) return;
    const frame = requestAnimationFrame(() => {
      handled.current = id;
      const card = document.querySelector<HTMLElement>(`[data-highlight-id="${CSS.escape(id)}"]`);
      if (card) {
        card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.add('flash-highlight');
        setTimeout(() => card.classList.remove('flash-highlight'), 2000);
      }
      router.replace(pathname, { scroll: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [id, ready, router, pathname]);
}
