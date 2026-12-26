'use server';

/** Monthly check-in. Opening and reviewing a month are read-only. */

import { z } from 'zod';
import { auth } from '@/lib/auth';
import { computeAccountProjection } from '@/lib/account-projection';
import { isCheckInDue } from '@/lib/checkin-utils';
import {
  cachedGetAccounts, cachedGetBalanceSnapshots, cachedGetDebtsWithDetails, cachedGetLatestCompletedSession,
  cachedGetUserPreferences, cachedGetWealthData,
} from '@/lib/db/cached';
import {
  expectedCashBalance, expectedDebtState, expectedInvestmentBalance, expectedReceivableBalance,
} from '@/lib/reconcile-prefill';
import { updateTag } from '@/lib/cache-tags';
import { CURRENCY_VALUES } from '@/lib/constants';
import { CheckInConflictError, saveMonthlyCheckIn as saveCheckIn } from '@/lib/db/reconciliation';
import { latestSnapshotsByEntity, snapshotEntityKey } from '@/lib/latest-snapshots';
import { getCurrentYearMonth } from '@/lib/projection';
import { idSchema, yearMonthSchema } from '@/lib/schemas/id.schema';
import type {
  ApiResponse, BalanceSnapshot, CheckInEntities, CheckInEntry, CheckInEstimate, CheckInIdentity, CheckInSaveResponse, YearMonth,
} from '@/types';

/** Whether the opted-in device should notify for its current month. */
export async function getCheckInReminderStatus(
  expectedUserId: string,
  month: YearMonth,
): Promise<ApiResponse<{ due: boolean }>> {
  try {
    const userId = (await auth())?.user?.id;
    if (!userId) return { success: false, error: 'Unauthorized' };
    if (!idSchema.safeParse(expectedUserId).success || !yearMonthSchema.safeParse(month).success) {
      return { success: false, error: 'Invalid request' };
    }
    if (expectedUserId !== userId) return { success: false, error: 'Unauthorized' };
    // At a time-zone boundary the device can enter a month before the server allows saving it.
    if (month > getCurrentYearMonth()) return { success: true, data: { due: false } };

    const prefs = await cachedGetUserPreferences(userId);
    if (prefs.checkInNotificationsEnabled !== true || prefs.checkInRemindersEnabled === false) {
      return { success: true, data: { due: false } };
    }
    const completed = await cachedGetLatestCompletedSession(userId);
    return { success: true, data: { due: isCheckInDue(true, completed?.yearMonth ?? null, month) } };
  } catch (error) {
    console.error('Get check-in reminder status error:', error);
    return { success: false, error: 'Failed to load check-in reminder status' };
  }
}

/** The month picker needs counts and identity, never schedules or payment history. */
export async function getCheckInEntities(): Promise<ApiResponse<CheckInEntities>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const [accounts, wealth] = await Promise.all([cachedGetAccounts(session.user.id), cachedGetWealthData(session.user.id)]);
    const active = (rows: (CheckInIdentity & { isArchived: boolean })[]) =>
      rows.filter(r => !r.isArchived).map(({ id, name, currency }) => ({ id, name, currency }));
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

const loanRefreshSchema = z.object({ id: idSchema, currency: z.enum(CURRENCY_VALUES) });

/**
 * Opening balances by type and id. A forecast cannot be run backwards from a
 * later anchor. Use a recorded opening for that month or leave the field blank.
 */
export async function getCheckInExpected(
  yearMonth: YearMonth, loan?: z.infer<typeof loanRefreshSchema>,
): Promise<ApiResponse<Record<string, CheckInEstimate>>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!yearMonthSchema.safeParse(yearMonth).success || yearMonth > getCurrentYearMonth()) {
      return { success: false, error: 'Choose the current month or an earlier month.' };
    }
    const refresh = loanRefreshSchema.optional().safeParse(loan);
    if (!refresh.success) return { success: false, error: 'Invalid loan.' };
    const target = refresh.data;
    const userId = session.user.id;
    // A changed installment plan should not require recalculating the cash
    // forecasts or risk replacing any unrelated opening in the draft.
    const [accounts, wealth, snapshots] = await Promise.all([
      target ? [] : cachedGetAccounts(userId),
      target ? cachedGetDebtsWithDetails(userId).then(debts => ({
        investments: [], receivables: [], debts: debts.filter(d => d.id === target.id && d.currency === target.currency),
      })) : cachedGetWealthData(userId),
      cachedGetBalanceSnapshots(userId),
    ]);
    const latest = latestSnapshotsByEntity(snapshots);
    const recorded = new Map(snapshots.filter(s => s.yearMonth === yearMonth).map(s => [snapshotEntityKey(s.entityType, s.entityId), s]));
    const result: Record<string, CheckInEstimate> = {};
    const work = async (
      key: string, start: YearMonth,
      compute: (anchor: BalanceSnapshot | null) => CheckInEstimate | Promise<CheckInEstimate>,
    ) => {
      const anchor = latest[key] ?? null;
      if (yearMonth < start || (anchor && yearMonth < anchor.yearMonth)) {
        const saved = recorded.get(key);
        const opening = saved?.source === 'bank-sync' ? saved.monthStartBalance : saved?.actualBalance;
        result[key] = {
          expected: opening == null ? null : saved?.entityType === 'debt' ? Math.abs(opening) : opening,
          historyOnly: true,
        };
        return;
      }
      result[key] = await compute(anchor);
    };

    // A failed read must never silently turn a stored starting value into a
    // confirmed opening. Missing forecast rows are safe to fill in manually.
    await Promise.all([
      ...accounts.filter(a => !a.isArchived).map(a => work(snapshotEntityKey('cash-account', a.id), a.startingDate, async () => {
        const projection = await computeAccountProjection(userId, a.id, { filters: { endDate: yearMonth } });
        return { expected: projection && expectedCashBalance(projection.monthly, yearMonth) };
      })),
      ...wealth.investments.filter(i => !i.isArchived).map(i => work(snapshotEntityKey('investment', i.id), i.valuationDate, anchor => ({
        expected: expectedInvestmentBalance(i, i.contributions, anchor, yearMonth),
      }))),
      ...wealth.receivables.filter(r => !r.isArchived).map(r => work(snapshotEntityKey('receivable', r.id), r.startDate, anchor => ({
        expected: expectedReceivableBalance(r, r.repayments, anchor, yearMonth),
      }))),
      ...wealth.debts.filter(d => !d.isArchived).map(d => work(snapshotEntityKey('debt', d.id), d.startDate, anchor => {
        const state = expectedDebtState(d, d.referenceRates, d.extraPayments, anchor, yearMonth);
        if (d.debtType !== 'fixed-installment') return { expected: state.principal };
        return {
          expected: state.principal,
          remainingInstallments: state.remainingInstallments,
          installmentBaseline: {
            startDate: d.startDate,
            anchorMonth: anchor && anchor.yearMonth >= d.startDate ? anchor.yearMonth : null,
            totalInstallments: d.totalInstallments ?? null,
            remainingInstallments: d.remainingInstallments ?? null,
            installmentAmount: d.installmentAmount ?? null,
          },
        };
      })),
    ]);
    return { success: true, data: result };
  } catch (error) {
    console.error('Get check-in balances error:', error);
    return { success: false, error: 'Failed to work out the expected balances' };
  }
}

const entriesSchema = z.array(z.object({
  entityType: z.enum(['cash-account', 'investment', 'receivable', 'debt']),
  entityId: idSchema,
  currency: z.enum(CURRENCY_VALUES),
  expectedBalance: z.number(),
  actualBalance: z.number(),
  remainingInstallments: z.number().int().nonnegative().optional(),
  installmentAmount: z.number().positive().optional(),
  installmentBaseline: z.object({
    startDate: yearMonthSchema,
    anchorMonth: yearMonthSchema.nullable(),
    totalInstallments: z.number().int().nonnegative().nullable(),
    remainingInstallments: z.number().int().nonnegative().nullable(),
    installmentAmount: z.number().nonnegative().nullable(),
  }).optional(),
}).refine(entry => {
  if (entry.entityType === 'debt' && (entry.actualBalance < 0 || entry.expectedBalance < 0)) return false;
  if (entry.entityType === 'receivable' && entry.actualBalance < 0) return false;
  if (entry.installmentBaseline) return entry.entityType === 'debt' && entry.remainingInstallments !== undefined;
  return entry.remainingInstallments === undefined && entry.installmentAmount === undefined;
})).min(1).refine(rows => new Set(rows.map(r => snapshotEntityKey(r.entityType, r.entityId))).size === rows.length);

export async function saveMonthlyCheckIn(yearMonth: YearMonth, entries: CheckInEntry[]): Promise<CheckInSaveResponse> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!yearMonthSchema.safeParse(yearMonth).success || yearMonth > getCurrentYearMonth()) {
      return { success: false, error: 'Choose the current month or an earlier month.' };
    }
    const parsed = entriesSchema.safeParse(entries);
    if (!parsed.success) return { success: false, error: 'Check the balances and installment details and try again.' };

    const userId = session.user.id;
    await saveCheckIn(userId, yearMonth, parsed.data);
    const tags = { 'cash-account': 'accounts', investment: 'investments', receivable: 'receivables', debt: 'debts' };
    updateTag(`user:${userId}:reconciliation`);
    for (const tag of new Set(parsed.data.map(row => tags[row.entityType]))) updateTag(`user:${userId}:${tag}`);
    return { success: true, data: null };
  } catch (error) {
    if (error instanceof CheckInConflictError) {
      if (error.conflictingDebtId) return {
        success: false, conflictingDebtId: error.conflictingDebtId,
        error: 'The loan terms changed while you were checking in. No balances were saved.',
      };
      return { success: false, error: 'Your accounts changed. Reopen the check-in to refresh your balances.' };
    }
    console.error('Monthly check-in error:', error);
    return { success: false, error: 'Could not save your check-in. Please try again.' };
  }
}
