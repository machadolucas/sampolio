'use client';

import { useState, useEffect, useRef, useId } from 'react';
import { useRouter } from 'next/navigation';
import { MdAccountBalance, MdAdd, MdClose, MdArrowBack, MdArrowForward, MdHome } from 'react-icons/md';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Steps } from '@/components/ui/steps';
import { InputText } from '@/components/ui/input-text';
import { InputNumber } from '@/components/ui/input-number';
import { InputSwitch } from '@/components/ui/input-switch';
import { Dropdown } from '@/components/ui/dropdown';
import { SelectButton } from '@/components/ui/select-button';
import { Card } from '@/components/ui/card';
import { Message } from '@/components/ui/message';
import { useTheme } from '@/components/providers/theme-provider';
import { getCurrentYearMonth } from '@/lib/projection';
import { createAccount } from '@/lib/actions/accounts';
import { createRecurringItem } from '@/lib/actions/recurring';
import { createSalaryConfig } from '@/lib/actions/salary';
import { completeOnboarding, getUserPreferences } from '@/lib/actions/user-preferences';
import { getOnboardingBank, type OnboardingBank } from '@/lib/actions/onboarding';
import { updateBankAccountLink } from '@/lib/actions/bank';
import { ConnectBankForm } from '@/components/bank/connect-bank-form';
import { BankStep } from './bank-step';
import { useAppContext } from '@/components/layout/app-layout';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { calculateNetSalary } from '@/lib/salary-utils';
import { CURRENCIES, formatCurrency } from '@/lib/constants';
import { saveOnboarding, type OnboardingPlan, type OnboardingProgress } from '@/lib/onboarding-save';
import type { Currency, DisplayMode, SalaryBenefit } from '@/types';

interface OnboardingWizardProps {
    visible: boolean;
    onComplete: () => void;
}

type Step = 'welcome' | 'account' | 'income' | 'expenses' | 'bank' | 'done';
const STEP_LABELS: Record<Step, string> = {
    welcome: 'Welcome', account: 'Account', income: 'Income', expenses: 'Expenses', bank: 'Your bank', done: 'Done',
};
const BY_HAND: Step[] = ['welcome', 'account', 'income', 'expenses', 'done'];
const FROM_BANK: Step[] = ['welcome', 'bank', 'done'];

const CURRENCY_OPTIONS = CURRENCIES.map((c) => ({ label: `${c.value} - ${c.label}`, value: c.value }));

interface ExpenseEntry {
    name: string;
    amount: number;
}

type IncomeType = 'simple' | 'salary';

const INCOME_TYPE_OPTIONS = [
    { label: 'Simple Amount', value: 'simple' },
    { label: 'Full Salary', value: 'salary' },
];

export function OnboardingWizard({ visible, onComplete }: OnboardingWizardProps) {
    const uid = useId();
    const { theme } = useTheme();
    const isDark = theme === 'dark';
    const router = useRouter();
    const appContext = useAppContext();

    const [activeStep, setActiveStep] = useState(0);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');

    // Coming back from the bank opens this wizard again: go on from what the
    // bank shows instead of asking for the same things by hand.
    const [bank, setBank] = useState<OnboardingBank | null>(null);
    const [fromBank, setFromBank] = useState(false);
    const [pickingBank, setPickingBank] = useState(false);
    const [bankLinkId, setBankLinkId] = useState<string | null>(null);
    const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
    useEffect(() => {
        if (!visible) return;
        let active = true;
        void getOnboardingBank().catch(() => null).then((res) => {
            if (!active || !res?.success || !res.data) return;
            setBank(res.data);
            if (res.data.accounts.length === 0) return;
            setFromBank(true);
            setActiveStep((step) => (step === 0 ? 1 : step));
        });
        return () => { active = false; };
    }, [visible]);
    const bankAccount = bank?.accounts.find((a) => a.linkId === bankLinkId) ?? bank?.accounts[0];
    const kept = bankAccount?.suggestions.filter((s) => !skipped.has(s.key)) ?? [];
    const steps = fromBank ? FROM_BANK : BY_HAND;
    const step = steps[activeStep];

    // Account form
    const [accountName, setAccountName] = useState('Main Account');
    const [accountBalance, setAccountBalance] = useState<number>(0);
    const [currency, setCurrency] = useState<Currency>('EUR');

    // Income form
    const [incomeType, setIncomeType] = useState<IncomeType>('simple');
    const [incomeName, setIncomeName] = useState('Salary');
    const [incomeAmount, setIncomeAmount] = useState<number>(0);

    // Salary form (when incomeType === 'salary')
    const [grossSalary, setGrossSalary] = useState<number>(0);
    const [taxRate, setTaxRate] = useState<number>(0);
    const [contributionsRate, setContributionsRate] = useState<number>(0);
    const [otherDeductions, setOtherDeductions] = useState<number>(0);
    const [salaryBenefits, setSalaryBenefits] = useState<SalaryBenefit[]>([]);

    // Detail-level choice, persisted on finish. New users default to Simple.
    const [displayModeChoice, setDisplayModeChoice] = useState<DisplayMode>('simple');

    // Prefill the salary rates from the user's saved tax defaults (once).
    const prefilledRef = useRef(false);
    useEffect(() => {
        if (!visible || prefilledRef.current) return;
        prefilledRef.current = true;
        getUserPreferences().then((result) => {
            if (result.success && result.data?.taxDefaults) {
                const d = result.data.taxDefaults;
                setTaxRate((prev) => (prev === 0 ? d.taxRate : prev));
                setContributionsRate((prev) => (prev === 0 ? d.contributionsRate : prev));
                setOtherDeductions((prev) => (prev === 0 ? d.otherDeductions : prev));
            }
        });
    }, [visible]);

    const previewNetSalary = calculateNetSalary(grossSalary, taxRate, contributionsRate, otherDeductions, salaryBenefits);

    // Expenses form
    const [expenses, setExpenses] = useState<ExpenseEntry[]>([
        { name: 'Rent', amount: 0 },
        { name: 'Groceries', amount: 0 },
        { name: 'Utilities', amount: 0 },
    ]);

    const addExpense = () => {
        setExpenses(prev => [...prev, { name: '', amount: 0 }]);
    };

    const removeExpense = (index: number) => {
        setExpenses(prev => prev.filter((_, i) => i !== index));
    };

    const updateExpense = (index: number, field: keyof ExpenseEntry, value: string | number) => {
        setExpenses(prev => prev.map((e, i) => i === index ? { ...e, [field]: value } : e));
    };

    // Nothing is stored until the last form step, so going Back never leaves
    // duplicates behind; `progress` lets a retry continue where it stopped.
    const progressRef = useRef<OnboardingProgress>({ expensesSaved: 0 });
    const [partlySaved, setPartlySaved] = useState(false);

    const buildIncome = (): OnboardingPlan['income'] => {
        if (incomeType === 'salary' && grossSalary > 0) {
            return {
                kind: 'salary',
                name: incomeName.trim() || 'Salary',
                grossSalary,
                taxRate,
                contributionsRate,
                otherDeductions,
                benefits: salaryBenefits.filter(b => b.name && b.amount > 0),
            };
        }
        if (incomeType === 'simple' && incomeAmount > 0) {
            return { kind: 'simple', name: incomeName.trim() || 'Income', amount: incomeAmount };
        }
        return { kind: 'none' };
    };

    const handleNext = async () => {
        setError('');
        if (step === 'expenses' || step === 'bank') {
            setIsSaving(true);
            const failure = await saveOnboarding(
                step === 'bank' && bankAccount
                    ? {
                        account: { name: bankAccount.label, currency: bankAccount.currency, startingBalance: bankAccount.balance ?? 0 },
                        income: { kind: 'none' },
                        expenses: [],
                        suggested: kept.map((s) => ({ type: s.type, name: s.name, amount: s.amount, category: s.category ?? undefined, dueDay: s.dayOfMonth })),
                        bank: { connectionId: bankAccount.connectionId, linkId: bankAccount.linkId },
                        startMonth: getCurrentYearMonth(),
                    }
                    : {
                        account: { name: accountName.trim(), currency, startingBalance: accountBalance },
                        income: buildIncome(),
                        expenses,
                        startMonth: getCurrentYearMonth(),
                    },
                progressRef.current,
                {
                    createAccount,
                    createItem: createRecurringItem,
                    createSalary: createSalaryConfig,
                    linkBank: (connectionId, linkId, linkedFinancialAccountId) => updateBankAccountLink(connectionId, linkId, { linkedFinancialAccountId }),
                },
            );
            setIsSaving(false);
            if (progressRef.current.accountId) {
                setPartlySaved(!!failure);
                notifyDataChanged();
            }
            if (failure) {
                setError(failure);
                return;
            }
        }
        setActiveStep(prev => prev + 1);
    };

    const handleBack = () => {
        setActiveStep(prev => Math.max(0, prev - 1));
    };

    const handleFinish = async () => {
        setIsSaving(true);
        try {
            // Persist the chosen detail level (also updates the live context).
            await appContext?.setDisplayMode(displayModeChoice);
            await completeOnboarding();
        } catch (err) {
            console.error('Failed to complete onboarding:', err);
        } finally {
            setIsSaving(false);
            onComplete();
            router.push('/');
        }
    };

    const handleSkip = async () => {
        setIsSaving(true);
        try {
            await completeOnboarding();
        } catch (err) {
            console.error('Failed to skip onboarding:', err);
        } finally {
            setIsSaving(false);
            onComplete();
        }
    };

    // Income and expenses are optional.
    const canProceed = () => step !== 'account' || !!accountName.trim();

    const renderStep = () => {
        switch (step) {
            case 'bank':
                return bankAccount ? (
                    <BankStep
                        accounts={bank!.accounts}
                        account={bankAccount}
                        onSelectAccount={(linkId) => { setBankLinkId(linkId); setSkipped(new Set()); }}
                        skipped={skipped}
                        onToggle={(key) => setSkipped((all) => { const next = new Set(all); if (!next.delete(key)) next.add(key); return next; })}
                    />
                ) : null;

            case 'welcome':
                return (
                    <div className="text-center py-8 space-y-6">
                        <div className="text-6xl mb-4">👋</div>
                        <h2 className="text-2xl font-bold text-foreground">
                            Welcome to Sampolio
                        </h2>
                        {pickingBank ? (
                            <div className="mx-auto max-w-sm text-left">
                                <ConnectBankForm onCancel={() => setPickingBank(false)} />
                            </div>
                        ) : (
                            <>
                                <p className="text-lg max-w-md mx-auto text-muted-foreground">
                                    See where your money is, what is coming up, and what is safe to spend.
                                </p>
                                {bank?.configured && (
                                    <div className="mx-auto flex max-w-sm flex-col gap-2">
                                        <Button label="Connect my bank" icon={<MdAccountBalance />} onClick={() => setPickingBank(true)} />
                                        <p className="text-sm text-muted-foreground">
                                            Fills in your balance and regular bills. Read-only: Sampolio can never pay anything.
                                        </p>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                );

            case 'account':
                return (
                    <div className="space-y-6 py-4">
                        <div className="text-center mb-6">
                            <h3 className="text-xl font-semibold text-foreground">
                                Create your first cash account
                            </h3>
                            <p className="text-sm mt-1 text-muted-foreground">
                                This represents your main bank account or wallet
                            </p>
                        </div>

                        <div className="max-w-md mx-auto space-y-4">
                            <div>
                                <label htmlFor={`${uid}-account-name`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Account Name
                                </label>
                                <InputText id={`${uid}-account-name`}
                                    value={accountName}
                                    onChange={(e) => setAccountName(e.target.value)}
                                    placeholder="e.g. Main Account"
                                    className="w-full"
                                />
                            </div>

                            <div>
                                <label htmlFor={`${uid}-currency`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Currency
                                </label>
                                <Dropdown inputId={`${uid}-currency`}
                                    value={currency}
                                    options={CURRENCY_OPTIONS}
                                    onChange={(e) => { if (e.value !== null) setCurrency(e.value); }}
                                    className="w-full"
                                />
                            </div>

                            <div>
                                <label htmlFor={`${uid}-current-balance`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Current Balance
                                </label>
                                <InputNumber inputId={`${uid}-current-balance`}
                                    value={accountBalance}
                                    onValueChange={(e) => setAccountBalance(e.value ?? 0)}
                                    mode="currency"
                                    currency={currency}
                                    locale="fi-FI"
                                    className="w-full"
                                />
                            </div>
                        </div>
                    </div>
                );

            case 'income':
                return (
                    <div className="space-y-6 py-4">
                        <div className="text-center mb-6">
                            <h3 className="text-xl font-semibold text-foreground">
                                Add your main income
                            </h3>
                            <p className="text-sm mt-1 text-muted-foreground">
                                Your primary monthly income source. You can add more later.
                            </p>
                        </div>

                        <div className="max-w-md mx-auto space-y-4">
                            <div className="flex justify-center">
                                <SelectButton
                                    aria-label="How to enter your income"
                                    value={incomeType}
                                    onChange={(e) => setIncomeType(e.value as IncomeType)}
                                    options={INCOME_TYPE_OPTIONS}
                                    optionLabel="label"
                                    optionValue="value"
                                />
                            </div>
                            <p className="text-xs text-center text-muted-foreground">
                                Not sure about tax rates? Choose <b>Simple Amount</b> and enter what
                                lands in your account each month — you can switch later.
                            </p>

                            <div>
                                <label htmlFor={`${uid}-income-name`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Income Name
                                </label>
                                <InputText id={`${uid}-income-name`}
                                    value={incomeName}
                                    onChange={(e) => setIncomeName(e.target.value)}
                                    placeholder="e.g. Salary"
                                    className="w-full"
                                />
                            </div>

                            {incomeType === 'simple' ? (
                                <div>
                                    <label htmlFor={`${uid}-monthly-amount-after`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                        Monthly Amount (after tax)
                                    </label>
                                    <InputNumber inputId={`${uid}-monthly-amount-after`}
                                        value={incomeAmount}
                                        onValueChange={(e) => setIncomeAmount(e.value ?? 0)}
                                        mode="currency"
                                        currency={currency}
                                        locale="fi-FI"
                                        min={0}
                                        className="w-full"
                                    />
                                </div>
                            ) : (
                                <>
                                    <div>
                                        <label htmlFor={`${uid}-gross-salary-monthly`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                            Gross Salary (Monthly, before tax)
                                        </label>
                                        <InputNumber inputId={`${uid}-gross-salary-monthly`}
                                            value={grossSalary}
                                            onValueChange={(e) => setGrossSalary(e.value ?? 0)}
                                            mode="currency"
                                            currency={currency}
                                            locale="fi-FI"
                                            min={0}
                                            className="w-full"
                                        />
                                    </div>

                                    <div className="grid grid-cols-2 gap-3">
                                        <div>
                                            <label htmlFor={`${uid}-tax-rate-from`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                                Tax Rate (%) — from your payslip
                                            </label>
                                            <InputNumber inputId={`${uid}-tax-rate-from`}
                                                value={taxRate}
                                                onValueChange={(e) => setTaxRate(e.value ?? 0)}
                                                suffix="%"
                                                locale="fi-FI"
                                                min={0}
                                                max={100}
                                                minFractionDigits={0}
                                                maxFractionDigits={2}
                                                className="w-full"
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor={`${uid}-contributions`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                                Contributions (%)
                                            </label>
                                            <InputNumber inputId={`${uid}-contributions`}
                                                value={contributionsRate}
                                                onValueChange={(e) => setContributionsRate(e.value ?? 0)}
                                                suffix="%"
                                                locale="fi-FI"
                                                min={0}
                                                max={100}
                                                minFractionDigits={0}
                                                maxFractionDigits={2}
                                                className="w-full"
                                            />
                                        </div>
                                    </div>

                                    <div>
                                        <label htmlFor={`${uid}-other-deductions-fixed`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                            Other Deductions (fixed amount)
                                        </label>
                                        <InputNumber inputId={`${uid}-other-deductions-fixed`}
                                            value={otherDeductions}
                                            onValueChange={(e) => setOtherDeductions(e.value ?? 0)}
                                            mode="currency"
                                            currency={currency}
                                            locale="fi-FI"
                                            min={0}
                                            className="w-full"
                                        />
                                    </div>

                                    {/* Benefits */}
                                    <div>
                                        <div className="flex items-center justify-between mb-2">
                                            <label className={`text-sm font-medium ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                                Benefits
                                            </label>
                                            <Button
                                                label="Add"
                                                icon={<MdAdd />}
                                                size="small"
                                                text
                                                onClick={() => setSalaryBenefits(prev => [...prev, {
                                                    id: crypto.randomUUID(),
                                                    name: '',
                                                    amount: 0,
                                                    isTaxable: true,
                                                }])}
                                            />
                                        </div>
                                        {salaryBenefits.map((benefit, idx) => (
                                            <div key={benefit.id} className={`flex items-center gap-2 p-2 rounded mb-2 ${isDark ? 'bg-card' : 'bg-muted'}`}>
                                                <InputText
                                                    placeholder="Name"
                                                    value={benefit.name}
                                                    onChange={e => {
                                                        const updated = [...salaryBenefits];
                                                        updated[idx] = { ...updated[idx], name: e.target.value };
                                                        setSalaryBenefits(updated);
                                                    }}
                                                    className="flex-1"
                                                    size={1}
                                                />
                                                <InputNumber
                                                    value={benefit.amount}
                                                    onValueChange={e => {
                                                        const updated = [...salaryBenefits];
                                                        updated[idx] = { ...updated[idx], amount: e.value ?? 0 };
                                                        setSalaryBenefits(updated);
                                                    }}
                                                    mode="currency"
                                                    currency={currency}
                                                    locale="fi-FI"
                                                    min={0}
                                                    className="w-28"
                                                />
                                                <div className="flex items-center gap-1 shrink-0">
                                                    <InputSwitch
                                                        aria-label={`${benefit.name || 'Benefit'} is taxable`}
                                                        checked={benefit.isTaxable}
                                                        onChange={e => {
                                                            const updated = [...salaryBenefits];
                                                            updated[idx] = { ...updated[idx], isTaxable: e.value ?? true };
                                                            setSalaryBenefits(updated);
                                                        }}
                                                    />
                                                    <span className="text-xs whitespace-nowrap text-muted-foreground">
                                                        {benefit.isTaxable ? 'Taxable' : 'Non-tax'}
                                                    </span>
                                                </div>
                                                <Button
                                                    icon={<MdClose />}
                                                    rounded
                                                    text
                                                    severity="danger"
                                                    size="small"
                                                    aria-label={`Remove ${benefit.name || 'benefit'}`}
                                                    onClick={() => setSalaryBenefits(prev => prev.filter((_, i) => i !== idx))}
                                                />
                                            </div>
                                        ))}
                                    </div>

                                    {/* Net salary preview */}
                                    {grossSalary > 0 && (
                                        <div className={`p-4 rounded-lg space-y-1 ${isDark ? 'bg-card' : 'bg-muted'}`}>
                                            <div className="flex justify-between text-sm">
                                                <span className={'text-muted-foreground'}>Gross</span>
                                                <span>{formatCurrency(grossSalary, currency)}</span>
                                            </div>
                                            {salaryBenefits.filter(b => b.amount > 0).length > 0 && (
                                                <div className="flex justify-between text-sm">
                                                    <span className={'text-muted-foreground'}>+ Benefits</span>
                                                    <span className="text-blue-500">+{formatCurrency(salaryBenefits.reduce((s, b) => s + b.amount, 0), currency)}</span>
                                                </div>
                                            )}
                                            {taxRate > 0 && (
                                                <div className="flex justify-between text-sm">
                                                    <span className={'text-muted-foreground'}>- Tax ({taxRate}%)</span>
                                                    <span className="text-red-500">-{formatCurrency(((grossSalary + salaryBenefits.filter(b => b.isTaxable).reduce((s, b) => s + b.amount, 0)) * taxRate / 100), currency)}</span>
                                                </div>
                                            )}
                                            {contributionsRate > 0 && (
                                                <div className="flex justify-between text-sm">
                                                    <span className={'text-muted-foreground'}>- Contributions ({contributionsRate}%)</span>
                                                    <span className="text-red-500">-{formatCurrency(((grossSalary + salaryBenefits.filter(b => b.isTaxable).reduce((s, b) => s + b.amount, 0)) * contributionsRate / 100), currency)}</span>
                                                </div>
                                            )}
                                            {otherDeductions > 0 && (
                                                <div className="flex justify-between text-sm">
                                                    <span className={'text-muted-foreground'}>- Other Deductions</span>
                                                    <span className="text-red-500">-{formatCurrency(otherDeductions, currency)}</span>
                                                </div>
                                            )}
                                            <div className="flex justify-between items-center pt-2 border-t border-border">
                                                <span className="font-medium">Net Salary</span>
                                                <span className="text-xl font-bold text-green-600">{formatCurrency(previewNetSalary, currency)}/mo</span>
                                            </div>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                );

            case 'expenses':
                return (
                    <div className="space-y-6 py-4">
                        <div className="text-center mb-6">
                            <h3 className="text-xl font-semibold text-foreground">
                                Add your regular expenses
                            </h3>
                            <p className="text-sm mt-1 text-muted-foreground">
                                Add your main monthly expenses. Leave amount at 0 to skip any.
                            </p>
                        </div>

                        <div className="max-w-md mx-auto space-y-3">
                            {expenses.map((expense, idx) => (
                                <div key={idx} className="flex items-end gap-2">
                                    <div className="flex-1">
                                        {idx === 0 && (
                                            <label htmlFor={`${uid}-name-${idx}`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                                Name
                                            </label>
                                        )}
                                        <InputText id={`${uid}-name-${idx}`}
                                            value={expense.name}
                                            onChange={(e) => updateExpense(idx, 'name', e.target.value)}
                                            placeholder="Expense name"
                                            className="w-full"
                                        />
                                    </div>
                                    <div className="flex-1">
                                        {idx === 0 && (
                                            <label htmlFor={`${uid}-amount-${idx}`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                                Amount
                                            </label>
                                        )}
                                        <InputNumber inputId={`${uid}-amount-${idx}`}
                                            aria-label={idx === 0 ? undefined : `Amount for ${expense.name || 'expense'}`}
                                            value={expense.amount}
                                            onValueChange={(e) => updateExpense(idx, 'amount', e.value ?? 0)}
                                            mode="currency"
                                            currency={currency}
                                            locale="fi-FI"
                                            min={0}
                                            className="w-full"
                                        />
                                    </div>
                                    <Button
                                        icon={<MdClose />}
                                        severity="danger"
                                        text
                                        rounded
                                        aria-label={`Remove ${expense.name || 'expense'}`}
                                        onClick={() => removeExpense(idx)}
                                        disabled={expenses.length <= 1}
                                    />
                                </div>
                            ))}

                            <Button
                                label="Add Another"
                                icon={<MdAdd />}
                                text
                                size="small"
                                onClick={addExpense}
                                className="mt-2"
                            />
                        </div>
                    </div>
                );

            case 'done':
                return (
                    <div className="text-center py-8 space-y-6">
                        <div className="text-6xl mb-4">🎉</div>
                        <h2 className="text-2xl font-bold text-foreground">
                            You&apos;re all set!
                        </h2>
                        <p className="text-lg max-w-md mx-auto text-muted-foreground">
                            You&apos;re ready to go. You can always add more accounts, income,
                            expenses, investments, and debts later.
                        </p>

                        {/* Detail-level choice — persisted as the display mode on finish. */}
                        <div className="max-w-sm mx-auto space-y-2">
                            <p className={`text-sm font-medium ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                How much detail do you want to see?
                            </p>
                            <SelectButton
                                aria-label="How much detail"
                                value={displayModeChoice}
                                onChange={(e) => e.value && setDisplayModeChoice(e.value as DisplayMode)}
                                options={[
                                    { label: 'Keep it simple', value: 'simple' },
                                    { label: 'Show me everything', value: 'advanced' },
                                ]}
                                optionLabel="label"
                                optionValue="value"
                            />
                            <p className="text-xs text-muted-foreground">
                                Simple shows the essentials in everyday words; you can switch anytime
                                from your account menu.
                            </p>
                        </div>

                        <Card className="max-w-sm mx-auto text-left">
                            <div className="space-y-3">
                                <div className="flex items-center justify-between">
                                    <span className={'text-muted-foreground'}>Account</span>
                                    <span className="font-semibold text-foreground">
                                        {fromBank && bankAccount ? bankAccount.label : accountName}
                                    </span>
                                </div>
                                {fromBank && kept.map((s) => (
                                    <div key={s.key} className="flex items-center justify-between gap-3">
                                        <span className="min-w-0 truncate text-muted-foreground">{s.name}</span>
                                        <span className={`shrink-0 font-semibold ${s.type === 'income' ? 'text-green-500' : 'text-red-500'}`}>
                                            {s.type === 'income' ? '+' : '-'}{formatCurrency(s.amount, bankAccount!.currency)}/mo
                                        </span>
                                    </div>
                                ))}
                                {incomeType === 'salary' && grossSalary > 0 && (
                                    <>
                                        <div className="flex items-center justify-between">
                                            <span className={'text-muted-foreground'}>Gross Salary</span>
                                            <span className="font-semibold">
                                                {formatCurrency(grossSalary, currency)}/mo
                                            </span>
                                        </div>
                                        <div className="flex items-center justify-between">
                                            <span className={'text-muted-foreground'}>Net Salary</span>
                                            <span className="font-semibold text-green-500">
                                                +{formatCurrency(previewNetSalary, currency)}/mo
                                            </span>
                                        </div>
                                    </>
                                )}
                                {incomeType === 'simple' && incomeAmount > 0 && (
                                    <div className="flex items-center justify-between">
                                        <span className={'text-muted-foreground'}>Income</span>
                                        <span className="font-semibold text-green-500">
                                            +{formatCurrency(incomeAmount, currency)}/mo
                                        </span>
                                    </div>
                                )}
                                {expenses.filter(e => e.amount > 0).map((e, i) => (
                                    <div key={i} className="flex items-center justify-between">
                                        <span className={'text-muted-foreground'}>{e.name}</span>
                                        <span className="font-semibold text-red-500">
                                            -{formatCurrency(e.amount, currency)}/mo
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    </div>
                );

            default:
                return null;
        }
    };

    const footer = (
        <div className="flex items-center justify-between w-full">
            <div>
                {step === 'welcome' && (
                    <Button
                        label="Skip Setup"
                        text
                        severity="secondary"
                        onClick={handleSkip}
                        disabled={isSaving}
                    />
                )}
                {step !== 'welcome' && step !== 'done' && !partlySaved && (
                    <Button
                        label="Back"
                        icon={<MdArrowBack />}
                        text
                        severity="secondary"
                        onClick={handleBack}
                        disabled={isSaving}
                    />
                )}
            </div>
            <div>
                {step !== 'done' && !pickingBank && (
                    <Button
                        label={step === 'welcome' ? (bank?.configured && !fromBank ? 'Fill in by hand' : 'Get started') : partlySaved ? 'Try again' : 'Next'}
                        icon={<MdArrowForward />}
                        iconPos="right"
                        onClick={handleNext}
                        disabled={!canProceed() || isSaving}
                        loading={isSaving}
                    />
                )}
                {step === 'done' && (
                    <Button
                        label="Go to Home"
                        icon={<MdHome />}
                        iconPos="right"
                        onClick={handleFinish}
                        disabled={isSaving}
                        loading={isSaving}
                    />
                )}
            </div>
        </div>
    );

    return (
        <Dialog
            visible={visible}
            onHide={() => { }} // Don't allow closing by clicking outside
            modal
            closable={false}
            header="Getting Started"
            footer={footer}
            style={{ width: '600px' }}
            className="onboarding-wizard"
        >
            <Steps
                model={steps.map((s) => ({ label: STEP_LABELS[s] }))}
                activeIndex={activeStep}
                readOnly
                className="mb-6"
            />
            {renderStep()}
            {error && <Message severity="error" text={error} className="w-full" />}
        </Dialog>
    );
}
