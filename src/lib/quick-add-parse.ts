/**
 * Parses the command palette's typed shortcut ("add 12,50 lunch", "add 120
 * groceries feb") into a prefill for the item form (pure, unit-tested).
 */

import type { YearMonth } from '@/types';
import { nameWords } from '@/lib/category-utils';
import { addMonths } from '@/lib/projection';

export interface QuickAddDraft {
  type: 'income' | 'expense';
  amount: number;
  name: string;
  /** Set when a month was named: its next occurrence, this month included. */
  yearMonth?: YearMonth;
}

// English and Finnish month names; any unambiguous prefix of 3+ letters counts.
const MONTHS: string[][] = [
  ['january', 'tammikuu'], ['february', 'helmikuu'], ['march', 'maaliskuu'], ['april', 'huhtikuu'],
  ['may', 'toukokuu'], ['june', 'kesäkuu'], ['july', 'heinäkuu'], ['august', 'elokuu'],
  ['september', 'syyskuu'], ['october', 'lokakuu'], ['november', 'marraskuu'], ['december', 'joulukuu'],
];
const INCOME_WORDS = new Set(['salary', 'income', 'bonus', 'refund', 'palkka', 'tulo', 'palautus']);

function monthNumber(word: string): number | null {
  const w = word.toLocaleLowerCase('fi-FI');
  if (w.length < 3) return null;
  const index = MONTHS.findIndex((names) => names.some((n) => n.startsWith(w)));
  return index < 0 ? null : index + 1;
}

/** "1 234,50", "12.5" or "€12" → a positive amount rounded to cents, else null. */
function parseAmount(text: string): number | null {
  const digits = text.replace(/[€\s\u00a0]/g, '');
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(digits)) return null;
  const value = Number(digits.replace(',', '.'));
  return value > 0 ? Math.round(value * 100) / 100 : null;
}

/** Null when the text isn't an add shortcut. `current` is this month ('YYYY-MM'). */
export function parseQuickAdd(input: string, current: YearMonth): QuickAddDraft | null {
  const match = /^add\s+(€?\s?\d{1,3}(?:[\s\u00a0]\d{3})+(?:[.,]\d{1,2})?€?|€?\s?\d+(?:[.,]\d{1,2})?€?)\s+(.+)$/i.exec(input.trim());
  if (!match) return null;
  const amount = parseAmount(match[1]);
  if (amount === null) return null;

  const words = match[2].trim().split(/\s+/);
  let yearMonth: YearMonth | undefined;
  // A lone word is the name, even if it could be a month ("add 20 may").
  const month = words.length > 1 ? monthNumber(words[words.length - 1]) : null;
  if (month !== null) {
    words.pop();
    const ahead = (month - Number(current.slice(5, 7)) + 12) % 12;
    yearMonth = addMonths(current, ahead);
  }
  const name = words.join(' ');
  return {
    type: nameWords(name).some((w) => INCOME_WORDS.has(w)) ? 'income' : 'expense',
    amount,
    name: name.charAt(0).toLocaleUpperCase('fi-FI') + name.slice(1),
    ...(yearMonth ? { yearMonth } : {}),
  };
}
