import { describe, expect, it } from 'vitest';
import { buildMonthlyRecap, buildYearRecap, recapToOffer, type RecapInput } from './monthly-recap';
import type { SpendingEntry } from './spending';

const money = (n: number) => `${n < 0 ? '−' : ''}€${Math.round(Math.abs(n))}`;
const spend = (month: string, category: string, amount: number, merchant = category): SpendingEntry => ({
  txId: `${month}-${merchant}-${amount}`, linkedAccountId: 'l', accountLabel: 'Card', date: `${month}-10`, month, merchant,
  merchantKey: merchant.toLowerCase(), amount, currency: 'EUR', category, source: 'guess', isPending: false,
});
const usual = ['2026-08', '2026-09', '2026-10'].flatMap((m) => [spend(m, 'Food & Groceries', 400), spend(m, 'Travel', 0.01), spend(m, 'Shopping', 100)]);
const worth = (yearMonth: string, netWorth: number, estimated = false) => ({ yearMonth, netWorth, estimated });
const base = (over: Partial<RecapInput> = {}): RecapInput => ({ currency: 'EUR', worthCurrency: 'EUR', otherCurrencyCount: 0, history: [], entries: [], split: null, goals: [], money, ...over });
const card = (recap: ReturnType<typeof buildMonthlyRecap>, kind: string) => recap?.cards.find((c) => c.kind === kind);

describe('buildMonthlyRecap', () => {
  const input = base({
    history: [worth('2026-10', 1000), worth('2026-11', 1250)],
    entries: [...usual, spend('2026-11', 'Food & Groceries', 420), spend('2026-11', 'Travel', 350), spend('2026-11', 'Shopping', 95)],
    split: [{ currency: 'EUR', spentCents: 20000, paidByMeCents: 15000, unknownPaidCents: 0, netCents: 5000 }],
    goals: [{ name: 'Bike', percentComplete: 62.9 }, { name: 'Trip', percentComplete: 10 }],
  });

  it('tells five short things about the month', () => {
    const recap = buildMonthlyRecap('2026-11', input)!;
    expect(recap.title).toBe('November 2026');
    expect(recap.cards.map((c) => c.kind)).toEqual(['net-worth', 'top-category', 'surprise', 'split', 'goals']);
    expect(card(recap, 'net-worth')).toMatchObject({ headline: '+€250', tone: 'good' });
    expect(card(recap, 'top-category')).toMatchObject({ headline: 'Food & Groceries: €420', detail: "49% of categorized EUR purchases. Usually it's about €400." });
    expect(card(recap, 'surprise')).toMatchObject({ headline: 'Travel: €350 more', tone: 'bad' });
    expect(card(recap, 'split')?.detail).toBe("You paid 75% of it. At month end you were owed €50,00 net.");
    expect(card(recap, 'goals')?.headline).toBe('Bike: 62%');
  });

  it('keeps receipt currencies distinct and never guesses the payer from net balances', () => {
    const split: RecapInput['split'] = [
      { currency: 'USD', spentCents: 10000, paidByMeCents: 0, unknownPaidCents: 10000, netCents: 0 },
      { currency: 'EUR', spentCents: 2000, paidByMeCents: 1000, unknownPaidCents: 0, netCents: -1000 },
    ];
    const result = card(buildMonthlyRecap('2026-11', { ...input, split }), 'split');
    expect(result?.currencyRows).toMatchObject([
      { currency: 'USD', spent: '$100,00', detail: expect.stringContaining('Payer unknown for $100,00') },
      { currency: 'EUR', spent: '€20,00', detail: expect.stringContaining('you owed €10,00 net') },
    ]);
    const only = card(buildMonthlyRecap('2026-11', { ...input, split: split.slice(0, 1) }), 'split');
    expect(only?.headline).toBe('$100,00');
    expect(only?.detail).not.toMatch(/settled|paid 0%/i);
  });

  it('includes a balance with no spending and keeps worth separate from the spending currency', () => {
    const recap = buildMonthlyRecap('2026-11', {
      ...input, worthCurrency: 'USD',
      split: [{ currency: 'GBP', spentCents: 0, netCents: -4000, paidByMeCents: 0, unknownPaidCents: 0 }],
    });
    expect(card(recap, 'net-worth')).toMatchObject({ title: 'Net worth · USD', headline: '+$250,00' });
    expect(card(recap, 'top-category')?.headline).toContain('€420');
    expect(card(recap, 'split')).toMatchObject({ headline: 'No new expenses', detail: 'At month end you owed £40,00 net.' });
    expect(card(recap, 'goals')?.title).toBe('Goals now');
  });

  it('notices a category that went quiet, and a month without surprises', () => {
    const quiet = buildMonthlyRecap('2026-11', { ...input, entries: [...usual, spend('2026-11', 'Food & Groceries', 400)] });
    expect(card(quiet, 'surprise')).toMatchObject({ headline: 'Shopping: €100 less', tone: 'good' });
    const calm = buildMonthlyRecap('2026-11', { ...input, entries: [...usual, spend('2026-11', 'Food & Groceries', 410), spend('2026-11', 'Shopping', 90)] });
    expect(card(calm, 'surprise')?.headline).toBe('None');
  });

  it('leaves out what it cannot know instead of guessing', () => {
    const recap = buildMonthlyRecap('2026-11', { ...input, history: [worth('2026-10', 1000, true), worth('2026-11', 1250)], entries: [spend('2026-11', 'Travel', 50)] });
    expect(card(recap, 'net-worth')).toBeUndefined(); // last month was only estimated
    expect(card(recap, 'surprise')).toBeUndefined(); // no usual month to compare with
    expect(buildMonthlyRecap('2026-11', base({ goals: [{ name: 'Bike', percentComplete: 5 }] }))).toBeNull();
  });
});

describe('buildYearRecap', () => {
  const entries = [
    spend('2026-02', 'Travel', 900, 'Finnair'), spend('2026-03', 'Food & Groceries', 60, 'Prisma'),
    spend('2026-04', 'Food & Groceries', 50, 'Prisma'), spend('2026-05', 'Food & Groceries', 40, 'Prisma'),
    spend('2025-12', 'Shopping', 5000, 'Last year'), spend('2026-12', 'Shopping', 7000, 'Not yet'),
  ];

  it('sums the year up to the last finished month', () => {
    const recap = buildYearRecap(2026, '2026-11', base({ entries, history: [worth('2025-12', 1000), worth('2026-11', 4000)], goals: [{ name: 'Bike', percentComplete: 100 }] }))!;
    expect(recap.title).toBe('2026 so far');
    expect(card(recap, 'net-worth')).toMatchObject({ headline: '+€3000', detail: 'You ended November 2026 with €4000.' });
    expect(card(recap, 'top-category')?.headline).toBe('Travel: €900');
    expect(card(recap, 'favourite')).toMatchObject({ headline: 'Prisma', detail: '3 visits, €150 in total.' });
    expect(card(recap, 'biggest')).toMatchObject({ headline: '€900', detail: 'Finnair, in February 2026.' });
    expect(card(recap, 'goals')?.headline).toBe('Bike: reached!');
    expect(buildYearRecap(2026, '2026-12', base({ entries, goals: [{ name: 'Bike', percentComplete: 50 }] }))?.title).toBe('2026 in review');
  });
});

it('offers the right recap for the day', () => {
  expect(recapToOffer('2026-12-24')).toEqual({ kind: 'year', year: 2026 });
  expect(recapToOffer('2027-01-20')).toEqual({ kind: 'year', year: 2026 });
  expect(recapToOffer('2026-12-05')).toEqual({ kind: 'month', month: '2026-11' });
  expect(recapToOffer('2026-11-10')).toEqual({ kind: 'month', month: '2026-10' });
  expect(recapToOffer('2026-11-11')).toBeNull();
});
