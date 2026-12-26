'use server';

/**
 * Page-level aggregate READ actions for the heaviest dashboards.
 *
 * Next.js runs client-invoked server actions one at a time (the app-router
 * action queue), so a page that `Promise.all`s many actions still pays one
 * serial HTTP round trip + `auth()` per call — Overview used to make ~34.
 * Each action here authenticates once, validates its (empty) input, fans out
 * server-side in parallel over the cached DB readers / shared helpers, and
 * returns one `ApiResponse<T>`. No mutations and no cache tags of their own:
 * freshness comes from the underlying cached readers' tags, so the pages'
 * refresh-after-mutation callbacks simply call these again.
 */

import { z } from 'zod';
import { format } from 'date-fns';
import { auth } from '@/lib/auth';
import {
  cachedGetAccounts,
  cachedGetGoals,
  cachedGetLatestCompletedSession,
  cachedGetMortgageProjectionData,
  cachedGetMortgagesForUser,
  cachedGetUserPreferences,
  cachedGetSplitGroupsForUser,
} from '@/lib/db/cached';
import { computeSafeToSpend, computeUpcoming, type SafeToSpend, type UpcomingItem } from '@/lib/home-outlook';
import { isEuriborUpdateDue } from '@/lib/mortgage-utils';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import { createBankDataLoader, getLinkedCashBankTransactions } from '@/lib/projection-inputs';
import { pickBudgetBanner } from '@/lib/wealth-assembly';
import { computeAccountProjection } from '@/lib/account-projection';
import { gatherWealthInputs, gatherWealthWithHistory, WealthInputError } from '@/lib/wealth-inputs';
import type { WealthHistoryMonth } from '@/lib/wealth-history';
import { getBudgets } from '@/lib/actions/budgets';
import {
  getBankConnectionsNeedingAttention,
  getHomeBankGlance,
  type ConnectionAttention,
  type HomeBankAccountGlance,
} from '@/lib/actions/bank';
import { getSplitActivity, getSplitGroupView } from '@/lib/actions/split-groups';
import type { WealthInputs } from '@/lib/wealth-assembly';
import type {
  ApiResponse,
  Budget,
  Currency,
  FinancialAccount,
  Goal,
  ReconciliationSession,
  SplitActivityEvent,
  SplitGroup,
  SplitMemberBalance,
  UserPreferences,
} from '@/types';

// These actions take no arguments; the schema rejects anything a caller
// might smuggle in, keeping the auth → validate → read convention explicit.
const noArgsSchema = z.tuple([]);

/** A non-critical part: failure falls back (logged) instead of failing the page. */
async function soft<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    console.error(`Dashboard data: ${label} failed:`, error);
    return fallback;
  }
}

function failure<T>(error: unknown, fallbackMessage: string): ApiResponse<T> {
  if (error instanceof WealthInputError) {
    console.error(`Dashboard data: ${error.message}:`, (error as { cause?: unknown }).cause);
    return { success: false, error: `Couldn't load your ${error.part}. Try again.` };
  }
  console.error(fallbackMessage, error);
  return { success: false, error: fallbackMessage };
}

// ============================================================
// OVERVIEW
// ============================================================

export interface OverviewData {
  /** The signed-in user, so the page can assemble the member's own slice at once. */
  userId: string;
  /** Real month-end net worth before this month (oldest first; may be empty). */
  historyByCurrency: Partial<Record<Currency, WealthHistoryMonth[]>>;
  /** Every wealth-projection input (required: any failed read fails the action). */
  wealth: WealthInputs;
  /** Month of the latest completed check-in, or null. */
  lastReconciledMonth: string | null;
  budgets: Budget[];
  checkInRemindersEnabled: boolean;
  bankAttention: ConnectionAttention[];
}

/**
 * Everything `/overview` renders, in one round trip. The wealth inputs are
 * REQUIRED — if any of them fails the whole action fails (naming the part), so
 * the page never shows totals computed from a silently-missing collection.
 * Reminder inputs (check-in session, budgets, preferences, bank attention) are
 * non-critical and fall back to "no reminder".
 */
export async function getOverviewData(...args: unknown[]): Promise<ApiResponse<OverviewData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!noArgsSchema.safeParse(args).success) return { success: false, error: 'Invalid request' };
    const userId = session.user.id;

    const [{ wealth, historyByCurrency }, lastSession, budgets, prefs, bankAttention] = await Promise.all([
      gatherWealthWithHistory(userId),
      soft<ReconciliationSession | null>('check-in session', null, () => cachedGetLatestCompletedSession(userId)),
      soft('budgets', [] as Budget[], async () => {
        const res = await getBudgets();
        return res.success && res.data ? res.data : [];
      }),
      soft<UserPreferences | null>('preferences', null, () => cachedGetUserPreferences(userId)),
      soft('bank attention', [] as ConnectionAttention[], async () => {
        const res = await getBankConnectionsNeedingAttention();
        return res.success && res.data ? res.data : [];
      }),
    ]);

    return {
      success: true,
      data: {
        userId,
        historyByCurrency,
        wealth,
        lastReconciledMonth: lastSession?.yearMonth ?? null,
        budgets,
        checkInRemindersEnabled: prefs ? prefs.checkInRemindersEnabled !== false : true,
        bankAttention,
      },
    };
  } catch (error) {
    return failure(error, 'Failed to load the overview');
  }
}

// ============================================================
// GOALS
// ============================================================

export interface GoalsPageData {
  userId: string;
  goals: Goal[];
  /** All accounts (archived included) — the goal dialog's picker and the missing-account warning. */
  accounts: FinancialAccount[];
  /**
   * Wealth inputs (incl. projections for every active AND goal-linked
   * account), or null when no active goal needs projections (all manual).
   */
  wealth: WealthInputs | null;
}

/**
 * `/goals` in one round trip. Projections are computed once: the wealth
 * gather projects every active account plus any (archived) goal-linked
 * account, and the page reuses those series for account-balance goals.
 */
export async function getGoalsPageData(...args: unknown[]): Promise<ApiResponse<GoalsPageData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!noArgsSchema.safeParse(args).success) return { success: false, error: 'Invalid request' };
    const userId = session.user.id;

    const [goals, accounts] = await Promise.all([cachedGetGoals(userId), cachedGetAccounts(userId)]);
    const activeGoals = goals.filter((g) => !g.isArchived);
    const linkedAccountIds = [...new Set(
      activeGoals
        .filter((g) => g.trackingMethod === 'account-balance' && g.linkedAccountId)
        .map((g) => g.linkedAccountId as string)
    )];

    // The wealth projection is needed for net-worth goals directly AND for the
    // joint plan whenever ANY non-manual goal exists (an account-balance goal's
    // claim also reduces the net-worth pool — see computeGoalPlan).
    const wealth = activeGoals.some((g) => g.trackingMethod !== 'manual')
      ? await gatherWealthInputs(userId, { extraProjectionAccountIds: linkedAccountIds })
      : null;

    return { success: true, data: { userId, goals, accounts, wealth } };
  } catch (error) {
    return failure(error, 'Failed to load goals');
  }
}

// ============================================================
// HOME
// ============================================================

/** Home's "This month" tile: the primary account's current-month row. */
export interface HomeGlance {
  yearMonth: string;
  startingBalance: number;
  totalIncome: number;
  totalExpenses: number;
  endingBalance: number;
  netChange: number;
  currency: Currency;
  isActualized?: boolean;
  /** Null without a live bank balance for this month. */
  safeToSpend: SafeToSpend | null;
}

export interface HomeUpcomingItem extends UpcomingItem {
  accountId: string;
  accountName: string;
  currency: Currency;
}

export interface HomeReminders {
  checkInRemindersEnabled: boolean;
  lastReconciledMonth: string | null;
  euriborDue: { name: string; lastResetDate: Date } | null;
  budgetBanner: ReturnType<typeof pickBudgetBanner>;
}

export interface HomeSplitGroupLine {
  group: SplitGroup;
  balances: SplitMemberBalance[];
}

export interface HomeData {
  glance: HomeGlance | null;
  upcoming: HomeUpcomingItem[];
  reminders: HomeReminders | null;
  bankGlance: HomeBankAccountGlance[];
  bankAttention: ConnectionAttention[];
  splitGroups: HomeSplitGroupLine[];
  splitGroupsFailed: boolean;
  splitActivity: SplitActivityEvent[];
}

/**
 * Home's money outlook: the primary account's month-end glance with what is
 * safe to spend, and what is coming up on every active account.
 *
 * Projections run only to the end of next month (`endDate` — the engine stops
 * there; `startDate` is deliberately NOT set because skipped months don't carry
 * their balance forward) and skip the bank retrospective.
 */
async function computeHomeOutlook(userId: string): Promise<{ glance: HomeGlance | null; upcoming: HomeUpcomingItem[] }> {
  const [allAccounts, goals] = await Promise.all([cachedGetAccounts(userId), cachedGetGoals(userId)]);
  const accounts = allAccounts.filter((a) => !a.isArchived);
  if (accounts.length === 0) return { glance: null, upcoming: [] };
  const today = format(new Date(), 'yyyy-MM-dd');
  const ym = today.slice(0, 7);
  const bankData = createBankDataLoader(userId);

  const perAccount = await Promise.all(
    accounts.map(async (account) => {
      // An account that starts in the future has no current-month row — project
      // to its first month instead.
      const next = addMonths(ym, 1);
      const endDate = account.startingDate > next ? account.startingDate : next;
      const [result, transactions] = await Promise.all([
        computeAccountProjection(userId, account.id, { filters: { endDate } }),
        getLinkedCashBankTransactions(userId, account.id, bankData),
      ]);
      return { account, monthly: result?.monthly ?? [], transactions };
    })
  );

  const primary = perAccount[0];
  const row = primary.monthly.find((m) => m.yearMonth === ym) ?? primary.monthly[0];
  const pendingOut = primary.transactions.reduce(
    (sum, t) => (t.status === 'pending' && t.amount < 0 ? sum - t.amount : sum), 0
  );
  const goalTargets = goals
    .filter((g) => !g.isArchived && g.trackingMethod === 'account-balance'
      && g.linkedAccountId === primary.account.id && g.currency === primary.account.currency && g.goalType !== 'spend')
    .map((g) => g.targetAmount);

  return {
    glance: row
      ? {
          yearMonth: row.yearMonth,
          startingBalance: row.startingBalance,
          totalIncome: row.totalIncome,
          totalExpenses: row.totalExpenses,
          endingBalance: row.endingBalance,
          netChange: row.netChange,
          currency: primary.account.currency,
          isActualized: row.isActualized,
          safeToSpend: computeSafeToSpend(row, pendingOut, goalTargets, today),
        }
      : null,
    upcoming: perAccount
      .flatMap(({ account, monthly, transactions }) =>
        computeUpcoming(monthly.filter((m) => m.yearMonth >= ym), transactions, today).map((item) => ({
          ...item,
          key: `${account.id}:${item.key}`,
          accountId: account.id,
          accountName: account.name,
          currency: account.currency,
        }))
      )
      .sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999') || y.amount - x.amount),
  };
}

/** The reminders Overview shows too; Simple mode only ever sees them here. */
async function gatherHomeReminders(userId: string): Promise<HomeReminders> {
  const now = new Date();
  const [lastSession, prefs, budgets, mortgages] = await Promise.all([
    cachedGetLatestCompletedSession(userId),
    cachedGetUserPreferences(userId),
    getBudgets(),
    cachedGetMortgagesForUser(userId),
  ]);
  let euriborDue: HomeReminders['euriborDue'] = null;
  for (const mortgage of mortgages) {
    if (mortgage.isArchived || euriborDue) continue;
    const inputs = await cachedGetMortgageProjectionData(mortgage.id);
    if (!inputs?.mortgage.members.some((m) => m.userId === userId)) continue;
    const due = isEuriborUpdateDue(inputs.mortgage, inputs.rates, now);
    if (due.due) euriborDue = { name: mortgage.name, lastResetDate: due.lastResetDate };
  }
  return {
    checkInRemindersEnabled: prefs?.checkInRemindersEnabled !== false,
    lastReconciledMonth: lastSession?.yearMonth ?? null,
    euriborDue,
    budgetBanner: pickBudgetBanner(budgets.success && budgets.data ? budgets.data : [], getCurrentYearMonth()),
  };
}

async function gatherHomeSplitGroups(userId: string): Promise<HomeSplitGroupLine[]> {
  const groups = await cachedGetSplitGroupsForUser(userId);
  const views = await Promise.all(groups.map(({ id }) => getSplitGroupView(id)));
  return views.map((view) => {
    if (!view.success || !view.data) throw new Error('Failed to load all Split balances');
    const { group, balances } = view.data;
    return { group, balances };
  }).filter(({ group, balances }) => !group.isArchived ||
    balances.some((b) => b.userId === userId && b.netCents !== 0));
}

/**
 * Everything Home renders, in one round trip. Home shows no authoritative
 * totals, so each part keeps the old per-widget behavior: a failing part
 * resolves empty (logged) rather than failing the page. Split recurrence
 * catch-up is a MUTATION and stays a separate call from the client.
 */
export async function getHomeData(...args: unknown[]): Promise<ApiResponse<HomeData>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    if (!noArgsSchema.safeParse(args).success) return { success: false, error: 'Invalid request' };
    const userId = session.user.id;

    const [{ glance, upcoming }, reminders, bankGlance, bankAttention, splitGroups, splitActivity] = await Promise.all([
      soft('home outlook', { glance: null, upcoming: [] } as Awaited<ReturnType<typeof computeHomeOutlook>>, () => computeHomeOutlook(userId)),
      soft<HomeReminders | null>('home reminders', null, () => gatherHomeReminders(userId)),
      soft('bank glance', [] as HomeBankAccountGlance[], async () => {
        const res = await getHomeBankGlance();
        return res.success && res.data ? res.data : [];
      }),
      soft('bank attention', [] as ConnectionAttention[], async () => {
        const res = await getBankConnectionsNeedingAttention();
        return res.success && res.data ? res.data : [];
      }),
      soft<HomeSplitGroupLine[] | null>('split groups', null, () => gatherHomeSplitGroups(userId)),
      soft('split activity', [] as SplitActivityEvent[], async () => {
        const res = await getSplitActivity(5);
        return res.success && res.data ? res.data : [];
      }),
    ]);

    return { success: true, data: {
      glance, upcoming, reminders, bankGlance, bankAttention, splitActivity,
      splitGroups: splitGroups ?? [], splitGroupsFailed: splitGroups === null,
    } };
  } catch (error) {
    return failure(error, 'Failed to load home');
  }
}
