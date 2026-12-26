import { v4 as uuidv4 } from 'uuid';
import type {
  Debt,
  Currency,
  DebtReferenceRate,
  DebtExtraPayment,
  CreateDebtRequest,
  UpdateDebtRequest,
} from '@/types';
import { assertEditableBalanceHistory, EditHistoryConflictError } from './edit-history';
import { debtPaymentMonth } from '@/lib/debt-payment-month';
import { isYearMonth } from '@/lib/safe-id';
import { debtScheduleError } from '@/lib/debt-utils';
import { assertSafeId } from './encryption';
import { getDoc, inTx, listDocs, listRows, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { debt as debtTable, debtExtraPayment, debtReferenceRate } from './sqlite/schema';

const debtKey = (userId: string, debtId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(debtId),
});
const childScope = (userId: string, debtId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  debtId: assertSafeId(debtId, 'debtId'),
});
const childKey = (userId: string, debtId: string, id: string) => ({
  ...childScope(userId, debtId),
  id: assertSafeId(id),
});
const byRateMonth = (a: DebtReferenceRate, b: DebtReferenceRate) => String(a.yearMonth).localeCompare(String(b.yearMonth));
const byPaymentDate = (a: DebtExtraPayment, b: DebtExtraPayment) => String(a.date).localeCompare(String(b.date));

function readReferenceRates(userId: string, debtId: string): DebtReferenceRate[] {
  const rates = listDocs<DebtReferenceRate>(debtReferenceRate, childScope(userId, debtId));
  return rates.sort(byRateMonth);
}

// ============================================================
// DEBTS CRUD
// ============================================================

function readDebtRows(scope: { userId: string }) {
  return listRows<Debt>(debtTable, scope)
    .sort((a, b) => new Date(b.doc.createdAt).getTime() - new Date(a.doc.createdAt).getTime());
}

export async function getDebts(userId: string): Promise<Debt[]> {
  return readDebtRows({ userId: assertSafeId(userId, 'userId') }).map(({ doc }) => doc);
}

export async function getDebtsWithDetails(userId: string) {
  const scope = { userId: assertSafeId(userId, 'userId') };
  const debts = readDebtRows(scope);
  if (!debts.length) return [];

  const ratesByDebt = Map.groupBy(listRows<DebtReferenceRate>(debtReferenceRate, scope), row => row.keys.debtId);
  const paymentsByDebt = Map.groupBy(listRows<DebtExtraPayment>(debtExtraPayment, scope), row => row.keys.debtId);
  return debts.map(({ doc, keys }) => ({
    ...doc,
    referenceRates: (ratesByDebt.get(keys.id) ?? []).map(row => row.doc).sort(byRateMonth),
    extraPayments: (paymentsByDebt.get(keys.id) ?? []).map(row => row.doc).sort(byPaymentDate),
  }));
}

export async function getDebtById(userId: string, debtId: string): Promise<Debt | null> {
  return getDoc<Debt>(debtTable, debtKey(userId, debtId));
}

export class DebtScheduleError extends Error {}

export async function createDebt(userId: string, data: CreateDebtRequest): Promise<Debt> {
  const scheduleError = debtScheduleError(data);
  if (scheduleError) throw new DebtScheduleError(scheduleError);
  const id = uuidv4();
  const now = new Date().toISOString();

  const debt: Debt = {
    id,
    userId,
    name: data.name,
    description: data.description,
    currency: data.currency,
    debtType: data.debtType,
    initialPrincipal: data.initialPrincipal,
    startDate: data.startDate,
    // Amortized loan fields
    interestModelType: data.interestModelType ?? 'none',
    fixedInterestRate: data.fixedInterestRate,
    referenceRateMargin: data.referenceRateMargin,
    rateResetFrequency: data.rateResetFrequency,
    monthlyPayment: data.monthlyPayment,
    // Fixed-installment fields
    installmentAmount: data.installmentAmount,
    totalInstallments: data.totalInstallments,
    remainingInstallments: data.totalInstallments,
    // Link to cash account
    linkedAccountId: data.linkedAccountId,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  putDoc(debtTable, debtKey(userId, id), debt);

  return debt;
}

export async function updateDebt(
  userId: string,
  debtId: string,
  updates: UpdateDebtRequest
): Promise<Debt | null> {
  return inTx(() => {
    const key = debtKey(userId, debtId);
    const debt = getDoc<Debt>(debtTable, key);
    if (!debt) {
      return null;
    }

    const updatedDebt: Debt = {
      ...debt,
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    const scheduleError = debtScheduleError(updatedDebt, debt);
    if (scheduleError) throw new DebtScheduleError(scheduleError);
    // A previous schedule may have left a reconciled count. It must not
    // override the new plan when switching back to installment payments.
    if (updatedDebt.debtType !== debt.debtType) {
      if (updatedDebt.debtType === 'fixed-installment') {
        updatedDebt.remainingInstallments = updatedDebt.totalInstallments;
        updatedDebt.interestModelType = 'none';
        delete updatedDebt.monthlyPayment;
        delete updatedDebt.referenceRateMargin;
        delete updatedDebt.fixedInterestRate;
        delete updatedDebt.rateResetFrequency;
      } else {
        delete updatedDebt.installmentAmount;
        delete updatedDebt.remainingInstallments;
        delete updatedDebt.totalInstallments;
      }
    }

    assertEditableBalanceHistory(key, 'debt', {
      currencyChanged: updatedDebt.currency !== debt.currency,
      startMonth: debt.startDate,
      nextStartMonth: updatedDebt.startDate,
      balanceChanged: updatedDebt.initialPrincipal !== debt.initialPrincipal,
    });
    if (updatedDebt.currency !== debt.currency || updatedDebt.startDate > debt.startDate) {
      const payments = listDocs<DebtExtraPayment>(debtExtraPayment, childScope(userId, debtId));
      if (payments.length && updatedDebt.currency !== debt.currency) {
        throw new EditHistoryConflictError('Currency cannot change while the debt has extra payments.');
      }
      if (payments.some(payment => {
        const month = debtPaymentMonth(payment.date);
        return month && month >= debt.startDate && month < updatedDebt.startDate;
      })) {
        throw new EditHistoryConflictError('Choose a start month on or before the first extra payment.');
      }
    }
    putDoc(debtTable, key, updatedDebt);
    return updatedDebt;
  });
}

export async function deleteDebt(userId: string, debtId: string): Promise<string | null> {
  return moveToTrash(userId, null, [
    { table: debtTable, where: debtKey(userId, debtId) },
    { table: debtReferenceRate, where: childScope(userId, debtId) },
    { table: debtExtraPayment, where: childScope(userId, debtId) },
  ]);
}

// ============================================================
// REFERENCE RATES CRUD
// ============================================================

export async function getReferenceRates(userId: string, debtId: string): Promise<DebtReferenceRate[]> {
  return readReferenceRates(userId, debtId);
}

export async function setReferenceRate(
  userId: string,
  debtId: string,
  yearMonth: string,
  rate: number,
  reviewed: Pick<DebtReferenceRate, 'id' | 'rate'> | null = null,
): Promise<DebtReferenceRate> {
  return inTx(() => {
    const parent = getDoc<Debt>(debtTable, debtKey(userId, debtId));
    if (!parent || parent.isArchived || parent.debtType !== 'amortized' || parent.interestModelType !== 'variable') {
      throw new EditHistoryConflictError('Choose an active variable-rate loan before adding a reference rate.');
    }
    if (!isYearMonth(yearMonth) || !Number.isFinite(rate)) throw new EditHistoryConflictError('Check the month and rate.');
    const matches = readReferenceRates(userId, debtId).filter(r => r.yearMonth === yearMonth);
    if (matches.length > 1) throw new EditHistoryConflictError('There are multiple rates for this month. Remove the duplicate before editing.');
    const existing = matches[0];
    if (reviewed ? !existing || reviewed.id !== existing.id || reviewed.rate !== existing.rate : !!existing) {
      throw new EditHistoryConflictError('The rate for this month changed. Reopen the form to review it.');
    }

    if (existing) {
      // Update existing
      const updatedRate: DebtReferenceRate = { ...existing, rate };
      putDoc(debtReferenceRate, childKey(userId, debtId, existing.id), updatedRate);
      return updatedRate;
    }

    // Create new
    const id = uuidv4();
    const now = new Date().toISOString();

    const referenceRate: DebtReferenceRate = {
      id,
      debtId,
      yearMonth,
      rate,
      createdAt: now,
    };

    putDoc(debtReferenceRate, childKey(userId, debtId, id), referenceRate);
    return referenceRate;
  });
}

export async function deleteReferenceRate(
  userId: string,
  debtId: string,
  rateId: string
): Promise<string | null> {
  return moveToTrash(userId, 'Interest rate', [
    { table: debtReferenceRate, where: childKey(userId, debtId, rateId) },
  ]);
}

// ============================================================
// EXTRA PAYMENTS CRUD
// ============================================================

export async function getExtraPayments(userId: string, debtId: string): Promise<DebtExtraPayment[]> {
  const payments = listDocs<DebtExtraPayment>(debtExtraPayment, childScope(userId, debtId));

  return payments.sort(byPaymentDate);
}

export async function createExtraPayment(
  userId: string,
  debtId: string,
  date: string,
  amount: number,
  note?: string,
  expectedCurrency?: Currency,
): Promise<DebtExtraPayment> {
  return inTx(() => {
    const parent = getDoc<Debt>(debtTable, debtKey(userId, debtId));
    if (!parent || parent.isArchived || (expectedCurrency !== undefined && expectedCurrency !== parent.currency)) {
      throw new EditHistoryConflictError('The debt changed. Reopen it and check the currency before recording a payment.');
    }
    const month = debtPaymentMonth(date);
    if (!month || month < parent.startDate) throw new EditHistoryConflictError('Choose a payment month on or after the debt start.');
    if (!Number.isFinite(amount) || amount <= 0) throw new EditHistoryConflictError('Enter an amount greater than zero.');
    const payment: DebtExtraPayment = { id: uuidv4(), debtId, date, amount, note, createdAt: new Date().toISOString() };
    putDoc(debtExtraPayment, childKey(userId, debtId, payment.id), payment);
    return payment;
  });
}

export async function deleteExtraPayment(
  userId: string,
  debtId: string,
  paymentId: string
): Promise<string | null> {
  return inTx(() => {
    const parent = getDoc<Debt>(debtTable, debtKey(userId, debtId));
    if (!parent) return null;
    return moveToTrash(userId, 'Extra payment', [
      { table: debtExtraPayment, where: childKey(userId, debtId, paymentId) },
    ], { currency: parent.currency, startDate: parent.startDate });
  });
}
