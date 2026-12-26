import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as path from 'path';
import * as fs from 'fs/promises';
import { DebtImportConflict, ReconciliationImportConflict, writeUserDataFromExport, readUserDataForExport } from './data-transfer';
import { getAccounts } from './accounts';
import { getRecurringItems } from './recurring-items';
import { getGoals } from './goals';
import { getTrips } from './trips';
import { createBalanceSnapshot, getBalanceSnapshots, getLatestSnapshot } from './reconciliation';
import { createBankConnection, getBankConnections } from './bank-connections';
import { closeDb } from './sqlite/client';
import { putDoc } from './sqlite/docs';
import { goal as goalTable, trip as tripTable } from './sqlite/schema';
import { dataExportSchema, MAX_IMPORT_ROWS_PER_ARRAY, parseBackup } from '@/lib/schemas/data-transfer.schema';
import type { DataExport } from '@/lib/schemas/data-transfer.schema';
import { createMockAccount, createMockDebt, createMockExtraPayment, createMockRecurringItem, createMockPlannedItem, createMockReferenceRate } from '@/test/mocks';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BalanceSnapshot, Goal, ReconciliationAdjustment, ReconciliationSession, Trip } from '@/types';

/** Real DB round-trips of the JSON backup writer. */
describe('data-transfer db layer', () => {
  let temp: ReturnType<typeof useTempDataDir>;
  const userId = 'import-user';

  const account = createMockAccount({ id: 'acc-1', userId: 'export-user' });
  const recurring = createMockRecurringItem({ id: 'rec-1', accountId: 'acc-1' });
  const goal: Goal = {
    id: 'goal-1', userId: 'export-user', name: 'Emergency fund', targetAmount: 10000,
    currency: 'EUR', trackingMethod: 'manual', currentManualAmount: 500, isArchived: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const snapshot: BalanceSnapshot = {
    id: 'snap-1', userId: 'export-user', entityType: 'cash-account', entityId: 'acc-1',
    yearMonth: '2026-06', expectedBalance: 100, actualBalance: 120, variance: 20,
    source: 'manual', createdAt: '2026-06-01T00:00:00.000Z',
  };

  const payload: DataExport = {
    format: 'sampolio-export',
    version: 1,
    exportedAt: '2026-07-03T00:00:00.000Z',
    userId: 'export-user',
    entities: {
      accounts: [{ ...account, recurringItems: [recurring], plannedItems: [], salaryConfigs: [], taxedIncomes: [] }],
      investments: [],
      debts: [],
      receivables: [],
      goals: [goal],
      budgets: [],
      reconciliation: { snapshots: [snapshot], adjustments: [], sessions: [] },
      preferences: null,
    },
    notIncluded: [],
  };

  beforeAll(() => {
    temp = useTempDataDir('sampolio-data-transfer-');
  });

  afterAll(() => {
    closeDb();
    temp.cleanup();
  });

  it('the schema accepts a real payload and rejects garbage', () => {
    expect(dataExportSchema.safeParse(payload).success).toBe(true);
    expect(dataExportSchema.safeParse({ hello: 'world' }).success).toBe(false);
    expect(dataExportSchema.safeParse({ ...payload, format: 'other' }).success).toBe(false);
  });

  it('imports a payload, rewriting userId and preserving ids', async () => {
    const counts = await writeUserDataFromExport(userId, payload, 'merge');
    expect(counts).toMatchObject({ accounts: 1, accountSubItems: 1, goals: 1, snapshots: 1 });

    const accounts = await getAccounts(userId);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].id).toBe('acc-1');
    expect(accounts[0].userId).toBe(userId);

    const items = await getRecurringItems(userId, 'acc-1');
    expect(items.map((i) => i.id)).toEqual(['rec-1']);

    const goals = await getGoals(userId);
    expect(goals.map((g) => g.id)).toEqual(['goal-1']);
    expect(goals[0].userId).toBe(userId);

    const snapshots = await getBalanceSnapshots(userId);
    expect(snapshots.map((s) => s.id)).toEqual(['snap-1']);
  });

  it('merge mode upserts by id and keeps unrelated entities', async () => {
    // Pre-existing goal not present in the payload must survive a merge.
    const extraGoal: Goal = { ...goal, id: 'goal-keep', name: 'Keep me' };
    putDoc(goalTable, { userId, id: 'goal-keep' }, extraGoal);

    const modified: DataExport = {
      ...payload,
      entities: { ...payload.entities, goals: [{ ...goal, name: 'Renamed fund' }] },
    };
    await writeUserDataFromExport(userId, modified, 'merge');

    const goals = await getGoals(userId);
    expect(goals).toHaveLength(2);
    expect(goals.find((g) => g.id === 'goal-1')?.name).toBe('Renamed fund');
    expect(goals.find((g) => g.id === 'goal-keep')?.name).toBe('Keep me');
  });

  it('replace mode wipes exported entity types but never bank data', async () => {
    const connection = await createBankConnection(userId, { aspspName: 'Test Bank', aspspCountry: 'FI' });

    await writeUserDataFromExport(userId, payload, 'replace');

    const goals = await getGoals(userId);
    expect(goals.map((g) => g.id)).toEqual(['goal-1']); // goal-keep wiped by replace
    expect((await getBankConnections(userId)).map((c) => c.id)).toEqual([connection.id]);
  });

  it('reports the merchant rules and preferences applied from the file', async () => {
    const updatedAt = '2026-06-01T00:00:00.000Z';
    const file: DataExport = {
      ...payload,
      version: 3,
      entities: {
        ...payload.entities,
        merchantRules: [{
          id: 'my-rule', userId: 'export-user', merchantKey: 'example-shop', merchantName: 'Example Shop',
          category: 'groceries', createdAt: updatedAt, updatedAt,
        }],
        preferences: { hasCompletedOnboarding: true, updatedAt },
      },
    };
    const owner = 'import-counts-user';
    await writeUserDataFromExport(owner, file, 'replace');
    const counts = await writeUserDataFromExport(owner, file, 'merge');
    expect(counts).toMatchObject({ merchantRules: 1, preferences: true, snapshots: 1, adjustments: 0, sessions: 0 });
    const exported = await readUserDataForExport(owner);
    expect(exported.preferences).toEqual(file.entities.preferences);
    expect(exported.merchantRules).toEqual([{ ...file.entities.merchantRules?.[0], userId: owner }]);
  });

  describe('reconciliation history', () => {
    const opening: BalanceSnapshot = {
      id: 'legacy-opening', userId: 'export-user', entityType: 'cash-account', entityId: 'acc-1',
      yearMonth: '2026-06', expectedBalance: 100, actualBalance: 120, variance: 20,
      createdAt: '2026-06-01T00:00:00.000Z',
    };
    const adjustment: ReconciliationAdjustment = {
      id: 'legacy-adjustment', snapshotId: opening.id, category: 'data-correction',
      amount: 10, createdAt: '2026-06-01T00:00:00.000Z',
    };
    const session: ReconciliationSession = {
      id: 'legacy-session', userId: opening.userId, yearMonth: opening.yearMonth, status: 'completed',
      startedAt: opening.createdAt, completedAt: opening.createdAt,
      snapshots: [{ ...opening, actualBalance: 110, variance: 10 }], adjustments: [adjustment],
    };
    const history = { snapshots: [opening], adjustments: [adjustment], sessions: [session] };
    function backup(reconciliation: DataExport['entities']['reconciliation']): DataExport {
      return { ...payload, entities: { ...payload.entities, reconciliation } };
    }
    function backupWithPreferences() {
      const file = backup(history);
      file.entities.preferences = { hasCompletedOnboarding: true, updatedAt: opening.createdAt };
      return file;
    }

    it('persists legacy snapshots, copied session records and dangling history under the importing owner', async () => {
      const owner = 'legacy-import-user';
      const bank = {
        ...opening, id: 'legacy-bank', entityId: 'deleted-account', yearMonth: '2026-07',
        createdAt: '2026-07-12T08:30:00.000Z', source: 'bank-sync' as const,
        futureField: { kept: true },
      };
      const dangling = { ...adjustment, id: 'dangling-adjustment', snapshotId: 'deleted-snapshot' };
      const file = backup({ ...history, snapshots: [opening, bank], adjustments: [adjustment, dangling] });
      expect(dataExportSchema.safeParse(file).success).toBe(true);
      const counts = await writeUserDataFromExport(owner, file, 'replace');
      expect(counts).toMatchObject({ snapshots: 2, adjustments: 2, sessions: 1, merchantRules: null, preferences: false });

      closeDb();
      const exported = await readUserDataForExport(owner);
      expect(exported.reconciliation).toEqual({
        snapshots: [{ ...opening, userId: owner }, { ...bank, userId: owner }],
        adjustments: [adjustment, dangling],
        sessions: [{ ...session, userId: owner, snapshots: [{ ...session.snapshots[0], userId: owner }] }],
      });
      expect(dataExportSchema.safeParse({ ...file, userId: owner, entities: exported }).success).toBe(true);
    });

    it('merges same-id updates in place and leaves later writes able to update the anchor', async () => {
      const owner = 'update-reconciliation-user';
      const older = { ...opening, id: 'older-opening', yearMonth: '2026-05' };
      const updatedOpening = { ...opening, actualBalance: 130, variance: 30 };
      const updatedAdjustment = { ...adjustment, amount: 20 };
      const updatedSession = { ...session, completedAt: '2026-06-02T00:00:00.000Z' };
      await writeUserDataFromExport(owner, backup({ ...history, snapshots: [opening, older] }), 'replace');
      await writeUserDataFromExport(owner, backup({
        snapshots: [updatedOpening], adjustments: [updatedAdjustment], sessions: [updatedSession],
      }), 'merge');

      const restored = (await readUserDataForExport(owner)).reconciliation;
      expect(restored.snapshots).toEqual([{ ...updatedOpening, userId: owner }, { ...older, userId: owner }]);
      expect(restored.adjustments).toEqual([updatedAdjustment]);
      expect(restored.sessions[0].completedAt).toBe(updatedSession.completedAt);
      const written = await createBalanceSnapshot(owner, opening.entityType, opening.entityId, opening.yearMonth, 100, 140);
      expect(written.id).toBe(opening.id);
      expect((await getLatestSnapshot(owner, opening.entityType, opening.entityId))?.actualBalance).toBe(140);
    });

    it('can replace an existing month with the ids from a valid backup', async () => {
      const owner = 'replace-reconciliation-user';
      await writeUserDataFromExport(owner, backup(history), 'replace');
      const replacement = { ...opening, id: 'replacement-opening' };
      const replacementAdjustment = { ...adjustment, snapshotId: replacement.id };
      const replacementSession = { ...session, id: 'replacement-session', snapshots: [], adjustments: [] };
      await writeUserDataFromExport(owner, backup({
        snapshots: [replacement], adjustments: [replacementAdjustment], sessions: [replacementSession],
      }), 'replace');
      expect((await readUserDataForExport(owner)).reconciliation).toEqual({
        snapshots: [{ ...replacement, userId: owner }],
        adjustments: [replacementAdjustment],
        sessions: [{ ...replacementSession, userId: owner }],
      });
    });

    it.each([
      { key: 'snapshot-period', reconciliation: { ...history, snapshots: [{ ...opening, id: 'other-opening' }] } },
      { key: 'snapshot-id', reconciliation: { ...history, snapshots: [{ ...opening, yearMonth: '2026-07' }] } },
      { key: 'adjustment-id', reconciliation: { ...history, adjustments: [{ ...adjustment, snapshotId: 'other-opening' }] } },
      { key: 'session-period', reconciliation: { ...history, sessions: [{ ...session, id: 'other-session' }] } },
      { key: 'session-id', reconciliation: { ...history, sessions: [{ ...session, yearMonth: '2026-07' }] } },
    ])('rejects a $key merge conflict atomically', async ({ key, reconciliation }) => {
      const owner = `conflict-${key}`;
      await writeUserDataFromExport(owner, backupWithPreferences(), 'replace');
      const before = await readUserDataForExport(owner);
      const file = backup(reconciliation);
      file.entities.goals = [{ ...goal, name: 'Conflicting import' }];

      const result = writeUserDataFromExport(owner, file, 'merge');
      await expect(result).rejects.toThrow(ReconciliationImportConflict);
      await expect(result).rejects.toThrow(/Nothing was imported/);
      expect(await readUserDataForExport(owner)).toEqual(before);
    });

    it.each(['merge', 'replace'] as const)('rejects internal duplicate rows in %s mode atomically', async (mode) => {
      const owner = `duplicate-${mode}`;
      await writeUserDataFromExport(owner, backupWithPreferences(), 'replace');
      const before = await readUserDataForExport(owner);
      const duplicates = [
        { ...history, snapshots: [opening, { ...opening, yearMonth: '2026-07' }] },
        { ...history, snapshots: [opening, { ...opening, id: 'other-opening' }] },
        { ...history, adjustments: [adjustment, adjustment] },
        { ...history, sessions: [session, session] },
        { ...history, sessions: [session, { ...session, id: 'other-session' }] },
      ];
      for (const reconciliation of duplicates) {
        const file = backup(reconciliation);
        file.entities.goals = [{ ...goal, name: 'Duplicate import' }];
        await expect(writeUserDataFromExport(owner, file, mode)).rejects.toThrow(ReconciliationImportConflict);
      }
      expect(await readUserDataForExport(owner)).toEqual(before);
    });
  });

  describe('debt history', () => {
    const debt = createMockDebt({ id: 'loan', startDate: '2026-01' });
    const rate = createMockReferenceRate({ id: 'rate', debtId: debt.id, rate: -0.5 });
    const payment = { ...createMockExtraPayment({ id: 'payment', debtId: debt.id, date: '2026-04-15' }), legacyField: 'retained' };
    const history = { ...debt, referenceRates: [rate], extraPayments: [payment] };
    const backup = (...debts: DataExport['entities']['debts']): DataExport => ({
      ...payload, entities: { ...payload.entities, debts },
    });

    it.each([
      { key: 'month', patch: { referenceRates: [{ ...rate, id: 'other-rate' }] }, message: /reference rate for 2026-01/ },
      { key: 'currency', patch: { currency: 'USD' as const }, message: /leaves existing payments in EUR/ },
      { key: 'start', patch: { startDate: '2026-05' }, message: /existing payment before the proposed start month/ },
      { key: 'invalid-start', patch: { startDate: '2026-02-05' }, message: /start month/ },
    ])('rolls back a debt $key merge conflict', async ({ key, patch, message }) => {
      const owner = `debt-conflict-${key}`;
      const initial = backup(history);
      initial.entities.preferences = { hasCompletedOnboarding: true, updatedAt: debt.updatedAt };
      await writeUserDataFromExport(owner, initial, 'replace');
      const before = await readUserDataForExport(owner);
      const file = backup({ ...debt, referenceRates: [], extraPayments: [], ...patch });
      file.entities.goals = [{ ...goal, name: 'Conflicting import' }];

      const attempt = writeUserDataFromExport(owner, file, 'merge');
      await expect(attempt).rejects.toThrow(DebtImportConflict);
      await expect(attempt).rejects.toThrow(message);
      expect(await readUserDataForExport(owner)).toEqual(before);
    });

    it('round-trips full dates and signed rates, and replaces or merges by ID', async () => {
      const owner = 'debt-roundtrip';
      const initial = parseBackup(backup(history));
      expect(initial.success).toBe(true);
      if (!initial.success) throw new Error(initial.error);
      await writeUserDataFromExport(owner, initial.data, 'replace');
      const zeroRate = { ...rate, rate: 0 };
      const negativeRate = { ...rate, id: 'next-rate', yearMonth: '2026-02', rate: -0.125 };
      await writeUserDataFromExport(owner, backup({
        ...debt, startDate: '2026-04', referenceRates: [zeroRate, negativeRate], extraPayments: [],
      }), 'merge');

      const merged = (await readUserDataForExport(owner)).debts[0];
      expect(merged.referenceRates).toMatchObject([zeroRate, negativeRate]);
      expect(merged.extraPayments).toMatchObject([payment]);
      const final = parseBackup(backup({ ...merged, currency: 'USD', referenceRates: [{ ...zeroRate, id: 'replacement' }] }));
      expect(final.success).toBe(true);
      if (!final.success) throw new Error(final.error);
      await writeUserDataFromExport(owner, final.data, 'replace');
      expect((await readUserDataForExport(owner)).debts).toMatchObject([{
        currency: 'USD', referenceRates: [{ ...zeroRate, id: 'replacement' }], extraPayments: [payment],
      }]);
    });

    it('uses the incoming debt currency for incoming-only payments and keeps other debt scopes separate', async () => {
      const owner = 'debt-payment-currency';
      const other = {
        ...history,
        id: 'other-loan',
        referenceRates: [{ ...rate, debtId: 'other-loan' }],
        extraPayments: [{ ...payment, debtId: 'other-loan' }],
      };
      await writeUserDataFromExport(owner, backup({ ...debt, currency: 'USD', referenceRates: [], extraPayments: [] }, other), 'replace');
      await writeUserDataFromExport(owner, backup(history), 'merge');

      const debts = new Map((await readUserDataForExport(owner)).debts.map((row) => [row.id, row]));
      expect(debts.get(debt.id)).toMatchObject({ currency: 'EUR', referenceRates: [rate], extraPayments: [payment] });
      expect(debts.get(other.id)).toMatchObject({ ...other, userId: owner });
    });
  });

  describe('trips (export v2)', () => {
    const trip: Trip = {
      id: 'trip-1', userId: 'export-user', name: 'Berlin conference', destinationCountry: 'DE',
      startDateTime: '2026-05-04T07:00', endDateTime: '2026-05-06T21:00',
      days: [
        { date: '2026-05-04', countryCode: 'DE', freeMeals: 0 },
        { date: '2026-05-05', countryCode: 'DE', freeMeals: 0 },
        { date: '2026-05-06', countryCode: 'DE', freeMeals: 0 },
      ],
      rates: { domesticFull: 54, domesticPartial: 25, defaultForeign: 80, countryRates: { DE: 69 } },
      linkedAccountId: 'acc-1', expectedReimbursementMonth: '2026-06', status: 'planned',
      createdAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z',
    };
    const budget = {
      id: 'budget-1', startMonth: '2026-05', endMonth: '2026-05',
      fundingSources: [{ id: 'f-1', kind: 'per-diem', amount: 1, linkedTripId: 'trip-1' }],
    };
    const v2 = (trips: unknown[] | undefined): DataExport => ({
      ...payload,
      version: 2,
      entities: { ...payload.entities, budgets: [budget] as unknown as DataExport['entities']['budgets'], trips: trips as Trip[] | undefined },
    });
    const tripUser = 'trip-import-user';

    it('restores trips with their ids so budget trip links still resolve', async () => {
      expect(dataExportSchema.safeParse(v2([trip])).success).toBe(true);
      const counts = await writeUserDataFromExport(tripUser, v2([trip]), 'replace');
      expect(counts.trips).toBe(1);
      const trips = await getTrips(tripUser);
      expect(trips.map((t) => [t.id, t.userId])).toEqual([['trip-1', tripUser]]);
      const exported = await readUserDataForExport(tripUser);
      const linked = (exported.budgets[0] as unknown as typeof budget).fundingSources[0].linkedTripId;
      expect(exported.trips?.map((t) => t.id)).toContain(linked);
    });

    it('a v1 backup (no trips key) imports and never wipes existing trips, even in replace mode', async () => {
      const v1 = { ...payload, version: 1 } as DataExport;
      expect(dataExportSchema.safeParse(v1).success).toBe(true);
      const counts = await writeUserDataFromExport(tripUser, v1, 'replace');
      expect(counts.trips).toBeNull();
      expect((await getTrips(tripUser)).map((t) => t.id)).toEqual(['trip-1']);
    });

    it('a v2 replace with an empty trips array does remove existing trips', async () => {
      await writeUserDataFromExport(tripUser, v2([]), 'replace');
      expect(await getTrips(tripUser)).toEqual([]);
    });

    it('export reads fresh from the DB (no cache) and round-trips through the schema', async () => {
      await writeUserDataFromExport(tripUser, v2([trip]), 'merge');
      putDoc(tripTable, { userId: tripUser, id: 'trip-2' }, { ...trip, id: 'trip-2' });
      const entities = await readUserDataForExport(tripUser);
      expect(entities.trips?.map((t) => t.id).sort()).toEqual(['trip-1', 'trip-2']);
      expect(entities.accounts[0].recurringItems.map((i) => i.id)).toEqual(['rec-1']);
      expect(dataExportSchema.safeParse({ ...payload, version: 2, entities }).success).toBe(true);
    });

    it('rejects trip rows the per-diem engine would choke on', () => {
      const bad = (o: Record<string, unknown>) => dataExportSchema.safeParse(v2([{ ...trip, ...o }])).success;
      expect(bad({ id: '../x' })).toBe(false);
      expect(bad({ startDateTime: '2026-05-04' })).toBe(false);
      expect(bad({ endDateTime: '2026-05-03T07:00' })).toBe(false); // ends before it starts
      expect(bad({ startDateTime: '0001-01-01T00:00', endDateTime: '9999-12-31T23:59' })).toBe(false); // unbounded span
      expect(bad({ expectedReimbursementMonth: '2026-13' })).toBe(false);
      expect(bad({ rates: {} })).toBe(false);
      expect(bad({ futureField: 1 })).toBe(true); // unknown fields still round-trip
    });
  });

  describe('hostile payloads', () => {
    const withGoals = (goals: unknown[]) => ({ ...payload, entities: { ...payload.entities, goals } });
    const withAccount = (overrides: Record<string, unknown>) => ({
      ...payload,
      entities: { ...payload.entities, accounts: [{ ...payload.entities.accounts[0], ...overrides }] },
    });

    it('the schema rejects path-traversal ids anywhere in the payload', () => {
      expect(dataExportSchema.safeParse(withGoals([{ ...goal, id: '../../../app-settings' }])).success).toBe(false);
      expect(dataExportSchema.safeParse(withAccount({ id: '../../sam' })).success).toBe(false);
      expect(
        dataExportSchema.safeParse(withAccount({ recurringItems: [{ ...recurring, id: 'a/b' }] })).success
      ).toBe(false);
      expect(
        dataExportSchema.safeParse({
          ...payload,
          entities: { ...payload.entities, reconciliation: { ...payload.entities.reconciliation, snapshots: [{ ...snapshot, id: '..' }] } },
        }).success
      ).toBe(false);
    });

    it('the writer rejects a traversal id before replace mode deletes anything', async () => {
      const outside = path.join(temp.dir, 'app-settings.enc');
      const hostile = withGoals([{ ...goal, id: '../../../app-settings', selfSignupEnabled: true }]) as DataExport;
      await expect(writeUserDataFromExport(userId, hostile, 'replace')).rejects.toThrow(/Invalid id/);
      await expect(fs.access(outside)).rejects.toThrow();
      // Nothing was wiped: the previous import is intact.
      expect((await getGoals(userId)).map((g) => g.id)).toEqual(['goal-1']);
    });

    it('rejects planned/recurring rows that would stall the projection loops', () => {
      const planned = (o: Record<string, unknown>) =>
        withAccount({ plannedItems: [createMockPlannedItem({ id: 'p-1', kind: 'repeating', frequency: 'custom', firstOccurrence: '2026-01', ...o })] });
      expect(dataExportSchema.safeParse(planned({ customIntervalMonths: 12 })).success).toBe(true);
      expect(dataExportSchema.safeParse(planned({ customIntervalMonths: 0.5 })).success).toBe(false);
      expect(dataExportSchema.safeParse(planned({ customIntervalMonths: 0 })).success).toBe(false);
      expect(dataExportSchema.safeParse(planned({ firstOccurrence: '2026-1.5' })).success).toBe(false);
      expect(dataExportSchema.safeParse(planned({ frequency: 'hourly' })).success).toBe(false);
      expect(dataExportSchema.safeParse(planned({ endDate: '' })).success).toBe(true);
      expect(
        dataExportSchema.safeParse(withAccount({ recurringItems: [{ ...recurring, startDate: '2026-13' }] })).success
      ).toBe(false);
      expect(dataExportSchema.safeParse(withAccount({ planningHorizonMonths: 1e9 })).success).toBe(false);
      expect(dataExportSchema.safeParse(withAccount({ customEndDate: 'zzzz' })).success).toBe(false);
    });

    it('accepts the custom-end-date horizon (-1) and rejects budget periods that would stall', () => {
      expect(dataExportSchema.safeParse(withAccount({ planningHorizonMonths: -1, customEndDate: '2030-12' })).success).toBe(true);
      expect(dataExportSchema.safeParse(withAccount({ planningHorizonMonths: -2 })).success).toBe(false);
      const withBudget = (b: Record<string, unknown>) => ({
        ...payload,
        entities: { ...payload.entities, budgets: [{ id: 'b-1', startMonth: '2026-01', endMonth: '2026-03', ...b }] },
      });
      expect(dataExportSchema.safeParse(withBudget({})).success).toBe(true);
      expect(dataExportSchema.safeParse(withBudget({ startMonth: 'NaN-NaN', endMonth: 'NaN-NaN' })).success).toBe(false);
      expect(dataExportSchema.safeParse(withBudget({ lines: [{ id: 'l-1', startMonth: '2026-1.5' }] })).success).toBe(false);
    });

    it('keeps unknown fields for round-trips', () => {
      const parsed = dataExportSchema.parse(withGoals([{ ...goal, futureField: { a: 1 } }]));
      expect((parsed.entities.goals[0] as Record<string, unknown>).futureField).toEqual({ a: 1 });
    });

    it('caps row counts', () => {
      const many = Array.from({ length: MAX_IMPORT_ROWS_PER_ARRAY + 1 }, (_, i) => ({ id: `g-${i}` }));
      expect(dataExportSchema.safeParse(withGoals(many)).success).toBe(false);
    });
  });
});
