import { describe, expect, it } from 'vitest';
import { detectSubscriptions, isHouseholdBill } from './subscriptions';
import type { SpendingEntry } from './spending';

const TODAY = '2026-12-24';
const charge = (merchant: string, date: string, amount: number, over: Partial<SpendingEntry> = {}): SpendingEntry => ({
  txId: `${merchant}-${date}`, linkedAccountId: 'card', accountLabel: 'Visa', date, month: date.slice(0, 7), merchant,
  merchantKey: merchant.toLowerCase(), amount, currency: 'EUR', category: 'Entertainment', source: 'guess', isPending: false, ...over,
});

describe('detectSubscriptions', () => {
  it('does not infer subscriptions from a repeated bank code without a shop name', () => {
    const unnamed = ['2026-10-15', '2026-11-15', '2026-12-15'].map((date) =>
      charge('PMNT', date, 10, { unidentifiedMerchant: true }));
    expect(detectSubscriptions(unnamed, TODAY)).toEqual([]);
  });

  it('finds monthly, quarterly and yearly charges with their yearly cost', () => {
    const found = detectSubscriptions([
      charge('Stream', '2026-10-15', 12.99), charge('Stream', '2026-11-15', 12.99), charge('Stream', '2026-12-16', 12.99),
      charge('Magazine', '2026-04-02', 30), charge('Magazine', '2026-07-01', 30), charge('Magazine', '2026-10-02', 30),
      charge('Domain', '2025-09-10', 20), charge('Domain', '2026-09-11', 20),
    ], TODAY);
    expect(found.map((s) => [s.merchant, s.interval, s.yearlyCost, s.nextDate])).toEqual([
      ['Stream', 'monthly', 155.88, '2027-01-16'], ['Magazine', 'quarterly', 120, '2027-01-02'], ['Domain', 'yearly', 20, '2027-09-11'],
    ]);
  });

  it('reports a price rise once it has happened, but not a bill that always varies', () => {
    const raised = detectSubscriptions([charge('Stream', '2026-10-15', 10), charge('Stream', '2026-11-15', 10), charge('Stream', '2026-12-15', 12)], TODAY);
    expect(raised[0]).toMatchObject({ amount: 12, priceChange: { from: 10, since: '2026-12-15' } });
    const power = detectSubscriptions([charge('Power', '2026-09-15', 50), charge('Power', '2026-10-15', 60), charge('Power', '2026-11-15', 52), charge('Power', '2026-12-15', 64)], TODAY);
    expect(power[0]).toMatchObject({ amount: 64, priceChange: null });
  });

  it('drops cancelled subscriptions and shops that are simply visited often', () => {
    expect(detectSubscriptions([charge('Gym', '2026-06-01', 40), charge('Gym', '2026-07-01', 40), charge('Gym', '2026-08-01', 40)], TODAY)).toEqual([]);
    const cafe = ['2026-10-10', '2026-10-24', '2026-11-10', '2026-11-20', '2026-12-10'].map((d) => charge('Cafe', d, 5));
    expect(detectSubscriptions(cafe, TODAY)).toEqual([]);
  });

  it('needs enough charges, and ignores refunds', () => {
    expect(detectSubscriptions([charge('New', '2026-11-15', 9), charge('New', '2026-12-15', 9)], TODAY)).toEqual([]);
    expect(detectSubscriptions([charge('Shop', '2026-12-15', -9)], TODAY)).toEqual([]);
  });

  it('keeps the same company on two cards apart', () => {
    const months = ['2026-10-15', '2026-11-15', '2026-12-15'];
    const two = [...months.map((d) => charge('Stream', d, 10)), ...months.map((d) => charge('Stream', d, 5, { linkedAccountId: 'other', accountLabel: 'Joint' }))];
    expect(detectSubscriptions(two, TODAY).map((s) => s.accountLabel)).toEqual(['Visa', 'Joint']);
  });

  it('separates household bills', () => {
    expect(isHouseholdBill({ category: 'Insurance' })).toBe(true);
    expect(isHouseholdBill({ category: 'Entertainment' })).toBe(false);
  });
});
