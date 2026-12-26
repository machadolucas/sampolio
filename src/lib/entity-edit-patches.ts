import type {
  CreateAccountRequest,
  CreateDebtRequest,
  CreateInvestmentAccountRequest,
  CreateReceivableRequest,
  Debt,
  FinancialAccount,
  InvestmentAccount,
  Receivable,
  YearMonth,
} from '@/types';

type CashEditPatch = Omit<Partial<CreateAccountRequest>, 'customEndDate'> & { customEndDate?: YearMonth | null };
type InvestmentEditPatch = Omit<Partial<CreateInvestmentAccountRequest>, 'description'> & { description?: string | null };
type DebtFields = Omit<CreateDebtRequest, 'linkedAccountId' | 'rateResetFrequency'>;
type DebtEditPatch = Omit<Partial<DebtFields>, 'description'> & { description?: string | null };

// Compare the submitted values with the form's initial display. This keeps
// defaults for older rows out of unrelated edits.
export function cashEditPatch(account: FinancialAccount, fields: CreateAccountRequest): CashEditPatch {
  const patch: CashEditPatch = {};
  const name = fields.name.trim();
  if (name !== (account.name || '').trim()) patch.name = name;
  if (fields.currency !== (account.currency || 'EUR')) patch.currency = fields.currency;
  if (fields.startingBalance !== (account.startingBalance || 0)) patch.startingBalance = fields.startingBalance;
  if (fields.startingDate !== account.startingDate) patch.startingDate = fields.startingDate;

  const customEndDate = fields.customEndDate || undefined;
  const savedEndDate = account.customEndDate || undefined;
  // The form preserves an older rolling duration paired with an unchanged custom end.
  const savedHorizon = savedEndDate ? account.planningHorizonMonths : account.planningHorizonMonths ?? 36;
  if (fields.planningHorizonMonths !== savedHorizon || customEndDate !== savedEndDate) {
    patch.planningHorizonMonths = fields.planningHorizonMonths;
    patch.customEndDate = customEndDate ?? null;
  }
  return patch;
}

export function investmentEditPatch(
  investment: InvestmentAccount,
  fields: CreateInvestmentAccountRequest,
): InvestmentEditPatch {
  const patch: InvestmentEditPatch = {};
  const name = fields.name.trim();
  if (name !== (investment.name || '').trim()) patch.name = name;
  if (fields.currency !== (investment.currency || 'EUR')) patch.currency = fields.currency;
  if (fields.startingValuation !== (investment.startingValuation || 0)) patch.startingValuation = fields.startingValuation;
  if (fields.valuationDate !== investment.valuationDate) patch.valuationDate = fields.valuationDate;
  if (fields.annualGrowthRate !== (investment.annualGrowthRate ?? 7)) patch.annualGrowthRate = fields.annualGrowthRate;

  const description = fields.description || '';
  if (description !== (investment.description || '')) patch.description = description || null;
  return patch;
}

export function receivableEditPatch(
  receivable: Receivable,
  fields: Required<CreateReceivableRequest>,
): Partial<CreateReceivableRequest> {
  const patch: Partial<CreateReceivableRequest> = {};
  const name = fields.name.trim();
  if (name !== (receivable.name || '').trim()) patch.name = name;
  if (fields.description !== (receivable.description || '')) patch.description = fields.description;
  if (fields.currency !== (receivable.currency || 'EUR')) patch.currency = fields.currency;
  if (fields.initialPrincipal !== (receivable.initialPrincipal || 0)) patch.initialPrincipal = fields.initialPrincipal;
  if (fields.startDate !== receivable.startDate) patch.startDate = fields.startDate;
  if (fields.note !== (receivable.note || '')) patch.note = fields.note;
  if (fields.expectedMonthlyRepayment !== (receivable.expectedMonthlyRepayment ?? 0)) {
    patch.expectedMonthlyRepayment = fields.expectedMonthlyRepayment;
  }

  const interestChanged = fields.hasInterest !== (receivable.hasInterest ?? false);
  if (interestChanged) patch.hasInterest = fields.hasInterest;
  if (interestChanged || (fields.hasInterest && fields.annualInterestRate !== (receivable.annualInterestRate ?? 0))) {
    patch.annualInterestRate = fields.hasInterest ? fields.annualInterestRate : 0;
  }
  return patch;
}

export function debtEditPatch(debt: Debt, fields: DebtFields): DebtEditPatch {
  const patch: DebtEditPatch = {};
  const name = fields.name.trim();
  if (name !== (debt.name || '').trim()) patch.name = name;
  if (fields.currency !== (debt.currency || 'EUR')) patch.currency = fields.currency;
  if (fields.initialPrincipal !== (debt.initialPrincipal || 0)) patch.initialPrincipal = fields.initialPrincipal;
  if (fields.startDate !== debt.startDate) patch.startDate = fields.startDate;

  const description = fields.description || '';
  if (description !== (debt.description || '')) patch.description = description || null;

  const typeChanged = fields.debtType !== (debt.debtType || 'amortized');
  if (typeChanged) patch.debtType = fields.debtType;
  if (fields.debtType === 'amortized') {
    const modelChanged = typeChanged || fields.interestModelType !== (debt.interestModelType || 'fixed');
    if (modelChanged && fields.interestModelType !== undefined) patch.interestModelType = fields.interestModelType;
    if (fields.monthlyPayment !== undefined && (typeChanged || fields.monthlyPayment !== (debt.monthlyPayment || undefined))) {
      patch.monthlyPayment = fields.monthlyPayment;
    }
    if (fields.interestModelType === 'fixed' && fields.fixedInterestRate !== undefined
      && (modelChanged || fields.fixedInterestRate !== (debt.fixedInterestRate || 0))) {
      patch.fixedInterestRate = fields.fixedInterestRate;
    }
    if (fields.interestModelType === 'variable' && fields.referenceRateMargin !== undefined
      && (modelChanged || fields.referenceRateMargin !== (debt.referenceRateMargin || 0))) {
      patch.referenceRateMargin = fields.referenceRateMargin;
    }
  } else {
    if (fields.installmentAmount !== undefined && (typeChanged || fields.installmentAmount !== (debt.installmentAmount || undefined))) {
      patch.installmentAmount = fields.installmentAmount;
    }
    if (fields.totalInstallments !== undefined && (typeChanged || fields.totalInstallments !== (debt.totalInstallments || undefined))) {
      patch.totalInstallments = fields.totalInstallments;
    }
  }
  return patch;
}
