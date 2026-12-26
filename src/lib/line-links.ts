/**
 * Where a forecast line lives (pure). Lines computed from another feature link
 * to that exact entity; the user's own items return null, because they open in
 * the item editor instead of on a page.
 */

import type { ProjectionLineItem } from '@/types';

export function lineHref(source: ProjectionLineItem['source'] | string, itemId: string): string | null {
  const id = encodeURIComponent(itemId);
  switch (source) {
    case 'mortgage-payment':
      return '/mortgage';
    case 'budget':
      return `/budgets/${id}`;
    case 'goal':
      return `/goals?goal=${id}`;
    case 'trip':
      return `/budgets?trip=${id}#trips`;
    case 'credit-card': // itemId is the bank account link
      return `/bank?account=${id}`;
    case 'bank-actual':
      return '/bank';
    default:
      return null;
  }
}

/** Drawer entity type of one of the user's own items. */
export function lineEntityType(source: ProjectionLineItem['source'], type: 'income' | 'expense'): string {
  if (source === 'planned-one-off' || source === 'planned-repeating') return 'planned';
  if (source === 'taxed-income' || source === 'salary') return source;
  return type;
}

export function splitExpenseHref(event: { groupId: string; id: string; date: string }): string {
  return `/split/${event.groupId}?expense=${event.id}&month=${event.date.slice(0, 7)}`;
}

/** Selecting an entry within the open group keeps its Activity/Expenses view. */
export function searchResultHref(href: string, current: URL): string {
  if (!href.startsWith('/split/')) return href;
  const link = new URL(href, current);
  if (link.pathname !== current.pathname || !link.searchParams.has('expense')) return href;
  const destination = new URL(current);
  for (const [key, value] of link.searchParams) destination.searchParams.set(key, value);
  return destination.pathname + destination.search + destination.hash;
}
