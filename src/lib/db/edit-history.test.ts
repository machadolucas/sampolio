import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { FinancialAccount } from '@/types';
import { createAccount, getAccountById, updateAccount } from './accounts';
import { createDebt, getDebtById, updateDebt } from './debts';
import { EditHistoryConflictError } from './edit-history';
import { createInvestmentAccount, getInvestmentAccountById, updateInvestmentAccount } from './investments';
import { createBalanceSnapshot, getLatestSnapshot, saveMonthlyCheckIn } from './reconciliation';
import { closeDb } from './sqlite/client';

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { temp = useTempDataDir('sampolio-edit-history-'); });
afterAll(() => { closeDb(); temp.cleanup(); });

const startMonth = '2026-01';
const checkInMonth = '2026-03';

function makeCash(userId: string) {
  return createAccount(userId, {
    name: 'Cash', currency: 'EUR', startingBalance: 1000, startingDate: startMonth, planningHorizonMonths: 36,
  });
}

function makeDebt(userId: string) {
  return createDebt(userId, {
    name: 'Loan', currency: 'EUR', debtType: 'fixed-installment', initialPrincipal: 1200,
    startDate: startMonth, totalInstallments: 12, installmentAmount: 100,
  });
}

function makeInvestment(userId: string) {
  return createInvestmentAccount(userId, {
    name: 'Index fund', currency: 'EUR', startingValuation: 600, valuationDate: startMonth, annualGrowthRate: 4,
  });
}

describe('recorded balance history during entity edits', () => {
  it('rejects stale cash and debt amounts while allowing metadata after a fresh check-in', async () => {
    const userId = 'alex';
    const cash = await makeCash(userId);
    const debt = await makeDebt(userId);

    await saveMonthlyCheckIn(userId, checkInMonth, [
      { entityType: 'cash-account', entityId: cash.id, currency: 'EUR', expectedBalance: 1000, actualBalance: 1100 },
      {
        entityType: 'debt', entityId: debt.id, currency: 'EUR', expectedBalance: 1200, actualBalance: 800,
        remainingInstallments: 8,
        installmentBaseline: {
          startDate: startMonth, totalInstallments: 12, remainingInstallments: 12, installmentAmount: 100, anchorMonth: null,
        },
      },
    ]);

    await expect(updateAccount(userId, cash.id, { name: 'Everyday', startingBalance: cash.startingBalance }))
      .rejects.toThrow(EditHistoryConflictError);
    await expect(updateDebt(userId, debt.id, { name: 'Renamed loan', initialPrincipal: debt.initialPrincipal }))
      .rejects.toThrow(EditHistoryConflictError);
    expect(await getAccountById(userId, cash.id)).toMatchObject({ name: 'Cash', startingBalance: 1100 });
    expect(await getDebtById(userId, debt.id)).toMatchObject({ name: 'Loan', initialPrincipal: 800 });

    expect(await updateAccount(userId, cash.id, { name: 'Everyday', startingBalance: 1100 }))
      .toMatchObject({ name: 'Everyday', startingBalance: 1100 });
    expect(await updateDebt(userId, debt.id, { name: 'Renamed loan' }))
      .toMatchObject({ name: 'Renamed loan', initialPrincipal: 800, originalPrincipal: 1200, remainingInstallments: 8 });
    expect(await getLatestSnapshot(userId, 'cash-account', cash.id)).toMatchObject({ actualBalance: 1100 });
    expect(await getLatestSnapshot(userId, 'debt', debt.id)).toMatchObject({ actualBalance: -800 });
  });

  it('protects the cash opening without blocking bank sync or metadata', async () => {
    const userId = 'sam';
    const cash = await makeCash(userId);
    const bankFlags: Partial<FinancialAccount> = { bankSyncEnabled: true };
    await createBalanceSnapshot(userId, 'cash-account', cash.id, checkInMonth, 1000, 1100, 'bank-sync');

    await expect(updateAccount(userId, cash.id, { startingBalance: 1300 })).rejects.toThrow(EditHistoryConflictError);
    await expect(updateAccount(userId, cash.id, { currency: 'USD' })).rejects.toThrow(EditHistoryConflictError);
    await expect(updateAccount(userId, cash.id, { startingDate: '2026-04' })).rejects.toThrow(EditHistoryConflictError);
    expect(await updateAccount(userId, cash.id, bankFlags)).toMatchObject({ bankSyncEnabled: true });
    expect(await updateAccount(userId, cash.id, { startingDate: checkInMonth })).toMatchObject({ startingDate: checkInMonth });

    await createBalanceSnapshot(userId, 'cash-account', cash.id, checkInMonth, 1000, 1200, 'bank-sync');
    expect(await getLatestSnapshot(userId, 'cash-account', cash.id)).toMatchObject({ source: 'bank-sync', actualBalance: 1200 });
    expect(await getAccountById(userId, cash.id)).toMatchObject({ startingBalance: 1000, currency: 'EUR' });
  });

  it('protects debt dates and currency and accepts a start month equal to the first check-in', async () => {
    const userId = 'sam-debt';
    const debt = await makeDebt(userId);
    await createBalanceSnapshot(userId, 'debt', debt.id, checkInMonth, -1200, -1000);
    await createBalanceSnapshot(userId, 'debt', debt.id, '2026-05', -1000, -800);

    await expect(updateDebt(userId, debt.id, { currency: 'USD' })).rejects.toThrow(EditHistoryConflictError);
    await expect(updateDebt(userId, debt.id, { startDate: '2026-04' })).rejects.toThrow(EditHistoryConflictError);
    expect(await updateDebt(userId, debt.id, { startDate: checkInMonth })).toMatchObject({ startDate: checkInMonth });
  });

  it('protects investment dates and currency while preserving the checked-in valuation', async () => {
    const userId = 'alex-investment';
    const investment = await makeInvestment(userId);
    await saveMonthlyCheckIn(userId, checkInMonth, [
      { entityType: 'investment', entityId: investment.id, currency: 'EUR', expectedBalance: 600, actualBalance: 650 },
    ]);

    await expect(updateInvestmentAccount(userId, investment.id, { currency: 'USD' })).rejects.toThrow(EditHistoryConflictError);
    await expect(updateInvestmentAccount(userId, investment.id, { valuationDate: '2026-04' })).rejects.toThrow(EditHistoryConflictError);
    expect(await updateInvestmentAccount(userId, investment.id, { name: 'Portfolio', startingValuation: 620 }))
      .toMatchObject({ name: 'Portfolio', startingValuation: 620, currentValuation: 650 });
    expect(await getInvestmentAccountById(userId, investment.id)).toMatchObject({ valuationDate: startMonth, currency: 'EUR' });
    expect(await getLatestSnapshot(userId, 'investment', investment.id)).toMatchObject({ actualBalance: 650 });
  });

  it('scopes snapshots by user, entity type and entity id', async () => {
    const userId = 'alex-scoped';
    const cash = await makeCash(userId);
    const otherCash = await makeCash(userId);
    await createBalanceSnapshot('sam', 'cash-account', cash.id, checkInMonth, 1000, 1100);
    await createBalanceSnapshot(userId, 'investment', cash.id, checkInMonth, 1000, 1100);
    await createBalanceSnapshot(userId, 'cash-account', otherCash.id, checkInMonth, 1000, 1100);

    expect(await updateAccount(userId, cash.id, { currency: 'USD', startingDate: '2026-04', startingBalance: 1300 }))
      .toMatchObject({ currency: 'USD', startingDate: '2026-04', startingBalance: 1300 });
  });

  it('tolerates legacy openings before the start month and keeps their currency', async () => {
    const userId = 'sam-legacy';
    const cash = await makeCash(userId);
    await createBalanceSnapshot(userId, 'cash-account', cash.id, '2025-12', 1000, 1100);

    expect(await updateAccount(userId, cash.id, { startingDate: checkInMonth, startingBalance: 1300 }))
      .toMatchObject({ startingDate: checkInMonth, startingBalance: 1300 });
    await expect(updateAccount(userId, cash.id, { currency: 'USD' })).rejects.toThrow(EditHistoryConflictError);
    await expect(updateAccount(userId, cash.id, { startingDate: '2025-12', startingBalance: 1400 }))
      .rejects.toThrow(EditHistoryConflictError);
  });
});
