import * as crypto from 'crypto';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { v4 as uuidv4 } from 'uuid';
import { snapshotEntityKey } from '@/lib/latest-snapshots';
import { isYearMonth } from '@/lib/safe-id';
import { assertSafeId } from './encryption';
import { deleteRows, getDoc, inTx, listRows, nextSeq, putDoc } from './sqlite/docs';
import { balanceSnapshot, bankConnection, debt, finAccount, investment, receivable, reconciliationAdjustment, reconciliationSession } from './sqlite/schema';
import type {
  AdjustmentCategory, BalanceSnapshot, BankAccountLink, BankConnection, CheckInEntry, Debt, EntityType, FinancialAccount,
  InvestmentAccount, Receivable, ReconciliationAdjustment, ReconciliationSession,
} from '@/types';

// Snapshots, adjustments and sessions are ordered per-user lists: one row per
// element, `seq` keeping the order (an upsert keeps its position, a new row
// appends).

interface Positioned<T> {
  seq: number;
  doc: T;
}

function readList<T>(table: SQLiteTable, userId: string): Positioned<T>[] {
  return listRows<T>(table, { userId: assertSafeId(userId, 'userId') }, 'seq').map((r) => ({
    seq: r.keys.seq as number,
    doc: r.doc,
  }));
}

function writeAt<T extends { id: string }>(table: SQLiteTable, userId: string, seq: number, doc: T): void {
  putDoc(table, { userId, id: doc.id, seq }, doc);
}

function append<T extends { id: string }>(table: SQLiteTable, userId: string, doc: T): void {
  writeAt(table, userId, nextSeq(table, { userId }), doc);
}

/** Delete rows by id (one statement each, one transaction). */
function deleteByIds(table: SQLiteTable, userId: string, ids: string[]): number {
  if (ids.length === 0) return 0;
  const uid = assertSafeId(userId, 'userId');
  return inTx(() => [...new Set(ids)].reduce((n, id) => n + deleteRows(table, { userId: uid, id }), 0));
}

// ============================================================
// Balance Snapshots
// ============================================================

function readSnapshots(userId: string): BalanceSnapshot[] {
  return readList<BalanceSnapshot>(balanceSnapshot, userId).map((r) => r.doc);
}

export async function getBalanceSnapshots(userId: string): Promise<BalanceSnapshot[]> {
  return readSnapshots(userId);
}

function snapshotsForEntity(userId: string, entityType: EntityType, entityId: string): BalanceSnapshot[] {
  return readSnapshots(userId).filter(
    s => s.entityType === entityType && s.entityId === entityId
  ).sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
}

export async function getSnapshotsForEntity(
  userId: string,
  entityType: EntityType,
  entityId: string
): Promise<BalanceSnapshot[]> {
  return snapshotsForEntity(userId, entityType, entityId);
}

function snapshotsForMonth(userId: string, yearMonth: string): BalanceSnapshot[] {
  return readSnapshots(userId).filter(s => s.yearMonth === yearMonth);
}

export async function getSnapshotsForMonth(
  userId: string,
  yearMonth: string
): Promise<BalanceSnapshot[]> {
  return snapshotsForMonth(userId, yearMonth);
}

export async function getLatestSnapshot(
  userId: string,
  entityType: EntityType,
  entityId: string
): Promise<BalanceSnapshot | null> {
  const snapshots = snapshotsForEntity(userId, entityType, entityId);
  return snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
}

export async function createBalanceSnapshot(
  userId: string,
  entityType: EntityType,
  entityId: string,
  yearMonth: string,
  expectedBalance: number,
  actualBalance: number,
  source: 'manual' | 'bank-sync' = 'manual',
  // Bank-sync provenance (see BalanceSnapshot). A write without it — e.g. a
  // manual reconciliation replacing a bank-sync row — drops the old values.
  bankProvenance?: Pick<BalanceSnapshot, 'balanceType' | 'balanceAsOf' | 'monthStartBalance'>
): Promise<BalanceSnapshot> {
  const { balanceType, balanceAsOf, monthStartBalance } = bankProvenance ?? {};
  return inTx(() => upsertSnapshot(userId, {
    entityType, entityId, yearMonth, expectedBalance, actualBalance, source,
    createdAt: new Date().toISOString(),
    ...(balanceType === undefined ? {} : { balanceType }),
    ...(balanceAsOf === undefined ? {} : { balanceAsOf }),
    ...(monthStartBalance === undefined ? {} : { monthStartBalance }),
  }));
}

/** Re-read both sides of the mapping at commit time, after the bank and ledger reads. */
export async function saveBankBalanceSnapshot(
  userId: string,
  fetched: Pick<BankAccountLink, 'connectionId' | 'id' | 'accountUid' | 'currency'>,
  accountId: string,
  yearMonth: string,
  expectedBalance: number,
  actualBalance: number,
  provenance: Required<Pick<BalanceSnapshot, 'balanceAsOf' | 'monthStartBalance'>> & Pick<BalanceSnapshot, 'balanceType'>,
  consentGrantedAt?: string,
): Promise<boolean> {
  const owner = assertSafeId(userId, 'userId');
  return inTx(() => {
    const account = getDoc<FinancialAccount>(finAccount, { userId: owner, id: assertSafeId(accountId) });
    if (!account || account.isArchived || account.currency !== fetched.currency) return false;
    const connection = getDoc<BankConnection>(bankConnection, { userId: owner, id: assertSafeId(fetched.connectionId) });
    if (!connection || connection.consentGrantedAt !== consentGrantedAt) return false;
    const link = connection.linkedAccounts.find(l => l.id === fetched.id);
    if (!link || link.isExcluded || link.accountUid !== fetched.accountUid || link.currency !== account.currency ||
        link.linkedFinancialAccountId !== accountId || (link.accountRole !== 'cash' && link.accountRole !== 'savings')) return false;
    if (![actualBalance, expectedBalance, provenance.monthStartBalance].every(Number.isFinite)) return false;
    upsertSnapshot(owner, {
      entityType: 'cash-account', entityId: accountId, yearMonth, expectedBalance, actualBalance,
      source: 'bank-sync', createdAt: new Date().toISOString(), balanceType: provenance.balanceType,
      balanceAsOf: provenance.balanceAsOf, monthStartBalance: provenance.monthStartBalance,
    });
    return true;
  });
}

// Last write wins per entity/month. A fresh bank balance supersedes a manual
// opening, and the next manual correction can in turn replace the bank value.
function upsertSnapshot(userId: string, values: Omit<BalanceSnapshot, 'id' | 'userId' | 'variance'>) {
  const existing = readList<BalanceSnapshot>(balanceSnapshot, userId).find(
    r => r.doc.entityType === values.entityType && r.doc.entityId === values.entityId && r.doc.yearMonth === values.yearMonth
  );
  return writeBalanceSnapshot(userId, values, existing?.seq ?? nextSeq(balanceSnapshot, { userId }), existing?.doc.id);
}

function writeBalanceSnapshot(
  userId: string,
  values: Omit<BalanceSnapshot, 'id' | 'userId' | 'variance'>,
  seq: number,
  id = uuidv4()
): BalanceSnapshot {
  const snapshot: BalanceSnapshot = {
    ...values,
    id,
    userId,
    variance: values.actualBalance - values.expectedBalance,
  };
  writeAt(balanceSnapshot, userId, seq, snapshot);
  return snapshot;
}

export async function deleteBalanceSnapshot(userId: string, snapshotId: string): Promise<boolean> {
  return deleteByIds(balanceSnapshot, userId, [snapshotId]) > 0;
}

// ============================================================
// Reconciliation Adjustments
// ============================================================

function readAdjustments(userId: string): ReconciliationAdjustment[] {
  return readList<ReconciliationAdjustment>(reconciliationAdjustment, userId).map((r) => r.doc);
}

function adjustmentsForSnapshot(userId: string, snapshotId: string): ReconciliationAdjustment[] {
  return readAdjustments(userId).filter(a => a.snapshotId === snapshotId);
}

export async function getAdjustmentsForSnapshot(
  userId: string,
  snapshotId: string
): Promise<ReconciliationAdjustment[]> {
  return adjustmentsForSnapshot(userId, snapshotId);
}

export async function getAllAdjustments(userId: string): Promise<ReconciliationAdjustment[]> {
  return readAdjustments(userId);
}

export async function createAdjustment(
  userId: string,
  snapshotId: string,
  category: AdjustmentCategory,
  amount: number,
  description?: string
): Promise<ReconciliationAdjustment> {
  const adjustment: ReconciliationAdjustment = {
    id: crypto.randomUUID(),
    snapshotId,
    category,
    amount,
    description,
    createdAt: new Date().toISOString(),
  };

  inTx(() => append(reconciliationAdjustment, assertSafeId(userId, 'userId'), adjustment));
  return adjustment;
}

export async function deleteAdjustment(userId: string, adjustmentId: string): Promise<boolean> {
  return deleteByIds(reconciliationAdjustment, userId, [adjustmentId]) > 0;
}

// ============================================================
// Reconciliation Sessions
// ============================================================

function readSessions(userId: string): ReconciliationSession[] {
  return readList<ReconciliationSession>(reconciliationSession, userId).map((r) => r.doc);
}

function sessionForMonth(userId: string, yearMonth: string): ReconciliationSession | null {
  return readSessions(userId).find(s => s.yearMonth === yearMonth) || null;
}

export async function getReconciliationSessions(userId: string): Promise<ReconciliationSession[]> {
  return readSessions(userId).sort((a, b) => b.yearMonth.localeCompare(a.yearMonth));
}

export async function getSessionForMonth(
  userId: string,
  yearMonth: string
): Promise<ReconciliationSession | null> {
  return sessionForMonth(userId, yearMonth);
}

export async function getLatestCompletedSession(
  userId: string
): Promise<ReconciliationSession | null> {
  const completed = readSessions(userId)
    .filter(s => s.status === 'completed')
    .sort((a, b) => b.yearMonth.localeCompare(a.yearMonth));
  return completed.length > 0 ? completed[0] : null;
}

export async function createReconciliationSession(
  userId: string,
  yearMonth: string
): Promise<ReconciliationSession> {
  return inTx(() => writeSessionForMonth(userId, yearMonth, 'in-progress', new Date().toISOString()));
}

function writeSessionForMonth(
  userId: string,
  yearMonth: string,
  status: ReconciliationSession['status'],
  now: string
): ReconciliationSession {
  const existing = readList<ReconciliationSession>(reconciliationSession, userId).find(
    (row) => row.doc.yearMonth === yearMonth
  );
  const session: ReconciliationSession = {
    id: existing?.doc.id ?? uuidv4(),
    userId,
    yearMonth,
    status,
    startedAt: status === 'completed' ? existing?.doc.startedAt ?? now : now,
    ...(status === 'completed' ? { completedAt: now } : {}),
    snapshots: existing?.doc.snapshots ?? [],
    adjustments: existing?.doc.adjustments ?? [],
  };
  writeAt(reconciliationSession, userId, existing?.seq ?? nextSeq(reconciliationSession, { userId }), session);
  return session;
}

export class CheckInConflictError extends Error {
  override name = 'CheckInConflictError';

  constructor(message: string, readonly conflictingDebtId?: string) {
    super(message);
  }
}

/** Record each opening balance and mark the month complete in the same commit. */
export async function saveMonthlyCheckIn(
  userId: string,
  yearMonth: string,
  entries: CheckInEntry[]
): Promise<ReconciliationSession> {
  const uid = assertSafeId(userId, 'userId');
  if (!isYearMonth(yearMonth) || entries.length === 0) {
    throw new CheckInConflictError('A valid month and at least one balance are required.');
  }

  return inTx(() => {
    const existingSnapshots = readList<BalanceSnapshot>(balanceSnapshot, uid);
    const sameMonth = new Map<string, Positioned<BalanceSnapshot>>();
    const latestSnapshotMonths = new Map<string, string>();
    let nextSnapshotSeq = (existingSnapshots.at(-1)?.seq ?? -1) + 1;
    for (const row of existingSnapshots) {
      const { entityType, entityId, yearMonth: snapshotMonth } = row.doc;
      const key = snapshotEntityKey(entityType, entityId);
      if (snapshotMonth === yearMonth && !sameMonth.has(key)) sameMonth.set(key, row);
      const latestMonth = latestSnapshotMonths.get(key);
      if (latestMonth === undefined || snapshotMonth > latestMonth) latestSnapshotMonths.set(key, snapshotMonth);
    }

    const now = new Date().toISOString();
    const seen = new Set<string>();
    for (const entry of entries) {
      const entityId = assertSafeId(entry.entityId, 'entityId');
      const key = snapshotEntityKey(entry.entityType, entityId);
      if (seen.has(key)) throw new CheckInConflictError('An entity appears more than once in this check-in.');
      seen.add(key);

      applyOpeningBalance({ userId: uid, id: entityId }, entry, yearMonth, latestSnapshotMonths.get(key), now);
      const sign = entry.entityType === 'debt' ? -1 : 1;
      const existing = sameMonth.get(key);
      const seq = existing?.seq ?? nextSnapshotSeq++;
      writeBalanceSnapshot(uid, {
        entityType: entry.entityType,
        entityId,
        yearMonth,
        expectedBalance: sign * entry.expectedBalance,
        actualBalance: sign * entry.actualBalance,
        source: 'manual',
        createdAt: now,
      }, seq, existing?.doc.id);
    }

    return writeSessionForMonth(uid, yearMonth, 'completed', now);
  });
}

function applyOpeningBalance(
  key: { userId: string; id: string },
  entry: CheckInEntry,
  yearMonth: string,
  latestSnapshotMonth: string | undefined,
  updatedAt: string
): void {
  const { actualBalance, currency } = entry;
  function update<T extends { currency: CheckInEntry['currency']; isArchived: boolean }>(
    table: SQLiteTable,
    startMonth: (entity: T) => string,
    patch: (entity: T, anchorMonth: string | null) => Partial<T>
  ): void {
    const entity = getDoc<T>(table, key);
    if (!entity || entity.isArchived || entity.currency !== currency) {
      throw new CheckInConflictError('One of your balances changed while you were checking in. Reopen the check-in and try again.');
    }
    const start = startMonth(entity);
    const anchorMonth = latestSnapshotMonth && latestSnapshotMonth >= start ? latestSnapshotMonth : null;
    if ((latestSnapshotMonth && latestSnapshotMonth > yearMonth) || yearMonth < start) {
      // An active installment preview cannot silently turn into a history-only save.
      if (entry.entityType === 'debt' && entry.installmentBaseline !== undefined) {
        throw new CheckInConflictError('This loan’s opening month changed while you were checking in.', entry.entityId);
      }
      return;
    }
    putDoc(table, key, { ...entity, ...patch(entity, anchorMonth), updatedAt });
  }

  switch (entry.entityType) {
    case 'cash-account':
      return update<FinancialAccount>(finAccount, (account) => account.startingDate, () => ({ startingBalance: actualBalance }));
    case 'investment':
      return update<InvestmentAccount>(investment, (account) => account.valuationDate, () => ({ currentValuation: actualBalance }));
    case 'receivable':
      return update<Receivable>(receivable, (item) => item.startDate, () => ({ currentBalance: actualBalance }));
    case 'debt':
      return update<Debt>(debt, (item) => item.startDate, (item, anchorMonth) => {
        validateInstallmentOpening(item, entry, anchorMonth);
        return {
          initialPrincipal: actualBalance,
          originalPrincipal: item.originalPrincipal ?? item.initialPrincipal,
          ...(entry.remainingInstallments === undefined ? {} : { remainingInstallments: entry.remainingInstallments }),
          ...(entry.installmentAmount === undefined ? {} : { installmentAmount: entry.installmentAmount }),
        };
      });
  }
}

function validateInstallmentOpening(item: Debt, entry: CheckInEntry, anchorMonth: string | null): void {
  const { installmentBaseline, installmentAmount, remainingInstallments } = entry;
  if (item.debtType !== 'fixed-installment') {
    if (installmentBaseline !== undefined || installmentAmount !== undefined || remainingInstallments !== undefined) {
      throw new CheckInConflictError('Only fixed-installment debts can accept installment terms.', entry.entityId);
    }
    return;
  }

  if (!installmentBaseline
    || installmentBaseline.startDate !== item.startDate
    || installmentBaseline.totalInstallments !== (item.totalInstallments ?? null)
    || installmentBaseline.remainingInstallments !== (item.remainingInstallments ?? null)
    || installmentBaseline.installmentAmount !== (item.installmentAmount ?? null)
    || installmentBaseline.anchorMonth !== anchorMonth) {
    throw new CheckInConflictError('The installment schedule changed while you were checking in.', entry.entityId);
  }
  if (remainingInstallments === undefined || !Number.isInteger(remainingInstallments) || remainingInstallments < 0
    || (installmentAmount !== undefined && (!Number.isFinite(installmentAmount) || installmentAmount <= 0))) {
    throw new CheckInConflictError('Enter a whole number of remaining installments and a positive amount for any payment change.', entry.entityId);
  }
}

/** Read-modify-write one session in place (keeps its position). */
function updateSession(
  userId: string,
  sessionId: string,
  mutate: (session: ReconciliationSession) => void
): ReconciliationSession | null {
  return inTx(() => {
    const row = readList<ReconciliationSession>(reconciliationSession, userId).find(r => r.doc.id === sessionId);
    if (!row) return null;
    mutate(row.doc);
    writeAt(reconciliationSession, userId, row.seq, row.doc);
    return row.doc;
  });
}

export async function completeReconciliationSession(
  userId: string,
  sessionId: string
): Promise<ReconciliationSession | null> {
  return updateSession(userId, sessionId, (session) => {
    session.status = 'completed';
    session.completedAt = new Date().toISOString();
  });
}

export async function updateSessionSnapshots(
  userId: string,
  sessionId: string,
  snapshots: BalanceSnapshot[]
): Promise<ReconciliationSession | null> {
  return updateSession(userId, sessionId, (session) => {
    session.snapshots = snapshots;
  });
}

export async function updateSessionAdjustments(
  userId: string,
  sessionId: string,
  adjustments: ReconciliationAdjustment[]
): Promise<ReconciliationSession | null> {
  return updateSession(userId, sessionId, (session) => {
    session.adjustments = adjustments;
  });
}

// ============================================================
// Utility Functions
// ============================================================

export async function getReconciliationSummary(
  userId: string,
  yearMonth: string
): Promise<{
  isReconciled: boolean;
  totalVariance: number;
  entitiesReconciled: number;
  adjustmentsByCategory: Record<AdjustmentCategory, number>;
  lastReconciledAt?: string;
}> {
  const session = sessionForMonth(userId, yearMonth);
  const snapshots = snapshotsForMonth(userId, yearMonth);
  
  const adjustmentsByCategory: Record<AdjustmentCategory, number> = {
    'untracked-income': 0,
    'untracked-expense': 0,
    'valuation-change': 0,
    'interest-adjustment': 0,
    'data-correction': 0,
    'other': 0,
  };
  
  // Aggregate adjustments
  for (const snapshot of snapshots) {
    const adjustments = adjustmentsForSnapshot(userId, snapshot.id);
    for (const adj of adjustments) {
      adjustmentsByCategory[adj.category] += adj.amount;
    }
  }
  
  return {
    isReconciled: session?.status === 'completed',
    totalVariance: snapshots.reduce((sum, s) => sum + s.variance, 0),
    entitiesReconciled: snapshots.length,
    adjustmentsByCategory,
    lastReconciledAt: session?.completedAt,
  };
}
