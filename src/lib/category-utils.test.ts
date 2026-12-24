import { describe, it, expect } from 'vitest';
import { guessItemCategory, resolveItemCategories } from './category-utils';
import { ITEM_CATEGORIES } from './constants';

describe('guessItemCategory', () => {
  it('maps common merchants and terms to ITEM_CATEGORIES entries', () => {
    expect(guessItemCategory('Netflix')).toBe('Entertainment');
    expect(guessItemCategory('Prisma groceries')).toBe('Food & Groceries');
    expect(guessItemCategory('Monthly salary')).toBe('Salary');
    expect(guessItemCategory('HSL day ticket')).toBe('Transportation');
    expect(guessItemCategory('Home insurance')).toBe('Insurance');
    expect(guessItemCategory('Sähkö bill')).toBe('Utilities');
  });

  it('maps common Finnish merchant names (bank counterparties) to categories', () => {
    // Mallila and Satumaa are made-up places.
    expect(guessItemCategory('NESTE MALLILA')).toBe('Transportation');
    expect(guessItemCategory('HESBURGER MALLILA')).toBe('Food & Groceries');
    expect(guessItemCategory('ALKO MALLILA')).toBe('Food & Groceries');
    expect(guessItemCategory('TOKMANNI OY')).toBe('Shopping');
    expect(guessItemCategory('PUUILO MALLILA')).toBe('Shopping');
    expect(guessItemCategory('Osto Kirpputori Satumaa')).toBe('Shopping');
    expect(guessItemCategory('HELEN OY')).toBe('Utilities');
    expect(guessItemCategory('Mehiläinen Oy')).toBe('Healthcare');
    expect(guessItemCategory('K-CITYMARKET MALLILA')).toBe('Food & Groceries');
  });

  it('only ever returns valid ITEM_CATEGORIES values', () => {
    const names = ['Netflix', 'salary', 'rent', 'vero', 'random 123', 'lento Helsinki'];
    for (const n of names) {
      const c = guessItemCategory(n);
      if (c !== null) expect(ITEM_CATEGORIES).toContain(c);
    }
  });

  it('returns null for short or unrecognized names', () => {
    expect(guessItemCategory('ab')).toBeNull();
    expect(guessItemCategory('xyzzy plugh')).toBeNull();
  });

  it('matches whole words, so a shop name that contains a keyword is not misfiled', () => {
    // Each of these was wrong while keywords matched inside words.
    expect(guessItemCategory('Gigantti Kamppi')).toBe('Shopping');
    expect(guessItemCategory('Booking.com')).toBe('Travel');
    expect(guessItemCategory('Facebook Ireland')).toBeNull();
    expect(guessItemCategory('Current Payments')).toBeNull();
    expect(guessItemCategory('Torrent')).toBeNull();
    expect(guessItemCategory('Digital Marketing Ltd')).toBeNull();
    expect(guessItemCategory('Taxfree refund desk', 'expense')).toBeNull();
  });

  it('still recognizes compound and inflected Finnish words', () => {
    expect(guessItemCategory('Yliopiston Apteekki')).toBe('Healthcare');
    expect(guessItemCategory('K-Supermarket Hertta')).toBe('Food & Groceries');
    expect(guessItemCategory('Ravintolat Oy')).toBe('Food & Groceries');
    expect(guessItemCategory('Hoitovastike 12/2026')).toBe('Housing');
    expect(guessItemCategory('Verkkokauppa.com Oyj')).toBe('Shopping');
  });

  it('prefers the most specific match', () => {
    expect(guessItemCategory('Bolt Food')).toBe('Food & Groceries');
    expect(guessItemCategory('Bolt')).toBe('Transportation');
    expect(guessItemCategory('Car insurance')).toBe('Insurance');
  });

  it('never files spending under income, or income under spending', () => {
    expect(guessItemCategory('Consulting invoice', 'income')).toBe('Freelance');
    expect(guessItemCategory('Consulting invoice', 'expense')).toBeNull();
    expect(guessItemCategory('Loan interest', 'expense')).toBe('Debt Payment');
    expect(guessItemCategory('Prisma', 'income')).toBeNull();
  });
});

describe('resolveItemCategories', () => {
  it('is the built-in list without preferences', () => {
    expect(resolveItemCategories()).toEqual(ITEM_CATEGORIES);
  });

  it('adds custom categories and drops removed ones', () => {
    const list = resolveItemCategories({ customCategories: ['Pets'], removedDefaultCategories: ['Education'] });
    expect(list).toContain('Pets');
    expect(list).not.toContain('Education');
  });

  it("keeps an existing item's category selectable after it was removed", () => {
    expect(resolveItemCategories({ removedDefaultCategories: ['Education'] }, 'Education')).toContain('Education');
    expect(resolveItemCategories(undefined, 'Salary')).toEqual(ITEM_CATEGORIES);
  });
});
