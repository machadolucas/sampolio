import { v4 as uuidv4 } from 'uuid';
import type {
  BalanceSnapshot,
  Receivable,
  ReceivableDetail,
  YearMonth,
  ReceivableRepayment,
  CreateReceivableRequest,
  UpdateReceivableRequest,
  CreateRepaymentRequest,
} from '@/types';
import { assertSafeId } from './encryption';
import { receivableBalanceAt } from '@/lib/receivable-balance';
import { getCurrentYearMonth } from '@/lib/projection';
import { isYearMonth } from '@/lib/safe-id';
import { getDoc, inTx, listDocs, listRows, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { balanceSnapshot, receivable as receivableTable, receivableRepayment } from './sqlite/schema';

const receivableKey = (userId: string, receivableId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(receivableId),
});
const repaymentScope = (userId: string, receivableId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  receivableId: assertSafeId(receivableId, 'receivableId'),
});
const repaymentKey = (userId: string, receivableId: string, repaymentId: string) => ({
  ...repaymentScope(userId, receivableId),
  id: assertSafeId(repaymentId),
});

export class ReceivableConflictError extends Error {}

function readRepayments(userId: string, receivableId?: string): ReceivableRepayment[] {
  const scope = receivableId === undefined ? { userId: assertSafeId(userId, 'userId') } : repaymentScope(userId, receivableId);
  // The row key owns the payment even in an older backup lacking the nested id.
  return listRows<ReceivableRepayment>(receivableRepayment, scope)
    .map(({ doc, keys }) => ({ ...doc, receivableId: String(keys.receivableId) }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

function readOpenings(userId: string) {
  return listDocs<BalanceSnapshot>(balanceSnapshot, { userId: assertSafeId(userId, 'userId') }, 'seq')
    .filter(s => s.entityType === 'receivable');
}

function readReceivables(userId: string): Receivable[] {
  return listDocs<Receivable>(receivableTable, { userId: assertSafeId(userId, 'userId') })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getReceivableIdentities(userId: string): Promise<Array<Pick<Receivable, 'id' | 'name' | 'isArchived'>>> {
  return readReceivables(userId).map(({ id, name, isArchived }) => ({ id, name, isArchived }));
}

/** One read per table regardless of list size. Never use a stored balance as an opening. */
function readPortfolio(userId: string, asOf: YearMonth) {
  const rows = readReceivables(userId);
  if (!rows.length) return [];
  const byParent = Map.groupBy(readRepayments(userId), r => r.receivableId);
  const byEntity = Map.groupBy(readOpenings(userId), s => s.entityId);
  return rows.map(row => {
    const repayments = byParent.get(row.id) ?? [];
    const snapshots = byEntity.get(row.id) ?? [];
    const { currentBalance, openingMonth } = receivableBalanceAt(row, repayments, snapshots, asOf);
    return { receivable: { ...row, currentBalance }, repayments, openingMonth, hasCheckIns: snapshots.length > 0 };
  });
}

export async function getReceivableDetails(userId: string, asOf = getCurrentYearMonth()): Promise<ReceivableDetail[]> {
  return readPortfolio(userId, asOf).map(({ receivable, ...details }) => ({ ...receivable, ...details }));
}

export async function getReceivablesWithRepayments(userId: string, asOf = getCurrentYearMonth()) {
  return readPortfolio(userId, asOf).map(({ receivable, repayments }) => ({ ...receivable, repayments }));
}

export async function getReceivables(userId: string, asOf = getCurrentYearMonth()): Promise<Receivable[]> {
  return readPortfolio(userId, asOf).map(({ receivable }) => receivable);
}

export async function getReceivableById(
  userId: string, receivableId: string, asOf = getCurrentYearMonth()
): Promise<Receivable | null> {
  const row = getDoc<Receivable>(receivableTable, receivableKey(userId, receivableId));
  if (!row) return null;
  const { currentBalance } = receivableBalanceAt(row, readRepayments(userId, receivableId), readOpenings(userId), asOf);
  return { ...row, currentBalance };
}

export async function createReceivable(userId: string, data: CreateReceivableRequest): Promise<Receivable> {
  const id = uuidv4();
  const now = new Date().toISOString();

  const receivable: Receivable = {
    id,
    userId,
    name: data.name,
    description: data.description,
    currency: data.currency,
    initialPrincipal: data.initialPrincipal,
    currentBalance: data.startDate > getCurrentYearMonth() ? 0 : data.initialPrincipal,
    note: data.note,
    hasInterest: data.hasInterest ?? false,
    annualInterestRate: data.annualInterestRate,
    expectedMonthlyRepayment: data.expectedMonthlyRepayment,
    startDate: data.startDate,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  putDoc(receivableTable, receivableKey(userId, id), receivable);

  return receivable;
}

export async function updateReceivable(
  userId: string,
  receivableId: string,
  updates: UpdateReceivableRequest
): Promise<Receivable | null> {
  return inTx(() => {
    const receivable = getDoc<Receivable>(receivableTable, receivableKey(userId, receivableId));
    if (!receivable) return null;

    const repayments = readRepayments(userId, receivableId);
    const snapshots = readOpenings(userId).filter(s => s.entityId === receivableId);
    if (updates.currency && updates.currency !== receivable.currency && (repayments.length || snapshots.length)) {
      throw new ReceivableConflictError('Currency cannot change after recording a repayment or check-in.');
    }
    const start = updates.startDate;
    if (start && start > receivable.startDate && (
      repayments.some(r => r.date >= receivable.startDate && r.date < start)
      || snapshots.some(s => s.yearMonth >= receivable.startDate && s.yearMonth < start)
    )) {
      throw new ReceivableConflictError('Choose a start month on or before the first repayment or check-in.');
    }

    const updatedReceivable = { ...receivable, ...updates, updatedAt: new Date().toISOString() };
    updatedReceivable.currentBalance = receivableBalanceAt(
      updatedReceivable, repayments, snapshots, getCurrentYearMonth()
    ).currentBalance;

    putDoc(receivableTable, receivableKey(userId, receivableId), updatedReceivable);
    return updatedReceivable;
  });
}

export async function deleteReceivable(userId: string, receivableId: string): Promise<string | null> {
  return moveToTrash(userId, null, [
    { table: receivableTable, where: receivableKey(userId, receivableId) },
    { table: receivableRepayment, where: repaymentScope(userId, receivableId) },
  ]);
}

// ============================================================
// REPAYMENTS CRUD
// ============================================================

export async function getRepayments(userId: string, receivableId: string): Promise<ReceivableRepayment[]> {
  return readRepayments(userId, receivableId);
}

export async function createRepayment(
  userId: string,
  receivableId: string,
  data: CreateRepaymentRequest
): Promise<ReceivableRepayment> {
  return inTx(() => {
    const parent = getDoc<Receivable>(receivableTable, receivableKey(userId, receivableId));
    if (!parent || parent.isArchived || (data.currency && data.currency !== parent.currency)) {
      throw new ReceivableConflictError('This receivable changed. Reopen it before recording a payment.');
    }
    if (!isYearMonth(data.date) || data.date < parent.startDate || data.date > getCurrentYearMonth()) {
      throw new ReceivableConflictError('Choose a month from the start of the receivable through this month.');
    }
    const repayment: ReceivableRepayment = {
      id: uuidv4(),
      receivableId,
      date: data.date,
      amount: data.amount,
      description: data.description,
      note: data.note,
      linkedAccountId: data.linkedAccountId,
      createdAt: new Date().toISOString(),
    };
    putDoc(receivableRepayment, repaymentKey(userId, receivableId, repayment.id), repayment);
    return repayment;
  });
}

export async function deleteRepayment(
  userId: string,
  receivableId: string,
  repaymentId: string
): Promise<string | null> {
  return moveToTrash(userId, 'Repayment', [
    { table: receivableRepayment, where: repaymentKey(userId, receivableId, repaymentId) },
  ]);
}
