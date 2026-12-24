/**
 * Saves everything the onboarding wizard collected, in one go at the end.
 *
 * Saving per step created a second account when the user went Back and Next
 * again, and a failed step was skipped silently. Here each finished part is
 * recorded in `progress`, so trying again after an error continues where it
 * stopped instead of repeating what already worked.
 */

import type { ApiResponse, Currency, SalaryBenefit, YearMonth } from '@/types';

export interface OnboardingPlan {
  account: { name: string; currency: Currency; startingBalance: number };
  income:
    | { kind: 'none' }
    | { kind: 'simple'; name: string; amount: number }
    | {
        kind: 'salary';
        name: string;
        grossSalary: number;
        taxRate: number;
        contributionsRate: number;
        otherDeductions: number;
        benefits: SalaryBenefit[];
      };
  expenses: { name: string; amount: number }[];
  startMonth: YearMonth;
}

export interface OnboardingProgress {
  accountId?: string;
  incomeSaved?: boolean;
  /** How many of the plan's valid expenses are saved, in order. */
  expensesSaved: number;
}

type Result<T = unknown> = Pick<ApiResponse<T>, 'success' | 'data' | 'error'>;

export interface OnboardingActions {
  createAccount: (data: {
    name: string; currency: Currency; startingBalance: number; startingDate: YearMonth; planningHorizonMonths: number;
  }) => Promise<Result<{ id: string }>>;
  createItem: (accountId: string, data: {
    type: 'income' | 'expense'; name: string; amount: number; frequency: 'monthly'; startDate: YearMonth;
  }) => Promise<Result>;
  createSalary: (accountId: string, data: {
    name: string; grossSalary: number; taxRate: number; contributionsRate: number; otherDeductions: number;
    benefits: SalaryBenefit[]; startDate: YearMonth; isActive: boolean; isLinkedToRecurring: boolean;
  }) => Promise<Result>;
}

export const validExpenses = (expenses: OnboardingPlan['expenses']) =>
  expenses.map((e) => ({ ...e, name: e.name.trim() })).filter((e) => e.name && e.amount > 0);

/** Returns null when everything is saved, else a message to show. Mutates `progress`. */
export async function saveOnboarding(
  plan: OnboardingPlan,
  progress: OnboardingProgress,
  actions: OnboardingActions
): Promise<string | null> {
  const attempt = async <T>(what: string, run: () => Promise<Result<T>>): Promise<{ data?: T; error?: string }> => {
    try {
      const res = await run();
      if (res.success) return { data: res.data };
      return { error: `Couldn't save ${what}${res.error ? `: ${res.error}` : ''}. Try again.` };
    } catch {
      return { error: `Couldn't save ${what}. Check your connection and try again.` };
    }
  };

  if (!progress.accountId) {
    const { data, error } = await attempt('your account', () =>
      actions.createAccount({ ...plan.account, startingDate: plan.startMonth, planningHorizonMonths: 60 })
    );
    if (error || !data) return error ?? "Couldn't save your account. Try again.";
    progress.accountId = data.id;
  }
  const accountId = progress.accountId;

  const income = plan.income;
  if (!progress.incomeSaved && income.kind !== 'none') {
    const { error } = await attempt('your income', () =>
      income.kind === 'salary'
        ? actions.createSalary(accountId, {
            name: income.name,
            grossSalary: income.grossSalary,
            taxRate: income.taxRate,
            contributionsRate: income.contributionsRate,
            otherDeductions: income.otherDeductions,
            benefits: income.benefits,
            startDate: plan.startMonth,
            isActive: true,
            isLinkedToRecurring: true,
          })
        : actions.createItem(accountId, {
            type: 'income', name: income.name, amount: income.amount, frequency: 'monthly', startDate: plan.startMonth,
          })
    );
    if (error) return error;
  }
  progress.incomeSaved = true;

  const expenses = validExpenses(plan.expenses);
  for (let i = progress.expensesSaved; i < expenses.length; i++) {
    const expense = expenses[i];
    const { error } = await attempt(`"${expense.name}"`, () =>
      actions.createItem(accountId, {
        type: 'expense', name: expense.name, amount: expense.amount, frequency: 'monthly', startDate: plan.startMonth,
      })
    );
    if (error) return error;
    progress.expensesSaved = i + 1;
  }
  return null;
}
