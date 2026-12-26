import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccount, getAccounts } from '@/lib/db/accounts';
import { createBankConnection, getBankConnections, setConnectionLinkedAccounts } from '@/lib/db/bank-connections';
import { createBalanceSnapshot, getBalanceSnapshots } from '@/lib/db/reconciliation';
import { closeDb } from '@/lib/db/sqlite/client';
import { parseBackup, EXPORT_VERSION } from '@/lib/schemas/data-transfer.schema';
import { createMockDebt, createMockExtraPayment, createMockRecurringItem, createMockReferenceRate, createMockSnapshot } from '@/test/mocks';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { MerchantRule } from '@/types';
import { exportUserData, importUserData } from './data-transfer';

const h = vi.hoisted(() => ({ auth: vi.fn(), tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));

let temp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { temp = useTempDataDir('sampolio-restore-'); });
afterAll(() => { closeDb(); temp.cleanup(); });
beforeEach(() => vi.resetAllMocks());

async function seed(owner: string) {
  h.auth.mockResolvedValue({ user: { id: owner } });
  const account = await createAccount(owner, {
    name: 'Cash', currency: 'EUR', startingBalance: 80, startingDate: '2026-03', planningHorizonMonths: 36,
  });
  const opening = await createBalanceSnapshot(owner, 'cash-account', account.id, '2026-03', 80, 90);
  const file = (await exportUserData()).data!;
  return { file, account, opening };
}

const shopRule: MerchantRule = {
  id: 'local-prisma', userId: 'original-user', merchantName: 'Prisma 2', merchantKey: 'prisma', category: 'Shopping',
  createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z',
};

describe('Personal JSON backups', () => {
  it('authenticates before parsing and checks the requested mode', async () => {
    expect(await exportUserData()).toEqual({ success: false, error: 'Unauthorized' });
    expect(await importUserData({}, { mode: 'merge' })).toEqual({ success: false, error: 'Unauthorized' });
    h.auth.mockResolvedValue({ user: { id: 'alex' } });
    expect(await importUserData({}, { mode: 'other' as 'merge' })).toMatchObject({ error: 'Invalid import options' });
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('reports an incompatible version before looking for today’s fields', async () => {
    const file = { format: 'sampolio-export', version: EXPORT_VERSION + 1 };
    const preview = parseBackup(file);
    expect(preview).toMatchObject({ success: false, error: expect.stringMatching(/Update Sampolio/) });
    h.auth.mockResolvedValue({ user: { id: 'sam' } });
    expect(await importUserData(file, { mode: 'replace' })).toEqual(preview);
  });

  it('rejects malformed or duplicate history in the preview and before replacing any records', async () => {
    const { file, account, opening } = await seed('history');
    const history = file.entities.reconciliation;
    const session = { id: 'session', yearMonth: opening.yearMonth, startedAt: opening.createdAt, status: 'completed' };
    const check = async (rows: object, path: string) => {
      const payload = { ...file, entities: { ...file.entities, accounts: [], reconciliation: { ...history, ...rows } } };
      const preview = parseBackup(payload);
      expect(preview).toMatchObject({ success: false, error: expect.stringContaining('entities.reconciliation.' + path) });
      expect(await importUserData(payload, { mode: 'replace' })).toEqual(preview);
    };
    for (const [field, value] of Object.entries({
      yearMonth: '2026-13', entityType: 'cash', entityId: null, actualBalance: '90', expectedBalance: Infinity,
      variance: null, createdAt: 'yesterday', balanceAsOf: '2026-02-31', monthStartBalance: [], source: 'other',
    })) {
      await check({ snapshots: [{ ...opening, [field]: value }] }, 'snapshots.0.' + field);
    }
    await check({ snapshots: [opening, { ...opening, id: 'another' }] }, 'snapshots.1');
    await check({ adjustments: [{ id: 'bad' }] }, 'adjustments.0.snapshotId');
    await check({ sessions: [{ ...session, status: 'pending' }] }, 'sessions.0.status');
    await check({ sessions: [{ ...session, snapshots: [{ ...opening, yearMonth: null }] }] }, 'sessions.0.snapshots.0.yearMonth');
    await check({ sessions: [{ ...session, adjustments: [{ id: 'bad' }] }] }, 'sessions.0.adjustments.0');
    expect(await getAccounts('history')).toEqual([account]);
    expect(await getBalanceSnapshots('history')).toEqual([opening]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('explains a conflict only visible against the current data and keeps the existing opening', async () => {
    const { file, opening } = await seed('merge');
    file.entities.reconciliation.snapshots = [createMockSnapshot({ ...opening, id: 'other' })];
    expect(parseBackup(file).success).toBe(true);
    expect(await importUserData(file, { mode: 'merge' })).toMatchObject({
      success: false, error: expect.stringMatching(/same month.*Nothing was imported/),
    });
    expect(await getBalanceSnapshots('merge')).toEqual([opening]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('rejects invalid and ambiguous debt history in the preview and before Replace', async () => {
    const { file, account } = await seed('debt-preview');
    const debt = createMockDebt({ id: 'loan' });
    const rate = createMockReferenceRate({ id: 'rate', debtId: debt.id, rate: -0.5 });
    const payment = createMockExtraPayment({ id: 'payment', debtId: debt.id, date: '2028-02-29' });
    const valid = { ...debt, referenceRates: [rate], extraPayments: [payment] };
    const check = async (debts: unknown[], path: string) => {
      const payload = { ...file, entities: { ...file.entities, accounts: [], debts } };
      const preview = parseBackup(payload);
      expect(preview).toMatchObject({ success: false, error: expect.stringContaining(`entities.debts.${path}`) });
      expect(await importUserData(payload, { mode: 'replace' })).toEqual(preview);
    };

    await check([valid, valid], '1.id');
    await check([{ ...valid, referenceRates: [rate, { ...rate, yearMonth: '2026-02' }] }], '0.referenceRates.1.id');
    await check([{ ...valid, referenceRates: [rate, { ...rate, id: 'other-rate' }] }], '0.referenceRates.1.yearMonth');
    await check([{ ...valid, extraPayments: [payment, payment] }], '0.extraPayments.1.id');
    await check([{ ...valid, referenceRates: [{ ...rate, yearMonth: '2026-13' }] }], '0.referenceRates.0.yearMonth');
    for (const badRate of ['2.5', Infinity]) {
      await check([{ ...valid, referenceRates: [{ ...rate, rate: badRate }] }], '0.referenceRates.0.rate');
    }
    for (const date of ['2026-13', '2026-02-29', '2028-02-29T00:00:00Z']) {
      await check([{ ...valid, extraPayments: [{ ...payment, date }] }], '0.extraPayments.0.date');
    }
    for (const amount of [0, -5, Infinity]) {
      await check([{ ...valid, extraPayments: [{ ...payment, amount }] }], '0.extraPayments.0.amount');
    }
    await check([{ ...valid, currency: 'unknown' }], '0.currency');
    await check([{ ...valid, startDate: '2026-01-03' }], '0.startDate');
    expect(await getAccounts('debt-preview')).toEqual([account]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('reports the existing debt and month conflict from Merge without expiring cache tags', async () => {
    const { file } = await seed('debt-merge');
    const referenceRate = createMockReferenceRate({ id: 'rate', debtId: 'loan', rate: 0 });
    file.entities.debts = [{ ...createMockDebt({ id: 'loan' }), referenceRates: [referenceRate], extraPayments: [] }];
    expect(await importUserData(file, { mode: 'replace' })).toMatchObject({ success: true });
    h.tag.mockClear();
    file.entities.debts[0].referenceRates = [{ ...referenceRate, id: 'other-rate', rate: -0.25 }];

    expect(parseBackup(file).success).toBe(true);
    expect(await importUserData(file, { mode: 'merge' })).toMatchObject({
      success: false, error: expect.stringMatching(/2026-01.*different ID.*Nothing was imported/),
    });
    expect((await exportUserData()).data?.entities.debts[0].referenceRates).toMatchObject([referenceRate]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('rejects malformed shop rules and duplicate rule IDs before replacing data', async () => {
    const { file, account } = await seed('shop-preview');
    const check = async (merchantRules: unknown[], path: string) => {
      const payload = { ...file, entities: { ...file.entities, accounts: [], merchantRules } };
      const preview = parseBackup(payload);
      expect(preview).toMatchObject({ success: false, error: expect.stringContaining(`entities.merchantRules.${path}`) });
      expect(await importUserData(payload, { mode: 'replace' })).toEqual(preview);
    };

    for (const merchantName of [undefined, '', '  ', 3]) {
      await check([{ ...shopRule, merchantName }], '0.merchantName');
    }
    for (const merchantKey of ['', 'Prisma', 'prisma 2', 'different shop']) {
      await check([{ ...shopRule, merchantKey }], '0.merchantKey');
    }
    await check([{ ...shopRule, category: '  ' }], '0.category');
    await check([shopRule, { ...shopRule, merchantName: 'Alepa', merchantKey: 'alepa' }], '1.id');
    expect(await getAccounts('shop-preview')).toEqual([account]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('rejects shop key and rule ID collisions before merging anything', async () => {
    const { file, account } = await seed('shop-merge');
    file.entities.merchantRules = [shopRule];
    expect(await importUserData(file, { mode: 'replace' })).toMatchObject({ success: true });
    h.tag.mockClear();

    const collisions = [
      { rule: { ...shopRule, id: 'import-prisma', merchantName: 'Prisma 1' }, error: /Prisma 1.*different ID/ },
      { rule: { ...shopRule, merchantName: 'Alepa', merchantKey: 'alepa' }, error: /Alepa.*different shop/ },
    ];
    for (const { rule, error } of collisions) {
      const payload = {
        ...file,
        entities: {
          ...file.entities,
          accounts: [{ ...file.entities.accounts[0], name: 'Updated Cash' }],
          merchantRules: [rule],
        },
      };
      expect(parseBackup(payload).success).toBe(true);
      const result = await importUserData(payload, { mode: 'merge' });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(error) });
      expect(result.error).toContain('Bank → Spending');
      expect(result.error).toContain('Nothing was imported.');
    }

    expect(await getAccounts('shop-merge')).toEqual([account]);
    expect((await exportUserData()).data?.entities.merchantRules).toEqual([{ ...shopRule, userId: 'shop-merge' }]);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it.each(['merge', 'replace'] as const)('restores legacy duplicate shop keys with a warning in %s mode', async (mode) => {
    const owner = `legacy-shops-${mode}`;
    const { file } = await seed(owner);
    const older = {
      id: 'older-prisma', userId: shopRule.userId, merchantName: 'Prisma 1', merchantKey: 'prisma', category: 'Groceries',
      createdAt: shopRule.createdAt,
    };
    const punctuation = { ...shopRule, id: 'symbols', merchantName: '***', merchantKey: '' };
    const payload = { ...file, entities: { ...file.entities, merchantRules: [older, shopRule, punctuation] } };
    const preview = parseBackup(payload);
    if (!preview.success) throw new Error(preview.error);
    expect(preview.warnings).toEqual([expect.stringContaining('Bank → Spending')]);
    expect(await importUserData(payload, { mode })).toMatchObject({
      success: true, data: { counts: { merchantRules: 3 }, warnings: preview.warnings },
    });
    const restored = (await exportUserData()).data!;
    expect(restored.entities.merchantRules).toHaveLength(3);
    expect(restored.entities.merchantRules).toEqual(expect.arrayContaining(
      [older, shopRule, punctuation].map((rule) => ({ ...rule, userId: owner })),
    ));
    expect(await importUserData(restored, { mode: 'merge' })).toMatchObject({
      success: true, data: { counts: { merchantRules: 3 }, warnings: preview.warnings },
    });
  });

  it('accepts absent legacy options but rejects a broken preferences list before replacing accounts', async () => {
    const { file, account } = await seed('prefs');
    const entities = { ...file.entities, accounts: [], preferences: { customCategories: {} } };
    const response = await importUserData({ ...file, entities }, { mode: 'replace' });
    expect(response).toMatchObject({ success: false, error: expect.stringContaining('entities.preferences.customCategories') });
    expect(await getAccounts('prefs')).toEqual([account]);
    expect(parseBackup({ ...file, entities: { ...entities, preferences: { hasCompletedOnboarding: true } } }).success).toBe(true);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('warns about missing or incomplete card mappings and never changes bank links', async () => {
    const owner = 'bank';
    const { file, account } = await seed(owner);
    const connection = await createBankConnection(owner, { aspspName: 'Test Bank', aspspCountry: 'FI' });
    const link = {
      id: 'card', connectionId: connection.id, accountUid: 'card-account', currency: 'EUR' as const,
      accountRole: 'credit-card' as const, linkedFinancialAccountId: account.id, statementDay: 15, paymentDueDay: 25,
    };
    await setConnectionLinkedAccounts(owner, connection.id, [link, { ...link, id: 'unfinished', statementDay: undefined }]);
    const before = await getBankConnections(owner);
    const recurring = (paidByCardLinkId: string) => createMockRecurringItem({ accountId: account.id, paidByCardLinkId });
    file.entities.accounts[0].recurringItems = [recurring('card')];
    expect((await importUserData(file, { mode: 'merge' })).data).toMatchObject({ warnings: [], reviewBankLinks: false });
    file.entities.accounts[0].recurringItems.push(recurring('unfinished'), recurring('missing'));
    const summary = (await importUserData(file, { mode: 'replace' })).data!;
    expect(summary.reviewBankLinks).toBe(true);
    expect(summary.warnings).toEqual([expect.stringContaining('1 expense'), expect.stringContaining('billing dates')]);
    const restored = (await exportUserData()).data!.entities.accounts[0].recurringItems;
    expect(restored.map(i => i.paidByCardLinkId)).toEqual(expect.arrayContaining(['card', 'unfinished', undefined]));
    file.entities.accounts = [];
    expect((await importUserData(file, { mode: 'merge' })).data?.reviewBankLinks).toBe(false);
    const replace = await importUserData(file, { mode: 'replace' });
    expect(replace.data?.warnings).toEqual([expect.stringContaining('missing or archived account')]);
    expect(replace.data?.reviewBankLinks).toBe(true);
    expect(await getBankConnections(owner)).toEqual(before);
    expect(h.tag.mock.calls).toEqual(Array(4).fill(['user:bank']));
  });
});
