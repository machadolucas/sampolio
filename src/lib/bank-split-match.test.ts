import { describe, it, expect } from 'vitest';
import {
  findSplitDuplicateCandidates,
  getBankRepaymentCandidate,
  matchTransactionsToSplits,
  splitCandidateFromExpense,
  upsertSplitCandidate,
  type BankTxForMatch,
} from './bank-split-match';
import type { SplitExpense, SplitLinkCandidate } from '@/types';

function tx(overrides: Partial<BankTxForMatch> & { id: string }): BankTxForMatch {
  return { amount: -10, currency: 'EUR', bookingDate: '2026-07-01', ...overrides };
}

function candidate(overrides: Partial<SplitLinkCandidate> & { expenseId: string }): SplitLinkCandidate {
  return {
    groupId: 'g1',
    groupName: 'Roomies',
    title: 'Groceries',
    date: '2026-07-01',
    amountCents: 1000,
    currency: 'EUR',
    ...overrides,
  };
}

describe('duplicate candidate detection', () => {
  it('returns all exact linked rows instead of hiding a duplicate', () => {
    const t = tx({ id: 'tx1', counterpartyName: 'Corner Cafe' });
    const a = candidate({ expenseId: 'e1', title: 'Corner Cafe', bankLink: { txId: 'tx1', linkedAccountId: 'l1', ownerUserId: 'u1' } });
    const b = candidate({ expenseId: 'e2', title: 'Corner Cafe', bankLink: { txId: 'tx1', linkedAccountId: 'l1', ownerUserId: 'u1' } });
    const out = findSplitDuplicateCandidates(t, [a, b], 'g1');
    expect(out.map((x) => x.expenseId).sort()).toEqual(['e1', 'e2']);
    const match = matchTransactionsToSplits([t], [a, b]).get('tx1');
    expect(match?.related?.map((x) => x.expenseId)).toEqual(['e2']);
  });

  it('warns for an exact link even after bank amount/date drift', () => {
    const t = tx({ id: 'tx1', amount: -99, bookingDate: '2026-12-31', counterpartyName: 'Changed name' });
    const c = candidate({ expenseId: 'e1', amountCents: 1, date: '2020-01-01', bankLink: { txId: 'tx1', linkedAccountId: 'l1', ownerUserId: 'u1' } });
    expect(findSplitDuplicateCandidates(t, [c], 'g1')).toMatchObject([{ expenseId: 'e1', kind: 'linked' }]);
  });

  it('recovers a pending link when booking gives the transaction a new id', () => {
    const t = tx({ id: 'booked-id', linkedAccountId: 'l1', counterpartyName: 'UNKNOWN*CORNER CAFE', transactionDate: '2026-07-01' });
    const c = candidate({
      expenseId: 'e1', title: 'Corner Cafe', date: '2026-07-01',
      bankLink: { txId: 'pending-id', linkedAccountId: 'l1', ownerUserId: 'u1', amount: -10, counterpartyName: 'Corner Cafe' },
    });
    expect(matchTransactionsToSplits([t], [c]).get('booked-id')).toMatchObject({ kind: 'recovered', expenseId: 'e1' });
  });

  it('shows the booked twin as recovered while retaining the pending exact link', () => {
    const pending = tx({ id: 'pending-id', linkedAccountId: 'l1', status: 'pending', counterpartyName: 'Corner Cafe' });
    const booked = tx({ id: 'booked-id', linkedAccountId: 'l1', status: 'booked', counterpartyName: 'UNKNOWN*CORNER CAFE' });
    const c = candidate({
      expenseId: 'e1', title: 'Corner Cafe', date: '2026-07-01',
      bankLink: { txId: 'pending-id', linkedAccountId: 'l1', ownerUserId: 'u1', amount: -10, counterpartyName: 'Corner Cafe' },
    });
    const out = matchTransactionsToSplits([pending, booked], [c]);
    expect(out.get('pending-id')).toMatchObject({ kind: 'linked', expenseId: 'e1' });
    expect(out.get('booked-id')).toMatchObject({ kind: 'recovered', expenseId: 'e1' });
  });

  it('does not recover a link belonging to another account', () => {
    const t = tx({ id: 'booked-id', linkedAccountId: 'other', counterpartyName: 'Shop' });
    const c = candidate({ expenseId: 'e1', bankLink: { txId: 'pending-id', linkedAccountId: 'l1', ownerUserId: 'u1', amount: -10, counterpartyName: 'Shop' } });
    expect(matchTransactionsToSplits([t], [c]).size).toBe(0);
  });

  it('suggests a link whose account was disconnected, one purchase per expense and the closest booking day first', () => {
    const rows = [
      tx({ id: 'mon', linkedAccountId: 'new', bookingDate: '2026-07-06', counterpartyName: 'Corner Cafe' }),
      tx({ id: 'tue', linkedAccountId: 'new', bookingDate: '2026-07-07', counterpartyName: 'Corner Cafe' }),
      tx({ id: 'other-shop', linkedAccountId: 'new', bookingDate: '2026-07-07', counterpartyName: 'Bookshop' }),
    ];
    // The dates in Split were edited since; the bank's own day decides.
    const orphan = (expenseId: string, date: string, bookingDate: string) => candidate({
      expenseId, date,
      bankLink: { txId: `gone-${expenseId}`, ownerUserId: 'u1', amount: -10, counterpartyName: 'Corner Cafe', bookingDate },
    });
    const first = orphan('e1', '2026-07-06', '2026-07-07');
    const one = matchTransactionsToSplits(rows, [first]);
    expect([...one].map(([id, m]) => [id, m.kind, m.expenseId])).toEqual([['tue', 'recovered', 'e1']]);
    const both = matchTransactionsToSplits(rows, [first, orphan('e2', '2026-07-07', '2026-07-06')]);
    expect(Object.fromEntries([...both].map(([id, m]) => [id, m.expenseId]))).toEqual({ tue: 'e1', mon: 'e2' });
    // The save warning knows it too.
    expect(findSplitDuplicateCandidates(rows[1], [first], 'g1')).toMatchObject([{ expenseId: 'e1', kind: 'recovered' }]);
  });

  it('allows a near amount only with strong merchant affinity', () => {
    const t = tx({ id: 'tx1', amount: -10.2, counterpartyName: 'Cafe Roma' });
    const close = candidate({ expenseId: 'e1', amountCents: 1000, title: 'Cafe Roma' });
    const unrelated = candidate({ expenseId: 'e2', amountCents: 1000, title: 'Other shop' });
    expect(findSplitDuplicateCandidates(t, [close], 'g1')).toHaveLength(1);
    expect(findSplitDuplicateCandidates(t, [unrelated], 'g1')).toHaveLength(0);
  });
});

describe('bank repayment matching', () => {
  const booked = tx({ id: 'incoming', status: 'booked', linkedAccountId: 'account', ownerUserId: 'alex', amount: 35, counterpartyName: 'Sam' });
  const payment = candidate({
    expenseId: 'payment', paymentFromUserId: 'sam', amountCents: 3500,
    bankLink: { txId: 'old', status: 'pending', linkedAccountId: 'account', ownerUserId: 'alex', counterpartyName: 'Sam', amount: 35 },
  });

  it('only suggests an unlinked payment with matching cents, currency and a nearby date', () => {
    const manual = { ...payment, bankLink: undefined };
    expect(getBankRepaymentCandidate(booked, { ...manual, date: '2026-06-28' })).toBe('manual');
    expect(getBankRepaymentCandidate(booked, { ...manual, date: '2026-06-27' })).toBeNull();
    expect(getBankRepaymentCandidate(booked, { ...manual, amountCents: 3501 })).toBeNull();
    expect(getBankRepaymentCandidate(booked, { ...manual, currency: 'USD' })).toBeNull();
  });

  it('uses the pending bank date even when the original manual payment has another date', () => {
    const earlier = { ...payment, date: '2026-06-25', bankLink: { ...payment.bankLink!, transactionDate: '2026-06-28' } };
    expect(matchTransactionsToSplits([booked], [earlier]).get(booked.id)).toMatchObject({ kind: 'recovered', paymentFromUserId: 'sam' });
    expect(getBankRepaymentCandidate({ ...booked, ownerUserId: 'someone' }, earlier)).toBeNull();
    expect(getBankRepaymentCandidate({ ...booked, counterpartyName: 'Sam Lee' }, earlier)).toBeNull();
    expect(getBankRepaymentCandidate(booked, earlier, { ...booked, id: 'old' })).toBeNull();
  });

  it('flags changed amounts on the same bank id and on a possible booked replacement', () => {
    for (const id of ['old', 'replacement']) {
      const changed = { ...booked, id, amount: 36 };
      expect(getBankRepaymentCandidate(changed, payment)).toBe('amount-changed');
      expect(matchTransactionsToSplits([changed], [payment]).get(id)?.kind).toBe('amount-changed');
    }
  });

  it('keeps both bank ids linked after reconnection and excludes repayments from debit suggestions', () => {
    const reconnected = { ...payment, bankLink: { ...payment.bankLink!, status: 'booked' as const, previousTxId: 'old', txId: booked.id } };
    const all = [booked, { ...booked, id: 'old', status: 'pending' as const }, { ...booked, id: 'another' }];
    const matches = matchTransactionsToSplits(all, [reconnected]);
    expect([...matches.values()].map(match => match.kind)).toEqual(['linked', 'linked']);
    expect(findSplitDuplicateCandidates({ ...booked, amount: -35 }, [payment])).toEqual([]);
  });
});

describe('repayments on a shared or disconnected account', () => {
  const incoming = tx({ id: 'incoming', status: 'booked', linkedAccountId: 'joint', amount: 35, counterpartyName: 'Alex' });
  const settlement = candidate({
    expenseId: 'payment', paymentFromUserId: 'alex', amountCents: 3500,
    bankLink: { txId: 'incoming', status: 'booked', linkedAccountId: 'joint', ownerUserId: 'alex', counterpartyName: 'Alex', amount: 35 },
  });

  it('shows one that another member received without offering it for review', () => {
    const theirs = { ...settlement, receivedByOther: true as const };
    expect(matchTransactionsToSplits([incoming], [theirs]).get('incoming')?.kind).toBe('linked');
    expect(matchTransactionsToSplits([{ ...incoming, amount: 36 }], [theirs]).get('incoming')?.kind).toBe('linked');
    expect(matchTransactionsToSplits([{ ...incoming, amount: 36 }], [settlement]).get('incoming')?.kind).toBe('amount-changed');
    const pending = { ...theirs, bankLink: { ...theirs.bankLink!, txId: 'hold', status: 'pending' as const } };
    expect(matchTransactionsToSplits([incoming], [pending]).size).toBe(0);
  });

  it('compares one from a disconnected account like a payment typed by hand', () => {
    const orphan = { ...settlement, bankLink: { ...settlement.bankLink!, txId: 'gone', linkedAccountId: undefined } };
    expect(getBankRepaymentCandidate(incoming, orphan)).toBe('manual');
    expect(getBankRepaymentCandidate({ ...incoming, amount: 36 }, orphan)).toBeNull();
    expect(matchTransactionsToSplits([incoming], [orphan]).get('incoming')?.kind).toBe('recovered');
  });
});

describe('matchTransactionsToSplits', () => {
  it('matches an explicit link by txId even with different amount/date', () => {
    const t = tx({ id: 'tx1', amount: -999, bookingDate: '2020-01-01' });
    const c = candidate({ expenseId: 'e1', amountCents: 1, date: '2099-12-31', bankLink: { txId: 'tx1', linkedAccountId: 'l1', ownerUserId: 'u1' } });
    const out = matchTransactionsToSplits([t], [c]);
    expect(out.get('tx1')).toMatchObject({ kind: 'linked', expenseId: 'e1' });
  });

  it('prefers the explicit link over a heuristic candidate that would also match', () => {
    const t = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-01' });
    const linked = candidate({ expenseId: 'e-linked', bankLink: { txId: 'tx1', linkedAccountId: 'l1', ownerUserId: 'u1' } });
    const heuristic = candidate({ expenseId: 'e-heuristic', amountCents: 1000, date: '2026-07-01' });
    const out = matchTransactionsToSplits([t], [linked, heuristic]);
    expect(out.get('tx1')).toMatchObject({ kind: 'linked', expenseId: 'e-linked' });
  });

  it('matches heuristically on exact-cents amount, including float safety', () => {
    const t = tx({ id: 'tx1', amount: -27.03, bookingDate: '2026-07-01' });
    const c = candidate({ expenseId: 'e1', amountCents: 2703, date: '2026-07-01' });
    const out = matchTransactionsToSplits([t], [c]);
    expect(out.get('tx1')).toMatchObject({ kind: 'heuristic', expenseId: 'e1' });
  });

  it('matches within ±3 days but not at ±4 days, in both directions', () => {
    const base = { amount: -10, currency: 'EUR' };
    const c = candidate({ expenseId: 'e1', amountCents: 1000, date: '2026-07-10' });

    const within = matchTransactionsToSplits(
      [tx({ id: 'earlier3', ...base, bookingDate: '2026-07-07' }), tx({ id: 'later3', ...base, bookingDate: '2026-07-13' })],
      [c],
    );
    // Only one of the two can claim the single candidate; both are within tolerance so one must match.
    expect(within.size).toBe(1);

    const outside = matchTransactionsToSplits(
      [tx({ id: 'earlier4', ...base, bookingDate: '2026-07-06' })],
      [candidate({ expenseId: 'e2', amountCents: 1000, date: '2026-07-10' })],
    );
    expect(outside.size).toBe(0);

    const outsideLater = matchTransactionsToSplits(
      [tx({ id: 'later4', ...base, bookingDate: '2026-07-14' })],
      [candidate({ expenseId: 'e3', amountCents: 1000, date: '2026-07-10' })],
    );
    expect(outsideLater.size).toBe(0);
  });

  it('never matches across a currency mismatch', () => {
    const t = tx({ id: 'tx1', amount: -10, currency: 'USD', bookingDate: '2026-07-01' });
    const c = candidate({ expenseId: 'e1', amountCents: 1000, currency: 'EUR', date: '2026-07-01' });
    expect(matchTransactionsToSplits([t], [c]).size).toBe(0);
  });

  it('never heuristically matches a positive (credit) transaction', () => {
    const t = tx({ id: 'tx1', amount: 10, bookingDate: '2026-07-01' });
    const c = candidate({ expenseId: 'e1', amountCents: 1000, date: '2026-07-01' });
    expect(matchTransactionsToSplits([t], [c]).size).toBe(0);
  });

  it('excludes a candidate explicitly linked to a different tx from heuristic matching', () => {
    const t = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-01' });
    const c = candidate({
      expenseId: 'e1',
      amountCents: 1000,
      date: '2026-07-01',
      bankLink: { txId: 'some-other-tx', linkedAccountId: 'l1', ownerUserId: 'u1' },
    });
    expect(matchTransactionsToSplits([t], [c]).size).toBe(0);
  });

  it('resolves two candidates competing for one tx by picking the closer date', () => {
    const t = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-10' });
    const near = candidate({ expenseId: 'near', amountCents: 1000, date: '2026-07-09' });
    const far = candidate({ expenseId: 'far', amountCents: 1000, date: '2026-07-12' });
    const out = matchTransactionsToSplits([t], [near, far]);
    expect(out.get('tx1')).toMatchObject({ expenseId: 'near' });
  });

  it('flags only one of two competing transactions for a single candidate', () => {
    const t1 = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-09' });
    const t2 = tx({ id: 'tx2', amount: -10, bookingDate: '2026-07-12' });
    const c = candidate({ expenseId: 'e1', amountCents: 1000, date: '2026-07-10' });
    const out = matchTransactionsToSplits([t1, t2], [c]);
    expect(out.size).toBe(1);
    expect(out.get('tx1')).toMatchObject({ expenseId: 'e1' });
    expect(out.has('tx2')).toBe(false);
  });

  it('matches on transactionDate (purchase date) when bookingDate is 4 days later, outside tolerance', () => {
    // bookingDate alone would land outside the ±3 day window; transactionDate
    // (the real purchase date) makes it an exact match.
    const t = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-05', transactionDate: '2026-07-01' });
    const c = candidate({ expenseId: 'e1', amountCents: 1000, date: '2026-07-01' });
    const out = matchTransactionsToSplits([t], [c]);
    expect(out.get('tx1')).toMatchObject({ kind: 'heuristic', expenseId: 'e1' });
  });

  it('matches a bookingDate with a time component against a plain-date candidate', () => {
    const t = tx({ id: 'tx1', amount: -10, bookingDate: '2026-07-01T09:30:00' });
    const c = candidate({ expenseId: 'e1', amountCents: 1000, date: '2026-07-01' });
    const out = matchTransactionsToSplits([t], [c]);
    expect(out.get('tx1')).toMatchObject({ kind: 'heuristic', expenseId: 'e1' });
  });

  it('returns an empty map for empty inputs', () => {
    expect(matchTransactionsToSplits([], []).size).toBe(0);
    expect(matchTransactionsToSplits([tx({ id: 'tx1' })], []).size).toBe(0);
    expect(matchTransactionsToSplits([], [candidate({ expenseId: 'e1' })]).size).toBe(0);
  });
});

describe('splitCandidateFromExpense / upsertSplitCandidate', () => {
  const created = {
    id: 'e9',
    kind: 'expense',
    groupId: 'g1',
    title: 'Dinner',
    category: 'Food',
    amountCents: 4200,
    date: '2026-07-02',
    currency: 'EUR',
    netByUserId: {},
    source: 'manual',
    createdByUserId: 'u1',
    createdAt: '2026-07-02T10:00:00.000Z',
    bankLink: {
      txId: 'tx9',
      linkedAccountId: 'l1',
      ownerUserId: 'u1',
      bookingDate: '2026-07-02',
      amount: -42,
      currency: 'EUR',
      counterpartyName: 'Corner Cafe',
      bankName: 'Test Bank',
    },
  } as unknown as SplitExpense;

  it('maps a created expense the way getMySplitLinkCandidates does', () => {
    expect(splitCandidateFromExpense(created, { id: 'g1', name: 'Roomies' })).toEqual({
      expenseId: 'e9',
      groupId: 'g1',
      groupName: 'Roomies',
      title: 'Dinner',
      date: '2026-07-02',
      amountCents: 4200,
      currency: 'EUR',
      bankLink: {
        txId: 'tx9',
        linkedAccountId: 'l1',
        ownerUserId: 'u1',
        bookingDate: '2026-07-02',
        amount: -42,
        counterpartyName: 'Corner Cafe',
      },
    });
  });

  it('leaves bankLink undefined for manual rows and skips payments', () => {
    const manual = { ...created, bankLink: undefined } as SplitExpense;
    expect(splitCandidateFromExpense(manual, { id: 'g1', name: 'Roomies' })?.bankLink).toBeUndefined();
    const payment = { ...manual, kind: 'payment' } as unknown as SplitExpense;
    expect(splitCandidateFromExpense(payment, { id: 'g1', name: 'Roomies' })).toBeNull();
  });

  it('makes the new candidate flag its transaction as linked', () => {
    const c = splitCandidateFromExpense(created, { id: 'g1', name: 'Roomies' })!;
    const t = tx({ id: 'tx9', amount: -42 });
    expect(matchTransactionsToSplits([t], upsertSplitCandidate([], c)).get('tx9')).toMatchObject({ kind: 'linked', expenseId: 'e9' });
  });

  it('upserts by expenseId without mutating the input', () => {
    const a = candidate({ expenseId: 'e1', title: 'Old' });
    const b = candidate({ expenseId: 'e2' });
    const list = [a, b];
    const replaced = upsertSplitCandidate(list, candidate({ expenseId: 'e1', title: 'New' }));
    expect(replaced.map((c) => c.title)).toEqual(['New', 'Groceries']);
    expect(list[0].title).toBe('Old');
    const appended = upsertSplitCandidate(list, candidate({ expenseId: 'e3' }));
    expect(appended.map((c) => c.expenseId)).toEqual(['e1', 'e2', 'e3']);
    expect(list).toHaveLength(2);
  });
});
