import { describe, expect, it } from 'vitest';
import { receivableBalanceAt } from './receivable-balance';
import { createMockReceivable, createMockRepayment, createMockSnapshot } from '@/test/mocks';

const receivable = createMockReceivable({
  id: 'loan-to-alex',
  initialPrincipal: 1000,
  startDate: '2026-01',
  hasInterest: true,
  annualInterestRate: 12,
  expectedMonthlyRepayment: 100,
});

const repayment = (date: string, amount: number) => createMockRepayment({ receivableId: receivable.id, date, amount });
const opening = (yearMonth: string, actualBalance: number) => createMockSnapshot({
  entityType: 'receivable', entityId: receivable.id, yearMonth, actualBalance,
});

describe('receivableBalanceAt', () => {
  it('uses the latest eligible opening and includes actual repayments in the opening month', () => {
    const repayments = [
      repayment('2026-02', 100), repayment('2026-04', 30), repayment('2026-04', 20),
      repayment('2026-05', 40), repayment('2026-06', 70),
    ];
    const snapshots = [opening('2026-04', 800), opening('2026-03', 850), opening('2026-04', 720)];

    expect(receivableBalanceAt(receivable, repayments, snapshots, '2026-04')).toEqual({
      currentBalance: 670, openingMonth: '2026-04',
    });
    expect(receivableBalanceAt(receivable, repayments, snapshots, '2026-05')).toEqual({
      currentBalance: 630, openingMonth: '2026-04',
    });
  });

  it('uses principal when there is no eligible opening and ignores repayments outside its lifetime or scope', () => {
    const repayments = [
      repayment('2025-12', 30), repayment('2026-01', 100), repayment('2026-02', 50),
      { ...repayment('2026-02', 33), receivableId: 'loan-to-sam' }, repayment('2026-00', 10),
    ];
    const snapshots = [
      opening('2025-12', 20), opening('2026-03', 800),
      { ...opening('2026-02', 500), entityId: 'loan-to-sam' },
      { ...opening('2026-02', 500), entityType: 'investment' as const },
      { ...opening('2026-02', 500), source: 'bank-sync' as const },
    ];

    expect(receivableBalanceAt(receivable, repayments, snapshots, '2025-12')).toEqual({
      currentBalance: 0, openingMonth: null,
    });
    expect(receivableBalanceAt(receivable, repayments, snapshots, '2026-02')).toEqual({
      currentBalance: 850, openingMonth: null,
    });
  });

  it('floors overpayments and negative legacy openings at zero and subtracts cent amounts exactly', () => {
    const repayments = [repayment('2026-02', 0.70), repayment('2026-02', 0.10)];
    expect(receivableBalanceAt(receivable, repayments, [opening('2026-02', 0.81)], '2026-03').currentBalance).toBe(0.01);
    expect(receivableBalanceAt(receivable, repayments, [opening('2026-02', 0.8)], '2026-03').currentBalance).toBe(0);
    expect(receivableBalanceAt(receivable, repayments, [opening('2026-02', 0.7)], '2026-03').currentBalance).toBe(0);
    expect(receivableBalanceAt(receivable, [], [opening('2026-02', -150)], '2026-03')).toEqual({
      currentBalance: 0, openingMonth: '2026-02',
    });
  });
});
