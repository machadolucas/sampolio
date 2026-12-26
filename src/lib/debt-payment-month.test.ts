import { describe, expect, it } from 'vitest';
import { debtPaymentMonth } from './debt-payment-month';

describe('debtPaymentMonth', () => {
  it.each(['2024-02', '2024-02-01', '2024-02-29'])('uses the calendar month of %s', (date) => {
    expect(debtPaymentMonth(date)).toBe('2024-02');
  });

  it.each([
    null, undefined, 202402, '', '2024-2', '2024-00', '2024-13', '2024-04-00',
    '2024-04-31', '2026-02-29', '2024-02-1', '2024-02-01T10:00:00Z', '2024-02\n',
  ])('rejects %s', (date) => {
    expect(debtPaymentMonth(date)).toBeNull();
  });
});
