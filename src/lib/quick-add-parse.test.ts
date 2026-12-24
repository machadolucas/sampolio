import { describe, expect, it } from 'vitest';
import { parseQuickAdd } from './quick-add-parse';

const NOW = '2026-12';

describe('parseQuickAdd', () => {
  it("understands the palette's own example", () => {
    expect(parseQuickAdd('add 120 groceries feb', NOW)).toEqual({
      type: 'expense', amount: 120, name: 'Groceries', yearMonth: '2027-02',
    });
  });

  it('accepts Finnish and English decimals', () => {
    expect(parseQuickAdd('add 12,50 lunch', NOW)?.amount).toBe(12.5);
    expect(parseQuickAdd('add 12.5 lunch', NOW)?.amount).toBe(12.5);
    expect(parseQuickAdd('Add €1 234,50 new sofa', NOW)).toMatchObject({ amount: 1234.5, name: 'New sofa' });
  });

  it('picks the next occurrence of a named month, this month included', () => {
    expect(parseQuickAdd('add 50 gifts dec', NOW)?.yearMonth).toBe('2026-12');
    expect(parseQuickAdd('add 50 gifts november', NOW)?.yearMonth).toBe('2027-11');
    expect(parseQuickAdd('add 50 mökki kesä', NOW)?.yearMonth).toBe('2027-06');
  });

  it('leaves the month out when none is named, and keeps a lone month-like word as the name', () => {
    expect(parseQuickAdd('add 20 phone case', NOW)).toEqual({ type: 'expense', amount: 20, name: 'Phone case' });
    expect(parseQuickAdd('add 20 may', NOW)).toEqual({ type: 'expense', amount: 20, name: 'May' });
  });

  it('recognizes income', () => {
    expect(parseQuickAdd('add 300 tax refund', NOW)?.type).toBe('income');
    expect(parseQuickAdd('add 300 tax advisor', NOW)?.type).toBe('expense');
  });

  it('ignores anything else', () => {
    for (const text of ['', 'add', 'add groceries', 'add 0 lunch', 'go to cashflow', 'add 12,505 lunch']) {
      expect(parseQuickAdd(text, NOW), text).toBeNull();
    }
  });
});
