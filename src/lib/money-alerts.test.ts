import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addDays, format } from 'date-fns';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb, getDb } from '@/lib/db/sqlite/client';
import { user as userTable } from '@/lib/db/sqlite/schema';
import { createAccount } from '@/lib/db/accounts';
import { claimAlert } from '@/lib/db/alert-log';
import { createBankConnection, detachBankConnection, setConnectionLinkedAccounts, updateBankConnection } from '@/lib/db/bank-connections';
import { writeBankTransactions } from '@/lib/db/bank-transactions';
import { createRecurringItem } from '@/lib/db/recurring-items';
import { deleteUserDataGroups } from '@/lib/db/user-data';
import { setMoneyAlertPref, updateUserPreferences } from '@/lib/db/user-preferences';
import { updateUser } from '@/lib/db/users';
import { cancelMoneyAlerts } from '@/lib/money-alert-lifecycle';
import { getCurrentYearMonth } from '@/lib/projection';
import type { SpendingEntry } from '@/lib/spending';
import type { BankConnection, MonthlyProjection } from '@/types';
import { belowZeroAlert, connectionAlerts, isMoneyAlertEnabled, runMoneyAlerts, unusualCharges } from './money-alerts';

// In a background job there is no request, so Next's cache must not be touched.
vi.mock('next/cache', () => ({
  cacheTag: () => { throw new Error('"use cache" outside a request'); },
  cacheLife: () => { throw new Error('"use cache" outside a request'); },
  updateTag: () => { throw new Error('updateTag outside a request'); },
}));

const month = (yearMonth: string, startingBalance: number, endingBalance: number) =>
  ({ yearMonth, startingBalance, endingBalance }) as MonthlyProjection;
const connection = (over: Partial<BankConnection> = {}): BankConnection => ({
  id: 'conn-1', userId: 'alex', aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active', psuType: 'personal',
  linkedAccounts: [], createdAt: '', updatedAt: '', consentExpiresAt: '2027-06-01T00:00:00.000Z', ...over,
});
const NOW = new Date('2026-12-24T10:00:00.000Z');
const entry = (merchant: string, date: string, amount: number): SpendingEntry => ({
  txId: `${merchant}-${date}`, linkedAccountId: 'card', accountLabel: 'Visa', date, month: date.slice(0, 7), merchant,
  merchantKey: merchant.toLowerCase(), amount, currency: 'EUR', category: 'Shopping', source: 'guess', isPending: false,
});

describe('what is worth an alert', () => {
  it('does not compare unrelated unnamed purchases as repeat visits to a shop', () => {
    const unnamed = (date: string, amount: number) => ({ ...entry('PMNT', date, amount), unidentifiedMerchant: true as const });
    const older = ['2026-09-01', '2026-10-01', '2026-11-01'].map((day) => unnamed(day, 40));
    const current = unnamed('2026-12-24', 400);
    expect(unusualCharges([...older, current], '2026-12-24')).toEqual([]);
    const history = Array.from({ length: 30 }, (_, i) => entry(`Shop ${i}`, '2026-11-01', 10));
    expect(unusualCharges([...older, ...history, current], '2026-12-24')[0].message).toBe('You made an unusually large payment. Was it you?');
  });

  it('warns about the first month below zero within two months', () => {
    const account = { id: 'a1', name: 'Everyday' };
    const months = [month('2026-12', 500, 100), month('2027-01', 100, -20), month('2027-02', -20, -400)];
    expect(belowZeroAlert(account, months, '2026-12')).toMatchObject({ key: 'below-zero-a1-2027-01' });
    expect(belowZeroAlert(account, [...months.slice(0, 1), month('2027-01', 100, 5)], '2026-12')).toBeNull();
    // Already overdrawn: the user knows.
    expect(belowZeroAlert(account, [month('2026-12', -5, -100)], '2026-12')).toBeNull();
    // Too far away to act on.
    expect(belowZeroAlert(account, [month('2026-12', 5, 5), month('2027-01', 5, 5), month('2027-02', 5, 5), month('2027-03', 5, -1)], '2026-12')).toBeNull();
  });

  it('warns once before a consent ends, once after, and while updates fail', () => {
    expect(connectionAlerts(connection(), NOW)).toEqual([]);
    const soon = connectionAlerts(connection({ consentExpiresAt: '2026-12-27T10:00:00.000Z' }), NOW);
    expect(soon.map((a) => a.key)).toEqual(['consent-soon-conn-1-2026-12-27']);
    expect(soon[0].message).toContain('3 days');
    expect(connectionAlerts(connection({ status: 'expired', consentExpiresAt: '2026-12-20T10:00:00.000Z' }), NOW)[0].key).toMatch(/^consent-over/);
    expect(connectionAlerts(connection({ consecutiveSyncFailures: 99 }), NOW)[0].key).toBe('sync-failing-conn-1');
  });

  it('notices a payment far above the usual at a known shop', () => {
    const usual = ['2026-09-01', '2026-10-01', '2026-11-01'].map((d) => entry('Prisma', d, 40));
    expect(unusualCharges([...usual, entry('Prisma', '2026-12-23', 45)], '2026-12-24')).toEqual([]);
    const [alert] = unusualCharges([...usual, entry('Prisma', '2026-12-23', 400)], '2026-12-24');
    expect(alert.message).toContain('Prisma');
    expect(alert.message).not.toMatch(/\d/);
    // Pending and booked versions of one payment are the same alert.
    const booked = { ...entry('Prisma', '2026-12-23', 400), txId: 'other' };
    expect(unusualCharges([...usual, booked], '2026-12-24')[0].key).toBe(alert.key);
  });

  it('notices a big first payment only when there is enough history', () => {
    const history = Array.from({ length: 30 }, (_, i) => entry(`Shop ${i}`, '2026-11-01', 20));
    const big = entry('Unknown', '2026-12-24', 900);
    expect(unusualCharges([...history, big], '2026-12-24')).toHaveLength(1);
    expect(unusualCharges([...history.slice(0, 5), big], '2026-12-24')).toEqual([]);
    expect(unusualCharges([...history, entry('Rent', '2026-11-02', 1000), big], '2026-12-24')).toEqual([]);
  });

  it('is off until turned on', () => {
    expect(isMoneyAlertEnabled(null, 'below-zero')).toBe(false);
    expect(isMoneyAlertEnabled({ hasCompletedOnboarding: true, updatedAt: '', moneyAlertPrefs: { connection: true } }, 'below-zero')).toBe(false);
  });
});

describe('sending', () => {
  let tmp: ReturnType<typeof useTempDataDir>;
  let received: Record<string, unknown>[] = [];
  let status = 200;
  const user = { id: 'alex', name: 'Alex', email: 'alex@example.com' };
  const fetchWebhook = vi.fn<typeof fetch>();

  function recordDelivery(init: RequestInit | undefined) {
    received.push(JSON.parse(String(init?.body)));
  }

  function holdNextDelivery() {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    fetchWebhook.mockImplementationOnce((_url, init) => {
      recordDelivery(init);
      started.resolve();
      return response.promise;
    });
    return { started: started.promise, respond: (code: number) => response.resolve(new Response(null, { status: code })) };
  }

  async function createFailingConnection(userId: string, aspspName = 'Synthetic Bank') {
    const conn = await createBankConnection(userId, { aspspName, aspspCountry: 'FI', status: 'active' });
    return (await updateBankConnection(userId, conn.id, { consecutiveSyncFailures: 99 }))!;
  }

  async function createRecipient(id: string) {
    const recipient = { id, name: 'Sam', email: `${id}@example.com` };
    getDb().insert(userTable).values(recipient).run();
    await setMoneyAlertPref(id, 'connection', true);
    return recipient;
  }

  beforeAll(async () => {
    closeDb();
    tmp = useTempDataDir('sampolio-alerts-test-');
    getDb().insert(userTable).values(user).run();

    const now = getCurrentYearMonth();
    const account = await createAccount('alex', { name: 'Everyday', currency: 'EUR', startingBalance: 100, startingDate: now, planningHorizonMonths: 12 });
    await createRecurringItem('alex', { accountId: account.id, type: 'expense', name: 'Rent', amount: 80, frequency: 'monthly', startDate: now });
    const conn = await createBankConnection('alex', { aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active' });
    await setConnectionLinkedAccounts('alex', conn.id, [{ id: 'link-1', connectionId: conn.id, accountUid: 'synthetic', currency: 'EUR', accountRole: 'credit-card', name: 'Visa' }]);
    await updateBankConnection('alex', conn.id, { consecutiveSyncFailures: 99 });
    const today = new Date();
    await writeBankTransactions('alex', 'link-1', [40, 41, 42, 500].map((amount, i) => ({
      id: `tx-${i}`, linkedAccountId: 'link-1', dedupKey: `k-${i}`, bookingDate: format(addDays(today, i === 3 ? -1 : -30 * (i + 1)), 'yyyy-MM-dd'),
      amount: -amount, currency: 'EUR' as const, status: 'booked' as const, counterpartyName: 'Prisma', firstSeenAt: '', lastSeenAt: '',
    })));
  });
  afterAll(() => {
    closeDb();
    tmp.cleanup();
  });
  beforeEach(async () => {
    received = [];
    status = 200;
    deleteUserDataGroups(user.id, ['housekeeping']);
    await updateUser(user.id, { name: user.name, email: user.email });
    await updateUserPreferences(user.id, { moneyAlertPrefs: {} });
    vi.stubEnv('HA_WEBHOOK_URL', 'http://127.0.0.1/hook');
    vi.stubGlobal('fetch', fetchWebhook);
    fetchWebhook.mockReset().mockImplementation(async (_url, init) => {
      recordDelivery(init);
      return new Response(null, { status });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends nothing until a kind is turned on', async () => {
    expect(await runMoneyAlerts(user)).toBe(0);
    expect(received).toEqual([]);
  });

  it('delivers a fresh claim over HTTP to the isolated receiver', async () => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { received.push(JSON.parse(body)); res.statusCode = 204; res.end(); });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      vi.unstubAllGlobals();
      vi.stubEnv('HA_WEBHOOK_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
      await setMoneyAlertPref(user.id, 'connection', true);
      expect(await runMoneyAlerts(user)).toBe(1);
      expect(received).toMatchObject([{ event: 'alert.connection', recipients: [user] }]);
      expect(await runMoneyAlerts(user)).toBe(0);
    } finally {
      server.close();
    }
  });

  it('sends each alert once, outside a request, without any amount', async () => {
    await updateUserPreferences('alex', { moneyAlertPrefs: { 'below-zero': true, connection: true, 'unusual-charge': true } });
    expect(await runMoneyAlerts(user)).toBe(3);
    expect(received.map((r) => r.event).sort()).toEqual(['alert.below-zero', 'alert.connection', 'alert.unusual-charge']);
    for (const payload of received) {
      expect(payload.recipients).toEqual([{ id: 'alex', name: 'Alex', email: 'alex@example.com' }]);
      expect(payload.message).not.toMatch(/€|\d+[.,]\d{2}/);
      expect(payload.url).toMatch(/^http:\/\/localhost:4998\//);
    }
    expect(await runMoneyAlerts(user)).toBe(0);
  });

  it('tries again after a refused delivery', async () => {
    const later = await createRecipient('sam');
    const conn = await createFailingConnection(later.id);
    status = 500;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runMoneyAlerts(later)).toBe(0);
    log.mockRestore();
    status = 200;
    expect(await runMoneyAlerts(later)).toBe(1);
    // Failing again after a recovery is news again.
    await updateBankConnection('sam', conn.id, { consecutiveSyncFailures: 0 });
    expect(await runMoneyAlerts(later)).toBe(0);
    await updateBankConnection('sam', conn.id, { consecutiveSyncFailures: 99 });
    expect(await runMoneyAlerts(later)).toBe(1);
  });

  it('rechecks opt-in and recipient details between deliveries', async () => {
    await updateUserPreferences(user.id, { moneyAlertPrefs: { connection: true, 'below-zero': true, 'unusual-charge': true } });
    const delivery = holdNextDelivery();
    const run = runMoneyAlerts(user);
    await delivery.started;
    await setMoneyAlertPref(user.id, 'below-zero', false);
    const latest = { id: user.id, name: 'Alex Updated', email: 'updated@example.com' };
    await updateUser(user.id, { name: latest.name, email: latest.email });
    delivery.respond(200);
    expect(await run).toBe(2);
    expect(received.map(payload => payload.event)).toEqual(['alert.connection', 'alert.unusual-charge']);
    expect(received[1].recipients).toEqual([latest]);
  });

  it('stops sending when the recipient is deactivated', async () => {
    const recipient = await createRecipient('deactivated-sam');
    await createFailingConnection(recipient.id, 'First Bank');
    await createFailingConnection(recipient.id, 'Second Bank');
    const delivery = holdNextDelivery();
    const run = runMoneyAlerts(recipient);
    await delivery.started;
    await updateUser(recipient.id, { isActive: false });
    delivery.respond(200);
    expect(await run).toBe(1);
    expect(await runMoneyAlerts(recipient)).toBe(0);
    expect(received).toHaveLength(1);
  });

  it.each(['reset', 'disconnect'] as const)('drops collected alerts after %s', async (change) => {
    const recipient = await createRecipient(`${change}-sam`);
    const first = await createFailingConnection(recipient.id, 'First Bank');
    const second = await createFailingConnection(recipient.id, 'Second Bank');
    const delivery = holdNextDelivery();
    const run = runMoneyAlerts(recipient);
    await delivery.started;
    const queued = String(received[0].message).includes('First Bank') ? second : first;
    expect(await runMoneyAlerts(recipient)).toBe(0);
    if (change === 'reset') deleteUserDataGroups(recipient.id, ['bank', 'housekeeping']);
    else detachBankConnection(recipient.id, queued.id);
    cancelMoneyAlerts(recipient.id);
    delivery.respond(200);
    expect(await run).toBe(1);
    expect(received).toHaveLength(1);
    expect(claimAlert(recipient.id, connectionAlerts(queued, new Date())[0].key)).toBe(true);
  });

  it('creates no claim when reset lands during collection', async () => {
    const recipient = await createRecipient('collection-sam');
    const conn = await createFailingConnection(recipient.id);
    const now = new Date();
    const run = runMoneyAlerts(recipient, now);
    deleteUserDataGroups(recipient.id, ['bank', 'housekeeping']);
    cancelMoneyAlerts(recipient.id);
    expect(await run).toBe(0);
    expect(received).toEqual([]);
    expect(claimAlert(recipient.id, connectionAlerts(conn, now)[0].key)).toBe(true);
  });

  it('keeps a replacement claim when a cancelled delivery fails late', async () => {
    const recipient = await createRecipient('claim-sam');
    const conn = await createFailingConnection(recipient.id);
    const delivery = holdNextDelivery();
    const now = new Date();
    const oldRun = runMoneyAlerts(recipient, now);
    await delivery.started;
    deleteUserDataGroups(recipient.id, ['housekeeping']);
    cancelMoneyAlerts(recipient.id);

    const replacementDelivery = holdNextDelivery();
    const replacement = runMoneyAlerts(recipient, now);
    await replacementDelivery.started;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    delivery.respond(500);
    expect(await oldRun).toBe(0);
    expect(claimAlert(recipient.id, connectionAlerts(conn, now)[0].key, now)).toBe(false);
    expect(await runMoneyAlerts(recipient, now)).toBe(0);
    replacementDelivery.respond(200);
    expect(await replacement).toBe(1);
    expect(received).toHaveLength(2);
  });
});
