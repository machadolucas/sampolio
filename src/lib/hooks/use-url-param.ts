'use client';

import { useCallback, useSyncExternalStore } from 'react';

const EVENT = 'sampolio-url-param';
const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify);
  window.addEventListener(EVENT, notify);
  return () => {
    window.removeEventListener('popstate', notify);
    window.removeEventListener(EVENT, notify);
  };
};

/** Replace just this view setting and keep other parameters and the fragment. */
export function replaceUrlParam(name: string, next: string, fallback: string) {
  const url = new URL(window.location.href);
  if (next === fallback) url.searchParams.delete(name);
  else url.searchParams.set(name, next);
  // Next.js keeps its router in step with the native call. It needs no state.
  window.history.replaceState(null, '', url);
  window.dispatchEvent(new Event(EVENT));
}

/**
 * View state kept in the address, so reload, Back and a copied link show the
 * same view: a tab, a month, a time range. Never put an amount, a name or a
 * search text there; addresses end up in histories and logs.
 *
 * `parse` returns null for anything it doesn't know; the fallback is left out
 * of the address. Replaces the entry, so Back still leaves the page.
 */
export function useUrlParam<T extends string>(
  name: string,
  parse: (value: string) => T | null,
  fallback: T
): [T, (value: T) => void] {
  const raw = useSyncExternalStore(subscribe, () => new URLSearchParams(window.location.search).get(name), () => null);
  const value = (raw !== null && parse(raw)) || fallback;
  const setValue = useCallback(
    (next: T) => replaceUrlParam(name, next, fallback),
    [name, fallback]
  );
  return [value, setValue];
}

/** A parser for a fixed set of values. */
export const oneOf = <T extends string>(...values: T[]) => (value: string): T | null => values.find((v) => v === value) ?? null;
