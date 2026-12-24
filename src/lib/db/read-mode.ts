/**
 * Lets background work reuse the cached readers. `'use cache'` functions only
 * run inside a Next.js request, so a scheduler wraps its work in
 * `withoutCache()` and every reader made with `backgroundSafe()` then goes
 * straight to the database.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// On globalThis: instrumentation and request code are separate bundles, and
// each would otherwise get its own store.
const store = ((globalThis as { __sampolioPlainReads?: AsyncLocalStorage<true> }).__sampolioPlainReads ??=
  new AsyncLocalStorage<true>());

export function withoutCache<T>(work: () => Promise<T>): Promise<T> {
  return store.run(true, work);
}

export function backgroundSafe<Args extends unknown[], T>(
  cached: (...args: Args) => Promise<T>,
  direct: (...args: Args) => Promise<T>
): (...args: Args) => Promise<T> {
  return (...args) => (store.getStore() ? direct(...args) : cached(...args));
}
