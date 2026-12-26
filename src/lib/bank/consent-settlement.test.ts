import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BankAccountLink, BankConnectionStatus } from '@/types';
import {
  createBankConnection,
  getBankConnectionById,
  getBankSessionSecret,
  patchBankAccountLink,
  setCardStatementCloseOverride,
  updateBankConnection,
  writeBankSessionSecret,
} from '@/lib/db/bank-connections';
import { closeDb, getSqlite } from '@/lib/db/sqlite/client';
import { useTempDataDir } from '@/test/temp-data-dir';
import { beginReconnect, completeConnection } from './connect';
import { resetOwnedData } from '@/lib/db/user-data';
import { revokeRemovedSessions, teardownBankConnection } from './teardown';

const mocks = vi.hoisted(() => ({
  startAuthorization: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  runSync: vi.fn(),
}));

vi.mock('@/lib/cache-tags', () => ({ invalidateTags: vi.fn() }));
vi.mock('./client', async (original) => {
  const { BankApiError, redactBankError } = await original<typeof import('./client')>();
  return {
    BankApiError,
    redactBankError,
    startAuthorization: mocks.startAuthorization,
    createSession: mocks.createSession,
    deleteSession: mocks.deleteSession,
  };
});
vi.mock('./aspsp-info', () => ({ findAspspInfo: vi.fn(async () => null) }));
vi.mock('./constants', async (original) => ({
  ...(await original<typeof import('./constants')>()),
  getBankConfig: () => ({ appId: 'test-app', redirectUrl: 'https://sampolio.example.com/api/bank/callback' }),
  isBankSyncVerbose: () => false,
}));
vi.mock('./sync', () => ({ runSync: mocks.runSync }));

let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-consent-settlement-');
});
afterEach(() => {
  closeDb();
  tmp.cleanup();
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.runSync.mockResolvedValue({ status: 'ok', perAccount: [] });
  mocks.deleteSession.mockResolvedValue(undefined);
  mocks.startAuthorization.mockResolvedValue({
    url: 'https://bank.example.com/sca',
    authorization_id: 'new-authorization',
  });
});

const owner = 'alex';
const pendingState = 'initial-state';
const liveSession = 'existing-session';
const createdAt = '2026-01-02T00:00:00.000Z';

async function seedConnection(status: BankConnectionStatus = 'active') {
  const connection = await createBankConnection(owner, {
    aspspName: 'Synthetic Bank',
    aspspCountry: 'FI',
    status,
  });
  await writeBankSessionSecret(owner, {
    connectionId: connection.id,
    state: pendingState,
    authorizationId: 'initial-authorization',
    createdAt,
    ...(status === 'active' ? { sessionId: liveSession } : {}),
  });
  return connection;
}

async function pauseCallback(state = pendingState) {
  const called = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  mocks.createSession.mockImplementationOnce(() => {
    called.resolve();
    return response.promise;
  });
  const completion = completeConnection(owner, 'initial-code', state);
  await called.promise;
  return { completion, respond: response.resolve };
}

function providerSession(sessionId: string, ...accountIds: string[]) {
  return {
    session_id: sessionId,
    access: { valid_until: '2026-06-02T00:00:00.000Z' },
    accounts: accountIds.map((id) => ({
      uid: `renewed-${id}`,
      identification_hash: `hash-${id}`,
      currency: 'EUR',
    })),
  };
}

function cardLink(connectionId: string, id: string): BankAccountLink {
  return {
    id,
    connectionId,
    accountUid: `prior-${id}`,
    identificationHash: `hash-${id}`,
    currency: 'EUR',
    accountRole: 'credit-card',
    customName: 'Previous name',
    manualCreditLimit: 700,
    syncCursor: { backfilledThrough: '2025-01-02', lastBookingDate: '2026-01-02' },
  };
}

it('preserves edits to retained and omitted accounts and keeps a newly recorded review warning', async () => {
  const { id } = await seedConnection();
  await updateBankConnection(owner, id, {
    linkedAccounts: [cardLink(id, 'retained'), cardLink(id, 'omitted')],
    formerAccounts: [cardLink(id, 'restored')],
  });
  await setCardStatementCloseOverride(owner, id, 'omitted', '2026-02', '2026-02-20');
  const { completion, respond } = await pauseCallback();

  await patchBankAccountLink(owner, id, 'retained', {
    customName: 'Alex’s everyday card',
    manualCreditLimit: null,
    isExcluded: true,
  });
  await patchBankAccountLink(owner, id, 'omitted', { customName: null, statementDay: 22 });
  await setCardStatementCloseOverride(owner, id, 'retained', '2026-02', '2026-02-24');
  await setCardStatementCloseOverride(owner, id, 'omitted', '2026-02', null);
  await updateBankConnection(owner, id, { lastError: 'TRANSACTION_REFERENCE_CHANGED' });

  respond(providerSession('renewed-session', 'retained', 'restored'));
  const result = await completion;
  const stored = await getBankConnectionById(owner, id);
  expect(result?.connection.id).toBe(id);
  expect(stored?.linkedAccounts).toMatchObject([
    {
      id: 'retained',
      accountUid: 'renewed-retained',
      customName: 'Alex’s everyday card',
      isExcluded: true,
      statementCloseOverrides: { '2026-02': '2026-02-24' },
    },
    { id: 'restored', accountUid: 'renewed-restored' },
  ]);
  expect(stored?.linkedAccounts[0].manualCreditLimit).toBeUndefined();
  expect(stored?.linkedAccounts[0].syncCursor).toEqual({ lastBookingDate: '2026-01-02' });
  expect(stored?.formerAccounts).toMatchObject([{ id: 'omitted', statementDay: 22 }]);
  expect(stored?.formerAccounts?.[0].customName).toBeUndefined();
  expect(stored?.formerAccounts?.[0].statementCloseOverrides).toBeUndefined();
  expect(stored?.lastError).toBe('TRANSACTION_REFERENCE_CHANGED');
  const secret = await getBankSessionSecret(owner, id);
  expect(secret?.sessionId).toBe('renewed-session');
  expect(secret?.state).not.toBe(pendingState);
  expect(mocks.runSync).toHaveBeenCalledExactlyOnceWith(owner, id, 'callback-backfill', expect.any(Object));
});

it.each([
  { sessionId: 'superseded-session', revoke: true },
  { sessionId: liveSession, revoke: false },
])('preserves a newer pending attempt when the previous callback returns $sessionId', async ({ sessionId, revoke }) => {
  const { id } = await seedConnection();
  const { completion, respond } = await pauseCallback();

  await beginReconnect(owner, id);
  const newer = await getBankSessionSecret(owner, id);
  expect(newer).toMatchObject({ authorizationId: 'new-authorization', sessionId: liveSession });
  expect(newer?.state).not.toBe(pendingState);
  const publicBefore = await getBankConnectionById(owner, id);

  respond(providerSession(sessionId, 'older'));
  await expect(completion).resolves.toBeNull();
  expect(await getBankSessionSecret(owner, id)).toEqual(newer);
  expect(await getBankConnectionById(owner, id)).toEqual(publicBefore);
  expect(mocks.runSync).not.toHaveBeenCalled();
  expect(mocks.deleteSession.mock.calls).toEqual(revoke ? [[sessionId]] : []);
});

it('keeps a disconnected bank removed and revokes a session returned after local removal', async () => {
  const connection = await seedConnection();
  const { completion, respond } = await pauseCallback();

  await teardownBankConnection(owner, connection);
  respond(providerSession('disconnected-session', 'retained'));

  await expect(completion).resolves.toBeNull();
  expect(await getBankConnectionById(owner, connection.id)).toBeNull();
  expect(await getBankSessionSecret(owner, connection.id)).toBeNull();
  expect(mocks.runSync).not.toHaveBeenCalled();
  expect(mocks.deleteSession.mock.calls).toEqual([[liveSession], ['disconnected-session']]);
});

it('never republishes a bank after Start fresh while a provider reply is pending', async () => {
  const connection = await seedConnection();
  const { completion, respond } = await pauseCallback();
  const removed = resetOwnedData(owner);
  expect(await revokeRemovedSessions(removed)).toBe(true);
  respond(providerSession('late-grant', 'retained'));
  await expect(completion).resolves.toBeNull();
  expect(await getBankConnectionById(owner, connection.id)).toBeNull();
  expect(await getBankSessionSecret(owner, connection.id)).toBeNull();
  expect(mocks.runSync).not.toHaveBeenCalled();
  expect(mocks.deleteSession.mock.calls).toEqual([[liveSession], ['late-grant']]);
});

it('keeps a newer successful first consent active when an earlier provider response is malformed', async () => {
  const { id } = await seedConnection('pending');
  const { completion, respond } = await pauseCallback();
  const settled = completion.catch(() => undefined);

  await beginReconnect(owner, id);
  const newer = await getBankSessionSecret(owner, id);
  mocks.createSession.mockResolvedValueOnce(providerSession('winning-session', 'winning-account'));
  await completeConnection(owner, 'winning-code', newer!.state);
  const stored = await getBankConnectionById(owner, id);
  const secret = await getBankSessionSecret(owner, id);
  expect(stored?.status).toBe('active');
  expect(secret?.sessionId).toBe('winning-session');

  respond({ session_id: '' });
  await settled;
  expect(await getBankConnectionById(owner, id)).toEqual(stored);
  expect(await getBankSessionSecret(owner, id)).toEqual(secret);
  expect(mocks.runSync).toHaveBeenCalledTimes(1);
});

it.each(['bank_connection', 'bank_session_secret'])('rolls back both consent writes when the %s update fails', async (table) => {
  const before = await seedConnection();
  const secretBefore = await getBankSessionSecret(owner, before.id);
  const sqlite = getSqlite();
  sqlite.exec(`CREATE TEMP TRIGGER fail_consent_update BEFORE UPDATE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
  try {
    mocks.createSession.mockResolvedValueOnce(providerSession('uncommitted-session', 'new'));
    await expect(completeConnection(owner, 'code', pendingState)).rejects.toThrow('synthetic write failure');
  } finally {
    sqlite.exec('DROP TRIGGER fail_consent_update');
  }
  expect(await getBankConnectionById(owner, before.id)).toEqual(before);
  expect(await getBankSessionSecret(owner, before.id)).toEqual(secretBefore);
  expect(mocks.deleteSession).toHaveBeenCalledExactlyOnceWith('uncommitted-session');
  expect(mocks.runSync).not.toHaveBeenCalled();
});
