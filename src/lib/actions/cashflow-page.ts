'use server';

/** Reads for the Cashflow page and its item form, one request each (see dashboard-data.ts for why). */

import { auth } from '@/lib/auth';
import { getCardStatementBreakdownForAccount, type CardStatementBreakdown } from '@/lib/actions/bank';
import { cardOptionsFor } from '@/lib/bank/card-assignment';
import { computeAccountProjection, type AccountProjectionResult } from '@/lib/account-projection';
import {
  cachedGetAccountById, cachedGetAccountProjectionData, cachedGetBankConnections, cachedGetReconciliationSessions, cachedGetUserPreferences,
} from '@/lib/db/cached';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import type { ApiResponse, PlannedItem, RecurringItem, SalaryConfig, TaxedIncome, UserPreferences, YearMonth } from '@/types';

export interface CashflowPageData
  extends Pick<AccountProjectionResult, 'monthly' | 'retrospective' | 'salaryConfigs' | 'taxedIncomes' | 'cardReview'> {
  /** Months with a finished check-in. */
  reconciledMonths: YearMonth[];
  /** What the card bill of the asked-for month consists of. */
  cardBreakdowns: CardStatementBreakdown[];
}

export async function getCashflowPage(accountId: string, month: YearMonth): Promise<ApiResponse<CashflowPageData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!idSchema.safeParse(accountId).success || !yearMonthSchema.safeParse(month).success) {
      return { success: false, error: 'Account not found' };
    }
    const [result, sessions, cards] = await Promise.all([
      computeAccountProjection(session.user.id, accountId, { withRetrospective: true, reviewCards: true }),
      cachedGetReconciliationSessions(session.user.id),
      getCardStatementBreakdownForAccount(accountId, month),
    ]);
    if (!result) return { success: false, error: 'Account not found' };
    const { monthly, retrospective, salaryConfigs, taxedIncomes } = result;
    return {
      success: true,
      data: {
        monthly,
        retrospective,
        salaryConfigs,
        taxedIncomes,
        reconciledMonths: sessions.filter((s) => s.status === 'completed').map((s) => s.yearMonth),
        cardBreakdowns: cards.data ?? [],
        cardReview: result.cardReview,
      },
    };
  } catch (error) {
    console.error('Get cashflow page error:', error);
    return { success: false, error: 'Failed to calculate the forecast' };
  }
}

export interface CashflowItemsData {
  recurring: RecurringItem[];
  planned: PlannedItem[];
  salaries: SalaryConfig[];
  taxedIncomes: TaxedIncome[];
  preferences: UserPreferences | null;
  cards: ReturnType<typeof cardOptionsFor>;
}

/** Every item of one account, plus what the item form offers to choose from. */
export async function getCashflowItems(accountId: string): Promise<ApiResponse<CashflowItemsData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const userId = session.user.id;
    if (!idSchema.safeParse(accountId).success) return { success: false, error: 'Account not found' };
    const account = await cachedGetAccountById(userId, accountId);
    if (!account) return { success: false, error: 'Account not found' };
    const [items, preferences, connections] = await Promise.all([
      cachedGetAccountProjectionData(userId, accountId),
      cachedGetUserPreferences(userId),
      cachedGetBankConnections(userId),
    ]);
    return {
      success: true,
      data: {
        recurring: items.recurringItems,
        planned: items.plannedItems,
        salaries: items.salaryConfigs,
        taxedIncomes: items.taxedIncomes,
        preferences,
        cards: cardOptionsFor(account, connections),
      },
    };
  } catch (error) {
    console.error('Get cashflow items error:', error);
    return { success: false, error: 'Failed to load the items' };
  }
}
