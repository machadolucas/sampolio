import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import {
  createBankConnection, getBankConnectionById, getBankSessionSecret, updateBankConnection, writeBankSessionSecret,
} from '@/lib/db/bank-connections';
import { beginConnection, beginReconnect, completeConnection } from './connect';
import { BankApiError } from './client';

const mocks = vi.hoisted(() => ({
  startAuthorization: vi.fn(), createSession: vi.fn(), deleteSession: vi.fn(), runSync: vi.fn(),
}));
vi.mock('@/lib/cache-tags', () => ({ invalidateTags: vi.fn() }));
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  startAuthorization: mocks.startAuthorization,
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
}));
vi.mock('./aspsp-info', () => ({ findAspspInfo: vi.fn(async () => null) }));
vi.mock('./sync', () => ({ runSync: mocks.runSync }));
vi.mock('./constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./constants')>()),
  getBankConfig: () => ({ appId: 'app-1', redirectUrl: 'https://sampolio.example.com/api/bank/callback' }),
  isBankSyncVerbose: () => false,
}));

const owner = 'alex';
const granted = '2026-04-01T00:00:00.000Z';
const fresh = {
  session_id: 'new-session',
  accounts: [{ uid: 'new-uid', identification_hash: 'stable-hash', currency: 'EUR' }],
};
let tmp: ReturnType<typeof useTempDataDir>;
beforeEach(() => {
  closeDb();
  tmp = useTempDataDir('sampolio-connect-');
  vi.resetAllMocks();
  mocks.startAuthorization.mockResolvedValue({ url: 'https://bank.example.com/sca', authorization_id: 'auth-new' });
  mocks.createSession.mockResolvedValue(fresh);
  mocks.runSync.mockResolvedValue({ status: 'ok', perAccount: [{ balanceFetched: true }] });
});
afterEach(() => {
  vi.useRealTimers();
  closeDb();
  tmp.cleanup();
});

async function pending(renewal = true) {
  const { id } = await createBankConnection(owner, {
    aspspName: 'Test Bank', aspspCountry: 'FI', status: renewal ? 'active' : 'pending',
  });
  if (renewal) {
    await updateBankConnection(owner, id, {
      consentGrantedAt: granted, linkedAccounts: [{
        id: 'link-1', connectionId: id, accountUid: 'old-uid', identificationHash: 'stable-hash',
        currency: 'EUR', accountRole: 'cash', customName: 'Everyday',
        syncCursor: { backfilledThrough: '2025-01-01', lastBookingDate: '2026-01-01' },
      }],
    });
  }
  await writeBankSessionSecret(owner, {
    connectionId: id, state: 'pending-state', authorizationId: 'auth-old',
    sessionId: renewal ? 'live-session' : undefined, createdAt: granted,
  });
  return id;
}

describe('begin connection and renewal', () => {
  it('stores the authorization for a new connection without a live session', async () => {
    const { connectionId } = await beginConnection(owner, 'Test Bank', 'FI');
    const secret = await getBankSessionSecret(owner, connectionId);
    expect(secret?.sessionId).toBeUndefined();
    expect(secret?.state).toBe(mocks.startAuthorization.mock.calls[0][0].state);
    expect(secret?.authorizationId).toBe('auth-new');
  });

  it.each([true, false])('keeps the existing session alongside a new pending state (live=%s)', async (live) => {
    const id = await pending(live);
    const result = await beginReconnect(owner, id);
    expect(result.authUrl).toBe('https://bank.example.com/sca');
    const written = await getBankSessionSecret(owner, id);
    expect(written).toMatchObject({ connectionId: id, authorizationId: 'auth-new' });
    expect(written?.sessionId).toBe(live ? 'live-session' : undefined);
    expect(written?.state).toMatch(/^[0-9a-f]{64}$/);
    expect(written?.state).toBe(mocks.startAuthorization.mock.calls[0][0].state);
  });
});

describe('completeConnection', () => {
  it.each([true, false])('marks only a malformed first attempt failed (renewal=%s)', async (renewal) => {
    const id = await pending(renewal);
    const before = await getBankConnectionById(owner, id);
    const secret = await getBankSessionSecret(owner, id);
    mocks.createSession.mockResolvedValueOnce(renewal ? { accounts: [] } : { session_id: '' });
    const result = completeConnection(owner, 'code', 'pending-state');
    await expect(result).rejects.toBeInstanceOf(BankApiError);
    await expect(result).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const stored = await getBankConnectionById(owner, id);
    if (renewal) expect(stored).toEqual(before);
    else expect(stored).toMatchObject({ status: 'error', lastError: 'BAD_RESPONSE' });
    expect(await getBankSessionSecret(owner, id)).toEqual(secret);
    expect(mocks.runSync).not.toHaveBeenCalled();
  });

  it('preserves the link and changes state and consent time even with the clock frozen', async () => {
    vi.setSystemTime(new Date(granted));
    const id = await pending();
    const result = await completeConnection(owner, 'code', 'pending-state', { psuIp: '203.0.113.7' });
    expect(result?.syncIssue).toBeUndefined();
    expect(await getBankSessionSecret(owner, id)).toMatchObject({ sessionId: 'new-session', state: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(result?.connection).toMatchObject({
      status: 'active', linkedAccounts: [{ id: 'link-1', accountUid: 'new-uid', customName: 'Everyday', syncCursor: { lastBookingDate: '2026-01-01' } }],
    });
    expect(result?.connection.linkedAccounts[0].syncCursor?.backfilledThrough).toBeUndefined();
    expect(result?.connection.consentGrantedAt).toBe('2026-04-01T00:00:00.001Z');
    expect(mocks.runSync).toHaveBeenCalledWith(owner, id, 'callback-backfill', {
      psuIp: '203.0.113.7', psuUserAgent: undefined, expectedConsentGrantedAt: result?.connection.consentGrantedAt,
    });
    expect(await completeConnection(owner, 'code', 'pending-state')).toBeNull();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  });

  it('retains a transaction review warning when all accounts were left out', async () => {
    const id = await pending();
    await updateBankConnection(owner, id, { lastError: 'TRANSACTION_REFERENCE_CHANGED' });
    mocks.createSession.mockResolvedValueOnce({ session_id: 'new-session', accounts: [] });
    const result = await completeConnection(owner, 'code', 'pending-state');
    expect(result?.connection).toMatchObject({ status: 'active', lastError: 'TRANSACTION_REFERENCE_CHANGED' });
  });

  it.each(['partial', 'error', 'throw', 'balances'])('separates a successful grant from an incomplete sync (%s)', async issue => {
    const id = await pending();
    if (issue === 'throw') mocks.runSync.mockRejectedValueOnce(new Error('synthetic provider detail'));
    else mocks.runSync.mockResolvedValueOnce({
      status: issue === 'balances' ? 'ok' : issue, perAccount: [{ balanceFetched: false }],
    });
    const result = await completeConnection(owner, 'code', 'pending-state');
    expect(result?.syncIssue).toBe(issue === 'balances' ? 'balances' : 'incomplete');
    expect(result?.connection.status).toBe('active');
    expect((await getBankSessionSecret(owner, id))?.sessionId).toBe('new-session');
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('rejects an unknown state before exchanging the code', async () => {
    await expect(completeConnection(owner, 'code', 'invalid')).resolves.toBeNull();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});
