import { describe, expect, it } from 'vitest';
import { cardChartBreakdown } from './card-chart-breakdown';

describe('card chart breakdown', () => {
  it('groups purchases with their refund when gross purchases exceed the bill', () => {
    const transactions = [{ amount: 40 }, { amount: 25 }, { amount: -10 }];
    expect(cardChartBreakdown(transactions, 55, 8)).toEqual({
      shown: [transactions[0]], rest: 15, restCount: 2,
    });
    expect(cardChartBreakdown([{ amount: 40 }, { amount: -10 }], 30, 8)).toEqual({
      shown: [], rest: 30, restCount: 2,
    });
  });

  it('includes the open-cycle forecast and nets small transactions to the cent', () => {
    expect(cardChartBreakdown([{ amount: 1.11 }, { amount: 0.2 }, { amount: -0.1 }], 2.31, 1))
      .toEqual({ shown: [{ amount: 1.11 }], rest: 1.2, restCount: 2 });
  });
});
