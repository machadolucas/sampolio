import { describe, it, expect } from 'vitest';
import { format } from 'date-fns';
import { daysBetween, getBankHolidayName, getDebitDate, isBankingDay, nextBankingDay } from './banking-days';

const iso = (date: Date) => format(date, 'yyyy-MM-dd');
const debit = (ym: string, day = 1) => iso(getDebitDate(ym, day).debit);

describe('banking-days', () => {
  it('keeps a debit that falls on a banking day', () => {
    expect(debit('2026-07')).toBe('2026-07-01');
  });

  it('rolls weekends to Monday', () => {
    expect(debit('2026-08')).toBe('2026-08-03'); // Saturday
    expect(debit('2026-11')).toBe('2026-11-02'); // Sunday
  });

  it('rolls public holidays, including one that runs into a weekend', () => {
    expect(debit('2026-01')).toBe('2026-01-02'); // New Year's Day, Thursday
    expect(debit('2027-01')).toBe('2027-01-04'); // New Year's Day, Friday
    expect(debit('2030-05')).toBe('2030-05-02'); // May Day, Wednesday
  });

  it('rolls over Easter Sunday and Easter Monday', () => {
    expect(debit('2029-04')).toBe('2029-04-03');
    expect(debit('2040-04')).toBe('2040-04-03');
  });

  it('names the holidays that move with Easter and midsummer', () => {
    expect(getBankHolidayName(new Date(2027, 2, 26))).toBe('Good Friday');
    expect(getBankHolidayName(new Date(2027, 2, 29))).toBe('Easter Monday');
    expect(getBankHolidayName(new Date(2027, 4, 6))).toBe('Ascension Day');
    expect(getBankHolidayName(new Date(2027, 5, 25))).toBe('Midsummer Eve');
    expect(getBankHolidayName(new Date(2027, 5, 18))).toBeNull();
  });

  it('crosses a whole Christmas closure', () => {
    expect(isBankingDay(new Date(2026, 11, 23))).toBe(true);
    expect(iso(nextBankingDay(new Date(2026, 11, 24)))).toBe('2026-12-28');
  });

  it('clamps the payment day to short months', () => {
    expect(iso(getDebitDate('2027-02', 31).nominal)).toBe('2027-02-28'); // a Sunday
    expect(debit('2027-02', 31)).toBe('2027-03-01');
  });

  it('counts calendar days across a daylight-saving change', () => {
    expect(daysBetween(new Date(2027, 2, 1), new Date(2027, 3, 1))).toBe(31);
  });
});
