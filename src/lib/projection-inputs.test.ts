import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankConnection, BankTransaction } from '@/types';

const mocks = vi.hoisted(() => ({
  getGoals: vi.fn(async (): Promise<unknown[]> => []),
  getMerchantRules: vi.fn(async (): Promise<unknown[]> => []),
  getAccountById: vi.fn(),
  getAccountProjectionData: vi.fn(),
  getLatestSnapshot: vi.fn(),
  getBankConnections: vi.fn(),
  getBankTransactions: vi.fn(),
}));

vi.mock('@/lib/db/cached', () => ({
  cachedGetAccountById: mocks.getAccountById,
  cachedGetAccountProjectionData: mocks.getAccountProjectionData,
  cachedGetLatestSnapshot: mocks.getLatestSnapshot,
  cachedGetBankConnections: mocks.getBankConnections,
  cachedGetBankTransactions: mocks.getBankTransactions,
  cachedGetMerchantRules: mocks.getMerchantRules,
  cachedGetTransactionCategories: vi.fn(async () => []),
  cachedGetMortgagesForUser: vi.fn(async () => []),
  cachedGetMortgageProjectionData: vi.fn(async () => null),
  cachedGetBudgets: vi.fn(async () => []),
  cachedGetGoals: mocks.getGoals,
  cachedGetTrips: vi.fn(async () => []),
}));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: 'user-alex' } }) }));
vi.mock('@/lib/wealth-inputs', () => ({ gatherWealthInputs: vi.fn() }));

vi.mock('@/lib/db/data-changes', () => ({ getDataChangeScopes: (id: string) => new Set([`user:${id}`]) }));

import { getScenarioItems, runScenarioProjection } from './actions/scenario';
import { publishDataChanges } from './data-changes';
import {
  gatherProjectionInputs,
  computeCardBillTransfersForAccount,
  getLinkedCashBankTransactions,
  getGoalTransfersForAccount,
  getCardPaymentSourcesForAccount,
  shouldActualizeAnchorMonth,
  taggedSpendForMonth,
} from './projection-inputs';
import { addMonths, calculateProjection, MAX_MONTH_ITERATIONS, resolveAnchor } from './projection';
import { computeAccountProjection } from './account-projection';
import { calculateRetrospective } from './retrospective';
import {
  createMockAccount,
  createMockPlannedItem,
  createMockRecurringItem,
  createMockSnapshot,
} from '@/test/mocks';

let n = 0;
function tx(partial: Partial<BankTransaction> & { bookingDate: string; amount: number }): BankTransaction {
  n += 1;
  return {
    id: `tx-${n}`,
    linkedAccountId: 'link-cash',
    dedupKey: `dk-${n}`,
    currency: 'EUR',
    status: 'booked',
    firstSeenAt: '2026-08-01T00:00:00Z',
    lastSeenAt: '2026-08-01T00:00:00Z',
    ...partial,
  };
}

const account = createMockAccount({ id: 'acc', startingDate: '2026-01', startingBalance: 0, planningHorizonMonths: 12 });
const salary = createMockRecurringItem({ type: 'income', name: 'Salary', amount: 3000, startDate: '2026-01', isFixedAmount: true });
const rent = createMockRecurringItem({ type: 'expense', name: 'Rent', amount: 800, category: 'Housing', startDate: '2026-01', isFixedAmount: true });

const connection = {
  id: 'conn-1',
  aspspName: 'Test Bank',
  linkedAccounts: [
    { id: 'link-cash', accountRole: 'cash', linkedFinancialAccountId: 'acc', isExcluded: false, name: 'Current' },
    { id: 'link-card', accountRole: 'credit-card', linkedFinancialAccountId: 'acc', isExcluded: false, name: 'Visa' },
  ],
} as unknown as BankConnection;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 27, 12, 0, 0)); // 27 Sep 2026, local
  vi.clearAllMocks();
  mocks.getAccountById.mockResolvedValue(account);
  mocks.getAccountProjectionData.mockResolvedValue({
    recurringItems: [salary, rent],
    plannedItems: [],
    salaryConfigs: [],
    taxedIncomes: [],
  });
  mocks.getBankConnections.mockResolvedValue([connection]);
  mocks.getMerchantRules.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shouldActualizeAnchorMonth', () => {
  it('actualizes the current month regardless of the anchor source', () => {
    expect(shouldActualizeAnchorMonth('2026-09', null, '2026-09')).toBe(true);
    expect(shouldActualizeAnchorMonth('2026-09', '2026-09-10', '2026-09')).toBe(true);
  });

  it('actualizes an earlier month only for a live bank-sync anchor', () => {
    expect(shouldActualizeAnchorMonth('2026-08', '2026-08-20', '2026-09')).toBe(true);
    expect(shouldActualizeAnchorMonth('2026-08', null, '2026-09')).toBe(false);
  });
});

describe('spending categories on bank rows', () => {
  const shopRow = () => tx({ bookingDate: '2026-09-05', amount: -40, counterpartyName: 'Corner Shop' });
  beforeEach(() => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({ entityId: 'acc', yearMonth: '2026-09', actualBalance: 1000, source: 'manual' })
    );
    mocks.getBankTransactions.mockImplementation(async (_u: string, linkId: string) => (linkId === 'link-cash' ? [shopRow()] : []));
  });

  it("follow the user's rule for the shop", async () => {
    mocks.getMerchantRules.mockResolvedValue([{ id: 'r', merchantKey: 'corner shop', category: 'Food & Groceries' }]);
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.currentMonthActuals?.transactions).toMatchObject([{ amount: -40, spendingCategory: 'Food & Groceries' }]);
  });

  it('never cost the forecast its bank rows when they cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getMerchantRules.mockRejectedValue(new Error('locked'));
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.currentMonthActuals?.transactions.map((t) => t.amount)).toEqual([-40]);
    log.mockRestore();
  });
});

describe('stale bank-sync anchor (sync stopped last month)', () => {
  it("actualizes the anchor month with every booking of the month instead of re-adding the month's full forecast", async () => {
    // Last successful balance read Aug 20: €1,200 live, rent already paid.
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({
        entityId: 'acc',
        yearMonth: '2026-08',
        actualBalance: 1200,
        source: 'bank-sync',
        createdAt: '2026-08-20T11:00:00.000Z',
      })
    );
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash'
        ? [
            tx({ bookingDate: '2026-08-03', amount: -800, counterpartyName: 'Rent' }),
            // Written by a later run whose balance read failed — not in the €1,200.
            tx({ bookingDate: '2026-08-25', amount: 3000, counterpartyName: 'Salary' }),
          ]
        : []
    );

    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs).not.toBeNull();
    expect(inputs!.anchorLiveAsOf).toBe('2026-08-20');
    // Legacy snapshot: O = €1,200 live − the €800 rent booked through Aug 20.
    expect(inputs!.anchorMonthStartBalance).toBe(2000);
    // Every booked row of August — the later salary too (it is applied, not lost).
    expect(inputs!.currentMonthActuals?.openingBalance).toBe(2000);
    expect(inputs!.currentMonthActuals?.transactions.map((t) => t.amount)).toEqual([-800, 3000]);

    const monthly = calculateProjection(
      inputs!.account,
      inputs!.recurringItems,
      inputs!.plannedItems,
      inputs!.taxedIncomes,
      undefined,
      inputs!.latestSnapshot,
      [],
      [],
      [],
      inputs!.currentMonthActuals
    );
    const aug = monthly.find((m) => m.yearMonth === '2026-08')!;
    const sep = monthly.find((m) => m.yearMonth === '2026-09')!;
    expect(aug.isActualized).toBe(true);
    // O €2,000 + rent −€800 + salary €3,000 (both matched ⇒ nothing outstanding).
    expect(aug.startingBalance).toBe(4200);
    expect(aug.openingBalance).toBe(2000);
    expect(aug.endingBalance).toBe(4200);
    expect(sep.startingBalance).toBe(4200);
  });

  it('keeps actualizing a past manual anchor month that has booked rows (opening + bookings)', async () => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({ entityId: 'acc', yearMonth: '2026-08', actualBalance: 1200, source: 'manual' })
    );
    mocks.getBankTransactions.mockResolvedValue([tx({ bookingDate: '2026-08-03', amount: -800 })]);
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.anchorLiveAsOf).toBeNull();
    expect(inputs!.currentMonthActuals?.openingBalance).toBe(1200);
    expect(inputs!.currentMonthActuals?.transactions).toHaveLength(1);
  });

  it('forecasts a past manual anchor month in full when it has no booked rows', async () => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({ entityId: 'acc', yearMonth: '2026-08', actualBalance: 1200, source: 'manual' })
    );
    mocks.getBankTransactions.mockResolvedValue([tx({ bookingDate: '2026-09-03', amount: -800 })]);
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.currentMonthActuals).toBeNull();
  });
});

describe('bank-sync anchor with stored provenance (R2-1/R2-2)', () => {
  it('re-bases an ITAV snapshot on its booked-basis balance so pending holds are not counted twice', async () => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({
        entityId: 'acc',
        yearMonth: '2026-09',
        actualBalance: 1150, // ITAV: booked €1,200 − €50 hold
        source: 'bank-sync',
        createdAt: '2026-09-10T11:00:00.000Z',
        balanceType: 'ITAV',
        balanceAsOf: '2026-09-10',
        monthStartBalance: 2000,
      })
    );
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash'
        ? [
            tx({ bookingDate: '2026-09-03', amount: -800, counterpartyName: 'Rent' }),
            tx({ bookingDate: '2026-09-09', amount: -50, status: 'pending', counterpartyName: 'Hold' }),
          ]
        : []
    );
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.anchorLiveAsOf).toBe('2026-09-10');
    expect(inputs!.anchorMonthStartBalance).toBe(2000);
    // The stored snapshot is passed through; the engine starts from O + booked rows.
    expect(inputs!.latestSnapshot?.actualBalance).toBe(1150);
    expect(inputs!.currentMonthActuals).toEqual({
      openingBalance: 2000,
      transactions: [expect.objectContaining({ amount: -800 })],
    });
    const sep = calculateProjection(
      inputs!.account, inputs!.recurringItems, inputs!.plannedItems, inputs!.taxedIncomes,
      undefined, inputs!.latestSnapshot, [], [], [], inputs!.currentMonthActuals
    ).find((m) => m.yearMonth === '2026-09')!;
    expect(sep.startingBalance).toBe(1200); // booked basis: the €50 hold is not counted
    expect(sep.endingBalance).toBe(4200); // + outstanding salary
  });

  it('a CLBD for the previous month-end anchors the full current month from that close', async () => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({
        entityId: 'acc',
        yearMonth: '2026-09',
        actualBalance: 1000,
        source: 'bank-sync',
        createdAt: '2026-09-01T06:00:00.000Z',
        balanceType: 'CLBD',
        balanceAsOf: '2026-08-31',
        monthStartBalance: 1000,
      })
    );
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash' ? [tx({ bookingDate: '2026-09-01', amount: -800, counterpartyName: 'Rent' })] : []
    );
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.anchorLiveAsOf).toBe('2026-08-31');
    // The Sep 1 rent is after the balance's as-of date but still a booked row
    // of September: it is applied on top of O and its forecast line is paid.
    expect(inputs!.currentMonthActuals?.openingBalance).toBe(1000);
    expect(inputs!.currentMonthActuals?.transactions.map((t) => t.amount)).toEqual([-800]);
    const sep = calculateProjection(
      inputs!.account, inputs!.recurringItems, inputs!.plannedItems, inputs!.taxedIncomes,
      undefined, inputs!.latestSnapshot, [], [], [], inputs!.currentMonthActuals
    ).find((m) => m.yearMonth === '2026-09')!;
    expect(sep.startingBalance).toBe(200);
    expect(sep.endingBalance).toBe(3200); // 1000 − 800 + outstanding salary 3000
  });

  it('a legacy bank-sync snapshot reconstructs O through its createdAt date, then follows the same rule', async () => {
    const legacy = createMockSnapshot({
      entityId: 'acc',
      yearMonth: '2026-09',
      actualBalance: 1000,
      source: 'bank-sync',
      createdAt: '2026-09-10T11:00:00.000Z',
    });
    mocks.getLatestSnapshot.mockResolvedValue(legacy);
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash'
        ? [
            tx({ bookingDate: '2026-09-03', amount: -800, counterpartyName: 'Rent' }),
            tx({ bookingDate: '2026-09-15', amount: -60, counterpartyName: 'Kiosk' }), // after Sep 10
          ]
        : []
    );
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    expect(inputs!.latestSnapshot).toBe(legacy);
    expect(inputs!.anchorLiveAsOf).toBe('2026-09-10');
    expect(inputs!.anchorMonthStartBalance).toBe(1800); // 1000 − (−800)
    const sep = calculateProjection(
      inputs!.account, inputs!.recurringItems, inputs!.plannedItems, inputs!.taxedIncomes,
      undefined, inputs!.latestSnapshot, [], [], [], inputs!.currentMonthActuals
    ).find((m) => m.yearMonth === '2026-09')!;
    expect(sep.startingBalance).toBe(940); // 1800 − 800 − 60
    expect(sep.endingBalance).toBe(3940); // + outstanding salary
  });
});

describe('R5-1: bookings after the balance cutoff (gathered inputs)', () => {
  it('an Oct 1 CLBD €1,000 for Sep 30 plus an unplanned Oct 1 debit €100 ends October at €900', async () => {
    vi.setSystemTime(new Date(2026, 9, 1, 9, 0, 0)); // 1 Oct 2026, local
    mocks.getAccountProjectionData.mockResolvedValue({
      recurringItems: [],
      plannedItems: [],
      salaryConfigs: [],
      taxedIncomes: [],
    });
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({
        entityId: 'acc',
        yearMonth: '2026-10',
        actualBalance: 1000,
        source: 'bank-sync',
        createdAt: '2026-10-01T06:00:00.000Z',
        balanceType: 'CLBD',
        balanceAsOf: '2026-09-30',
        monthStartBalance: 1000,
      })
    );
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash' ? [tx({ bookingDate: '2026-10-01', amount: -100, counterpartyName: 'Kiosk' })] : []
    );
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    const oct = calculateProjection(
      inputs!.account, inputs!.recurringItems, inputs!.plannedItems, inputs!.taxedIncomes,
      undefined, inputs!.latestSnapshot, [], [], [], inputs!.currentMonthActuals
    ).find((m) => m.yearMonth === '2026-10')!;
    expect(oct.isActualized).toBe(true);
    expect(oct.openingBalance).toBe(1000);
    expect(oct.endingBalance).toBe(900); // was €1,000: the debit disappeared
  });
});

describe('R5-4: a manual current-month opening is advanced by the booked rows it actualizes', () => {
  const rentOnly = createMockRecurringItem({ type: 'expense', name: 'Rent', amount: 100, category: 'Housing', startDate: '2026-01', isFixedAmount: true });

  beforeEach(() => {
    mocks.getAccountProjectionData.mockResolvedValue({
      recurringItems: [rentOnly],
      plannedItems: [],
      salaryConfigs: [],
      taxedIncomes: [],
    });
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({ entityId: 'acc', yearMonth: '2026-09', actualBalance: 1000, source: 'manual' })
    );
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash' ? [tx({ bookingDate: '2026-09-03', amount: -100, counterpartyName: 'Rent' })] : []
    );
  });

  async function project() {
    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    return {
      inputs: inputs!,
      rows: calculateProjection(
        inputs!.account, inputs!.recurringItems, inputs!.plannedItems, inputs!.taxedIncomes,
        undefined, inputs!.latestSnapshot, [], [], [], inputs!.currentMonthActuals
      ),
    };
  }

  it('manual Sep opening €1,000 + booked rent −€100 matching the planned rent ends September at €900', async () => {
    const { inputs, rows } = await project();
    expect(inputs.anchorLiveAsOf).toBeNull();
    expect(inputs.anchorMonthStartBalance).toBe(1000);
    const sep = rows.find((m) => m.yearMonth === '2026-09')!;
    expect(sep.isActualized).toBe(true);
    expect(sep.startingBalance).toBe(900);
    expect(sep.openingBalance).toBe(1000);
    expect(sep.expenseBreakdown[0].isPaid).toBe(true);
    expect(sep.endingBalance).toBe(900); // was €1,000 (rent marked paid but never subtracted)
  });

  it('warns when the edited amount makes a paid occurrence appear outstanding again', async () => {
    const preview = await runScenarioProjection(account.id, [{ type: 'modify-amount', itemId: rentOnly.id, newAmount: 180 }]);
    expect(preview.data?.rematched).toEqual(['Rent']);
    expect(preview.data?.current[0]).toEqual({ yearMonth: '2026-09', endingBalance: 900 });
    expect(preview.data?.modified[0]).toEqual({ yearMonth: '2026-09', endingBalance: 720 });
  });

  it('the retrospective closes August at the same opening the forecast starts September from', async () => {
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash'
        ? [
            tx({ bookingDate: '2026-08-20', amount: -50, counterpartyName: 'Kiosk' }),
            tx({ bookingDate: '2026-09-03', amount: -100, counterpartyName: 'Rent' }),
          ]
        : []
    );
    const { inputs, rows } = await project();
    const sep = rows.find((m) => m.yearMonth === '2026-09')!;
    const [aug] = calculateRetrospective({
      accountId: 'acc',
      transactions: await getLinkedCashBankTransactions('user-alex', 'acc'),
      anchor: resolveAnchor(inputs.account.startingDate, inputs.account.startingBalance, inputs.latestSnapshot),
      anchorLiveAsOf: inputs.anchorLiveAsOf,
      anchorMonthStartBalance: inputs.anchorMonthStartBalance,
    });
    expect(aug.yearMonth).toBe('2026-08');
    expect(aug.endingBalance).toBe(1000);
    expect(aug.endingBalance).toBe(sep.openingBalance);
  });

  it('no jump after the month rolls over: September still ends at €900', async () => {
    const before = (await project()).rows;
    vi.setSystemTime(new Date(2026, 9, 2, 12, 0, 0)); // 2 Oct 2026, local
    const { inputs, rows: after } = await project();
    // The past manual month keeps its booked rows (opening + bookings).
    expect(inputs.currentMonthActuals?.openingBalance).toBe(1000);
    const sepBefore = before.find((m) => m.yearMonth === '2026-09')!;
    const sepAfter = after.find((m) => m.yearMonth === '2026-09')!;
    expect(sepAfter.isActualized).toBe(true);
    expect(sepAfter.endingBalance).toBe(sepBefore.endingBalance);
    expect(after.find((m) => m.yearMonth === '2026-10')!.startingBalance).toBe(900);
  });

  it('R6-3: an unplanned booking survives the rollover (no fictitious €50)', async () => {
    mocks.getBankTransactions.mockImplementation(async (_userId: string, linkId: string) =>
      linkId === 'link-cash'
        ? [
            tx({ bookingDate: '2026-09-03', amount: -100, counterpartyName: 'Rent' }),
            tx({ bookingDate: '2026-09-12', amount: -50, counterpartyName: 'Kiosk' }),
          ]
        : []
    );
    const sepBefore = (await project()).rows.find((m) => m.yearMonth === '2026-09')!;
    expect(sepBefore.endingBalance).toBe(850);
    vi.setSystemTime(new Date(2026, 9, 1, 9, 0, 0)); // 1 Oct 2026, local
    const after = (await project()).rows;
    expect(after.find((m) => m.yearMonth === '2026-09')!.endingBalance).toBe(850);
    expect(after.find((m) => m.yearMonth === '2026-10')!.startingBalance).toBe(850);
  });
});

describe('computeCardBillTransfersForAccount horizon', () => {
  const forecastCard = {
    ...connection.linkedAccounts[1], statementDay: 20, paymentDueDay: 10, expectedMonthlySpend: 100,
  };

  it('keeps the working card and warns Cashflow if a second ledger fails', async () => {
    const card = { ...connection.linkedAccounts[1], statementDay: 20, paymentDueDay: 10, lastStatementBalance: 75 };
    mocks.getBankConnections.mockResolvedValue([{ ...connection, linkedAccounts: [card, { ...card, id: 'broken' }] }]);
    mocks.getLatestSnapshot.mockResolvedValue(null);
    mocks.getBankTransactions.mockImplementation(async (_user, id) => {
      if (id === 'broken') throw new Error('Ledger unavailable');
      return [];
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await computeAccountProjection('alex', account.id, { reviewCards: true });
      expect(result?.cardReview).toBeNull();
      expect(result?.monthly.flatMap(row => row.expenseBreakdown).filter(line => line.source === 'credit-card'))
        .toMatchObject([{ itemId: card.id, amount: 75 }]);
      expect(mocks.getBankConnections).toHaveBeenCalledTimes(1);
      const preview = await runScenarioProjection(account.id, [{ type: 'add-income', amount: 10 }]);
      expect(preview).toEqual({ success: false, error: expect.stringContaining('card bills') });
    } finally {
      log.mockRestore();
    }
  });

  it('stops forecast bills at the optional end month', async () => {
    mocks.getBankConnections.mockResolvedValue([{ ...connection, linkedAccounts: [forecastCard] }]);
    mocks.getBankTransactions.mockResolvedValue([]);
    const full = await computeCardBillTransfersForAccount('user-alex', 'acc', account, [], []);
    const capped = await computeCardBillTransfersForAccount('user-alex', 'acc', account, [], [], undefined, '2026-10');
    const forecasts = (list: typeof full) => list.filter((t) => t.basis === 'forecast');
    // Sept 27, statement day 20 / due day 10: the open cycle is billed Nov 10.
    expect(forecasts(full).length).toBeGreaterThan(6);
    expect(forecasts(capped)).toEqual([]);
    // The real (open-cycle) bill is kept either way.
    expect(capped.filter((t) => t.basis !== 'forecast')).toEqual(full.filter((t) => t.basis !== 'forecast'));
    const cappedDec = await computeCardBillTransfersForAccount('user-alex', 'acc', account, [], [], undefined, '2026-12');
    expect(forecasts(cappedDec).map((t) => t.yearMonth)).toEqual(['2026-12']);
  });

  it.each([-1, 1])('forecasts through the stored custom end for a horizon of %i months', async (planningHorizonMonths) => {
    mocks.getBankConnections.mockResolvedValue([{ ...connection, linkedAccounts: [forecastCard] }]);
    mocks.getBankTransactions.mockResolvedValue([]);
    const customAccount = { ...account, planningHorizonMonths, customEndDate: '2027-02' };
    const forecastMonths = async (endDate?: string) => {
      const bills = await computeCardBillTransfersForAccount('user-alex', 'acc', customAccount, [], [], undefined, endDate);
      return bills.filter((bill) => bill.basis === 'forecast').map((bill) => bill.yearMonth);
    };
    expect(await forecastMonths()).toEqual(['2026-12', '2027-01', '2027-02']);
    expect(await forecastMonths('2027-01')).toEqual(['2026-12', '2027-01']);
    expect(await forecastMonths('2027-06')).toEqual(['2026-12', '2027-01', '2027-02']);
  });

  it('caps an imported custom end date at the projection safety limit', async () => {
    mocks.getBankConnections.mockResolvedValue([{ ...connection, linkedAccounts: [forecastCard] }]);
    mocks.getBankTransactions.mockResolvedValue([]);
    const importedAccount = { ...account, planningHorizonMonths: -1, customEndDate: '9999-12' };
    const bills = await computeCardBillTransfersForAccount('user-alex', 'acc', importedAccount, [], []);
    const forecasts = bills.filter((bill) => bill.basis === 'forecast');
    expect(forecasts.length).toBeLessThanOrEqual(MAX_MONTH_ITERATIONS);
    expect(forecasts.at(-1)?.yearMonth).toBe(addMonths('2026-09', MAX_MONTH_ITERATIONS));
  });
});

describe('bank data loader (PERF-06)', () => {
  it('reads the connection list and each linked ledger once per projection', async () => {
    mocks.getLatestSnapshot.mockResolvedValue(
      createMockSnapshot({
        entityId: 'acc',
        yearMonth: '2026-09',
        actualBalance: 1000,
        source: 'bank-sync',
        createdAt: '2026-09-27T09:00:00.000Z',
      })
    );
    mocks.getBankTransactions.mockResolvedValue([tx({ bookingDate: '2026-09-02', amount: -50 })]);

    const inputs = await gatherProjectionInputs('user-alex', 'acc');
    await Promise.all([
      computeCardBillTransfersForAccount('user-alex', 'acc', account, [salary, rent], [], inputs!.bankData),
      getLinkedCashBankTransactions('user-alex', 'acc', inputs!.bankData),
      getCardPaymentSourcesForAccount('user-alex', 'acc', inputs!.bankData),
    ]);

    expect(mocks.getBankConnections).toHaveBeenCalledTimes(1);
    const ledgerCalls = mocks.getBankTransactions.mock.calls.map((c) => c[1]).sort();
    expect(ledgerCalls).toEqual(['link-card', 'link-cash']);
  });
});

describe('taggedSpendForMonth (card forecast bill)', () => {
  const netflix = createMockRecurringItem({
    id: 'rec-netflix',
    type: 'expense',
    name: 'Netflix',
    amount: 15.99,
    category: 'Subscriptions',
    startDate: '2026-01',
    paidByCardLinkId: 'card-1',
  });
  const overrides = [
    createMockPlannedItem({
      kind: 'one-off',
      name: 'Netflix',
      amount: 15.99,
      scheduledDate: '2026-03',
      isRecurringOverride: true,
      linkedRecurringItemId: 'rec-netflix',
      skipOccurrence: true,
    }),
    createMockPlannedItem({
      kind: 'one-off',
      name: 'Netflix',
      amount: 22.99,
      scheduledDate: '2026-04',
      isRecurringOverride: true,
      linkedRecurringItemId: 'rec-netflix',
    }),
  ];

  it('drops a skipped occurrence and uses an overridden amount', () => {
    expect(taggedSpendForMonth([netflix], overrides, '2026-03', 'card-1')).toBe(0);
    expect(taggedSpendForMonth([netflix], overrides, '2026-04', 'card-1')).toBeCloseTo(22.99, 2);
    expect(taggedSpendForMonth([netflix], overrides, '2026-05', 'card-1')).toBeCloseTo(15.99, 2);
  });

  it('never counts an override row as extra spend, even if it carries the card tag', () => {
    const tagged = overrides.map((o) => ({
      ...o,
      paidByCardLinkId: 'card-1',
      isReimbursable: true,
      reimbursementStatus: 'pending' as const,
      expectedReimbursementMonth: '2026-05',
    }));
    expect(taggedSpendForMonth([netflix], tagged, '2026-04', 'card-1')).toBeCloseTo(22.99, 2);

    const cardRows = calculateProjection(account, [netflix], tagged);
    expect(cardRows.every((row) => row.totalExpenses === 0 && row.totalIncome === 0)).toBe(true);

    const cashParent = { ...netflix, paidByCardLinkId: undefined };
    expect(taggedSpendForMonth([cashParent], tagged, '2026-04', 'card-1')).toBe(0);
    const cashRows = calculateProjection(account, [cashParent], tagged);
    expect(cashRows.find((row) => row.yearMonth === '2026-03')?.expenseBreakdown).toEqual([]);
    expect(cashRows.find((row) => row.yearMonth === '2026-04')?.expenseBreakdown).toMatchObject([
      { itemId: cashParent.id, amount: 22.99, isOverridden: true },
    ]);
    expect(cashRows.every((row) => row.totalIncome === 0)).toBe(true);
  });
});

describe('reviewing What If inputs', () => {
  beforeEach(() => {
    mocks.getBankTransactions.mockResolvedValue([]);
    mocks.getLatestSnapshot.mockResolvedValue(null);
  });

  it('returns only comparable month ends, with the original terms and a stable review id', async () => {
    const preview = await runScenarioProjection(account.id, [
      { type: 'modify-amount', itemId: rent.id, name: 'Stale label', newAmount: 945 },
      { type: 'add-income', name: '  Bonus  ', amount: 100 },
    ]);
    const result = preview.data!;
    expect(result.current[0].yearMonth).toBe('2026-09');
    expect(result.summary.monthsProjected).toBe(result.current.length);
    expect(result.current.map((m) => m.yearMonth)).toEqual(result.modified.map((m) => m.yearMonth));
    expect(result.changes[0]).toMatchObject({
      accountId: account.id, currency: account.currency, month: '2026-09',
      mod: { name: rent.name }, target: { kind: 'recurring', name: rent.name, updatedAt: rent.updatedAt, amount: 800 },
    });
    const addition = result.changes[1].mod;
    expect(addition).toMatchObject({ name: 'Bonus', frequency: 'monthly', changeId: expect.any(String) });
    const again = await runScenarioProjection(account.id, [addition]);
    expect(again.data?.changes[0].mod).toEqual(addition);
    expect(again.data!.modified[0].endingBalance - again.data!.current[0].endingBalance).toBe(100);
  });

  it('distinguishes a delayed notification from a fresh change during or after a run', async () => {
    const changed = () => publishDataChanges(['user:user-alex:accounts']);
    changed();
    const draft = { type: 'add-income', amount: 10 } as const;
    const run = await runScenarioProjection(account.id, [draft]);
    expect(run.data?.revision).toBeTruthy();
    expect((await getScenarioItems(account.id)).data?.revision).toBe(run.data?.revision);
    changed();
    expect((await getScenarioItems(account.id)).data?.revision).not.toBe(run.data?.revision);
    mocks.getBankConnections.mockImplementationOnce(async () => { changed(); return []; });
    const concurrent = await runScenarioProjection(account.id, [draft]);
    expect(concurrent).toMatchObject({ success: false, error: expect.stringContaining('during the calculation') });
  });

  it('rejects duplicate targets, stale rows, invalid dates and events outside the forecast', async () => {
    const cancel = { type: 'remove-item', itemId: rent.id } as const;
    expect((await runScenarioProjection(account.id, [cancel, { type: 'modify-amount', itemId: rent.id, newAmount: 100 }])).success).toBe(false);
    expect((await runScenarioProjection(account.id, [{ ...cancel, itemId: 'stale' }])).success).toBe(false);
    for (const scheduledDate of ['2026-00', '2026-13', '2026-08', '2050-12']) {
      const preview = await runScenarioProjection(account.id, [{ type: 'add-income', amount: 10, isOneOff: true, scheduledDate }]);
      expect(preview.success).toBe(false);
    }
    expect((await runScenarioProjection(account.id, [{ type: 'add-income', amount: -1 }])).success).toBe(false);
    mocks.getAccountById.mockResolvedValueOnce({ ...account, isArchived: true });
    expect((await runScenarioProjection(account.id, [cancel])).success).toBe(false);
  });

  it('never counts an addition already saved to the plan twice', async () => {
    const changeId = 'c032263b-a27c-4c59-b80e-c0d49d302739';
    mocks.getAccountProjectionData.mockResolvedValueOnce({
      recurringItems: [{ ...rent, id: changeId }], plannedItems: [], salaryConfigs: [], taxedIncomes: [],
    });
    const preview = await runScenarioProjection(account.id, [{ type: 'add-expense', amount: rent.amount, changeId }]);
    expect(preview).toMatchObject({ success: false, error: expect.stringMatching(/already in your plan/) });
  });

  it('refuses partial booked payments and transfer reads', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.getBankTransactions.mockRejectedValueOnce(new Error('Cash ledger unavailable'));
      const draft = { type: 'add-income', amount: 100 } as const;
      expect((await runScenarioProjection(account.id, [draft])).success).toBe(false);
      mocks.getGoals.mockRejectedValueOnce(new Error('Transfers unavailable'));
      expect((await runScenarioProjection(account.id, [draft])).success).toBe(false);
    } finally {
      log.mockRestore();
    }
  });
});

describe('scenario projection for a reimbursable card purchase', () => {
  const purchase = createMockPlannedItem({
    accountId: account.id,
    id: 'ticket',
    name: 'Conference ticket',
    amount: 100,
    scheduledDate: '2026-11',
    paidByCardLinkId: 'link-card',
    isReimbursable: true,
    reimbursementStatus: 'pending',
    expectedReimbursementMonth: '2027-01',
  });

  beforeEach(() => {
    mocks.getAccountProjectionData.mockResolvedValue({
      recurringItems: [], plannedItems: [purchase], salaryConfigs: [], taxedIncomes: [],
    });
    mocks.getLatestSnapshot.mockResolvedValue(createMockSnapshot({
      entityId: account.id, yearMonth: '2026-09', actualBalance: 1000, source: 'manual',
    }));
    mocks.getBankConnections.mockResolvedValue([{
      ...connection,
      linkedAccounts: connection.linkedAccounts.map((link) => link.id === 'link-card'
        ? { ...link, statementDay: 20, paymentDueDay: 10, lastStatementBalance: 90 }
        : link),
    }]);
    mocks.getBankTransactions.mockResolvedValue([]);
  });

  it.each([
    { modification: { type: 'modify-amount', itemId: purchase.id, newAmount: 160 }, amount: 160 },
    { modification: { type: 'remove-item', itemId: purchase.id }, amount: 0 },
  ] as const)('uses the modified purchase for the future bill and reimbursement ($modification.type)', async ({ modification, amount }) => {
    const result = await runScenarioProjection(account.id, [modification]);
    expect(result.success).toBe(true);
    for (const [rows, expected] of [[result.data!.current, 100], [result.data!.modified, amount]] as const) {
      // September's closed statement costs 90 in October. November's purchase
      // affects cash in December only and is fully reimbursed in January.
      const end = (month: string) => rows.find((row) => row.yearMonth === month)?.endingBalance;
      expect(end('2026-10')).toBe(end('2026-09')! - 90);
      expect(end('2026-11')).toBe(end('2026-10'));
      expect(end('2026-12')).toBe(end('2026-11')! - expected);
      expect(end('2027-01')).toBe(end('2026-12')! + expected);
    }
  });
});

it('never injects an imported goal in a different currency into cashflow', async () => {
  const goal = {
    id: 'eur', name: 'Holiday', currency: 'EUR', trackingMethod: 'account-balance', linkedAccountId: 'cash',
    goalType: 'spend', targetDate: '2026-03', targetAmount: 1200, injectIntoCashflow: true, isArchived: false,
  };
  mocks.getGoals.mockResolvedValueOnce([goal, { ...goal, id: 'dollar', currency: 'USD' }]);
  expect(await getGoalTransfersForAccount('alex', 'cash', 'EUR')).toEqual([
    { yearMonth: '2026-03', goalId: 'eur', goalName: 'Holiday', amount: 1200 },
  ]);
});
