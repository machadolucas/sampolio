'use client';

import { useEffect, useRef } from 'react';

/**
 * Run `onOpen` once each time a dialog opens, and again only if it switches to
 * a different record (`recordId`) while open.
 *
 * Forms must load their initial values this way instead of listing the source
 * objects as effect deps: every data refresh (returning to the app, another
 * tab, a live event) hands dialogs new arrays and objects with the same
 * content, and re-running the reset would wipe what the user is typing.
 */
export function useOnOpen(visible: boolean, onOpen: () => void, recordId?: string | null): void {
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });
  const openedFor = useRef<{ recordId: string | null } | null>(null);
  useEffect(() => {
    if (!visible) {
      openedFor.current = null;
      return;
    }
    const id = recordId ?? null;
    if (openedFor.current && openedFor.current.recordId === id) return;
    openedFor.current = { recordId: id };
    onOpenRef.current();
  }, [visible, recordId]);
}
