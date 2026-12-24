import { describe, expect, it } from 'vitest';
import {
  buildRateSnapshot,
  buildTripRates,
  PER_DIEM_COUNTRIES,
  PER_DIEM_YEARS,
  perDiemCountryName,
  rateNotice,
  resolveRateYear,
} from './per-diem-rates';
import { calculatePerDiem, generateTripDays } from './per-diem-utils';

describe('per-diem rate table', () => {
  it('has a whole-euro amount for every country and year, and unique codes', () => {
    for (const c of PER_DIEM_COUNTRIES) {
      for (const year of PER_DIEM_YEARS) {
        expect(Number.isInteger(c[year]) && c[year] > 0, `${c.code} ${year}`).toBe(true);
      }
    }
    expect(new Set(PER_DIEM_COUNTRIES.map((c) => c.code)).size).toBe(PER_DIEM_COUNTRIES.length);
  });

  it('shows readable country names', () => {
    expect(PER_DIEM_COUNTRIES.filter((c) => /&\w+;/.test(c.name))).toEqual([]);
    expect(perDiemCountryName('FI')).toBe('Finland (domestic)');
  });

  it('carries the official 2027 amounts (decision 929/2026)', () => {
    const rates = buildRateSnapshot(2027);
    expect(rates).toMatchObject({ year: 2027, domesticFull: 55, domesticPartial: 25, defaultForeign: 54 });
    expect(rates.countryRates).toMatchObject({ germany: 80, sweden: 71, estonia: 85, nigeria: 90 });
  });

  it('keeps the 2026 amounts unchanged', () => {
    const rates = buildRateSnapshot(2026);
    expect(rates).toMatchObject({ year: 2026, domesticFull: 54, domesticPartial: 25, defaultForeign: 52 });
    expect(rates.countryRates.germany).toBe(78);
  });

  it('falls back to the nearest known year', () => {
    expect(resolveRateYear(2031)).toBe(PER_DIEM_YEARS[PER_DIEM_YEARS.length - 1]);
    expect(resolveRateYear(2019)).toBe(PER_DIEM_YEARS[0]);
  });
});

describe('trips crossing New Year', () => {
  const start = '2026-12-30T08:00';
  const end = '2027-01-02T08:00'; // three 24 h days: 30 Dec, 31 Dec, 1 Jan
  const days = generateTripDays(start, end, 'germany');

  it("uses each day's own year", () => {
    const result = calculatePerDiem({ startDateTime: start, endDateTime: end, days, ...buildTripRates(start, end) });
    expect(result.days.map((d) => d.amount)).toEqual([78, 78, 80]);
    expect(result.total).toBe(236);
  });

  it('keeps one set of rates for a trip inside a year', () => {
    expect(buildTripRates('2027-03-01T08:00', '2027-03-04T08:00').ratesNextYear).toBeUndefined();
  });

  it('leaves a trip saved before 2027 rates existed at its saved amounts', () => {
    const legacy = buildRateSnapshot(2026);
    delete legacy.year;
    expect(calculatePerDiem({ startDateTime: start, endDateTime: end, days, rates: legacy }).total).toBe(78 * 3);
  });
});

describe('rateNotice', () => {
  const y2026 = buildRateSnapshot(2026);
  const y2027 = buildRateSnapshot(2027);

  it('says nothing when the rates match the dates', () => {
    expect(rateNotice('2026-05-01T08:00', '2026-05-03T08:00', y2026)).toBeNull();
    expect(rateNotice('2026-12-30T08:00', '2027-01-02T08:00', y2026, y2027)).toBeNull();
    expect(rateNotice('', '', y2026)).toBeNull();
  });

  it("flags a trip saved with another year's amounts", () => {
    const expected = { kind: 'other-year', year: 2027, usedYear: 2026 };
    expect(rateNotice('2027-02-01T08:00', '2027-02-03T08:00', y2026)).toEqual(expected);
    expect(rateNotice('2026-12-30T08:00', '2027-01-02T08:00', y2026)).toEqual(expected);
  });

  it('flags a year without official amounts', () => {
    expect(rateNotice('2028-02-01T08:00', '2028-02-03T08:00', buildRateSnapshot(2028))).toEqual({
      kind: 'not-published', year: 2028, usedYear: 2027,
    });
  });
});
