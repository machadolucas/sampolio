import { describe, it, expect } from 'vitest';
import {
  parseCsv,
  parseAmountToCents,
  parseSplitwiseCsv,
  buildNetByUserId,
  paymentParties,
} from './split-csv';

describe('parseCsv (RFC4180)', () => {
  it('handles quoted commas and "" escapes', () => {
    const rows = parseCsv('a,"b, still b","say ""hi""",d\n1,2,3,4');
    expect(rows[0]).toEqual(['a', 'b, still b', 'say "hi"', 'd']);
    expect(rows[1]).toEqual(['1', '2', '3', '4']);
  });

  it('handles CRLF and a trailing newline', () => {
    const rows = parseCsv('a,b\r\n1,2\r\n');
    expect(rows[0]).toEqual(['a', 'b']);
    expect(rows[1]).toEqual(['1', '2']);
  });
});

describe('parseAmountToCents', () => {
  it('parses dot-decimal, comma-decimal and thousands forms', () => {
    expect(parseAmountToCents('186.40')).toBe(18640);
    expect(parseAmountToCents('-93.20')).toBe(-9320);
    expect(parseAmountToCents('93,20')).toBe(9320);
    expect(parseAmountToCents('1.234,56')).toBe(123456);
    expect(parseAmountToCents('1,234.56')).toBe(123456);
    expect(parseAmountToCents('54321.07')).toBe(5432107);
    expect(parseAmountToCents('')).toBeNull();
    expect(parseAmountToCents('  ')).toBeNull();
  });
});

describe('parseSplitwiseCsv', () => {
  const csv = [
    'Date,Description,Category,Cost,Currency,Alex Rivera,Sam Chen',
    '',
    '2023-01-19,Bookshelf,Furniture,180.00,EUR,-90.00,90.00',
    '2024-01-11,"Gifts, wrapping, and cards",Gifts,50.00,EUR,-25.00,25.00',
    '2023-02-02,Alex R. paid Sam C.,Payment,240.00,EUR,240.00,-240.00',
    '2024-01-25,Total balance, , ,EUR,-600.00,600.00',
    '',
  ].join('\n');

  it('extracts member names and skips header/blank/footer rows', () => {
    const res = parseSplitwiseCsv(csv);
    expect(res.memberNames).toEqual(['Alex Rivera', 'Sam Chen']);
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(3);
  });

  it('keeps quoted-comma descriptions intact and copies signed net cents', () => {
    const res = parseSplitwiseCsv(csv);
    expect(res.rows[0]).toMatchObject({
      description: 'Bookshelf',
      category: 'Furniture',
      amountCents: 18000,
      netByColumn: [-9000, 9000],
      isPayment: false,
    });
    expect(res.rows[1].description).toBe('Gifts, wrapping, and cards');
    expect(res.rows[2]).toMatchObject({ isPayment: true, netByColumn: [24000, -24000] });
  });

  it('rejects a mixed-currency file outright', () => {
    const mixed = [
      'Date,Description,Category,Cost,Currency,Alex Rivera,Sam Chen',
      '2023-01-19,Shelves,Furniture,180.00,EUR,-90.00,90.00',
      '2023-01-23,Dinner,Food,80.00,SEK,-40.00,40.00',
    ].join('\n');
    const res = parseSplitwiseCsv(mixed);
    expect(res.rows).toHaveLength(0);
    expect(res.errors.some((e) => e.includes('EUR') && e.includes('SEK'))).toBe(true);
  });

  it('accepts a single-currency file', () => {
    const res = parseSplitwiseCsv(csv);
    expect(res.errors).toEqual([]);
    expect(res.rows.every((r) => r.currency === 'EUR')).toBe(true);
  });
});

describe('column → member mapping', () => {
  it('builds netByUserId from columns', () => {
    expect(buildNetByUserId([-10000, 10000], ['alex', 'sam'])).toEqual({ alex: -10000, sam: 10000 });
  });

  it('derives payment parties from the column signs', () => {
    expect(paymentParties([24000, -24000], ['alex', 'sam'])).toEqual({
      fromUserId: 'alex',
      toUserId: 'sam',
      amountCents: 24000,
    });
  });

  it('refuses to turn ambiguous or unmatched balances into a two-person payment', () => {
    expect(paymentParties([500, -300, -200], ['alex', 'sam', 'sam2'])).toBeNull();
    expect(paymentParties([500, -499], ['alex', 'sam'])).toBeNull();
    expect(paymentParties([500, -500], ['alex', 'alex'])).toBeNull();
    expect(paymentParties([500, -500], ['alex'])).toBeNull();
    expect(paymentParties([0, 500, -500], ['sam2', 'alex', 'sam'])).toEqual({
      fromUserId: 'alex', toUserId: 'sam', amountCents: 500,
    });
  });
});

// Reconciliation against real Splitwise exports lives in the gitignored
// `split-csv.local.test.ts` — it needs actual export files at the repo root, so
// it is kept out of version control along with the figures it asserts.
