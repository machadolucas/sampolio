import { expect, it } from 'vitest';
import { lineEntityType, lineHref, searchResultHref, splitExpenseHref } from './line-links';

it('preserves same-group state and replaces only the selected entry', () => {
  const current = new URL('https://example.com/split/g?view=activity&expense=old&month=2026-02#history');
  const href = '/split/g?expense=new&month=2026-03';
  expect(searchResultHref(href, current)).toBe('/split/g?view=activity&expense=new&month=2026-03#history');
  for (const target of ['/split/other?expense=new&month=2026-03', '/split/g', '/bank?account=id&tx=new']) {
    expect(searchResultHref(target, current)).toBe(target);
  }
});

it('links computed lines to the exact entity and leaves own items to the editor', () => {
  expect(lineHref('goal', 'g1')).toBe('/goals?goal=g1');
  expect(lineHref('trip', 't1')).toBe('/budgets?trip=t1#trips');
  expect(lineHref('credit-card', 'link1')).toBe('/bank?account=link1');
  expect(lineHref('budget', 'b1')).toBe('/budgets/b1');
  expect(lineHref('recurring', 'r1')).toBeNull();
  expect(lineEntityType('recurring', 'income')).toBe('income');
  expect(lineEntityType('planned-one-off', 'expense')).toBe('planned');
  expect(lineEntityType('taxed-income', 'income')).toBe('taxed-income');
  expect(splitExpenseHref({ groupId: 'g', id: 'e', date: '2026-12-24' })).toBe('/split/g?expense=e&month=2026-12');
});
