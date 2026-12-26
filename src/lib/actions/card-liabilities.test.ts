import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountLink, BankConnection, BankTransaction } from '@/types';
import { calculateProjection } from '@/lib/projection';
import { computeCardBillTransfersForAccount } from '@/lib/projection-inputs';
import { calculateWealthProjection } from '@/lib/wealth-projection';
import { createMockAccount } from '@/test/mocks';
import { getCardLiabilities } from './bank';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getBankConnections: vi.fn(),
  getBankTransactions: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetBankConnections: mocks.getBankConnections,
  cachedGetBankTransactions: mocks.getBankTransactions,
}));

const account = createMockAccount({
  id: 'payer',
  userId: 'alex',
  startingDate: '2026-06',
  startingBalance: 1000,
});

const card: BankAccountLink = {
  id: 'card',
  connectionId: 'connection',
  accountUid: 'synthetic-card',
  name: 'Visa',
  accountRole: 'credit-card',
  currency: 'EUR',
  linkedFinancialAccountId: account.id,
  statementDay: 20,
  paymentDueDay: 10,
  lastBalance: -300,
  expectedMonthlySpend: 500,
};

const connection: BankConnection = {
  id: card.connectionId,
  userId: 'alex',
  aspspName: 'Test Bank',
  aspspCountry: 'FI',
  status: 'active',
  psuType: 'personal',
  linkedAccounts: [card, { ...card, id: 'excluded', accountUid: 'synthetic-excluded', isExcluded: true }],
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-24T00:00:00Z',
};

function purchase(id: string, bookingDate: string, amount: number): BankTransaction {
  return {
    id,
    linkedAccountId: card.id,
    dedupKey: id,
    bookingDate,
    amount,
    currency: 'EUR',
    status: 'booked',
    firstSeenAt: `${bookingDate}T00:00:00Z`,
    lastSeenAt: `${bookingDate}T00:00:00Z`,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-06-24T12:00:00'), toFake: ['Date'] });
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'alex' } });
  mocks.getBankConnections.mockResolvedValue([connection]);
  mocks.getBankTransactions.mockResolvedValue([
    purchase('closed-purchase', '2026-06-05', -100),
    purchase('open-purchase', '2026-06-23', -200),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getCardLiabilities', () => {
  it('releases the bank-reported debt through its projected cash bills, excluding the forecast buffer', async () => {
    const result = await getCardLiabilities();
    expect(result).toMatchObject({
      success: true,
      data: [{
        linkId: card.id,
        payerAccountId: account.id,
        currency: 'EUR',
        outstanding: 300,
        isEstimated: false,
        billShares: [
          { statementCloseDate: '2026-07-20', dueDate: '2026-08-10', amount: 200 },
          { statementCloseDate: '2026-06-20', dueDate: '2026-07-10', amount: 100 },
        ],
      }],
    });
    expect(mocks.getBankConnections).toHaveBeenCalledWith('alex');
    expect(mocks.getBankTransactions).toHaveBeenCalledExactlyOnceWith('alex', card.id);

    const transfers = await computeCardBillTransfersForAccount('alex', account.id, account, [], [], undefined, '2026-08');
    const cash = calculateProjection(account, [], [], [], { endDate: '2026-08' }, null, [], [], transfers);
    expect(cash[1].expenseBreakdown).toMatchObject([
      { itemId: card.id, dueDate: '2026-07-10', cardStatementCloseDate: '2026-06-20', amount: 100 },
    ]);
    const [openBill] = cash[2].expenseBreakdown;
    expect(openBill).toMatchObject({ itemId: card.id, dueDate: '2026-08-10', cardStatementCloseDate: '2026-07-20' });
    const futureSpend = openBill.amount - 200;
    expect(futureSpend).toBeGreaterThan(0);

    const wealth = calculateWealthProjection({
      cashAccounts: [account],
      cashProjections: new Map([[account.id, cash]]),
      investments: [],
      investmentContributions: new Map(),
      receivables: [],
      receivableRepayments: new Map(),
      debts: [],
      debtReferenceRates: new Map(),
      debtExtraPayments: new Map(),
      cardLiabilities: result.data,
    }, '2026-06', '2026-08');

    expect(wealth.map((month) => month.cardLiabilitiesTotal)).toEqual([300, 200, 0]);
    expect(wealth[0].netWorth).toBe(700);
    expect(wealth[1].netWorth).toBe(700);
    expect(wealth[2].netWorth).toBeCloseTo(700 - futureSpend, 2);
    expect(mocks.getBankTransactions.mock.calls).toEqual([['alex', card.id], ['alex', card.id]]);
  });

  it('requires an authenticated user before reading the bank cache', async () => {
    mocks.auth.mockResolvedValue(null);
    expect(await getCardLiabilities()).toEqual({ success: false, error: 'Unauthorized' });
    expect(mocks.getBankConnections).not.toHaveBeenCalled();
    expect(mocks.getBankTransactions).not.toHaveBeenCalled();
  });
});
