'use server';

/** Reads for the monthly check-in, one request per step (see dashboard-data.ts for why). */

import { auth } from '@/lib/auth';
import { computeAccountProjection } from '@/lib/account-projection';
import { cachedGetAccounts, cachedGetLatestSnapshotsByEntity, cachedGetWealthData } from '@/lib/db/cached';
import {
  expectedCashBalance, expectedDebtState, expectedInvestmentBalance, expectedReceivableBalance,
} from '@/lib/reconcile-prefill';
import { yearMonthSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, Debt, FinancialAccount, InvestmentAccount, Receivable, YearMonth } from '@/types';

export interface CheckInEntities {
  accounts: FinancialAccount[];
  investments: InvestmentAccount[];
  receivables: Receivable[];
  debts: Debt[];
}

/** Everything with a balance to confirm. */
export async function getCheckInEntities(): Promise<ApiResponse<CheckInEntities>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const [accounts, wealth] = await Promise.all([cachedGetAccounts(session.user.id), cachedGetWealthData(session.user.id)]);
    const active = <T extends { isArchived: boolean }>(rows: T[]) => rows.filter((r) => !r.isArchived);
    return {
      success: true,
      data: {
        accounts: active(accounts),
        investments: active(wealth.investments),
        receivables: active(wealth.receivables),
        debts: active(wealth.debts),
      },
    };
  } catch (error) {
    console.error('Get check-in entities error:', error);
    return { success: false, error: 'Failed to load your balances' };
  }
}

export interface ExpectedBalance {
  expected: number;
  remainingInstallments?: number;
}

/**
 * What the forecasts hold for the START of `yearMonth`, per entity id. An
 * entity whose value can't be worked out is left out, and keeps its stored one.
 */
export async function getCheckInExpected(yearMonth: YearMonth): Promise<ApiResponse<Record<string, ExpectedBalance>>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!yearMonthSchema.safeParse(yearMonth).success) return { success: false, error: 'Invalid month' };
    const userId = session.user.id;
    const [accounts, wealth, snapshots] = await Promise.all([
      cachedGetAccounts(userId), cachedGetWealthData(userId), cachedGetLatestSnapshotsByEntity(userId),
    ]);
    const result: Record<string, ExpectedBalance> = {};
    const work = async (id: string, compute: () => ExpectedBalance | null | Promise<ExpectedBalance | null>) => {
      try {
        const value = await compute();
        if (value) result[id] = value;
      } catch (error) {
        console.error('Expected balance failed:', error);
      }
    };
    await Promise.all([
      ...accounts.filter((a) => !a.isArchived).map((a) => work(a.id, async () => {
        const projection = await computeAccountProjection(userId, a.id);
        const expected = projection && expectedCashBalance(projection.monthly, yearMonth);
        return expected === null ? null : { expected };
      })),
      ...wealth.investments.map((i) => work(i.id, () => ({
        expected: expectedInvestmentBalance(i, i.contributions, snapshots[`investment:${i.id}`] ?? null, yearMonth),
      }))),
      ...wealth.receivables.map((r) => work(r.id, () => ({
        expected: expectedReceivableBalance(r, r.repayments, snapshots[`receivable:${r.id}`] ?? null, yearMonth),
      }))),
      ...wealth.debts.map((d) => work(d.id, () => {
        const state = expectedDebtState(d, d.referenceRates, d.extraPayments, snapshots[`debt:${d.id}`] ?? null, yearMonth);
        return { expected: state.principal, remainingInstallments: state.remainingInstallments };
      })),
    ]);
    return { success: true, data: result };
  } catch (error) {
    console.error('Get check-in balances error:', error);
    return { success: false, error: 'Failed to work out the expected balances' };
  }
}
