/**
 * Category conveniences shared by the item forms, the bank matching and Split
 * quick-add (pure, unit-tested). Best-effort keyword matching — a convenience
 * prefill, never authoritative.
 *
 * Matching works on whole words, not substrings: "Booking.com" is not a book,
 * "Gigantti" is not a gig, "Current" is not rent.
 */

import { ITEM_CATEGORIES } from '@/lib/constants';
import type { UserPreferences } from '@/types';

export type CategoryPreferences = Pick<UserPreferences, 'customCategories' | 'removedDefaultCategories'>;

/**
 * The categories a user can pick for income and expenses: the built-in ones
 * minus those removed in Settings, plus their own. `current` keeps the value an
 * existing item already has selectable even after it was removed.
 */
export function resolveItemCategories(prefs?: CategoryPreferences | null, current?: string | null): string[] {
  const removed = new Set(prefs?.removedDefaultCategories ?? []);
  const list = [...ITEM_CATEGORIES.filter((c) => !removed.has(c)), ...(prefs?.customCategories ?? [])];
  if (current) list.push(current);
  return [...new Set(list)];
}

export interface KeywordRule {
  category: string;
  /** Rules for one direction of money are skipped when the caller knows it is the other. */
  type?: 'income' | 'expense';
  /** Several words in a row ("bolt food") — the most specific, checked first. */
  phrases?: string[];
  /** One whole word of the name. */
  words?: string[];
  /** Distinctive parts found inside longer (Finnish compound or inflected) words. */
  stems?: string[];
  /** Word endings ("citymarket", "supermarket"), so "marketing" doesn't count. */
  endings?: string[];
}

/** Lowercase words of a name: letters and digits, everything else separates. */
export function nameWords(name: string): string[] {
  return name.toLocaleLowerCase('fi-FI').normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * The category of the first matching rule, trying the most specific kind of
 * match over ALL rules before the next one, or null.
 */
export function matchKeywordRules(
  name: string,
  rules: readonly KeywordRule[],
  type?: 'income' | 'expense'
): string | null {
  const words = nameWords(name);
  if (words.length === 0) return null;
  const line = ` ${words.join(' ')} `;
  const candidates = type ? rules.filter((r) => !r.type || r.type === type) : rules;
  const tests: ((rule: KeywordRule) => boolean)[] = [
    (r) => !!r.phrases?.some((p) => line.includes(` ${p} `)),
    (r) => !!r.words?.some((w) => words.includes(w)),
    (r) =>
      !!r.stems?.some((s) => words.some((w) => w.includes(s))) ||
      !!r.endings?.some((e) => words.some((w) => w.endsWith(e))),
  ];
  for (const test of tests) {
    const hit = candidates.find(test);
    if (hit) return hit.category;
  }
  return null;
}

// Order matters within one kind of match: "car insurance" is insurance.
const ITEM_RULES: readonly KeywordRule[] = [
  // Income
  { type: 'income', category: 'Salary', words: ['salary', 'palkka', 'wage', 'wages', 'payroll', 'paycheck'], stems: ['palkanmaks'] },
  { type: 'income', category: 'Freelance', words: ['freelance', 'freelancer', 'invoice', 'consulting', 'gig', 'gigs'] },
  { type: 'income', category: 'Investment', words: ['dividend', 'dividends', 'interest', 'osinko', 'osingot', 'korko'] },
  { type: 'income', category: 'Rental Income', phrases: ['rental income', 'rent income'], words: ['vuokratulo'] },
  { type: 'income', category: 'Reimbursement', words: ['refund', 'reimbursement', 'palautus', 'veronpalautus'] },
  // Expenses
  { type: 'expense', category: 'Insurance', phrases: ['if vahinkovakuutus', 'if p c'], words: ['insurance', 'vakuutus', 'lähitapiola', 'fennia', 'pohjantähti'], stems: ['vakuutu'] },
  { type: 'expense', category: 'Housing', phrases: ['asunto oy'], words: ['rent', 'vuokra', 'mortgage', 'housing'], stems: ['vastike'] },
  { type: 'expense', category: 'Utilities', phrases: ['gas bill', 'moi mobiili'], words: ['electric', 'electricity', 'sähkö', 'water', 'vesi', 'heating', 'internet', 'broadband', 'laajakaista', 'phone', 'puhelin', 'dna', 'elisa', 'telia', 'helen', 'caruna', 'fortum', 'vattenfall', 'oomi', 'väre', 'hsy'], stems: ['sähkö', 'energia'] },
  { type: 'expense', category: 'Healthcare', words: ['doctor', 'pharmacy', 'dentist', 'hospital', 'mehiläinen', 'pihlajalinna'], stems: ['apteek', 'lääkär', 'hammas', 'terveys'] },
  { type: 'expense', category: 'Food & Groceries', phrases: ['bolt food', 'uber eats', 'r kioski', 'espresso house'], words: ['market', 'prisma', 'lidl', 'alepa', 'sale', 'food', 'ruoka', 'ruokakauppa', 'restaurant', 'lunch', 'lounas', 'dinner', 'wolt', 'foodora', 'alko', 'sushi', 'subway', 'cafe', 'café', 'coffee', 'espresso', 'bakery'], stems: ['grocer', 'ravintol', 'pizz', 'kebab', 'burger', 'mcdonald', 'kahvil', 'leipom'], endings: ['market'] },
  { type: 'expense', category: 'Transportation', words: ['bus', 'bussi', 'train', 'juna', 'hsl', 'vr', 'metro', 'tram', 'nysse', 'fuel', 'bensa', 'diesel', 'petrol', 'parking', 'easypark', 'moovy', 'taxi', 'taksi', 'uber', 'bolt', 'car', 'auto', 'neste', 'st1', 'teboil', 'shell', 'abc', 'matkahuolto', 'onnibus'], stems: ['pysäköin'] },
  { type: 'expense', category: 'Entertainment', words: ['netflix', 'spotify', 'hbo', 'disney', 'viaplay', 'youtube', 'cinema', 'finnkino', 'game', 'games', 'steam', 'playstation', 'nintendo', 'xbox', 'concert', 'ticketmaster', 'gym', 'sali', 'fitness', 'bookbeat', 'storytel', 'audible'], stems: ['elokuva', 'kuntosal'] },
  { type: 'expense', category: 'Shopping', phrases: ['clas ohlson', 'k rauta', 'h m', 'hennes mauritz'], words: ['amazon', 'zalando', 'ikea', 'clothes', 'shopping', 'gigantti', 'tokmanni', 'puuilo', 'motonet', 'biltema', 'bauhaus', 'kirppis', 'stockmann', 'sokos', 'zara', 'jysk', 'ebay', 'etsy', 'temu'], stems: ['verkkokaup', 'kirpputor', 'vaate'] },
  { type: 'expense', category: 'Travel', phrases: ['viking line'], words: ['flight', 'flights', 'lento', 'airbnb', 'booking', 'travel', 'matka', 'finnair', 'norwegian', 'ryanair', 'tallink', 'interrail', 'expedia', 'hostel'], stems: ['hotel'] },
  { type: 'expense', category: 'Education', words: ['tuition', 'course', 'kurssi', 'school', 'koulu', 'university', 'yliopisto', 'opisto', 'book', 'books', 'kirja', 'kirjakauppa'] },
  { type: 'expense', category: 'Taxes', words: ['tax', 'taxes', 'vero', 'verohallinto'] },
  { type: 'expense', category: 'Debt Payment', phrases: ['credit payment'], words: ['loan', 'laina', 'opintolaina', 'amortization', 'lyhennys'] },
  { type: 'expense', category: 'Savings', phrases: ['investment deposit'], words: ['saving', 'savings', 'säästö', 'säästöt', 'nordnet'] },
];

/**
 * Guess an ITEM_CATEGORIES entry from an item or merchant name; null when
 * nothing matches. Pass `type` whenever the direction is known, so spending is
 * never filed under an income category (or the reverse).
 */
export function guessItemCategory(name: string, type?: 'income' | 'expense'): string | null {
  if (name.trim().length < 3) return null;
  return matchKeywordRules(name, ITEM_RULES, type);
}
