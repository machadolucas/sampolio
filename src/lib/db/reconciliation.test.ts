import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BankAccountLink, CheckInEntry, Debt, Receivable } from '@/types';
import { createBankConnection, setConnectionLinkedAccounts } from './bank-connections';
import { archiveAccount, createAccount, getAccountById } from './accounts';
import { createDebt, getDebtById, updateDebt } from './debts';
import { createInvestmentAccount, getInvestmentAccountById } from './investments';
import { createReceivable } from './receivables';
import {
  CheckInConflictError, createAdjustment, createBalanceSnapshot, createReconciliationSession,
  getBalanceSnapshots, getLatestSnapshot, getSessionForMonth, getSnapshotsForEntity,
  saveBankBalanceSnapshot, saveMonthlyCheckIn, updateSessionAdjustments, updateSessionSnapshots,
} from './reconciliation';
import { closeDb, getSqlite } from './sqlite/client';
import { getDoc, putDoc } from './sqlite/docs';
import { debt as debtTable, receivable as receivableTable } from './sqlite/schema';

let temp: ReturnType<typeof useTempDataDir>;

beforeAll(() => {
  temp = useTempDataDir('sampolio-reconciliation-');
});

afterAll(() => {
  closeDb();
  temp.cleanup();
});

it('rechecks the bank link and cash account before replacing an opening', async () => {
  const owner = 'bank-snapshot';
  const account = await createAccount(owner, {
    currency: 'EUR', name: 'Cash', startingDate: '2026-01', startingBalance: 100, planningHorizonMonths: 12,
  });
  const connection = await createBankConnection(owner, { aspspName: 'Test Bank', aspspCountry: 'FI', status: 'active' });
  const fetched: BankAccountLink = {
    id: 'link', accountUid: 'first', connectionId: connection.id, currency: 'EUR',
    accountRole: 'cash', linkedFinancialAccountId: account.id,
  };
  const manual = await createBalanceSnapshot(owner, 'cash-account', account.id, '2026-05', 101, 100);
  const save = (link = fetched, actual = 0) => saveBankBalanceSnapshot(owner, link, account.id, '2026-05', 101, actual,
    { balanceAsOf: '2026-05-04', balanceType: 'ITBD', monthStartBalance: 100 });
  for (const patch of [
    { isExcluded: true }, { accountRole: 'credit-card' as const }, { linkedFinancialAccountId: 'different' },
    { currency: 'USD' as const }, { accountUid: 'renewed' }, { id: 'different-link' },
  ]) {
    await setConnectionLinkedAccounts(owner, connection.id, [{ ...fetched, ...patch }]);
    expect(await save()).toBe(false);
  }
  await setConnectionLinkedAccounts(owner, connection.id, [fetched]);
  expect(await save({ ...fetched, currency: 'SEK' })).toBe(false);
  expect(await save(fetched, Infinity)).toBe(false);
  expect(await getLatestSnapshot(owner, 'cash-account', account.id)).toEqual(manual);
  expect(await save()).toBe(true);
  expect(await getBalanceSnapshots(owner)).toMatchObject([{
    id: manual.id, source: 'bank-sync', actualBalance: 0, monthStartBalance: 100, balanceAsOf: '2026-05-04',
  }]);
  await archiveAccount(owner, account.id);
  expect(await save(fetched, 500)).toBe(false);
  expect((await getLatestSnapshot(owner, 'cash-account', account.id))?.actualBalance).toBe(0);
});

/**
 * Regression tests for the "bank value should win" bug: a cash account linked to
 * a synced bank account kept showing the manually entered balance because the old
 * `createBalanceSnapshot` made a manual snapshot *always* win, so the bank-sync
 * auto-anchor for the current month was silently dropped. The displayed balance
 * (Overview KPI + cashflow anchor) therefore stayed on the stale manual value.
 *
 * The fix: last-write-wins for a given entity/month. Bank-sync only ever writes
 * the CURRENT month, so historical manual reconciliations are never touched.
 *
 * These exercise the real encrypted disk round-trip.
 */
describe('createBalanceSnapshot — last-write-wins per entity/month', () => {
  const userId = 'test-user';
  const entityId = 'cash-1';

  it('lets a bank-sync supersede an older manual snapshot for the same month', async () => {
    // User reconciled June by hand before linking the bank.
    await createBalanceSnapshot(userId, 'cash-account', entityId, '2026-06', 4210.5, 4210.5, 'manual');
    // The bank then syncs the real current balance for June.
    const synced = await createBalanceSnapshot(userId, 'cash-account', entityId, '2026-06', 4200, 4185.25, 'bank-sync');

    expect(synced.source).toBe('bank-sync');
    expect(synced.actualBalance).toBe(4185.25);

    const latest = await getLatestSnapshot(userId, 'cash-account', entityId);
    expect(latest?.actualBalance).toBe(4185.25);
    expect(latest?.source).toBe('bank-sync');

    // Still exactly one snapshot for that month (overwrite in place, not append).
    const all = await getSnapshotsForEntity(userId, 'cash-account', entityId);
    expect(all.filter(s => s.yearMonth === '2026-06')).toHaveLength(1);
  });

  it('lets a later manual reconciliation override the bank value (user correction)', async () => {
    const corrected = await createBalanceSnapshot(userId, 'cash-account', entityId, '2026-06', 4200, 4999, 'manual');
    expect(corrected.source).toBe('manual');

    const latest = await getLatestSnapshot(userId, 'cash-account', entityId);
    expect(latest?.actualBalance).toBe(4999);
  });

  it('never overwrites a different (historical) month when the bank syncs the current one', async () => {
    const userId2 = 'test-user-2';
    // A hand-confirmed May reconciliation.
    await createBalanceSnapshot(userId2, 'cash-account', entityId, '2026-05', 5000, 5000, 'manual');
    // Bank syncs the current month (June) only.
    await createBalanceSnapshot(userId2, 'cash-account', entityId, '2026-06', 4900, 4850, 'bank-sync');

    const all = await getSnapshotsForEntity(userId2, 'cash-account', entityId);
    const may = all.find(s => s.yearMonth === '2026-05');
    expect(may?.source).toBe('manual');
    expect(may?.actualBalance).toBe(5000);
    // Latest (by month) is June's bank value.
    expect((await getLatestSnapshot(userId2, 'cash-account', entityId))?.actualBalance).toBe(4850);
  });
  it('persists optional bank-sync provenance and drops it when a manual check-in replaces the row', async () => {
    const userId3 = 'test-user-3';
    const synced = await createBalanceSnapshot(userId3, 'cash-account', entityId, '2026-09', 1000, 1200, 'bank-sync', {
      balanceType: 'CLBD',
      balanceAsOf: '2026-09-09',
      monthStartBalance: 2000,
    });
    expect(synced).toMatchObject({ balanceType: 'CLBD', balanceAsOf: '2026-09-09', monthStartBalance: 2000 });
    const stored = await getLatestSnapshot(userId3, 'cash-account', entityId);
    expect(stored).toMatchObject({ balanceType: 'CLBD', balanceAsOf: '2026-09-09', monthStartBalance: 2000 });

    await createBalanceSnapshot(userId3, 'cash-account', entityId, '2026-09', 1200, 1250, 'manual');
    const manual = await getLatestSnapshot(userId3, 'cash-account', entityId);
    expect(manual?.source).toBe('manual');
    expect(manual && 'monthStartBalance' in manual).toBe(false);
    expect(manual && 'balanceAsOf' in manual).toBe(false);
  });
});

describe('saveMonthlyCheckIn', () => {
  const month = '2026-06';

  function makeAccount(userId: string, startingDate = '2026-01') {
    return createAccount(userId, {
      name: 'Cash', currency: 'EUR', startingBalance: 1000, startingDate, planningHorizonMonths: 24,
    });
  }

  function cashEntry(entityId: string, actualBalance = 1100): CheckInEntry {
    return { entityType: 'cash-account', entityId, currency: 'EUR', expectedBalance: 1000, actualBalance };
  }

  function makeInstallmentDebt(userId: string) {
    return createDebt(userId, {
      name: 'Installments', currency: 'EUR', debtType: 'fixed-installment',
      initialPrincipal: 1200, startDate: '2026-01', totalInstallments: 12, installmentAmount: 100,
    });
  }

  function installmentEntry(debt: Debt, anchorMonth: string | null = null): CheckInEntry {
    return {
      entityType: 'debt', entityId: debt.id, currency: debt.currency, expectedBalance: 1200, actualBalance: 800,
      remainingInstallments: 8,
      installmentBaseline: {
        startDate: debt.startDate,
        totalInstallments: debt.totalInstallments ?? null,
        remainingInstallments: debt.remainingInstallments ?? null,
        installmentAmount: debt.installmentAmount ?? null,
        anchorMonth,
      },
    };
  }

  it('updates all confirmed entity fields and completes the existing session in place', async () => {
    const userId = 'checkin-success';
    const account = await makeAccount(userId);
    const investment = await createInvestmentAccount(userId, {
      name: 'Index fund', currency: 'EUR', startingValuation: 600, valuationDate: '2026-01', annualGrowthRate: 4,
    });
    const receivable = await createReceivable(userId, {
      name: 'Loan to Alex', currency: 'EUR', initialPrincipal: 500, startDate: '2026-01',
    });
    const debt = await makeInstallmentDebt(userId);
    const priorSnapshot = await createBalanceSnapshot(userId, 'cash-account', account.id, month, 1000, 1200, 'bank-sync', {
      balanceType: 'CLBD', balanceAsOf: '2026-06-11', monthStartBalance: 1050,
    });
    const adjustment = await createAdjustment(userId, priorSnapshot.id, 'data-correction', 50, 'Opening adjustment');
    const started = await createReconciliationSession(userId, month);
    await updateSessionSnapshots(userId, started.id, [priorSnapshot]);
    await updateSessionAdjustments(userId, started.id, [adjustment]);

    const completed = await saveMonthlyCheckIn(userId, month, [
      cashEntry(account.id),
      { entityType: 'investment', entityId: investment.id, currency: 'EUR', expectedBalance: 600, actualBalance: 650 },
      { entityType: 'receivable', entityId: receivable.id, currency: 'EUR', expectedBalance: 400, actualBalance: 350 },
      { ...installmentEntry(debt), installmentAmount: 90 },
    ]);

    expect(completed).toMatchObject({
      id: started.id, status: 'completed', startedAt: started.startedAt, snapshots: [priorSnapshot], adjustments: [adjustment],
    });
    expect(completed.completedAt).toBeDefined();
    expect(await getSessionForMonth(userId, month)).toEqual(completed);
    expect(await getBalanceSnapshots(userId)).toHaveLength(4);
    const cash = await getLatestSnapshot(userId, 'cash-account', account.id);
    expect(cash).toMatchObject({ id: priorSnapshot.id, source: 'manual', actualBalance: 1100 });
    expect(cash).not.toHaveProperty('balanceAsOf');
    expect(cash).not.toHaveProperty('balanceType');
    expect(cash).not.toHaveProperty('monthStartBalance');
    expect(await getAccountById(userId, account.id)).toMatchObject({ startingBalance: 1100, startingDate: '2026-01' });
    expect(await getInvestmentAccountById(userId, investment.id)).toMatchObject({ currentValuation: 650, startingValuation: 600 });
    expect(getDoc<Receivable>(receivableTable, { userId, id: receivable.id })).toMatchObject({ currentBalance: 350, initialPrincipal: 500 });
    expect(await getDebtById(userId, debt.id)).toMatchObject({
      initialPrincipal: 800, originalPrincipal: 1200, remainingInstallments: 8, installmentAmount: 90,
    });
    expect(await getLatestSnapshot(userId, 'debt', debt.id)).toMatchObject({
      actualBalance: -800, expectedBalance: -1200, variance: 400,
    });

    const corrected = await saveMonthlyCheckIn(userId, month, [cashEntry(account.id, 1115)]);
    expect(corrected.id).toBe(completed.id);
    expect(await getBalanceSnapshots(userId)).toHaveLength(4);
    expect(await getLatestSnapshot(userId, 'cash-account', account.id)).toMatchObject({
      id: priorSnapshot.id, actualBalance: 1115,
    });
  });

  it.each(['missing', 'archived', 'wrong currency', 'another user'] as const)(
    'rolls back earlier writes if a later entry is %s', async (condition) => {
      const userId = `checkin-conflict-${condition.replace(' ', '-')}`;
      const first = await makeAccount(userId);
      const completed = await saveMonthlyCheckIn(userId, month, [cashEntry(first.id)]);
      const prior = await getBalanceSnapshots(userId);
      const secondOwner = condition === 'another user' ? 'checkin-other-owner' : userId;
      const second = await makeAccount(secondOwner);
      if (condition === 'archived') await archiveAccount(secondOwner, second.id);
      const invalid = cashEntry(condition === 'missing' ? 'missing-account' : second.id);
      if (condition === 'wrong currency') invalid.currency = 'USD';

      await expect(saveMonthlyCheckIn(userId, month, [cashEntry(first.id, 1500), invalid])).rejects.toThrow(CheckInConflictError);

      expect(await getBalanceSnapshots(userId)).toEqual(prior);
      expect(await getAccountById(userId, first.id)).toMatchObject({ startingBalance: 1100 });
      expect(await getAccountById(secondOwner, second.id)).toMatchObject({ startingBalance: 1000 });
      expect(await getSessionForMonth(userId, month)).toEqual(completed);
    }
  );

  it('rolls back the balance and snapshot if the session cannot be saved', async () => {
    const userId = 'checkin-completion-failure';
    const account = await makeAccount(userId);
    const db = getSqlite();
    db.exec(`
      CREATE TEMP TRIGGER fail_checkin_completion BEFORE INSERT ON reconciliation_session
      WHEN NEW.userId = 'checkin-completion-failure'
      BEGIN SELECT RAISE(ABORT, 'Check-in completion failed'); END;
    `);
    try {
      await expect(saveMonthlyCheckIn(userId, month, [cashEntry(account.id)])).rejects.toThrow('Check-in completion failed');
    } finally {
      db.exec('DROP TRIGGER fail_checkin_completion');
    }

    expect(await getBalanceSnapshots(userId)).toEqual([]);
    expect(await getAccountById(userId, account.id)).toEqual(account);
    expect(await getSessionForMonth(userId, month)).toBeNull();
  });

  it('records an older snapshot without replacing fields associated with a newer anchor', async () => {
    const userId = 'checkin-history';
    const debt = await makeInstallmentDebt(userId);
    await saveMonthlyCheckIn(userId, '2026-07', [{
      ...installmentEntry(debt), expectedBalance: 950, actualBalance: 900,
      remainingInstallments: 9, installmentAmount: 110,
    }]);
    const newerDebt = await getDebtById(userId, debt.id);
    await saveMonthlyCheckIn(userId, '2026-05', [{
      entityType: 'debt', entityId: debt.id, currency: 'EUR', expectedBalance: 950,
      actualBalance: 1000, remainingInstallments: 10, installmentAmount: 120,
    }]);

    expect(await getDebtById(userId, debt.id)).toEqual(newerDebt);
    expect(await getSnapshotsForEntity(userId, 'debt', debt.id)).toMatchObject([
      { yearMonth: '2026-05', actualBalance: -1000 },
      { yearMonth: '2026-07', actualBalance: -900 },
    ]);
  });

  it.each(['amount', 'count', 'subtype', 'earlier anchor', 'later anchor'] as const)(
    'rolls back the whole batch when the installment %s changes after review', async (change) => {
      const userId = `checkin-stale-${change.replace(' ', '-')}`;
      const cash = await makeAccount(userId);
      const debt = await makeInstallmentDebt(userId);
      const entry = installmentEntry(debt);
      switch (change) {
        case 'amount':
          await updateDebt(userId, debt.id, { installmentAmount: 110 });
          break;
        case 'count':
          await updateDebt(userId, debt.id, { remainingInstallments: 11 });
          break;
        case 'subtype':
          await updateDebt(userId, debt.id, { debtType: 'amortized', monthlyPayment: 100 });
          break;
        case 'earlier anchor':
          await createBalanceSnapshot(userId, 'debt', debt.id, '2026-05', -900, -900);
          break;
        case 'later anchor':
          await createBalanceSnapshot(userId, 'debt', debt.id, '2026-07', -700, -700);
          break;
      }
      const currentDebt = await getDebtById(userId, debt.id);
      const snapshots = await getBalanceSnapshots(userId);

      await expect(saveMonthlyCheckIn(userId, month, [cashEntry(cash.id), entry])).rejects.toMatchObject({
        name: 'CheckInConflictError', conflictingDebtId: debt.id,
      });
      expect(await getAccountById(userId, cash.id)).toEqual(cash);
      expect(await getDebtById(userId, debt.id)).toEqual(currentDebt);
      expect(await getBalanceSnapshots(userId)).toEqual(snapshots);
      expect(await getSessionForMonth(userId, month)).toBeNull();
    },
  );

  it('advances the count, keeps a concurrent rename, and accepts same-month monetary corrections', async () => {
    const userId = 'checkin-advance';
    const debt = await makeInstallmentDebt(userId);
    await saveMonthlyCheckIn(userId, '2026-05', [installmentEntry(debt)]);
    const anchored = (await getDebtById(userId, debt.id))!;
    const entry = {
      ...installmentEntry(anchored, '2026-05'),
      expectedBalance: 700, actualBalance: 700, remainingInstallments: 7,
    };
    await updateDebt(userId, debt.id, { name: 'Renamed loan' });

    await saveMonthlyCheckIn(userId, month, [entry]);
    const reviewed = (await getDebtById(userId, debt.id))!;
    expect(reviewed).toMatchObject({
      name: 'Renamed loan', installmentAmount: 100, remainingInstallments: 7, initialPrincipal: 700,
    });
    const correction = { ...installmentEntry(reviewed, month), expectedBalance: 700, remainingInstallments: 7 };
    const originalSnapshot = await getLatestSnapshot(userId, 'debt', debt.id);

    await saveMonthlyCheckIn(userId, month, [{ ...correction, actualBalance: 730 }]);
    await saveMonthlyCheckIn(userId, month, [{ ...correction, actualBalance: 710 }]);
    expect(await getLatestSnapshot(userId, 'debt', debt.id)).toMatchObject({
      id: originalSnapshot?.id, yearMonth: month, actualBalance: -710,
    });
    expect(await getDebtById(userId, debt.id)).toMatchObject({ initialPrincipal: 710, remainingInstallments: 7 });
  });

  it.each([undefined, 0])('preserves a legacy installment amount of %s and ignores a pre-start anchor', async (installmentAmount) => {
    const userId = `checkin-legacy-${installmentAmount}`;
    const debt = await makeInstallmentDebt(userId);
    const legacy = { ...debt, installmentAmount, remainingInstallments: undefined };
    putDoc(debtTable, { userId, id: debt.id }, legacy);
    await createBalanceSnapshot(userId, 'debt', debt.id, '2025-12', -1300, -1300);

    await saveMonthlyCheckIn(userId, month, [installmentEntry(legacy)]);

    const updated = await getDebtById(userId, debt.id);
    expect(updated?.installmentAmount).toBe(installmentAmount);
    expect(updated?.remainingInstallments).toBe(8);
  });

  it('requires a fixed debt baseline and count and rejects a new zero payment', async () => {
    const userId = 'checkin-invalid-installments';
    const debt = await makeInstallmentDebt(userId);
    const entry = installmentEntry(debt);
    for (const invalid of [
      { ...entry, installmentBaseline: undefined },
      { ...entry, remainingInstallments: undefined },
      { ...entry, installmentAmount: 0 },
    ]) {
      await expect(saveMonthlyCheckIn(userId, month, [invalid])).rejects.toThrow(CheckInConflictError);
    }
    expect(await getBalanceSnapshots(userId)).toEqual([]);
    expect(await getDebtById(userId, debt.id)).toEqual(debt);
  });

  it('leaves the opening balance of an account that starts after the check-in month intact', async () => {
    const userId = 'checkin-before-start';
    const account = await makeAccount(userId, '2026-07');
    await saveMonthlyCheckIn(userId, month, [cashEntry(account.id)]);

    expect(await getAccountById(userId, account.id)).toEqual(account);
    expect(await getSnapshotsForEntity(userId, 'cash-account', account.id)).toMatchObject([
      { yearMonth: month, actualBalance: 1100 },
    ]);
  });

  it('rejects empty check-ins and duplicate entities', async () => {
    const userId = 'checkin-invalid';
    const account = await makeAccount(userId);
    const entry = cashEntry(account.id);

    await expect(saveMonthlyCheckIn(userId, month, [])).rejects.toThrow(CheckInConflictError);
    await expect(saveMonthlyCheckIn(userId, month, [entry, entry])).rejects.toThrow(CheckInConflictError);
    expect(await getAccountById(userId, account.id)).toEqual(account);
    expect(await getBalanceSnapshots(userId)).toEqual([]);
    expect(await getSessionForMonth(userId, month)).toBeNull();
  });
});
