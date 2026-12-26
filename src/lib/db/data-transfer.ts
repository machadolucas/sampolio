import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { assertSafeId } from './encryption';
import { inTx, listDocs, listRows, putDoc, replaceSeqDocs, type Keys } from './sqlite/docs';
import {
  balanceSnapshot,
  budget,
  debt,
  debtExtraPayment,
  debtReferenceRate,
  finAccount,
  goal,
  investment,
  investmentContribution,
  merchantRule,
  plannedItem,
  receivable,
  receivableRepayment,
  reconciliationAdjustment,
  reconciliationSession,
  recurringItem,
  salaryConfig,
  taxedIncome,
  trip,
  userPreferences,
} from './sqlite/schema';
import { deleteUserDataGroups, type UserDataGroup } from './user-data';
import { getAccounts } from './accounts';
import { getRecurringItems } from './recurring-items';
import { getPlannedItems } from './planned-items';
import { getSalaryConfigs } from './salary-configs';
import { getTaxedIncomes } from './taxed-income';
import { getInvestmentAccounts, getContributions } from './investments';
import { getDebts, getReferenceRates, getExtraPayments } from './debts';
import { getReceivablesWithRepayments } from './receivables';
import { getGoals } from './goals';
import { getBudgets } from './budgets';
import { getTrips } from './trips';
import { getMerchantRules } from './spending';
import { getUserPreferences } from './user-preferences';
import { getBalanceSnapshots, getAllAdjustments, getReconciliationSessions } from './reconciliation';
import { findReconciliationConflict, getFileCounts, mergeById } from '@/lib/data-transfer-utils';
import { debtPaymentMonth } from '@/lib/debt-payment-month';
import { isYearMonth } from '@/lib/safe-id';
import type { Debt, DebtExtraPayment, DebtReferenceRate, ImportCounts, MerchantRule } from '@/types';
import type { DataExport } from '@/lib/schemas/data-transfer.schema';

// Writes an export payload back as rows, in one transaction. Bypasses the db
// `create*` functions on purpose: those regenerate ids and timestamps, which
// would break every cross-reference in the backup. Ids and createdAt/updatedAt
// are preserved; only `userId` is rewritten to the importing user. NEVER
// touches bank data — bank state is tied to this instance's consents and is
// not part of the backup.

// Groups owned by the export payload — the ONLY ones replace mode may remove.
// `trips` (export v2+) and `merchantRules` (v3+) are removed only when the
// payload carries them: replacing from an older backup keeps what it predates.
const EXPORTED_GROUPS: UserDataGroup[] = ['accounts', 'investments', 'receivables', 'debts', 'goals', 'budgets', 'reconciliation'];

/**
 * Read every user-scoped entity for a backup straight from the DB (never the
 * `'use cache'` wrappers — a backup must match what is stored right now, and
 * some nested writes don't invalidate the aggregate caches' tags).
 */
export async function readUserDataForExport(userId: string): Promise<DataExport['entities']> {
  const [accounts, investments, debts, receivables, goals, budgets, trips, merchantRules, snapshots, adjustments, sessions, preferences] =
    await Promise.all([
      getAccounts(userId),
      getInvestmentAccounts(userId),
      getDebts(userId),
      getReceivablesWithRepayments(userId),
      getGoals(userId),
      getBudgets(userId),
      getTrips(userId),
      getMerchantRules(userId),
      getBalanceSnapshots(userId),
      getAllAdjustments(userId),
      getReconciliationSessions(userId),
      getUserPreferences(userId),
    ]);

  const [accountsWithItems, investmentsWithDetails, debtsWithDetails] = await Promise.all([
    Promise.all(
      accounts.map(async (account) => {
        const [recurringItems, plannedItems, salaryConfigs, taxedIncomes] = await Promise.all([
          getRecurringItems(userId, account.id),
          getPlannedItems(userId, account.id),
          getSalaryConfigs(userId, account.id),
          getTaxedIncomes(userId, account.id),
        ]);
        return { ...account, recurringItems, plannedItems, salaryConfigs, taxedIncomes };
      })
    ),
    Promise.all(investments.map(async (inv) => ({ ...inv, contributions: await getContributions(userId, inv.id) }))),
    Promise.all(
      debts.map(async (debt) => {
        const [referenceRates, extraPayments] = await Promise.all([
          getReferenceRates(userId, debt.id),
          getExtraPayments(userId, debt.id),
        ]);
        return { ...debt, referenceRates, extraPayments };
      })
    ),
  ]);

  return {
    accounts: accountsWithItems,
    investments: investmentsWithDetails,
    debts: debtsWithDetails,
    receivables,
    goals,
    budgets,
    trips,
    merchantRules,
    reconciliation: { snapshots, adjustments, sessions },
    preferences,
  };
}

type Row = { id: string } & Record<string, unknown>;

function writeRows(table: SQLiteTable, scope: Keys, rows: Row[], userId: string): void {
  for (const row of rows) putDoc(table, { ...scope, id: assertSafeId(row.id) }, { ...row, userId });
}

// Every id that becomes a row key, validated BEFORE replace mode deletes
// anything — a bad id must reject the whole payload, not half-apply it. The
// action's Zod schema already enforces this; this is the DB-layer backstop.
function assertExportIds(data: DataExport): void {
  const e = data.entities;
  const check = (rows: Array<{ id: string }>) => rows.forEach((r) => assertSafeId(r.id));
  for (const a of e.accounts) {
    check([a]);
    check(a.recurringItems);
    check(a.plannedItems);
    check(a.salaryConfigs);
    check(a.taxedIncomes);
  }
  for (const i of e.investments) { check([i]); check(i.contributions); }
  for (const d of e.debts) { check([d]); check(d.referenceRates); check(d.extraPayments); }
  for (const r of e.receivables) { check([r]); check(r.repayments); }
  check(e.goals);
  check(e.budgets);
  check(e.trips ?? []);
  check(e.merchantRules ?? []);
  check(e.reconciliation.snapshots);
  check(e.reconciliation.adjustments);
  check(e.reconciliation.sessions);
}

/** Merge rows into a former aggregate list (existing order kept, new rows appended). */
function mergeSeqList<T extends { id: string }>(
  table: SQLiteTable,
  userId: string,
  existing: T[],
  incoming: T[]
): void {
  if (!incoming.length) return;
  replaceSeqDocs(table, { userId }, mergeById(existing, incoming), (r) => ({ id: assertSafeId(r.id) }));
}

export class ReconciliationImportConflict extends Error {
  override name = 'ReconciliationImportConflict';
}

export class DebtImportConflict extends Error {
  override name = 'DebtImportConflict';
}

export class MerchantRuleImportConflict extends Error {
  override name = 'MerchantRuleImportConflict';
}

/** Preserve rules already in a legacy backup while preventing collisions with retained rows. */
function assertMerchantRuleMerge(user: { userId: string }, incoming: MerchantRule[]): void {
  if (!incoming.length) return;
  const incomingIds = new Set(incoming.map((rule) => rule.id));
  const existing = listRows<MerchantRule>(merchantRule, user);
  const existingById = new Map(existing.map(({ keys, doc }) => [keys.id, doc]));
  const retainedKeys = new Set(existing.filter(({ keys }) => !incomingIds.has(String(keys.id)))
    .map(({ doc }) => doc.merchantKey));

  for (const [index, rule] of incoming.entries()) {
    const stored = existingById.get(rule.id);
    const label = `Shop rule ${index + 1} (${rule.merchantName.slice(0, 100)})`;
    if (stored && stored.merchantKey !== rule.merchantKey) {
      throw new MerchantRuleImportConflict(`${label} uses the ID of an existing rule for a different shop. Review the existing rule in Bank → Spending before merging. Nothing was imported.`);
    }
    if (retainedKeys.has(rule.merchantKey)) {
      throw new MerchantRuleImportConflict(`${label} matches an existing shop rule with a different ID. Review the existing rule in Bank → Spending before merging. Nothing was imported.`);
    }
  }
}

/** Merge keeps children omitted from the backup. Check those against the incoming terms and rates. */
function assertDebtMerge(user: { userId: string }, incoming: DataExport['entities']['debts']): void {
  if (!incoming.length) return;
  const existingDebts = new Map(listRows<Debt>(debt, user).map(({ keys, doc }) => [keys.id, doc]));
  const changedTerms = new Set(incoming.filter((row) => {
    const stored = existingDebts.get(row.id);
    return stored && (stored.currency !== row.currency || stored.startDate !== row.startDate);
  }).map((row) => row.id));
  const incomingRateParents = new Set(incoming.filter((row) => row.referenceRates.length).map((row) => row.id));

  const paymentRows = changedTerms.size ? listRows<DebtExtraPayment>(debtExtraPayment, user) : [];
  const rateRows = incomingRateParents.size ? listRows<DebtReferenceRate>(debtReferenceRate, user) : [];
  const payments = Map.groupBy(paymentRows.filter(({ keys }) => changedTerms.has(String(keys.debtId))),
    ({ keys }) => keys.debtId);
  const rates = Map.groupBy(rateRows.filter(({ keys }) => incomingRateParents.has(String(keys.debtId))),
    ({ keys }) => keys.debtId);

  for (const [index, row] of incoming.entries()) {
    const replacedRateIds = new Set(row.referenceRates.map((rate) => rate.id));
    const retainedMonths = new Set((rates.get(row.id) ?? [])
      .filter(({ keys }) => !replacedRateIds.has(String(keys.id)))
      .map(({ doc }) => doc.yearMonth));
    const collision = row.referenceRates.find((rate) => retainedMonths.has(rate.yearMonth));
    if (collision) {
      throw new DebtImportConflict(`Debt ${index + 1} already has a reference rate for ${collision.yearMonth} with a different ID. Resolve the duplicate rate before merging. Nothing was imported.`);
    }

    const stored = existingDebts.get(row.id);
    if (!stored || !changedTerms.has(row.id)) continue;
    const replacedPaymentIds = new Set(row.extraPayments.map((payment) => payment.id));
    const retainedPayments = (payments.get(row.id) ?? []).filter(({ keys }) => !replacedPaymentIds.has(String(keys.id)));
    if (!retainedPayments.length) continue;
    if (stored.currency !== row.currency) {
      throw new DebtImportConflict(`Debt ${index + 1} changes currency but leaves existing payments in ${stored.currency}. Review the debt and its payments before merging. Nothing was imported.`);
    }

    const oldStart = debtPaymentMonth(stored.startDate);
    const newStart = row.startDate;
    if (!isYearMonth(newStart)) {
      throw new DebtImportConflict(`Debt ${index + 1} needs a valid start month (YYYY-MM) to keep existing payments. Nothing was imported.`);
    }
    if (retainedPayments.some(({ doc }) => {
      const month = debtPaymentMonth(doc.date);
      return month !== null && month < newStart && (oldStart === null || oldStart <= month);
    })) {
      throw new DebtImportConflict(`Debt ${index + 1} has an existing payment before the proposed start month. Keep the start month or review the payment before merging. Nothing was imported.`);
    }
  }
}

export type { ImportCounts } from '@/types';

export async function writeUserDataFromExport(
  userId: string,
  data: DataExport,
  mode: 'merge' | 'replace'
): Promise<ImportCounts> {
  const uid = assertSafeId(userId, 'userId');
  assertExportIds(data);

  const e = data.entities;
  inTx(() => {
    const user = { userId: uid };
    const reconciliation = e.reconciliation;
    const merging = mode === 'merge';
    const existing: DataExport['entities']['reconciliation'] = {
      snapshots: merging && reconciliation.snapshots.length ? listDocs(balanceSnapshot, user, 'seq') : [],
      adjustments: merging && reconciliation.adjustments.length ? listDocs(reconciliationAdjustment, user, 'seq') : [],
      sessions: merging && reconciliation.sessions.length ? listDocs(reconciliationSession, user, 'seq') : [],
    };
    const conflict = findReconciliationConflict(existing, reconciliation);
    if (conflict) {
      throw new ReconciliationImportConflict(
        `Reconciliation ${conflict.group} row ${conflict.index + 1}. ${conflict.message} Nothing was imported.`
      );
    }
    if (merging) {
      assertDebtMerge(user, e.debts);
      assertMerchantRuleMerge(user, e.merchantRules ?? []);
    }

    if (mode === 'replace') {
      const groups = [...EXPORTED_GROUPS];
      if (e.trips !== undefined) groups.push('trips');
      if (e.merchantRules !== undefined) groups.push('spendingRules');
      deleteUserDataGroups(uid, groups);
    }

    for (const account of e.accounts) {
      const { recurringItems, plannedItems, salaryConfigs, taxedIncomes, ...accountRow } = account;
      writeRows(finAccount, user, [accountRow as unknown as Row], uid);
      const base = { userId: uid, accountId: assertSafeId(account.id) };
      writeRows(recurringItem, base, recurringItems as unknown as Row[], uid);
      writeRows(plannedItem, base, plannedItems as unknown as Row[], uid);
      writeRows(salaryConfig, base, salaryConfigs as unknown as Row[], uid);
      writeRows(taxedIncome, base, taxedIncomes as unknown as Row[], uid);
    }

    for (const inv of e.investments) {
      const { contributions, ...row } = inv;
      writeRows(investment, user, [row as unknown as Row], uid);
      writeRows(investmentContribution, { userId: uid, investmentId: assertSafeId(inv.id) }, contributions as unknown as Row[], uid);
    }

    for (const d of e.debts) {
      const { referenceRates, extraPayments, ...row } = d;
      writeRows(debt, user, [row as unknown as Row], uid);
      const scope = { userId: uid, debtId: assertSafeId(d.id) };
      writeRows(debtReferenceRate, scope, referenceRates as unknown as Row[], uid);
      writeRows(debtExtraPayment, scope, extraPayments as unknown as Row[], uid);
    }

    for (const r of e.receivables) {
      const { repayments, ...row } = r;
      writeRows(receivable, user, [row as unknown as Row], uid);
      writeRows(receivableRepayment, { userId: uid, receivableId: assertSafeId(r.id) }, repayments as unknown as Row[], uid);
    }

    writeRows(goal, user, e.goals as unknown as Row[], uid);
    writeRows(budget, user, e.budgets as unknown as Row[], uid);
    // Trip ids are preserved, so budget funding sources' `linkedTripId` still resolve.
    if (e.trips !== undefined) {
      writeRows(trip, user, e.trips as unknown as Row[], uid);
    }
    if (e.merchantRules !== undefined) {
      writeRows(merchantRule, user, e.merchantRules as unknown as Row[], uid);
    }

    // Reconciliation rows keep the former aggregate lists' order (`seq`).
    const stampUser = <T extends { userId: string }>(doc: T) => ({ ...doc, userId: uid });
    const snapshots = reconciliation.snapshots.map(stampUser);
    const sessions = reconciliation.sessions.map((session) => ({
      ...stampUser(session),
      snapshots: session.snapshots.map(stampUser),
    }));
    mergeSeqList(balanceSnapshot, uid, existing.snapshots, snapshots);
    mergeSeqList(reconciliationAdjustment, uid, existing.adjustments, reconciliation.adjustments);
    mergeSeqList(reconciliationSession, uid, existing.sessions, sessions);

    if (e.preferences) {
      putDoc(userPreferences, user, e.preferences);
    }
  });

  return getFileCounts(data);
}
