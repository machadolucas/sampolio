/**
 * Enable Banking — sync engine (server-only).
 *
 * Pulls balances + transactions for a connection's accounts and writes them to
 * the local encrypted cache. Cache-first by contract: this is the ONLY place
 * (besides the consent callback) that touches the bank API. Per-account
 * try/catch isolation means one bank/account failing never breaks the others.
 * Writes are serialized per connection by an in-process lock (no file locking
 * exists). Idempotent: overlapping windows are absorbed by the dedup upsert.
 */

import { v4 as uuidv4 } from 'uuid';
import { invalidateTags } from '@/lib/cache-tags';
import type {
  BankAccountLink,
  BankConnection,
  BankSyncRun,
  BankSyncRunAccountResult,
  BankSyncTrigger,
  BankTransaction,
} from '@/types';
import {
  getBankConnectionById,
  updateBankConnection,
  getBankSessionSecret,
  getBankConnections,
} from '@/lib/db/bank-connections';
import { beginDelivery, type BankDelivery } from './delivery-order';
import { getBankTransactions, commitBankDelivery } from '@/lib/db/bank-transactions';
import { appendBankSyncRun } from '@/lib/db/bank-sync-runs';
import { getAccountById } from '@/lib/db/accounts';
import { getAllUsers } from '@/lib/db/users';
import { getRecurringItems } from '@/lib/db/recurring-items';
import { getPlannedItems } from '@/lib/db/planned-items';
import { getTaxedIncomes } from '@/lib/db/taxed-income';
import { getLatestSnapshot, saveBankBalanceSnapshot } from '@/lib/db/reconciliation';
import { format } from 'date-fns';
import { getCurrentYearMonth } from '@/lib/projection';
import { bankSnapshotProvenance, expectedLiveBalance } from '@/lib/live-anchor';
import {
  getAccountBalances,
  getSession,
  BankApiError,
  redactBankError,
  describeBankError,
  type PsuContext,
} from './client';
import {
  mapBalances,
  mapSessionDetails,
  terminalSessionStatus,
  type MappedBalance,
} from './mappers';
import { collapseRepeatedDeliveries, mergeTransactions, type FetchWindow } from './dedup';
import { repairDegenerateBookingDates } from './repair-booking-dates';
import { applyLinkBalances } from './apply-link-balances';
import { linksShareIdentity, isLinkFresh } from './link-identity';
import { nextConsecutiveSyncFailures } from '@/lib/bank-utils';
import {
  BACKFILL_DAYS,
  INCREMENTAL_OVERLAP_DAYS,
  PENDING_RECONCILE_LOOKBACK_DAYS,
  SCHEDULED_SYNC_INTERVAL_MS,
  SCHEDULER_TICK_MS,
  RATE_LIMIT_BACKOFF_MS,
  TRANSIENT_BACKOFF_MS,
  isBankSyncVerbose,
} from './constants';
import { fetchAllAccountTransactionPages } from './transaction-pagination';
import { hasTransactionReferenceDrift } from './reference-drift';
import { isReferenceReviewRequired } from '@/lib/bank-sync-display';
import { statementCloseOnOrBefore } from './card-billing';

// ---------- per-connection in-process lock ----------
interface ActiveSync {
  promise: Promise<BankSyncRun>;
  backfillFor?: string;
}
const inFlight = (globalThis as {
  __sampolioSyncs?: Map<string, ActiveSync>;
}).__sampolioSyncs ??= new Map<string, ActiveSync>();

/**
 * True while a sync for this connection is running. Used by the cross-user
 * fan-out to skip a sibling whose OWN connection is concurrently syncing (the
 * in-process lock only serializes writes within one connection, not across
 * connections, so fan-out must check this explicitly to avoid a write race
 * with that sibling's own in-flight sync).
 */
export function isConnectionSyncInFlight(connectionId: string): boolean {
  return inFlight.has(connectionId);
}

// ---------- date helpers (UTC, YYYY-MM-DD) ----------
function todayYmd(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}
function subDaysYmd(ymd: string, days: number): string {
  // Slice first: a stored cursor / bookingDate may be a full ISO datetime, which
  // would otherwise build an Invalid Date and throw on toISOString().
  const d = new Date(`${ymd.slice(0, 10)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Earliest date needed to refresh a configured card's latest closed statement
 * as well as its current cycle. This is intentionally bounded to 90 days: it
 * repairs a missed month-end booking without turning each scheduled sync into
 * an unbounded historical backfill, and is never applied to cash accounts.
 */
export function creditCardRefreshFloor(
  today: string,
  statementDay?: number,
  overrides?: BankAccountLink['statementCloseOverrides'],
): string | undefined {
  if (!statementDay || statementDay < 1 || statementDay > 31) return undefined;
  const latestClose = statementCloseOnOrBefore(today, statementDay, overrides);
  if (!latestClose) return undefined;
  const cycleFloor = statementCloseOnOrBefore(subDaysYmd(latestClose, 1), statementDay, overrides);
  const boundedFloor = subDaysYmd(today, 90);
  return cycleFloor < boundedFloor ? boundedFloor : cycleFloor;
}

/**
 * Whether this run should spend an extra transactions call on the PDNG set.
 * Attended runs (a PSU IP is present, so the bank's rate limit does not apply)
 * always do. Unattended runs only on the first sync of the UTC day, keeping
 * unattended calls to the transactions endpoint at ≤4 per account per day
 * (3 scheduled booked fetches + 1 pending).
 */
export function shouldFetchPending(
  psuPresent: boolean,
  lastSyncedAt: string | undefined,
  today: string
): boolean {
  return psuPresent || !lastSyncedAt || lastSyncedAt.slice(0, 10) < today;
}

/** Invalidate cache tags, tolerating a missing request scope (background tick). */
function safeUpdateTags(tags: string[]): void {
  // `invalidateTags` uses `updateTag` in a server action ("Refresh now") and
  // immediate-expiry `revalidateTag` in a route handler (the OAuth callback's
  // initial backfill). In the scheduler tick there is no request scope, and
  // BOTH forms throw there (`revalidate()` needs Next's work store), so it
  // queues the tags: live clients expire them through synchronizeDataChanges
  // before refetching. The 'synced' cacheLife is still a fallback.
  invalidateTags(...tags);
}

/**
 * One concise, PII-free line per completed run (ALWAYS) so "is sync running and
 * succeeding?" is answerable from the logs at a glance — this subsystem used to
 * log only failures, which made a working sync look like an outage. Under the
 * verbose flag, also emit per-account detail (role, window, tx counts).
 */
function logSyncSummary(
  connection: BankConnection,
  run: BankSyncRun,
  nextSyncDueAt: string | undefined
): void {
  const totalAdded = run.perAccount.reduce((s, r) => s + r.txAdded, 0);
  const totalUpdated = run.perAccount.reduce((s, r) => s + r.txUpdated, 0);
  const totalRemoved = run.perAccount.reduce((s, r) => s + (r.txRemoved ?? 0), 0);
  const errs = run.perAccount.filter((r) => r.error).map((r) => r.error);
  console.log(
    `[bank-sync] ${connection.aspspName} ${run.trigger} → ${run.status} | ` +
      `${run.perAccount.length} acct(s) +${totalAdded}/~${totalUpdated}${totalRemoved ? `/-${totalRemoved}` : ''} tx | ` +
      `next ${nextSyncDueAt ?? 'paused (reconnect needed)'}` +
      (errs.length ? ` | errors: ${errs.join(', ')}` : '')
  );
  if (isBankSyncVerbose()) {
    const roleById = new Map(connection.linkedAccounts.map((l) => [l.id, l.accountRole]));
    for (const r of run.perAccount) {
      console.log(
        `[bank-sync]   ${roleById.get(r.linkedAccountId) ?? 'acct'} bal=${r.balanceFetched} ` +
          `+${r.txAdded}/~${r.txUpdated}/-${r.txRemoved ?? 0} range=${r.fromDate}..${r.toDate}` +
          (r.pendingFetched != null ? ` pdng=${r.pendingFetched}` : '') +
          (r.pendingFetchOk === false ? ' pdngERR' : '') +
          (r.duplicatesCollapsed ? ` dup=${r.duplicatesCollapsed}` : '') +
          (r.error ? ` ERR=${r.error}` : '')
      );
    }
  }
}

export interface SyncOptions {
  /** A queued callback may run only for the consent that enqueued it. */
  expectedConsentGrantedAt?: string;
  psuIp?: string; // present ⇒ attended run: PSU headers sent (higher rate allowance)
  psuUserAgent?: string; // paired with psuIp; never sent on its own (see client.ts)
}

/** Run a sync for one connection, serialized per connection. */
export function runSync(
  userId: string,
  connectionId: string,
  trigger: BankSyncTrigger,
  opts: SyncOptions = {},
  now?: number
): Promise<BankSyncRun> {
  const existing = inFlight.get(connectionId);
  const backfillFor = trigger === 'callback-backfill' ? opts.expectedConsentGrantedAt : undefined;
  if (existing && (!backfillFor || existing.backfillFor === backfillFor)) return existing.promise;

  // A new consent always needs its own attended fetch. Reserve its place
  // immediately so further manual/scheduled calls join it while the old
  // request drains. A failed predecessor must not cancel the fresh backfill.
  const start = () => doRunSync(userId, connectionId, trigger, opts, now ?? Date.now());
  const promise = (existing ? existing.promise.then(start, start) : start()).finally(() => {
    if (inFlight.get(connectionId)?.promise === promise) inFlight.delete(connectionId);
  });
  inFlight.set(connectionId, { promise, backfillFor });
  return promise;
}

async function doRunSync(
  userId: string,
  connectionId: string,
  trigger: BankSyncTrigger,
  opts: SyncOptions,
  now: number
): Promise<BankSyncRun> {
  const nowIso = new Date(now).toISOString();
  // Attended runs send PSU headers as a pair; an IP-less run (the scheduler)
  // sends none. Built once and threaded to every client call in this run, so
  // "attended ⇔ psuIp present" stays the single switch behind `psuPresent` and
  // `shouldFetchPending`.
  const psu: PsuContext | undefined = opts.psuIp
    ? { ip: opts.psuIp, userAgent: opts.psuUserAgent }
    : undefined;
  const run: BankSyncRun = {
    id: uuidv4(),
    connectionId,
    trigger,
    startedAt: nowIso,
    status: 'ok',
    perAccount: [],
    psuPresent: !!opts.psuIp,
  };

  // Both uncached SQLite reads execute synchronously before the first await.
  const [connection, secret] = await Promise.all([
    getBankConnectionById(userId, connectionId), getBankSessionSecret(userId, connectionId),
  ]);
  if (!connection) {
    run.status = 'error';
    run.error = 'NOT_FOUND';
    run.finishedAt = new Date().toISOString();
    console.error(`[bank-sync] ${trigger} aborted: connection ${connectionId} not found`);
    return run;
  }

  if (opts.expectedConsentGrantedAt && connection.consentGrantedAt !== opts.expectedConsentGrantedAt) {
    return { ...run, status: 'error', error: 'ACCOUNT_CHANGED', finishedAt: new Date().toISOString() };
  }

  if (connection.status === 'expired' || connection.status === 'revoked') {
    run.status = 'error';
    run.error = 'EXPIRED_SESSION';
    run.finishedAt = new Date().toISOString();
    await appendBankSyncRun(userId, connectionId, run, connection.consentGrantedAt);
    console.log(
      `[bank-sync] ${connection.aspspName} ${trigger} → skipped (${connection.status}; reconnect needed)`
    );
    return run;
  }

  if (!secret?.sessionId) {
    run.status = 'error';
    run.error = 'NO_SESSION';
    run.finishedAt = new Date().toISOString();
    await appendBankSyncRun(userId, connectionId, run, connection.consentGrantedAt);
    console.warn(`[bank-sync] ${connection.aspspName} ${trigger} → no stored session secret`);
    return run;
  }

  const sourceConnection = connection;
  const accounts = connection.linkedAccounts.filter((l) => !l.isExcluded);
  const today = todayYmd(now);

  let anyExpired = false;
  let anyRateLimited = false;
  let anyTransient = false;
  let anySuccess = false;
  const touchedTags = new Set<string>();
  const updatedLinks: BankAccountLink[] = [...connection.linkedAccounts];

  // ---- one-time identification-hash backfill ----
  // Links created before we started capturing the identification hashes only
  // have an `accountUid`. Backfill the stable hashes from the live session's
  // account list so a future re-consent can match this account even if it has
  // no IBAN and its uid rotates (e.g. a credit card), and even if the bank's
  // primary hash basis changes (the plural set is what makes intersection
  // matching work — see reconcile-links.ts). Guarded so steady state (every
  // link already carries both the singular hash and a non-empty set) costs zero
  // extra API calls; a failure here never blocks the sync — it just retries.
  // GET /sessions is an Enable Banking lookup, so it spends no bank allowance.
  if (
    accounts.some(
      (l) => l.accountUid && (!l.identificationHash || !l.identificationHashes?.length)
    )
  ) {
    try {
      const details = mapSessionDetails(await getSession(secret.sessionId));

      // Free consent-death detection: this response carries the session status,
      // so a dead consent is caught here instead of only via a failing data
      // call. Opportunistic by nature — it fires only on the runs where the
      // backfill lookup already happens (no extra request is ever made for it).
      const terminal = terminalSessionStatus(details.status);
      if (terminal) {
        run.status = 'error';
        run.error = 'EXPIRED_SESSION';
        run.finishedAt = new Date().toISOString();
        await updateBankConnection(userId, connectionId, {
          status: terminal,
          nextSyncDueAt: undefined,
        }, connection);
        await appendBankSyncRun(userId, connectionId, run, connection.consentGrantedAt);
        safeUpdateTags([
          `user:${userId}:bank-connections`,
          `user:${userId}:bank-connection:${connectionId}`,
          `user:${userId}:bank-connection:${connectionId}:runs`,
        ]);
        console.log(
          `[bank-sync] ${connection.aspspName} ${trigger} → stopped (session ${terminal}; reconnect needed)`
        );
        return run;
      }

      const byUid = new Map(details.accounts.map((a) => [a.uid, a]));
      for (let i = 0; i < updatedLinks.length; i++) {
        const found = byUid.get(updatedLinks[i].accountUid);
        if (!found) continue;
        const identificationHash = updatedLinks[i].identificationHash ?? found.identificationHash;
        updatedLinks[i] = {
          ...updatedLinks[i],
          identificationHash,
          // Fall back to the singular hash as a one-element set when the session
          // served no plural array, so the guard above converges and this lookup
          // never re-fires for the same link.
          identificationHashes:
            found.identificationHashes ??
            updatedLinks[i].identificationHashes ?? [identificationHash],
        };
      }
    } catch (err) {
      console.warn(`[bank-sync] identification-hash backfill skipped: ${redactBankError(err)}`);
    }
  }

  // ---- cross-user fan-out: lazily scan all users' connections, once per run ----
  // Only populated the first time a fetched link with a stable identity needs
  // to look for siblings — a run with no such link (nothing shared, or all
  // fetches skip-fresh) never touches this.
  let siblingScanPromise: Promise<{ userId: string; connection: BankConnection }[]> | null = null;
  let siblingReviewPersistenceFailed = false;
  function getAllUserConnectionsOnce(): Promise<{ userId: string; connection: BankConnection }[]> {
    if (!siblingScanPromise) {
      siblingScanPromise = (async () => {
        const users = await getAllUsers();
        const lists = await Promise.all(
          users.map(async (u) => {
            const conns = await getBankConnections(u.id);
            return conns.map((c) => ({ userId: u.id, connection: c }));
          })
        );
        return lists.flat();
      })();
    }
    return siblingScanPromise;
  }

  /**
   * Fan the just-fetched raw data out to every OTHER user's link on the same
   * underlying account (matched by `linksShareIdentity`) so their sync can skip
   * re-fetching it this cycle. Applies on both scheduled and manual runs.
   * Never throws — a fan-out problem must never fail the PRIMARY sync; every
   * failure is caught and logged (PII-free) at the narrowest scope it occurs.
   */
  async function fanOutToSiblings(params: {
    delivery: BankDelivery;
    primaryLink: BankAccountLink;
    incoming: BankTransaction[];
    balances: MappedBalance[];
    bookedWindow: FetchWindow;
    // Undefined when the primary fetch covered booked rows only — a sibling must
    // not prune pendings on the strength of a fetch that never asked for them.
    pruneWindow: FetchWindow | undefined;
  }): Promise<void> {
    let all: { userId: string; connection: BankConnection }[];
    try {
      all = await getAllUserConnectionsOnce();
    } catch (err) {
      console.error('[bank-sync] fan-out sibling scan failed:', redactBankError(err));
      return;
    }

    for (const { userId: siblingUserId, connection: siblingConn } of all) {
      // Siblings live on a DIFFERENT connection (any user) — never ourselves.
      if (siblingConn.id === connectionId) continue;
      // Avoid a write race with that connection's own concurrent sync.
      if (isConnectionSyncInFlight(siblingConn.id)) continue;

      // `linksShareIdentity` allows a different primary hash per session but
      // never pairs accounts on a weak hash (e.g. the holder's name): a wrong
      // pair would write one account's transactions into another's ledger.
      const matches = siblingConn.linkedAccounts
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => !l.isExcluded && l.currency === params.primaryLink.currency && linksShareIdentity(params.primaryLink, l));
      if (matches.length === 0) continue;

      const updatedSiblingLinks = [...siblingConn.linkedAccounts];
      const siblingTags = new Set<string>();
      let referenceReviewRequired = false;

      for (const { l: siblingLink, i } of matches) {
        try {
          if (isConnectionSyncInFlight(siblingConn.id) || !params.delivery.canApply(userId, params.primaryLink.id)) continue;
          const siblingIncoming = params.incoming.map((t) => ({ ...t, linkedAccountId: siblingLink.id }));
          const accepted = await commitBankDelivery(
            { userId: siblingUserId, connection: siblingConn, link: siblingLink },
            { userId, connection: sourceConnection, link: params.primaryLink },
            current => reconcileDelivery(current, siblingIncoming, nowIso, params.bookedWindow, params.pruneWindow),
            params.delivery,
          );
          if (!accepted) continue;
          const { merged } = accepted;
          siblingTags.add(`user:${siblingUserId}:bank-account:${siblingLink.id}:transactions`);

          const applied = applyLinkBalances(siblingLink, params.balances, nowIso);
          updatedSiblingLinks[i] = {
            ...siblingLink,
            lastBalance: applied.lastBalance,
            lastBalanceType: applied.lastBalanceType,
            lastBalanceAt: applied.lastBalanceAt,
            outstanding: applied.outstanding,
            availableCredit: applied.availableCredit,
            creditLimit: applied.creditLimit,
            syncCursor: {
              // Newest BOOKED row only — see the primary cursor's note.
              lastBookingDate:
                merged.find((t) => t.status === 'booked')?.bookingDate ??
                siblingLink.syncCursor?.lastBookingDate,
              lastSeenEntryRefs: merged.slice(0, 25).map((t) => t.dedupKey),
              // Preserved untouched: the sibling's own deep backfill (if still
              // pending) must still run on their own session, not be marked
              // done by a fan-out that only carried the primary's window.
              backfilledThrough: siblingLink.syncCursor?.backfilledThrough,
            },
            lastSyncedAt: nowIso,
          };

          if (
            applied.anchorBalance &&
            (siblingLink.accountRole === 'cash' || siblingLink.accountRole === 'savings') &&
            siblingLink.linkedFinancialAccountId
          ) {
            const anchored = await autoAnchorAccount(
              siblingUserId,
              siblingLink,
              siblingLink.linkedFinancialAccountId,
              applied.anchorBalance,
              siblingConn.consentGrantedAt,
              params.delivery,
            );
            if (anchored) siblingTags.add(`user:${siblingUserId}:reconciliation`);
          }
        } catch (err) {
          if (err instanceof BankApiError && isReferenceReviewRequired(err.code)) {
            referenceReviewRequired = true;
          }
          console.error(
            `[bank-sync] fan-out to sibling link failed (${siblingConn.aspspName}/${siblingLink.accountRole}):`,
            redactBankError(err)
          );
        }
      }

      if (!siblingTags.size && !referenceReviewRequired) continue;
      try {
        const written = await updateBankConnection(siblingUserId, siblingConn.id, {
          linkedAccounts: updatedSiblingLinks.map((link, index) =>
            params.delivery.canApply(siblingUserId, link.id) ? link : siblingConn.linkedAccounts[index]
          ),
          ...(referenceReviewRequired ? { lastError: 'TRANSACTION_REFERENCE_CHANGED' } : {}),
        }, siblingConn);
        // Keep later matches on this scan aligned with edits that landed during the fetch.
        if (written) siblingConn.linkedAccounts = written.linkedAccounts;
        siblingTags.add(`user:${siblingUserId}:bank-connections`);
        siblingTags.add(`user:${siblingUserId}:bank-connection:${siblingConn.id}`);
        safeUpdateTags([...siblingTags]);
      } catch (err) {
        if (referenceReviewRequired) siblingReviewPersistenceFailed = true;
        console.error('[bank-sync] fan-out connection persist failed:', redactBankError(err));
      }
    }
  }

  for (const link of accounts) {
    // Do not keep asking the bank for the rest of a superseded consent.
    const queuedGrant = inFlight.get(connectionId)?.backfillFor;
    if (queuedGrant && queuedGrant !== connection.consentGrantedAt) break;
    const result: BankSyncRunAccountResult = {
      linkedAccountId: link.id,
      balanceFetched: false,
      txAdded: 0,
      txUpdated: 0,
    };

    const idx = updatedLinks.findIndex((l) => l.id === link.id);
    const current = idx >= 0 ? updatedLinks[idx] : link;
    const hasStableIdentity = !!(current.identificationHash || current.iban);
    const backfillComplete = !!current.syncCursor?.backfilledThrough;

    // ---- skip-fetch: another user's sync (or our own) already refreshed this
    // exact account recently enough — 0 bank calls. Scheduled runs only: a
    // manual "Refresh now" always asks the bank (the user explicitly requested
    // fresh data, and attended calls are exempt from the rate limit anyway).
    // Never skip a link still mid-backfill — deep history is session-specific.
    if (
      trigger === 'scheduled' &&
      hasStableIdentity &&
      backfillComplete &&
      isLinkFresh(current.lastSyncedAt, now, SCHEDULED_SYNC_INTERVAL_MS, SCHEDULER_TICK_MS)
    ) {
      result.skippedFresh = true;
      run.perAccount.push(result);
      continue;
    }

    let phase: 'transactions' | 'balances' = 'transactions';
    let delivery: BankDelivery | undefined;
    try {
      const isBackfill = !link.syncCursor?.backfilledThrough;
      let fromDate = isBackfill
        ? subDaysYmd(today, BACKFILL_DAYS)
        : subDaysYmd(link.syncCursor?.lastBookingDate ?? today, INCREMENTAL_OVERLAP_DAYS);

      // Stretch an incremental window back to re-cover any stored pending row so
      // it gets reconciled (confirmed or pruned) even when it settled slower than
      // the small overlap — a card hold can take weeks. Bounded by the lookback
      // so one stuck pending can't push the fetch past what the bank serves.
      if (!isBackfill) {
        // This read only determines the fetch window. Reconcile against the
        // latest ledger after pagination, including the booking-date repair.
        const { rows: prior } = repairDegenerateBookingDates(await getBankTransactions(userId, link.id));
        const pendingFloor = subDaysYmd(today, PENDING_RECONCILE_LOOKBACK_DAYS);
        for (const t of prior) {
          if (t.status === 'pending' && t.bookingDate < fromDate && t.bookingDate >= pendingFloor) {
            fromDate = t.bookingDate;
          }
        }
      }
      // Credit-card statement cycles are longer than the normal overlap. A
      // late booked row (especially one first seen on the last day of a month)
      // must still be visible when the latest closed invoice is calculated.
      // Keep cash/savings windows unchanged and cap the extension at 90 days.
      if (link.accountRole === 'credit-card') {
        const cardFloor = creditCardRefreshFloor(today, link.statementDay, link.statementCloseOverrides);
        if (cardFloor && cardFloor < fromDate) fromDate = cardFloor;
      }
      result.fromDate = fromDate;
      result.toDate = today;

      // --- transactions (paginated) ---
      // The helper buffers the entire chain, so a malformed/failed later page
      // cannot leak a partial result into the ledger, cursor, or fan-out. Page
      // boundaries are kept so repeated deliveries can be collapsed below.
      delivery = beginDelivery();
      const bookedPages = await fetchAllAccountTransactionPages(
        link.accountUid,
        {
          dateFrom: fromDate,
          dateTo: today,
          strategy: isBackfill ? 'longest' : 'default',
        },
        psu,
        link.id,
        nowIso,
        () => uuidv4()
      );

      // --- pending (PDNG) transactions, separate request ---
      // Whether the plain response also carries pending rows is bank-dependent
      // (Nordea includes them, others return booked only), so pendings get
      // their own paginated `transaction_status=PDNG` fetch. Non-fatal and
      // all-or-nothing by design: booked data is the sync's contract, pendings
      // are an enhancement, and a failed PDNG fetch contributes no rows.
      let pendingFetchOk = false;
      let pendingPages: BankTransaction[][] = [];
      if (shouldFetchPending(!!opts.psuIp, current.lastSyncedAt, today)) {
        try {
          pendingPages = await fetchAllAccountTransactionPages(
            link.accountUid,
            {
              dateFrom: fromDate,
              dateTo: today,
              strategy: 'default',
              transactionStatus: 'PDNG',
            },
            psu,
            link.id,
            nowIso,
            () => uuidv4()
          );
          result.pendingFetched = pendingPages.reduce((n, page) => n + page.length, 0);
          pendingFetchOk = true;
        } catch (err) {
          console.warn(
            `[bank-sync] pending fetch skipped (${connection.aspspName}/${link.accountRole}):`,
            isBankSyncVerbose() ? describeBankError(err) : redactBankError(err)
          );
        }
        result.pendingFetchOk = pendingFetchOk;
      }

      // One delivery per real transaction: a row repeated across booked pages,
      // across PDNG pages, or across the plain and PDNG requests (a pending row
      // in both) collapses before the merge, which would otherwise keep each
      // copy as an extra occurrence slot. Genuine repeats within one page stay.
      const { rows: incoming, collapsed } = collapseRepeatedDeliveries([
        ...bookedPages,
        ...pendingPages,
      ]);
      if (collapsed > 0) result.duplicatesCollapsed = collapsed;

      // A settings change, disconnect or household sync can land during pagination.
      // Compare and merge against the current ledger while the parent is still eligible.
      const bookedWindow = { fromDate, toDate: today };
      const pruneWindow = pendingFetchOk ? bookedWindow : undefined;
      const accepted = await commitBankDelivery(
        { userId, connection, link }, null,
        rows => reconcileDelivery(rows, incoming, nowIso, bookedWindow, pruneWindow),
        delivery,
      );
      if (!accepted) {
        result.error = 'ACCOUNT_CHANGED';
        run.perAccount.push(result);
        continue;
      }
      const { merged, added, updated, removed } = accepted;
      result.txAdded = added;
      result.txUpdated = updated;
      result.txRemoved = removed;
      touchedTags.add(`user:${userId}:bank-account:${link.id}:transactions`);

      // --- balances ---
      phase = 'balances';
      const rawBal = await getAccountBalances(link.accountUid, psu);
      const balances = mapBalances(rawBal);

      const newCursor = {
        // Anchor the next incremental window on the newest BOOKED row: a pending
        // row's date can sit ahead of it (or move on booking), which would walk
        // the window past history the bank has not finalized yet.
        lastBookingDate:
          merged.find((t) => t.status === 'booked')?.bookingDate ??
          link.syncCursor?.lastBookingDate,
        lastSeenEntryRefs: merged.slice(0, 25).map((t) => t.dedupKey),
        backfilledThrough: isBackfill ? today : link.syncCursor?.backfilledThrough ?? today,
      };

      const applied = applyLinkBalances(current, balances, nowIso);
      result.balanceFetched = applied.balanceFound;

      if (idx >= 0) {
        updatedLinks[idx] = {
          ...updatedLinks[idx],
          lastBalance: applied.lastBalance,
          lastBalanceType: applied.lastBalanceType,
          lastBalanceAt: applied.lastBalanceAt,
          outstanding: applied.outstanding,
          availableCredit: applied.availableCredit,
          creditLimit: applied.creditLimit,
          syncCursor: newCursor,
          lastSyncedAt: nowIso,
        };
      }

      // --- auto-anchor (keystone): cash/savings balance → BalanceSnapshot ---
      if (
        applied.anchorBalance &&
        (link.accountRole === 'cash' || link.accountRole === 'savings') &&
        link.linkedFinancialAccountId
      ) {
        const anchored = await autoAnchorAccount(
          userId,
          link,
          link.linkedFinancialAccountId,
          applied.anchorBalance,
          connection.consentGrantedAt,
          delivery,
        );
        if (anchored) touchedTags.add(`user:${userId}:reconciliation`);
      }

      anySuccess = true;

      // --- cross-user fan-out: propagate this fetch to every sibling link on
      // the same underlying account (see fanOutToSiblings doc comment). Only
      // possible when this account has a stable cross-user identity; a
      // failure here is fully isolated and never fails this primary sync.
      if (hasStableIdentity) {
        try {
          await fanOutToSiblings({
            primaryLink: current,
            incoming,
            balances,
            bookedWindow,
            pruneWindow,
            delivery,
          });
        } catch (err) {
          console.error('[bank-sync] fan-out failed:', redactBankError(err));
        }
      }
    } catch (err) {
      result.error = redactBankError(err);
      if (err instanceof BankApiError) {
        if (err.code === 'EXPIRED_SESSION') anyExpired = true;
        else if (err.code === 'RATE_LIMITED') {
          anyRateLimited = true;
          result.rateLimited = true;
        } else if (err.code === 'TRANSIENT' || err.code === 'BAD_RESPONSE') {
          anyTransient = true;
        }
      } else {
        anyTransient = true;
      }
      // No mutation on a failed fetch beyond recording the error. `result.error`
      // stays PII-free (code only); the verbose form additionally surfaces the
      // API `detail` body so an opaque `UNKNOWN (400)` becomes diagnosable.
      console.error(
        `[bank-sync] account fetch failed (${connection.aspspName}/${link.accountRole} ${phase}):`,
        isBankSyncVerbose() ? describeBankError(err) : result.error
      );
    } finally {
      delivery?.finish();
    }

    run.perAccount.push(result);
  }

  // ---- aggregate status + next-due scheduling ----
  const failed = run.perAccount.filter((r) => r.error).length;
  run.status = failed === 0 ? 'ok' : anySuccess ? 'partial' : 'error';
  if (siblingReviewPersistenceFailed) {
    // Report a lost sibling warning on the initiating connection, without PII.
    run.error = 'TRANSACTION_REFERENCE_CHANGED';
    run.status = anySuccess ? 'partial' : 'error';
  }
  run.finishedAt = new Date().toISOString();

  let nextSyncDueAt: string | undefined;
  if (anyExpired) {
    nextSyncDueAt = undefined; // stop until reconnect
  } else if (anyRateLimited) {
    nextSyncDueAt = new Date(now + RATE_LIMIT_BACKOFF_MS).toISOString();
  } else if (anyTransient) {
    nextSyncDueAt = new Date(now + TRANSIENT_BACKOFF_MS).toISOString();
  } else {
    nextSyncDueAt = new Date(now + SCHEDULED_SYNC_INTERVAL_MS).toISOString();
  }

  const connUpdate: Partial<Omit<BankConnection, 'id' | 'userId' | 'createdAt'>> = {
    linkedAccounts: updatedLinks,
    lastSyncAt: nowIso,
    lastSyncStatus: run.status,
    // An unrelated/skip-fresh sync is not a review. Maintenance clears this
    // warning only after inspecting and reconciling the stored history.
    lastError: (isReferenceReviewRequired(connection.lastError) ? connection.lastError : undefined)
      ?? run.error
      ?? run.perAccount.find((r) => isReferenceReviewRequired(r.error))?.error
      ?? run.perAccount.find((r) => r.error)?.error,
    nextSyncDueAt,
    // Streak of non-ok runs — drives the Overview "keeps failing" banner. Reset
    // on a clean sync so a one-off transient (e.g. a single 400) never alarms.
    // Status stays 'active' on a non-expiry failure so the scheduler keeps
    // retrying; only an expired consent pauses it (handled below).
    consecutiveSyncFailures: nextConsecutiveSyncFailures(
      connection.consecutiveSyncFailures,
      run.status
    ),
  };
  if (anyExpired) connUpdate.status = 'expired';

  const written = await updateBankConnection(userId, connectionId, connUpdate, connection);
  if (!written) {
    // Removed or renewed while waiting for the bank. Leave the new consent's
    // history alone and avoid reporting a successful refresh to the caller.
    run.status = 'error';
    run.error = 'ACCOUNT_CHANGED';
  } else {
    await appendBankSyncRun(userId, connectionId, run, connection.consentGrantedAt);
  }

  touchedTags.add(`user:${userId}:bank-connections`);
  touchedTags.add(`user:${userId}:bank-connection:${connectionId}`);
  touchedTags.add(`user:${userId}:bank-connection:${connectionId}:runs`);
  safeUpdateTags([...touchedTags]);

  logSyncSummary(connection, run, nextSyncDueAt);

  return run;
}

/** No await between reference checks and the ordered ledger replacement. */
function reconcileDelivery(
  rows: BankTransaction[], incoming: BankTransaction[], nowIso: string,
  bookedWindow: FetchWindow, pruneWindow: FetchWindow | undefined,
) {
  const { rows: current } = repairDegenerateBookingDates(rows);
  if (hasTransactionReferenceDrift(current, incoming, bookedWindow)) {
    throw new BankApiError('TRANSACTION_REFERENCE_CHANGED', 'Bank data needs review');
  }
  // An incomplete or skipped PDNG fetch cannot disprove a stored hold.
  return mergeTransactions(current, incoming, nowIso, pruneWindow);
}

/**
 * Booked+pending ledger rows of every non-excluded cash/savings link anchoring
 * `financialAccountId` (uncached reads — this runs in the background tick).
 */
async function getLinkedCashLedger(userId: string, financialAccountId: string): Promise<BankTransaction[]> {
  const connections = await getBankConnections(userId);
  const links = connections.flatMap((c) =>
    c.linkedAccounts.filter(
      (l) =>
        (l.accountRole === 'cash' || l.accountRole === 'savings') &&
        l.linkedFinancialAccountId === financialAccountId &&
        !l.isExcluded
    )
  );
  const groups = await Promise.all(links.map((l) => getBankTransactions(userId, l.id)));
  return groups.flat();
}

/**
 * Write a `source:'bank-sync'` BalanceSnapshot for the current month so the
 * forecast re-anchors on the real balance via `resolveAnchor`. Snapshots are
 * last-write-wins per entity/month: this overwrites a same-month manual
 * reconciliation (and a later manual reconciliation overwrites this until the
 * next sync). Only the CURRENT month is ever written, so historical manual
 * reconciliations are never touched. Returns true when a snapshot was written.
 *
 * The stored `actualBalance` is the LIVE balance the bank reported (it already
 * includes this month's bookings through its as-of date — see
 * src/lib/live-anchor.ts). Alongside it the snapshot records the balance type,
 * the as-of date (the bank's reference date when given) and the booked-basis
 * opening balance of the month, computed here from the ledger this sync just
 * wrote (`bankSnapshotProvenance`) — the forecast, retrospective and later
 * variances use that stored opening (the month-start balance O), never a
 * reconstruction from a later, mutated ledger. `expectedBalance` is the
 * planned opening balance plus what the balance holds on top of its opening
 * (`expectedLiveBalance`), so the variance is the start-of-month drift, not a
 * mid-month vs end-of-month comparison; a historical available balance (an
 * estimated opening) records no variance.
 */
async function autoAnchorAccount(
  userId: string,
  link: BankAccountLink,
  financialAccountId: string,
  balance: MappedBalance,
  consentGrantedAt: string | undefined,
  delivery: BankDelivery,
): Promise<boolean> {
  const account = await getAccountById(userId, financialAccountId);
  if (!account || account.isArchived || account.currency !== link.currency || link.currency !== balance.currency) return false;

  const currentMonth = getCurrentYearMonth();
  const syncDate = format(new Date(), 'yyyy-MM-dd');
  const actualBalance = balance.amount;

  const [recurringItems, plannedItems, taxedIncomes, priorSnapshot, transactions] = await Promise.all([
    getRecurringItems(userId, financialAccountId),
    getPlannedItems(userId, financialAccountId),
    getTaxedIncomes(userId, financialAccountId),
    getLatestSnapshot(userId, 'cash-account', financialAccountId),
    getLinkedCashLedger(userId, financialAccountId),
  ]);
  const provenance = bankSnapshotProvenance({
    balance,
    syncDate,
    month: currentMonth,
    transactions,
  });
  // A historical available balance's opening is only an estimate (its pending
  // set at that date is unknown, `bankSnapshotProvenance`). Never let it become
  // the anchor: holds that have since booked would be counted twice once the
  // month's booked rows are added. Keep the previous anchor instead.
  if (provenance.openingIsEstimate) return false;
  const expected = expectedLiveBalance({
    account,
    recurringItems,
    plannedItems,
    taxedIncomes,
    priorSnapshot,
    transactions,
    month: currentMonth,
    actualBalance,
    monthStartBalance: provenance.monthStartBalance,
  }) ?? actualBalance; // no planned row for this month ⇒ record no variance

  if (!delivery.canApply(userId, link.id)) return false;
  return saveBankBalanceSnapshot(
    userId,
    link,
    financialAccountId,
    currentMonth,
    expected,
    actualBalance,
    {
      balanceType: provenance.balanceType,
      balanceAsOf: provenance.balanceAsOf,
      monthStartBalance: provenance.monthStartBalance,
    },
    consentGrantedAt,
  );
}
