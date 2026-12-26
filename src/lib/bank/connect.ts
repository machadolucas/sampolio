/**
 * Enable Banking — consent orchestration (server-only, shared by the server
 * action that starts a connection and the OAuth callback route that finishes it).
 *
 * Layer B (bank consent): PSD2 forbids silent renewal, so the user must complete
 * SCA. "begin" creates a pending connection + a single-use `state` and returns
 * the bank's auth URL; "complete" verifies that `state`, exchanges the code for a
 * session, maps accounts (re-using stable link ids across re-consent), and marks
 * the connection active. The live session_id is stored in a separate, uncached,
 * never-logged secret row.
 */

import * as crypto from 'crypto';
import { invalidateTags } from '@/lib/cache-tags';
import type { BankConnection } from '@/types';
import {
  createBankConnection,
  settleBankConsent,
  getBankConnectionById,
  savePendingBankConsent,
  getBankSessionSecret,
  findConnectionByState,
} from '@/lib/db/bank-connections';
import { startAuthorization, createSession, BankApiError, redactBankError, type StartAuthorizationInput } from './client';
import { mapSessionAccounts } from './mappers';
import { revokeBankSession } from './teardown';
import { missedBalance } from '@/lib/bank-sync-display';
import { findAspspInfo } from './aspsp-info';
import { computeConsentValidUntil } from './consent-validity';
import { authResponseSchema, sessionResponseSchema } from '@/lib/schemas/bank.schema';
import { getBankConfig, CONSENT_REQUESTED_VALIDITY_DAYS, isBankSyncVerbose } from './constants';
import { runSync } from './sync';

const MS_PER_DAY = 86_400_000;

/**
 * `POST /auth` behind the one Zod check the flow actually depends on (the URL
 * to redirect the user to, and the authorization id we store to correlate the
 * callback). `startAuthorization` itself returns raw `unknown` — this is the
 * single place that validates it, shared by begin/beginReconnect (hygiene D:
 * `authResponseSchema` existed but was unused before this change).
 */
async function requestAuthorization(
  input: StartAuthorizationInput
): Promise<{ url: string; authorization_id: string }> {
  const raw = await startAuthorization(input);
  const parsed = authResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BankApiError('BAD_RESPONSE', 'Malformed authorization response');
  }
  return parsed.data;
}

/**
 * The `access.valid_until` to request plus the value to persist on the
 * connection for display — looks up the bank's own `maximum_consent_validity`
 * (best-effort; a lookup failure degrades to today's flat 180-day request)
 * and logs its `requiredPsuHeaders` under the verbose flag (header names
 * only — safe to log).
 */
async function resolveConsentRequest(
  aspspName: string,
  aspspCountry: string
): Promise<{ validUntilIso: string; aspspMaxConsentValiditySeconds: number | undefined }> {
  const info = await findAspspInfo(aspspName, aspspCountry);
  const { validUntilIso } = computeConsentValidUntil(Date.now(), info?.maximumConsentValiditySeconds);
  if (isBankSyncVerbose() && info?.requiredPsuHeaders?.length) {
    console.log(
      `[bank] ${aspspName} (${aspspCountry}) required PSU headers:`,
      info.requiredPsuHeaders.join(', ')
    );
  }
  return { validUntilIso, aspspMaxConsentValiditySeconds: info?.maximumConsentValiditySeconds };
}

function invalidate(userId: string, connectionId: string): void {
  // Runs from server actions (`updateTag`) and from the consent callback's GET
  // route handler (`updateTag` throws there; `invalidateTags` falls back to
  // immediate-expiry `revalidateTag`). It never throws, so a tag failure can't
  // abort the flow before the initial backfill runs.
  invalidateTags(
    `user:${userId}:bank-connections`,
    `user:${userId}:bank-connection:${connectionId}`,
    `user:${userId}:accounts`
  );
}

/**
 * Begin a bank connection: create a pending BankConnection, mint a single-use
 * CSRF `state`, request authorization, and return the bank's SCA URL.
 */
export async function beginConnection(
  userId: string,
  aspspName: string,
  aspspCountry: string
): Promise<{ authUrl: string; connectionId: string }> {
  const config = getBankConfig();
  if (!config) throw new Error('Enable Banking is not configured');

  const connection = await createBankConnection(userId, {
    aspspName,
    aspspCountry,
    applicationId: config.appId,
    status: 'pending',
  });

  const state = crypto.randomBytes(32).toString('hex');
  const { validUntilIso, aspspMaxConsentValiditySeconds } = await resolveConsentRequest(
    aspspName,
    aspspCountry
  );

  const { url, authorization_id } = await requestAuthorization({
    aspspName,
    aspspCountry,
    state,
    redirectUrl: config.redirectUrl,
    validUntilIso,
    language: 'en',
  });

  savePendingBankConsent(userId, {
    connectionId: connection.id,
    state,
    authorizationId: authorization_id,
    createdAt: new Date().toISOString(),
  }, aspspMaxConsentValiditySeconds);

  invalidate(userId, connection.id);
  return { authUrl: url, connectionId: connection.id };
}

/**
 * Renew an existing connection's consent (PSD2 requires a fresh SCA ~every 180
 * days). Reuses the SAME connection id + a fresh single-use state, so the
 * callback's `completeConnection` re-matches accounts and preserves every stable
 * link id + the user's config (role, linked account, custom name, card cycle).
 * `reconcileLinks` also clears the backfill marker, so the post-SCA sync re-runs a
 * full deep backfill within the fresh-consent window — deepening history for an
 * already-connected account (see `reconcile-links.ts`).
 *
 * The still-valid live `sessionId` is kept in the secret row next to the new
 * pending `state`/`authorizationId`: syncs keep working while the user is at
 * the bank, and a cancelled or failed SCA leaves the old consent usable. Only a
 * successful callback (`completeConnection`) replaces the session.
 */
export async function beginReconnect(
  userId: string,
  connectionId: string
): Promise<{ authUrl: string; connectionId: string }> {
  const config = getBankConfig();
  if (!config) throw new Error('Enable Banking is not configured');

  const connection = await getBankConnectionById(userId, connectionId);
  if (!connection) throw new Error('Connection not found');

  const state = crypto.randomBytes(32).toString('hex');
  const { validUntilIso, aspspMaxConsentValiditySeconds } = await resolveConsentRequest(
    connection.aspspName,
    connection.aspspCountry
  );

  const { url, authorization_id } = await requestAuthorization({
    aspspName: connection.aspspName,
    aspspCountry: connection.aspspCountry,
    state,
    redirectUrl: config.redirectUrl,
    validUntilIso,
    language: 'en',
  });

  savePendingBankConsent(userId, {
    connectionId: connection.id,
    state,
    authorizationId: authorization_id,
    createdAt: new Date().toISOString(),
  }, aspspMaxConsentValiditySeconds);

  invalidate(userId, connection.id);
  return { authUrl: url, connectionId: connection.id };
}

/** An exchanged session can become unnecessary while the bank is replying.
 * Never revoke the winner if two callbacks received the same session id. */
async function releaseUnusedSession(userId: string, connectionId: string, sessionId: string) {
  const current = await getBankSessionSecret(userId, connectionId);
  if (current?.sessionId !== sessionId) await revokeBankSession(sessionId);
}

/** Return null if a disconnect or a newer consent superseded this callback. */
export async function completeConnection(
  userId: string,
  code: string,
  state: string,
  psu?: { psuIp?: string; psuUserAgent?: string }
): Promise<{ connection: BankConnection; syncIssue?: 'incomplete' | 'balances' } | null> {
  const match = await findConnectionByState(userId, state);
  if (!match) return null;
  const connectionId = match.connection.id;
  const raw = await createSession(code);
  const parsed = sessionResponseSchema.safeParse(raw);
  if (!parsed.success) {
    settleBankConsent(userId, connectionId, state, null);
    invalidate(userId, connectionId);
    throw new BankApiError('BAD_RESPONSE', 'Invalid bank session response');
  }

  const sessionId = parsed.data.session_id;
  let updated: BankConnection | null;
  try {
    updated = settleBankConsent(userId, connectionId, state, {
      sessionId,
      nextState: crypto.randomBytes(16).toString('hex'),
      expiresAt: parsed.data.access?.valid_until ??
        new Date(Date.now() + CONSENT_REQUESTED_VALIDITY_DAYS * MS_PER_DAY).toISOString(),
      accounts: mapSessionAccounts(raw),
    });
  } catch (error) {
    await releaseUnusedSession(userId, connectionId, sessionId);
    throw error;
  }
  if (!updated) {
    await releaseUnusedSession(userId, connectionId, sessionId);
    return null;
  }

  // Register this consent's own deep backfill before yielding. The new
  // consent is usable even if importing the history subsequently fails.
  let syncIssue: 'incomplete' | 'balances' | undefined;
  invalidate(userId, connectionId);
  try {
    const run = await runSync(userId, connectionId, 'callback-backfill', {
      psuIp: psu?.psuIp,
      psuUserAgent: psu?.psuUserAgent,
      expectedConsentGrantedAt: updated.consentGrantedAt,
    });
    if (run.status !== 'ok') syncIssue = 'incomplete';
    else if (missedBalance(run)) syncIssue = 'balances';
  } catch (err) {
    console.error('[bank] backfill after consent failed:', redactBankError(err));
    syncIssue = 'incomplete';
  }

  invalidate(userId, connectionId);
  const current = await getBankConnectionById(userId, connectionId);
  if (!current || current.consentGrantedAt !== updated.consentGrantedAt) return null;
  return { connection: current, syncIssue };
}
