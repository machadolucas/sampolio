import { describe, expect, it, vi } from 'vitest';
import { saveOnboarding, type OnboardingActions, type OnboardingPlan, type OnboardingProgress } from './onboarding-save';

const plan: OnboardingPlan = {
  account: { name: 'Everyday', currency: 'EUR', startingBalance: 1200 },
  income: { kind: 'simple', name: 'Salary', amount: 2500 },
  expenses: [
    { name: 'Rent', amount: 900 },
    { name: 'Groceries', amount: 0 },
    { name: ' Phone ', amount: 20 },
  ],
  startMonth: '2026-12',
};
const actions = () => ({
  createAccount: vi.fn<OnboardingActions['createAccount']>(async () => ({ success: true, data: { id: 'account-1' } })),
  createItem: vi.fn<OnboardingActions['createItem']>(async () => ({ success: true })),
  createSalary: vi.fn<OnboardingActions['createSalary']>(async () => ({ success: true })),
  linkBank: vi.fn<OnboardingActions['linkBank']>(async () => ({ success: true })),
});
const names = (a: ReturnType<typeof actions>) => a.createItem.mock.calls.map(([, item]) => item.name);

describe('saveOnboarding', () => {
  it('saves the account, the income and the expenses that have an amount', async () => {
    const a = actions();
    expect(await saveOnboarding(plan, { expensesSaved: 0 }, a)).toBeNull();
    expect(a.createAccount).toHaveBeenCalledTimes(1);
    expect(names(a)).toEqual(['Salary', 'Rent', 'Phone']);
  });

  it('starts from the bank: links the account and keeps the accepted payments', async () => {
    const a = actions();
    const fromBank: OnboardingPlan = {
      ...plan, income: { kind: 'none' }, expenses: [], bank: { connectionId: 'conn', linkId: 'link' },
      suggested: [{ type: 'income', name: 'Employer', amount: 2500, dueDay: 15 }, { type: 'expense', name: 'Rent', amount: 900, category: 'Housing', dueDay: 2 }],
    };
    const progress: OnboardingProgress = { expensesSaved: 0 };
    a.linkBank.mockResolvedValueOnce({ success: false, error: 'offline' });
    expect(await saveOnboarding(fromBank, progress, a)).toContain('link to your bank');
    expect(a.createItem).not.toHaveBeenCalled();
    expect(await saveOnboarding(fromBank, progress, a)).toBeNull();
    expect(a.createAccount).toHaveBeenCalledTimes(1);
    expect(a.linkBank).toHaveBeenLastCalledWith('conn', 'link', 'account-1');
    expect(a.createItem).toHaveBeenLastCalledWith('account-1', { type: 'expense', name: 'Rent', amount: 900, category: 'Housing', dueDay: 2, frequency: 'monthly', startDate: '2026-12' });
  });

  it('stops and explains when the account cannot be saved', async () => {
    const a = actions();
    a.createAccount.mockResolvedValueOnce({ success: false, error: 'Database busy' });
    expect(await saveOnboarding(plan, { expensesSaved: 0 }, a)).toContain('Database busy');
    expect(a.createItem).not.toHaveBeenCalled();
  });

  it('continues after a failure without creating anything twice', async () => {
    const a = actions();
    const progress: OnboardingProgress = { expensesSaved: 0 };
    a.createItem
      .mockResolvedValueOnce({ success: true }) // Salary
      .mockResolvedValueOnce({ success: true }) // Rent
      .mockRejectedValueOnce(new Error('offline')); // Phone
    expect(await saveOnboarding(plan, progress, a)).toContain('Phone');
    expect(await saveOnboarding(plan, progress, a)).toBeNull();
    expect(a.createAccount).toHaveBeenCalledTimes(1);
    expect(names(a)).toEqual(['Salary', 'Rent', 'Phone', 'Phone']);
  });

  it('uses the salary form when chosen, and skips an empty income', async () => {
    const salary = actions();
    await saveOnboarding(
      { ...plan, income: { kind: 'salary', name: 'Job', grossSalary: 4000, taxRate: 20, contributionsRate: 8, otherDeductions: 0, benefits: [] } },
      { expensesSaved: 0 }, salary
    );
    expect(salary.createSalary).toHaveBeenCalledTimes(1);
    const none = actions();
    await saveOnboarding({ ...plan, income: { kind: 'none' } }, { expensesSaved: 0 }, none);
    expect(names(none)).toEqual(['Rent', 'Phone']);
  });
});
