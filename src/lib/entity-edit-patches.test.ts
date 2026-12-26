import { describe, expect, it } from 'vitest';
import {
  cashEditPatch,
  debtEditPatch,
  investmentEditPatch,
  receivableEditPatch,
} from './entity-edit-patches';
import { createMockAccount, createMockDebt, createMockInvestment, createMockReceivable } from '@/test/mocks';
import type { Debt, InvestmentAccount } from '@/types';

describe('cashEditPatch', () => {
  it('keeps a legacy horizon pair out of a rename', () => {
    const account = createMockAccount({ planningHorizonMonths: 36, customEndDate: '2028-04' });
    expect(cashEditPatch(account, { ...account, name: '  Shared expenses  ' }))
      .toStrictEqual({ name: 'Shared expenses' });
  });

  it('includes both horizon fields when changing the end month or switching to a duration', () => {
    const account = createMockAccount({ planningHorizonMonths: -1, customEndDate: '2028-04' });
    expect(cashEditPatch(account, { ...account, customEndDate: '2028-05' }))
      .toStrictEqual({ planningHorizonMonths: -1, customEndDate: '2028-05' });
    expect(cashEditPatch(account, { ...account, planningHorizonMonths: 12, customEndDate: undefined }))
      .toStrictEqual({ planningHorizonMonths: 12, customEndDate: null });
  });
});

describe('investmentEditPatch', () => {
  it('does not save displayed defaults for missing legacy values or trim an untouched name', () => {
    const investment = {
      ...createMockInvestment({ name: ' Alex funds ' }),
      startingValuation: undefined,
      annualGrowthRate: undefined,
    } as unknown as InvestmentAccount;
    expect(investmentEditPatch(investment, {
      ...investment, startingValuation: 0, annualGrowthRate: 7, description: 'Index fund',
    })).toStrictEqual({ description: 'Index fund' });
  });

  it('sends an explicit clear and accepts a zero growth rate', () => {
    const investment = createMockInvestment({ description: 'Old note', annualGrowthRate: 4 });
    expect(investmentEditPatch(investment, { ...investment, description: undefined, annualGrowthRate: 0 }))
      .toStrictEqual({ description: null, annualGrowthRate: 0 });
  });
});

describe('receivableEditPatch', () => {
  it('sends clears for an erased description, note, repayment and disabled interest', () => {
    const receivable = createMockReceivable({
      description: 'Deposit', note: 'Old note', hasInterest: true, annualInterestRate: 4, expectedMonthlyRepayment: 50,
    });
    expect(receivableEditPatch(receivable, {
      ...receivable, description: '', note: '', hasInterest: false, annualInterestRate: 0, expectedMonthlyRepayment: 0,
    })).toStrictEqual({ description: '', note: '', hasInterest: false, annualInterestRate: 0, expectedMonthlyRepayment: 0 });
  });

  it('leaves absent repayment and disabled interest terms out of an unrelated edit', () => {
    const receivable = createMockReceivable({ annualInterestRate: 4 });
    expect(receivableEditPatch(receivable, {
      ...receivable, name: '  Loan to Sam  ', description: '', note: '', annualInterestRate: 0, expectedMonthlyRepayment: 0,
    })).toStrictEqual({ name: 'Loan to Sam' });
  });
});

describe('debtEditPatch', () => {
  it('renames a paid-off debt without resubmitting its balance or remaining installments', () => {
    const debt = createMockDebt({
      debtType: 'fixed-installment', initialPrincipal: 0, remainingInstallments: 0, totalInstallments: 10, installmentAmount: 100,
    });
    expect(debtEditPatch(debt, { ...debt, name: '  Bike loan  ', interestModelType: undefined, fixedInterestRate: 3.5 }))
      .toStrictEqual({ name: 'Bike loan' });
  });

  it('omits fixed-rate defaults for a legacy debt during a description clear', () => {
    const debt = {
      ...createMockDebt({ description: 'Old note', fixedInterestRate: undefined, monthlyPayment: undefined }),
      interestModelType: undefined,
    } as unknown as Debt;
    expect(debtEditPatch(debt, { ...debt, description: undefined, interestModelType: 'fixed', fixedInterestRate: 0 }))
      .toStrictEqual({ description: null });
  });

  it('includes newly active terms when switching to fixed installments', () => {
    const debt = createMockDebt({ installmentAmount: 125, totalInstallments: 8 });
    expect(debtEditPatch(debt, { ...debt, debtType: 'fixed-installment', interestModelType: undefined }))
      .toStrictEqual({ debtType: 'fixed-installment', installmentAmount: 125, totalInstallments: 8 });
  });

  it('includes a newly active zero margin and leaves the fixed rate out of the patch', () => {
    const debt = createMockDebt();
    expect(debtEditPatch(debt, { ...debt, interestModelType: 'variable', referenceRateMargin: 0 }))
      .toStrictEqual({ interestModelType: 'variable', referenceRateMargin: 0 });
  });
});
