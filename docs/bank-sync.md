# Bank Sync (Enable Banking, PSD2 AIS)

Developer reference for Sampolio's read-only bank synchronization via [Enable Banking](https://enablebanking.com), a licensed PSD2 Account Information Services (AIS) aggregator. This documents the engine in `src/lib/bank/`, its server actions, storage, and UI surfaces. For env/secrets and production topology see [operations.md](operations.md); for how synced data feeds forecasts and the retrospective see [projections-and-reconciliation.md](projections-and-reconciliation.md); for the app's general layering see [architecture.md](architecture.md). Root conventions live in `AGENTS.md`.

## 1. Overview

Bank sync pulls **balances and transactions** from the user's real bank accounts into Sampolio's local encrypted store. It is strictly additive and strictly read-only:

- **AIS only.** The integration uses account-information endpoints (`/aspsps`, `/auth`, `/sessions`, `/accounts/{uid}/balances`, `/accounts/{uid}/transactions`, `DELETE /sessions/{id}` — see `src/lib/bank/client.ts`). There is no payment-initiation surface anywhere in the codebase; nothing in this feature can move money.
- **Cache-first.** UI reads come from the local encrypted database. Provider requests are confined to the sync engine (`src/lib/bank/sync.ts`), consent flow (`src/lib/bank/connect.ts` and the callback), bank picker (`listBankAspsps` in `src/lib/actions/bank.ts`) and session revocation (`src/lib/bank/teardown.ts`).
- **Hard-disable when unconfigured.** `getBankConfig()` (`src/lib/bank/constants.ts`) returns `null` if any required env var is missing; every caller treats `null` as "feature off" and never substitutes a default. `isBankFeatureConfigured()` wraps this, the `getBankFeatureStatus` server action (`src/lib/actions/bank.ts`) reports `{ configured: boolean }` to the UI (Settings shows a "not configured" notice), and `startBankScheduler()` logs `scheduler idle` and returns without starting a timer. The unconfigured state disables remote banking calls. Settings still reads stored links and can save local statement-date corrections.

## 2. Configuration & secrets

Three required env vars, one optional override (`getBankConfig` in `src/lib/bank/constants.ts`):

| Env var | Meaning |
|---|---|
| `ENABLE_BANKING_APP_ID` | Application id registered with Enable Banking; also the JWT `kid`. Ignored under `next dev` unless `SAMPOLIO_DEV_EXTERNAL_APIS=1` (`src/lib/dev-isolation.ts`) |
| `ENABLE_BANKING_REDIRECT_URL` | Consent callback URL; must match the EB control-panel registration |
| `ENABLE_BANKING_PRIVATE_KEY_FILE` | Path to a 0600 PKCS#8 PEM **outside the repo** |
| `ENABLE_BANKING_BASE_URL` (optional) | API base; defaults to `https://api.enablebanking.com` (`DEFAULT_API_BASE_URL`) |

A separate `BANK_SYNC_VERBOSE=1` flag (`isBankSyncVerbose()`) enables per-tick scheduler logging, per-account sync detail, and the API's raw error `detail` bodies (`describeBankError` — may carry PII, which is why it's verbose-only and never persisted; default logs use the PII-free `redactBankError`). Where these values live in production (launchd plist, secrets layout, the Cloudflare tunnel that makes the callback reachable) is covered in [operations.md](operations.md).

## 3. Authentication to the EB API

`src/lib/bank/jwt.ts` (`getAppToken`) mints an **RS256 JWT with `jose`**: header `{ alg: 'RS256', kid: <app id>, typ: 'JWT' }`, issuer `enablebanking.com`, audience `api.enablebanking.com` (`JWT_ISSUER` / `JWT_AUDIENCE`).

- **TTL**: `JWT_TTL_SECONDS = 23h` (a margin under the API's 24h cap). The token is memory-cached and re-minted `JWT_REMINT_SKEW_SECONDS = 5 min` before expiry, so one token is reused across requests.
- The private key is loaded once via `importPKCS8` and kept only in memory; it is never logged or persisted. `resetAppTokenCache()` drops both caches (tests/maintenance).

Every request goes through `ebFetch` in `src/lib/bank/client.ts`, which attaches the bearer token and maps failures to a typed `BankApiError`. The [API error response](https://enablebanking.com/docs/api/reference/#errorresponse) carries a textual `error` identifier and an optional numeric `code`; `ebFetch` validates the textual identifier first, accepts a legacy string `code` as a fallback, and records HTTP status separately. Free-form text stays in verbose-only detail. Explicit `EXPIRED_SESSION`, `CLOSED_SESSION`, or `REVOKED_SESSION` errors map to `EXPIRED_SESSION`; 429 or `ASPSP_RATE_LIMIT_EXCEEDED` maps to `RATE_LIMITED`; 408 or `ASPSP_TIMEOUT` maps to `TRANSIENT`. These classifications precede generic 401/403 → `AUTH_FAILED` and 5xx → `TRANSIENT` fallbacks. Network failures are `TRANSIENT`; malformed successful JSON is `BAD_RESPONSE`. Generic authentication failures do not expire consent or stop scheduling; explicit session errors pause sync until reconnect.

**PSU headers (attended calls).** A user-triggered flow carries a `PsuContext { ip?, userAgent? }`: the client sends `Psu-Ip-Address` and, when known, `Psu-User-Agent`, which tells the ASPSP a real person is behind the call and grants a higher rate allowance. The two travel **as a pair or not at all** — the client emits nothing unless `ip` is present, so a user agent is never sent alone. Both request paths build it with `psuContextFrom` (`src/lib/bank/psu-context.ts`): `getPsuContext` (`src/lib/actions/bank.ts`) from `headers()`, the consent callback from its request. The IP is `clientIpFrom` (`src/lib/rate-limit.ts`, the same order as Better Auth and the proxy limiter): `cf-connecting-ip` first, because Cloudflare *appends* to `X-Forwarded-For` and the first hop on the tunnel path is whatever the client sent; then the first `X-Forwarded-For` hop, which on the LAN path is Caddy's (it replaces the header). With neither header the IP is left out, never sent as "unknown", and the call counts as unattended. The scheduler passes no context, keeping unattended runs header-free — which is what makes "attended ⇔ `psuIp` present" a single switch for `run.psuPresent` and `shouldFetchPending` (section 6).

The spec's per-ASPSP `required_psu_headers` list is deliberately **not stored or enforced**. Its all-or-none rule concerns the headers a bank requires, and we are never in a partial state for the two we can truthfully supply: attended calls send IP+UA together, unattended calls send neither. Headers such as `Psu-Geo-Location` cannot be obtained at all and must not be fabricated. The list is logged at connect time under `BANK_SYNC_VERBOSE` for visibility only.

## 4. Consent flow

Consent (a time-boxed PSD2 authorization requiring SCA) is orchestrated by `src/lib/bank/connect.ts`, shared by the `startBankConnection` server action and the callback route.

1. **Begin** — `beginConnection(userId, aspspName, aspspCountry)` creates a `pending` `BankConnection`, mints a single-use CSRF `state` (32 random bytes hex), calls `POST /auth` with a **per-bank `access.valid_until`**, stores `{ state, authorizationId }` in the connection's session-secret row, and returns the bank's SCA URL for the browser redirect.

   **Requested validity** comes from the bank's own ceiling rather than a fixed guess: `findAspspInfo(name, country)` (`src/lib/bank/aspsp-info.ts`) reads `maximum_consent_validity` out of the cached `GET /aspsps` list, and `computeConsentValidUntil` (`src/lib/bank/consent-validity.ts`, pure) requests `min(bank max, CONSENT_MAX_REQUESTED_VALIDITY_DAYS)` (**365 days** — our own ceiling; there is no point asking for more than a year). When the lookup fails or the bank publishes no maximum, it falls back to `CONSENT_REQUESTED_VALIDITY_DAYS` (**180 days**), i.e. graceful degradation to the old behavior. The bank may still shorten what it grants. The observed maximum is persisted on the connection as `aspspMaxConsentValiditySeconds` (display/debug only — the Settings panel appends "· bank max Nd" to the consent line). `GET /aspsps` is an Enable Banking lookup, memory-cached per country for `ASPSP_INFO_CACHE_TTL_MS` (**6h**), and spends no ASPSP allowance; any failure returns `null` and never throws. Nordea FI publishes 180 days, so its request is unchanged.
2. **SCA at the bank** — the user authenticates; the bank redirects to `ENABLE_BANKING_REDIRECT_URL`. The connect dialog explains that older history may require another authentication. `startAuthorization` omits `access.transactions_extended_history`, preserving the provider’s default of requesting extended history where available.
3. **Callback** — `GET src/app/api/bank/callback/route.ts` (the consent-completion route; the API-route inventory is in [architecture.md](architecture.md) §3):
   - Requires an authenticated Sampolio session (same hostname, so the cookie is present); otherwise bounces to sign-in.
   - Every result opens `/settings?tab=banking` so the lazily mounted Banking panel can display feedback. `bankCallbackError` (`src/lib/bank/connection-feedback.ts`) maps `access_denied` to `bankError=cancelled` (informational toast), other provider errors to `provider_failed`; missing `code`/`state` becomes `missing_params`. `bankConnectionFeedback` uses app-owned messages, never raw provider error text. The panel removes only callback parameters, retaining unrelated URL/history state.
   - Redirect URLs are built against `externalBase()` — `AUTH_URL` first, then `x-forwarded-*` headers — because behind Caddy/Cloudflare the raw `request.url` is the internal bind address.
   - Calls `completeConnection(userId, code, state, { psuIp, psuUserAgent })` with the `psuContextFrom` context (section 3, PSU headers).
4. **Complete** — `completeConnection` (`connect.ts`):
   - **CSRF/replay check**: `findConnectionByState` (`src/lib/db/bank-connections.ts`) matches the `state` against this user's stored session secrets; no match → `null` → `bankError=invalid_state`.
   - Exchanges the code via `POST /sessions`; the response is validated with `sessionResponseSchema` (`src/lib/schemas/bank.schema.ts`) — only `session_id` and `access.valid_until` are load-bearing; a parse failure throws `BAD_RESPONSE` and produces failure feedback. An initial connection with the matching pending state is marked `status: 'error'` / `lastError: 'BAD_RESPONSE'`; a renewal preserves the previous live session, connection and cursor. No invalid response is announced as connected.
   - `settleBankConsent` in `src/lib/db/bank-connections.ts` rechecks the pending state and reconciles `mapSessionAccounts` against the latest active and former links (section 5). One transaction rotates the state, stores the live session, marks the connection active, keeps any reference warning and sets `consentGrantedAt`, `consentExpiresAt` (returned validity or 180 days) and `nextSyncDueAt`. The grant timestamp advances even if two callbacks finish in the same millisecond.
   - If a disconnect or another attempt wins during the exchange, the stale callback cannot publish a connection or launch a sync. `releaseUnusedSession` requests revocation of an unused session only if its id differs from the current one. An inactive request opens Settings with `bankError=invalid_state`.
   - The callback waits for its own history import, using its own request headers. Settings confirms the connection via `bankConnected`. An incomplete run or exception adds `bankSync=incomplete`, and a successful run with missing balances adds `bankSync=balances`. Neither outcome discards consent. The callback checks the grant again before redirecting.

**Cache invalidation in the callback**: the local `invalidate()` helper goes through `invalidateTags` (`src/lib/cache-tags.ts`) — `updateTag` works only in server actions and throws inside a GET route handler, so there it falls back to `revalidateTag(tag, { expire: 0 })`, expiring the connection, ledger and snapshot reads immediately. `invalidateTags` never throws, so invalidation can never abort the flow before the initial backfill runs.

**Expiry surfacing**: `getConsentExpiryInfo` (`src/lib/bank-utils.ts`) computes `{ expired, expiringSoon, daysUntilExpiry }` with a warning window of `CONSENT_EXPIRY_WARNING_DAYS = 14`. `getBankConnectionsNeedingAttention` (`src/lib/actions/bank.ts`) feeds the Overview reconnect banner, also flagging connections whose `consecutiveSyncFailures >= SYNC_FAILURE_ALERT_THRESHOLD` (**3**). An unresolved `TRANSACTION_REFERENCE_CHANGED` warning surfaces immediately through `isSyncFailing`, with a **Review bank data** action instead of a reconnect recommendation. Non-expiry failures never flip `status`.

## 5. Reconnect / consent renewal

Renewal requires new SCA on the same connection. `beginReconnect` calls `savePendingBankConsent` to store the new state and authorization id together with the live session found at write time. An abandoned or failed renewal leaves that session usable. Only a successful callback replaces it.

`reconcileLinks` (`src/lib/bank/reconcile-links.ts`) merges the freshly mapped accounts with the existing links:

- **Matching** is one to one, strongest evidence first across all accounts (`matchExisting`): `linksShareIdentity` → `accountUid` or IBAN → a hash that exactly one account has on each side (e.g. a replaced card, whose number changed but not the bank's own id for it). Enable Banking hashes *every* identification basis it knows for an account and returns them all in `identification_hashes`; `identification_hash` is the primary one, the documented identity across sessions *and users*, but which basis is primary can change. `linksShareIdentity` (`src/lib/bank/link-identity.ts`) therefore needs one side's **primary** among the other's hashes. Any other overlap proves nothing: one of the hashes covers only bank, country and account *name*, and a bank that names accounts after their holder gives all of a person's accounts the same one. EB rotates every account `uid` on re-authorisation, so without the hashes a no-IBAN account (typically a credit card) would get a new link and leave its ledger and card config behind. Links created before the hashes were captured get them **backfilled** during a normal sync via `GET /sessions/{id}` (`getSession` + `mapSessionDetails` — an EB-side lookup, no ASPSP allowance spent), so existing connections are protected before their first re-consent.
- **Preserved** on a match: the link `id` (stable across re-consent — everything downstream keys on it), `accountRole`, `linkedFinancialAccountId`, `customName`, and all card-cycle config. Refreshed from the bank: `accountUid`, `identificationHash`, `iban`, `name`, `currency`. `identificationHashes` is **merged** as the deduped union of the stored and freshly mapped sets, so a hash the bank stops advertising still identifies the account later.
- **Backfill-cursor clearing**: a matched link gets `syncCursor.backfilledThrough` cleared, which forces the next sync to re-run the full deep backfill. Rationale: deep transaction history is only served inside the ASPSP's ~1h "fresh session" window right after consent (afterwards most cap at ~90 days), and re-consent is exactly inside that window — so renewing consent also **deepens** an already-connected account's history. The dedup merge absorbs the overlap.
- Accounts the new consent leaves out (people choose them at the bank) move to `BankConnection.formerAccounts`: not synced or counted anywhere, and listed in Settings as left out. They stay candidates for matching, so a later consent that includes one brings it back with its id, settings, ledger and Split links. Disconnecting removes them and their ledgers too (`teardownBankConnection`).
- Brand-new accounts get a fresh uuid link with the mapper-inferred role.

### Disconnect

`detachBankConnection` in `src/lib/db/bank-connections.ts` reads the current connection and secret, then removes both, the sync history and the current and former accounts’ ledgers and transaction categories in one transaction. Other connections, shop rules, cash accounts, balance snapshots and Split entries stay.

After commit, `teardownBankConnection` stops queued money alerts. `disconnectBankConnection` publishes the affected tags before waiting for the bank. Start fresh and account deletion collect distinct session ids in their respective transactions and call `revokeRemovedSessions` after commit. Each provider DELETE has an eight-second fetch deadline (`ebFetch` in `src/lib/bank/client.ts`). Missing sessions, pending authorizations or provider failures can leave revocation unconfirmed. Settings or the signed-out deletion receipt tells the user to check access at the bank. Deleted local sessions cannot be used to retry. New secret writes require the connection to still exist.

## 6. Sync engine

`runSync(userId, connectionId, trigger, opts, now)` in `src/lib/bank/sync.ts`. Triggers: `'callback-backfill' | 'scheduled' | 'manual'` (`BankSyncTrigger`). The process-wide `inFlight` map serializes runs per connection. A new consent reserves its own backfill before yielding and waits for any older refresh to settle, even on failure. Manual and scheduled requests join the latest reserved run. A queued backfill rechecks `expectedConsentGrantedAt` before fetching. Excluded links (`isExcluded`) are skipped. Each account is synced inside its own try/catch, so one failing account/bank never breaks the others.

`commitBankDelivery` in `src/lib/db/bank-transactions.ts` checks the current owner, consent timestamp, included link, bank uid and currency, then reconciles against the latest ledger in the same SQLite transaction. Household copies recheck both links and their shared identity. `saveBankBalanceSnapshot` and `appendBankSyncRun` also check that the original consent still exists. A discarded primary delivery reports `ACCOUNT_CHANGED`.

`beginDelivery` in `src/lib/bank/delivery-order.ts` orders overlapping fetches by first booked request in this server process. Once a later fetch commits to a particular ledger, even an empty one, an older fetch cannot overwrite it through household sharing. This uses request order, since the bank supplies no sequence number. The marks are discarded when all deliveries finish.

### Identity backfill & session-status check

Before fetching any account, the run makes **one conditional `GET /sessions/{id}` call** — only when some non-excluded link is missing either its singular `identificationHash` or a non-empty `identificationHashes` set. That lookup is Enable Banking-side (no ASPSP allowance), and it converges: a link whose session entry carries no plural array is stored with `identificationHashes = [identificationHash]`, so the guard stops firing and steady state costs zero extra calls. A failure here is logged and ignored — the sync proceeds and the backfill retries next run.

The same response carries the session's own `status`, so the run reads it for free via `terminalSessionStatus` (`mappers.ts`, pure): `REVOKED` → connection `revoked`, `EXPIRED`/`CLOSED`/`CANCELLED` → `expired`, anything else (including an enum value we don't know) → no action. On a terminal status the run stops immediately with `error: 'EXPIRED_SESSION'` and `nextSyncDueAt` cleared, exactly as an explicit terminal-session error from a data call would — the user gets the reconnect banner without burning a bank fetch on a dead consent first. This is **opportunistic**: it only happens on runs where the identity-backfill lookup already fires, never as an extra request.

### Backfill vs incremental

The mode is decided per link by `syncCursor.backfilledThrough`:

| | Backfill (cursor unset) | Incremental (cursor set) |
|---|---|---|
| Window | `today − BACKFILL_DAYS` (**730 days**) → today | `lastBookingDate − INCREMENTAL_OVERLAP_DAYS` (**3 days**) → today, stretched back to re-cover stored pendings |
| Strategy param | `longest` | `default` |
| When | First sync after consent (runs inside the fresh-session window) and after a reconnect clears the cursor | Every subsequent sync |

`strategy: 'longest'` fetches from the earliest available transaction without erroring on unavailable periods, so actual depth is ASPSP-dependent; 730 days is a floor request, not a guarantee. Raising `BACKFILL_DAYS` only affects future backfills — an already-backfilled link must be **reconnected** to deepen (section 5). Both booked and pending fetches use `fetchAllAccountTransactionPages` (`src/lib/bank/transaction-pagination.ts`), which returns one array of mapped rows per response page so repeated deliveries can be collapsed (see Dedup); `fetchAllAccountTransactions` wraps it as a flat list with rows repeated across pages collapsed. The helper buffers a complete result set, passes `continuation_key` through unchanged, rejects repeated tokens, and permits at most 50 pages. Page 50 succeeds only if no continuation remains. Every page must be an object with a `transactions` array and an absent, null, or string continuation key; an empty string also ends pagination. Optional transaction fields retain the mapper's tolerant handling. Invalid envelopes, cycles, or truncation raise a redacted `BAD_RESPONSE` without tokens or response bodies. An incomplete booked fetch writes no transactions, advances no link cursor, and fans out no data; the account records a failure and uses the existing transient retry backoff.

An incremental window is **stretched back to cover any stored pending row** (bounded by `PENDING_RECONCILE_LOOKBACK_DAYS` = **45 days**, sized above a card's ~30-day authorization hold) so a slow-settling pending is always re-fetched and reconciled — otherwise, with only a 3-day overlap, a pending that took longer to book would fall out of the window before its booked twin appeared and strand as a phantom. Pending reconciliation (pruning) happens in the dedup merge below.

Configured credit cards also refresh the latest closed statement plus the open cycle. `creditCardRefreshFloor(today, statementDay, overrides?)` (`sync.ts`) extends the window to the previous statement close, capped at 90 days; cash/savings accounts retain their existing window. This lets a normal refresh recover missed rows still available from the bank without a reconnect.

### Pending (PDNG) fetch

Whether the plain transactions endpoint also returns pending rows is bank-dependent (Nordea includes them; others return booked rows only), so each per-link sync in `doRunSync` (`sync.ts`) runs a **second paginated fetch** over the same window with `transaction_status=PDNG` (`strategy: 'default'`), buffered separately and added to the incoming batch only after every pending page succeeds. A pending row delivered by both requests is collapsed to one delivery before the merge (see Dedup). Gating (`shouldFetchPending` in `sync.ts`, pure): attended runs (`psuIp` present — manual refresh, callback backfill) always fetch pending; unattended (scheduled) runs only on the link's **first sync of the UTC day**, keeping unattended transactions-endpoint calls at ≤4/day/account (3 scheduled booked + 1 PDNG) under the PSD2 Art. 36(5) allowance. The PDNG fetch is **fully non-fatal**: a failure (including a malformed page, repeated token, or page-limit truncation) discards the entire pending batch, logs a warning, and sets `pendingFetchOk: false` in the audit; the run continues booked-only and — critically — passes **no prune window** to the merge (see Dedup). Per-account audit gains `pendingFetched` (row count) and `pendingFetchOk`; both absent when the gate skipped the fetch. `pendingFetched` is set only for a complete fetch and counts the raw PDNG rows, before collapsing. A valid, complete empty result is authoritative and still prunes stale in-window holds. Shared-account fan-out receives the same complete batches and pruning decision.

Per-bank reality (live probe, 2026-07-28): **Nordea** serves PDNG rows — `entry_reference` may survive booking or change, `booking_date`/`value_date` null, `transaction_date` = the purchase date. **S-Pankki** serves no pending rows under any status (PDNG/HOLD/SCHD/OTHR, with or without date filters) even while its own app shows "Reserved amount" entries — nothing app-side can surface them.

### Transaction dates

`mapTransactions` (`mappers.ts`) sets a row's `bookingDate` from `booking_date || value_date || transaction_date || <sync day>` (the sync day is the **server-local** date, `localDateOf`, like snapshot months and as-of dates — the UTC date would put a just-after-midnight row in the previous month) — the real transaction date beats "today", because some banks (OP, for card accounts) send **only** `transaction_date`, and every engine (billing cycles, retrospective, dedup, sync cursors) buckets by `bookingDate`. The **UI** instead shows the purchase date: `txDisplayDate(t)` (`src/lib/bank-utils.ts`) = `transactionDate ?? bookingDate` drives the ledger's primary date column, sort order, month grouping, and split prefill, and `bank-split-match` compares on it (Nordea/OP send `transaction_date` 0–4 days before booking; a PDNG row's purchase date is carried into `transactionDate` when it books — see Dedup). **S-Pankki sends no `transaction_date`/`value_date` at all** on booked rows, so its rows display their booking date (a card purchase made Friday shows the Monday it booked) — a bank-API limitation. Ledgers written before that fallback existed can carry a **degenerate collapse**: hundreds of rows share one `bookingDate` (the sync day) while their real dates live in `transactionDate`. `repairDegenerateBookingDates` (`src/lib/bank/repair-booking-dates.ts`, pure, unit-tested) self-heals this on every sync: it runs over the stored ledger right after load (primary path and fan-out), and any `bookingDate` group where ≥5 rows have a `transactionDate` more than 7 days older is rewritten to the rows' `transactionDate`s. Idempotent; synthetic dedup keys are unaffected (they exclude `bookingDate`).

### Dedup

`mergeTransactions` (`src/lib/bank/dedup.ts`, pure, unit-testable) merges incoming rows into the stored list by `dedupKey`:

- A **booked or pending** transaction with an `entry_reference` uses that reference as its base key. A stable reference permits in-place promotion; banks can also replace the reference on booking, requiring the promotion paths below.
- Reference-less rows (and `status: 'other'`) get a deterministic **synthetic key** (`syntheticDedupKey`): a djb2 hash over normalized amount, currency, counterparty, remittance info, and value date (booking date is excluded because pending rows often lack it).
- **Repeated references retain multiplicity**: rows sharing a base key receive stable occurrence slots (`#occ2`, etc.). Re-fetching two identical purchases retains two rows, not one or four. Booked/pending copies sharing a reference are paired by occurrence rather than added together. Distinct payloads in an already repeated-reference group match stored slots by status, booking date and content, preserving IDs even in a partial/reordered response. Truly indistinguishable bank rows cannot be individually identified (see [known gaps](known-gaps.md)).
- **Repeated deliveries collapse before the merge**: occurrence slots assume each real transaction is delivered once per run, but a bank can deliver one row twice (a pending row in both the plain and PDNG responses; a booked row repeated across a page boundary). `collapseRepeatedDeliveries` (`src/lib/bank/dedup.ts`) groups rows by identity (base key + status + booking day + amount + currency + normalized counterparty/remittance text) and keeps, per group, the **maximum count within any single page or request**, not the sum. `doRunSync` collapses the booked and PDNG pages together; the dropped count is recorded per-account as `duplicatesCollapsed` (set only when > 0) and logged as ` dup=N` in the verbose per-account line.
- **Disproved occurrence slots are removed**: `mergeTransactions` drops a stored `#occN` row when the fetch reported that exact transaction (same identity group) but no incoming copy claimed the slot, so the stored count exceeded the bank's. Base (unsuffixed) keys and groups the fetch did not report are untouched, so this needs no prune window. The drops count in `removed` (recorded as `txRemoved`).
- **Row identity and dates survive refreshes**: a same-key refresh preserves the stored row's `id` (a `SplitExpenseBankLink.txId` references it — rotating ids would orphan explicit split links) and coalesces `transactionDate`/`valueDate` from the prior row when the incoming row lacks them (the mapper always sets the keys, possibly `undefined`, so a plain spread would wipe them). A **booked row is never downgraded** back to pending by a same-key PDNG twin (banks can report both statuses for one ref while a booking is in flight).
- **Pending → booked promotion**: an incoming booked row with a real reference supersedes an earlier synthetic-keyed pending row with the same content, preserving `id`/`firstSeenAt` and carrying `transactionDate` (falling back to the pending's `bookingDate`, i.e. the purchase date).
- **Fuzzy pending → booked promotion**: a booked row that matched no exact key is matched against stored pendings by amount+currency with the pending dated within `[booked − PENDING_BOOKING_MATCH_MAX_LAG_DAYS (7), booked + PENDING_BOOKING_MATCH_MAX_LEAD_DAYS (1)]` — one-to-one greedy, name-affinity preferred, nearest date as tie-break, and never a pending the same fetch still reports. This catches banks that rewrite the reference/counterparty on booking, preserving `id`/`firstSeenAt` and carrying the purchase date into `transactionDate`.
- **Stale-pending pruning** (`mergeTransactions(..., window)`): a fetch that asked for pendings returns the bank's authoritative view of `[fromDate, today]`, so any stored **pending** row inside it that the fetch did not corroborate has booked-under-another-key or been cancelled and is **pruned**. Booked rows and rows outside the window are never touched. The `window` is passed **only when the PDNG fetch ran and succeeded** — a booked-only fetch must not prune pendings it never asked about (and a failed/partial fetch skips the write entirely). The removed count is logged and recorded per-account (`txRemoved`).
- The merge is idempotent for stable transaction identities; provider reference changes require the guard below.

### Booked-reference safeguards

`hasTransactionReferenceDrift` (`src/lib/bank/reference-drift.ts`) checks complete
fetched pages before `mergeTransactions`, both for the primary link and each
shared-account sibling. A stored booked reference must disappear from the incoming
set and a new booked reference must appear in the same account/window with the
same full booking date, integer-cent amount, currency and every mapped optional
transaction detail. At least one counterparty, remittance or structured reference
field must contain text. Pending promotion and two purchases whose distinct
references both remain present are unaffected. No amount/date-only merge occurs.

A suspected replacement aborts that link’s import before ledger, balance, anchor,
last-success timestamp or cursor writes. Other accounts can proceed. Only the
PII-free `TRANSACTION_REFERENCE_CHANGED` code enters run/connection metadata;
Bank, Settings, Home and Overview explain that saved data was preserved and review
is needed. A sibling-only detection preserves the sibling’s data and records its
warning; if that warning cannot be saved, the initiating run reports a partial/error
result with the same code. Ordinary syncs and consent renewal retain the connection
warning: success elsewhere is not evidence of a completed review.

This is detection, not historical repair. Changed payloads, sparse rows without
identifying text, and duplicates already stored are outside the guard. A missing
old reference can also reflect an incomplete bank-side result rather than a real
replacement. Review affected history against authoritative bank records before
any maintenance; preserve transaction IDs used by Split links, and clear the
connection’s review marker only after resolving the finding. There is no automatic
merge or user-facing dismiss/repair action.

### Balances & auto-anchoring

After transactions, `mapBalances` in `src/lib/bank/mappers.ts` accepts finite decimal amounts
(including zero) with an explicit supported currency. It retains the bank's calendar day
from valid ISO dates and datetimes. `applyLinkBalances` considers only the link's currency
before applying balance-type priority. A miss preserves prior figures and `lastBalanceAt`.
A card with only an available balance may retain an older outstanding figure.

- **Deposit accounts** (`cash`/`savings`): `pickAnchorBalance` picks by priority `CLBD, ITBD, XPCD, OPBD, PRCD, ITAV` and updates the link's `lastBalance*` fields; `mapBalances` keeps the bank's `reference_date` as `referenceDate` when it is a valid `yyyy-MM-dd`. If the link has a `linkedFinancialAccountId`, `autoAnchorAccount` writes a **`source: 'bank-sync'` `BalanceSnapshot` for the current month** (unless the opening is only an estimate, below) whose `actualBalance` is the picked amount, plus the provenance fields `balanceType`, `balanceAsOf` and `monthStartBalance` (`bankSnapshotProvenance` in `src/lib/live-anchor.ts`; `BalanceSnapshot` in `src/types/index.ts`), and an `expectedBalance` so the snapshot records a variance. This is the keystone: `resolveAnchor` then starts the account's forecast from the real bank balance (see [projections-and-reconciliation.md](projections-and-reconciliation.md) §3).

  The provenance (`bankSnapshotProvenance`, computed from the balance and the ledger right after this sync's merge — booked + pending rows of every non-excluded cash/savings link anchoring that account, `getLinkedCashLedger`):
  - `balanceType` — the ISO 20022 type. Booked types (`ITBD`, `CLBD`, `OPBD`, `PRCD`) contain only booked rows; available/expected types (`ITAV`, `XPCD`, `CLAV`, `OPAV`, `FWAV`) also hold pending rows (and possibly a credit facility); anything else is treated as booked (`balanceBasis`).
  - `balanceAsOf` — `resolveBalanceAsOf`: the bank's `referenceDate` when present and not after the sync day, else the server-local sync day; an opening balance (`OPBD`/`OPAV`) is as of the end of the previous day.
  - `monthStartBalance` — the booked-basis balance at the start of the current month: the balance minus the month's booked rows through `balanceAsOf`, or, when the balance predates the month (e.g. last month's `CLBD`), plus the booked rows between `balanceAsOf` and the month start (`startOfMonthFromLive`). For an available/expected type the ledger's pending rows are subtracted first — **only when `balanceAsOf` is the sync day**, since the ledger's pending set is the sync day's. A **historical** available balance (as of an earlier day) has an opening that is only an estimate (`openingIsEstimate`): `autoAnchorAccount` then writes **no** snapshot and keeps the previous anchor (returns `false`), since holds that have booked since would be counted twice once the month's booked rows are added.

  `balanceAsOf` is used only at write time, to derive `monthStartBalance`. Consumers read the month-start balance O (`anchorMonthOpeningBalance`): the forecast starts an actualized month at O + every booked row of that month, the retrospective seeds from O, and the variance compares O with the planned opening (`expectedLiveBalance`) — mechanics in [projections-and-reconciliation.md](projections-and-reconciliation.md) §3, §7, §9. A legacy snapshot without provenance is read as a live booked balance as of the server-local date of its `createdAt`.
- **Cards**: see section 10.

`saveBankBalanceSnapshot` in `src/lib/db/reconciliation.ts` rechecks the bank link and cash
account inside the write transaction. A removed, reassigned or excluded link, changed
bank account UID, different currency or archived target prevents the snapshot write.

**Snapshot precedence is last-write-wins per entity/month** (`upsertSnapshot` in `src/lib/db/reconciliation.ts`): a bank sync supersedes the current month's prior snapshot (manual or an earlier sync), and a later manual reconciliation supersedes the bank value until the next sync (dropping the provenance fields). Bank sync only ever writes the **current** month, so historical manual reconciliations are never touched.

### Cross-user fan-out (shared/joint accounts)

Two household members can each hold their own consent to the **same underlying bank account** (e.g. a joint account) — EB explicitly supports this; each user gets their own connection, session, and account uid. The ASPSP's unattended allowance, however, is per *account* per provider, not per consent — so without coordination the two users would double the fetch count and each pull identical data.

The sync engine instead does **one fetch per underlying account per cycle, fanned out to every user's copy**:

- **Identity**: sibling *matching* uses `linksShareIdentity(a, b)` (`src/lib/bank/link-identity.ts`, pure) — either link's primary hash is among the other's hashes (section 5), falling back to `linkIdentityKey` equality (`identificationHash ?? iban ?? link.id`) when either side is a legacy link with none. So two members' links onto one joint account pair up even when the bank surfaced a different primary hash to each session, and accounts that only share their holder's name never do: a wrong pair would write one account's transactions into another's ledger. The scheduler's daily budget stays keyed by the single-valued `linkIdentityKey` (a set can't key a map, and the primary hash is stable enough per account that budget semantics for existing data are unchanged). A link with neither hash nor IBAN is a singleton group.
- **Fan-out** (`fanOutToSiblings` in `sync.ts`, runs on both scheduled and manual fetches): after a successful fetch of an identity-bearing link, all users' connections are scanned once per run for sibling links (different connection, shared identity and currency, not `isExcluded`, owning connection not currently syncing). Each sibling gets the **same mapped rows** merged into its own ledger through the normal `mergeTransactions` path (same window — dedup/pruning semantics identical; `dedupKey` is content-derived so it's valid across users), balance fields applied per the *sibling's own* `accountRole` (`applyLinkBalances`, pure), an `autoAnchorAccount` snapshot if the sibling is an anchored cash/savings link, its `syncCursor` advanced **without touching `backfilledThrough`** (a sibling's own deep backfill must still run on its own session), and `lastSyncedAt` stamped. Sibling cache tags fire through `safeUpdateTags`. Every sibling operation is isolated — a fan-out failure never fails the primary sync.
- **Skip-fetch when fresh**: on **scheduled** runs only, an account with a stable cross-user identity (`identificationHash` or IBAN) whose backfill is complete and whose `lastSyncedAt` is within `SCHEDULED_SYNC_INTERVAL_MS − SCHEDULER_TICK_MS` (`isLinkFresh`) is skipped entirely — 0 bank calls; the audit result is marked `skippedFresh`. Manual "Refresh now" never skips (the user asked for fresh data; attended calls are exempt from the limit anyway) — and its fan-out freshens the other user's copy too.

The copies share a row's `id` only when one sync wrote it to both; rows each member fetched alone (such as the first backfills) have an id per copy and the `dedupKey` in common. Code that compares rows across copies, like the "already split" labels, goes through `src/lib/bank/ledger-copies.ts` ([features.md](features.md) §1, Bank-transaction linking).

Net effect for a joint account: whichever user's sync fires first fetches; the other's copy is refreshed by fan-out and its own scheduled run costs nothing. Both users see ~8h-fresh data while the bank sees a single account's normal cadence.

### Run status, backoff, audit log

Aggregate `run.status` is `ok` (no per-account errors), `partial` (some), or `error` (all failed). Failure to persist a sibling reference-review warning also produces `partial`/`error` and a run-level code. An unresolved connection review marker can coexist with a later successful run; it is not cleared by that run. `nextSyncDueAt` scheduling after a run:

| Outcome | Next sync due |
|---|---|
| Any `EXPIRED_SESSION` | `undefined` — paused until reconnect; connection `status` → `'expired'` |
| Any `RATE_LIMITED` | now + `RATE_LIMIT_BACKOFF_MS` (**6h**) |
| Any transient/bad-response | now + `TRANSIENT_BACKOFF_MS` (**1h**) |
| Clean or other non-expiry failure (including `AUTH_FAILED`) | now + `SCHEDULED_SYNC_INTERVAL_MS` (24h / `MAX_SCHEDULED_FETCHES_PER_DAY` = **~8h**) |

`consecutiveSyncFailures` increments on any non-`ok` run and resets to 0 on a clean one (`nextConsecutiveSyncFailures` in `src/lib/bank-utils.ts`). Non-expiry failures keep `status: 'active'` so the scheduler keeps retrying.

Runs for the current consent are appended to the **audit log** (`appendBankSyncRun`, `src/lib/db/bank-sync-runs.ts`), capped at the **50** most recent per connection (`MAX_SYNC_RUNS`), newest first. Entries carry codes/counts/date ranges only — never PII. A completed refresh logs a concise summary (`logSyncSummary`); verbose mode adds per-account detail.

## 7. Scheduler

`startBankScheduler()` (`src/lib/bank/scheduler.ts`) is started once from `src/instrumentation.ts` `register()` — **Node runtime only** (`NEXT_RUNTIME === 'nodejs'`), after installing the timestamped console. It is a no-op when already started or when the feature is unconfigured.

- **Cadence**: one `setInterval` tick every `SCHEDULER_TICK_MS = 30 min` (plus a first tick 15s after boot). A tick collects all users' `active` connections whose persisted `nextSyncDueAt` has passed (a process restart delays a sync by at most one tick), then runs them **least-recently-synced first** (`orderRunnableConnections`, pure/exported) so iteration order never systematically starves one household member. Before each run the tick rechecks due time, consent, included accounts and remaining budget. A tick joining a manual or callback run does not count it as a new scheduled fetch.
- **Rate limits**: the documented ASPSP allowance is ~`PER_ACCOUNT_DAILY_LIMIT = 4` *unattended* fetches/day per account — attended calls (manual "Refresh now", which sends the requester's IP as PSU headers) are exempt. The scheduler budgets `MAX_SCHEDULED_FETCHES_PER_DAY = 3` per **underlying account** — the in-memory counter (reset each UTC day) is keyed by `linkIdentityKey`, not the per-user link id, so two users' links onto the same joint account draw from one shared counter. `RESERVED_RETRY_FETCHES = 1` stays as headroom for unattended retry re-runs (the 1h transient backoff). Only accounts a run **actually fetched** draw budget (`skippedFresh` costs nothing), and a connection is budget-skipped only when an account that still *needs* a fetch has no budget left. Manual "Refresh now" (`refreshBankConnection` action) additionally enforces `MIN_MANUAL_REFRESH_INTERVAL_MS = 5 min` since the last sync.
- **Cache freshness**: background `safeUpdateTags` queues tags in the process-wide change journal. Visible authenticated windows receive a scoped notification and run `synchronizeDataChanges` before refetching; this expires the queued tags in request scope. `cacheLife('synced')` (stale 60s / revalidate 300s / expire 3600s) remains the fallback when live synchronization is unavailable. Transport and authorization are defined in [architecture.md](architecture.md) §13. Never give a background-mutated read the `indefinite` profile.

## 8. Data model & storage

All rows are per-user (`userId` key) JSON documents in the SQLCipher DB (table map in [the storage reference](storage-reference.md#finance-tables-sqliteschemafinancets)):

| Table | Contents | DB module |
|---|---|---|
| `bank_connection` | `BankConnection` with `linkedAccounts[]` (and `formerAccounts[]`, section 5) embedded | `src/lib/db/bank-connections.ts` |
| `bank_session_secret` | `BankSessionSecret` (`state`, `authorizationId`, live `sessionId`) — **uncached, never logged**, read only by the action/sync layers | `src/lib/db/bank-connections.ts` |
| `bank_transaction` | Full deduped `BankTransaction[]` for one linked account, one row each in list order; `writeBankTransactions` replaces the list atomically | `src/lib/db/bank-transactions.ts` |
| `bank_sync_run` | Capped list of `BankSyncRun` (newest first, 50) | `src/lib/db/bank-sync-runs.ts` |

Types live in `src/types/index.ts` (`BankConnection`, `BankAccountLink`, `BankSessionSecret`, `BankTransaction`, `BankSyncRun`, and the status/role/trigger unions). `BankConnectionStatus` is `pending | active | expired | error | revoked`.

**Cache tags** (invalidated by the actions; used by `src/lib/db/cached.ts`, all bank reads on `cacheLife('synced')`):

- `user:{userId}:bank-connections`
- `user:{userId}:bank-connection:{connectionId}`
- `user:{userId}:bank-connection:{connectionId}:runs`
- `user:{userId}:bank-account:{linkedAccountId}:transactions`
- plus `user:{userId}:reconciliation` when an anchor snapshot is written and `user:{userId}:accounts` around connect/link changes.

Each DB write is one transaction, but a sync reads, calls the bank and then writes; the per-connection in-process lock in `sync.ts` is what serializes that sequence (single-node assumption).

## 9. Account links (`BankAccountLink`)

One link per real bank account, embedded in its connection. `id` is Sampolio's uuid and stays stable across re-consent. Settings autosaves the ordinary link fields through `updateBankAccountLink`. The statement closing-date editor has its own Save and clear actions.

Each bank account queues its own edits. `AccountLinkRow` keeps a newer name draft during
refresh and offers Retry for failed fields. The picker lists active cash accounts in
the bank account’s currency. A linked account that disappeared, was archived or uses
another currency can be unlinked or replaced. A failed read offers Retry and leaves
the previous data on screen.

`patchBankAccountLink` checks the current link and applies only submitted fields in
one transaction. New targets, role changes with a target and re-enabled mappings
require an owned, active cash account in the same currency. For cards, saving the
due day suggests a closing day via `suggestStatementDay` only when the stored day
is blank and the patch omits it. Explicit clears still work.

The sync worker supplies its starting connection to `updateBankConnection`. A changed
consent grant time prevents that update. `mergeSyncLinks` applies bank observations and
cursor changes to matching links in the current list, preserving user settings and
ignoring excluded links. Older observations cannot replace a newer balance. See
[known-gaps.md](known-gaps.md) for limits on overlapping operations.

| Field | Meaning |
|---|---|
| `accountRole` | `cash` \| `credit-card` \| `savings` \| `other` — initially inferred from the bank's `cash_account_type`/product (`inferAccountRole` in `mappers.ts`) |
| `linkedFinancialAccountId` | cash/savings: the `FinancialAccount` this balance **anchors**; credit-card: the cash account the bill is **paid from** |
| `customName` | User display name; wins over the bank-provided `name` |
| `isExcluded` | Opt this real account out of syncing and all modeling |
| `statementDay`, `paymentDueDay` | Card cycle config (1–31; AIS rarely exposes these, so they're manual) |
| `statementCloseOverrides` | Optional map from statement month (`YYYY-MM`) to its actual closing date in that month. Clearing an entry restores the usual closing day. |
| `expectedMonthlySpend` | Forecast buffer per cycle for untracked card spend; only its pro-rata share of the not-yet-elapsed days applies to the current open cycle |
| `creditLimit` | Editable, but auto-derived on sync when the bank exposes both card balances |
| `manualCreditLimit` | User-entered fallback limit ("Credit limit" in the panel) for banks that never report one (OP); feeds `effectiveCardNumbers` |

Sync-maintained fields: `lastBalance`/`lastBalanceType`/`lastBalanceAt`, `outstanding`, `availableCredit`, `syncCursor { lastBookingDate, lastSeenEntryRefs, backfilledThrough }`, and the account's Enable Banking identity — `accountUid` plus `identificationHash` (the primary) and `identificationHashes` (every basis the bank hashes; absent on links predating the capture, backfilled on the next sync — see sections 5 and 6). An enabled cash/savings mapping sets the target account’s `bankSyncEnabled` flag in the same transaction. Actual sync selection uses the link.

## 10. Credit cards

Most banks return two real-time card balances: **`ITBD`** (booked; negative = owed) and **`ITAV`** (available to spend). `pickCardBalances` (`mappers.ts`) picks by priority — booked from `ITBD, CLBD, OPBD, PRCD`, available from `ITAV, XPCD, CLAV, FWAV` — with one reinterpretation: **OP returns exactly one balance, a NEGATIVE `ITAV`**, which is semantically the booked/owed amount mislabeled as "available", so a lone negative available is returned as the booked balance (no available). The sync (`applyLinkBalances`, pure) derives:

- `outstanding = max(0, -booked)`
- `creditLimit = available + outstanding` (when both are present)
- booked-found-but-no-available **clears** `availableCredit`/`creditLimit` on the link (drops any stale pre-fix value); a fetch that finds no usable balance at all preserves priors (a transient miss never blanks a known balance).

Display and net worth go through **`effectiveCardNumbers(link)`** (`src/lib/bank-utils.ts`, pure): `outstanding` falls back to a negative `lastBalance`, `creditLimit` falls back to the user's `manualCreditLimit`, `availableCredit` is derived (`max(0, limit − outstanding)`) when the bank didn't report it, and a stored negative `availableCredit` is treated as unknown. Used by the `/bank` card summary, the Settings panel summary, and `getCardLiabilities`.

**Card billing** is the pure engine `computeCardBilling` (`src/lib/bank/card-billing.ts`, unit-tested). Given `statementDay` + `paymentDueDay` + the card's transactions it produces dated `CardBill`s: a **firm bill** (`basis: 'statement'`) for the most recent closed statement (spend in the `(prevClose, close]` cycle, or `lastStatementBalance` when known; due on the next `paymentDueDay` after the nominal close). It **also** emits the **previous** closed statement's bill (derived from its `cycleSpend` only — `lastStatementBalance` applies only to the newest close, never the previous one) while that bill's due month is still current or future (`yearMonthOf(prevDue) >= yearMonthOf(now)`), ordered first in `bills[]`; this keeps the current month's already-due bill from vanishing mid-month when `now` crosses the statement day, and it ages out on its own once its due month is in the past. Then a **blended open-cycle bill** (`basis: 'open-cycle'`, unconditional): actual booked+pending spend so far (`actualToDate`) blended toward the caller-supplied `openCycleForecast` (tagged card items for the cycle's spend month + `expectedMonthlySpend`). Only the *still-unspent* part of the forecast — `max(0, openCycleForecast − actualToDate)` — is added, scaled by the fraction of the cycle still ahead, so real transactions drive the next bill, the estimate only fills the not-yet-elapsed remainder and decays to zero at close, and once actuals reach the expected total nothing extra is stacked on. `getOpenCycleMonths(statementDay, paymentDueDay, now?, overrides?)` exposes the open cycle's due/spend months so callers can compute the forecast. Without cycle config it reports only the outstanding, no bills. `transactionsForCycle(transactions, closeYmd, statementDay?, overrides?)` returns the rows booked in `(previous effective close, close]`, clamping month-end close days consistently with billing — used to drill a bill into its purchases (`getCardStatementBreakdownForAccount`; for the open cycle the drill-down total is `actualToDate`, matching the net spend it lists). `suggestStatementDay(dueDay, STATEMENT_GRACE_DAYS = 18)` proposes a close day from the due day in the Settings UI.

**Cycle boundaries and amounts.** A saved closing date ends one cycle and starts the next. The due date follows the usual payment schedule. `setCardStatementCloseOverride` edits one month in a transaction. Sync and re-consent preserve the latest saved dates on a matched link. Closed statements include booked rows only; the open cycle includes booked and pending rows. Legacy callers that omit status are treated as booked. Dates are compared by calendar day, including full ISO timestamps on the closing day, and cycle totals use integer cents. The drill-down applies the same status and calendar boundaries, including statement days 29–31 across short months.

**Cycle spend counts purchases, never card payments.** `cycleSpend` sums purchases (debits) net of merchant refunds (credits with a merchant identity), but skips card **payments/settlements** — the credit that pays down a prior statement. `isCardPayment(t)` classifies a *credit* (positive amount) as a payment when its `bankTransactionCode` matches a settlement keyword (`suoritus`, `payment`, `autopay`, `direct debit`, …), **or** its `counterpartyName` matches the same keywords while carrying no `merchantCategoryCode` (OP reports settlements as a credit named "Suoritus" with no code; the MCC guard keeps merchant refunds from processors named e.g. "…Payments…" in the net), **or** it is a "bare" credit with no `counterpartyName` and no `merchantCategoryCode` (a bank-to-card transfer). Erring toward "payment" for an ambiguous credit only over-estimates the bill slightly (the safe direction); mistaking a payment for a refund would zero out the whole cycle. All three callers (`computeCardBillTransfersForAccount`, `getCardLiabilities`, `getCardStatementBreakdownForAccount`) pass transactions through `toCardTxn(t)`, which carries the fields `isCardPayment` needs.

**Assigning an expense.** `canBillCard` in `src/lib/bank/card-assignment.ts` requires a
non-excluded card with both cycle days, linked to the active cash account in the
same currency. An expired consent can still supply local settings. The picker
and new or changed payment assignments follow this rule. Changing the link later
can leave a previously saved assignment unresolved. Cashflow offers **Review
payment** to choose a configured card or cash explicitly. A statement may
already include the purchase, so the app keeps its saved assignment until edited.

Where bills flow (details in [projections-and-reconciliation.md](projections-and-reconciliation.md)):

- **Cashflow**: `computeCardBillTransfersForAccount` (`src/lib/projection-inputs.ts`) injects statement + open-cycle + forecast bills as read-only `credit-card` expense lines into the paying account's projection (`CardBillTransfer`, 9th param of `calculateProjection`); expenses tagged `paidByCardLinkId` are moved out of direct cash into the bill.
- **Net worth** — `getCardLiabilities` (`src/lib/actions/bank.ts`) returns the current
  debt and its shares by cycle for each non-excluded card with an outstanding balance.
  `computeCardLiability` in `card-billing.ts` runs the billing engine without forecast
  spend. For a reported balance, only booked purchases and refunds count. The fallback
  estimate includes pending open-cycle spending. It assigns cents to the newest cycles
  first, assuming older purchases are repaid first. Unknown balances beyond the known
  cycles remain unallocated. See [projections-and-reconciliation.md](projections-and-reconciliation.md)
  §8 for how projected payments reduce the liability. Entering the same card as a Debt
  counts it twice.

- **Retrospective drill-down (past months)**: the retrospective collapses a month's opaque cash-side bill-payment debit into one `source: 'credit-card'` "Card: X" line (`itemId` = the card link id) by matching the account's cash debits against the card's booked settlement credits (`bookedCardPaymentCredits`) — same currency, exact cents and booking dates within ±4 days (`matchCardPayments`, `src/lib/bank/card-payment-match.ts`, pure; credit sources gathered by `getCardPaymentSourcesForAccount` in `projection-inputs.ts`). `getCardStatementBreakdownForAccount` has a matching **past-month fallback**: when no `computeCardBilling` bill lands in the requested month, it reruns the same cash-debit matcher for that month (the card-side credit often books 1–2 days later, possibly in the next month, so it never buckets by credit month), and returns the purchases and refunds of the cycle the latest matched payment settled — so the Sankey/treemap expand past-month card payments exactly like forecast bills. Both paths use `matchCardPaymentsWithFingerprints`: exact matches act as SEEDS that teach the card's cash-side fingerprint (currency + normalized counterparty + first remittance line — stable per e-invoicing agreement; seeds must be ≥ €50 and a fingerprint learned for two cards is dropped), and older debits with the same fingerprint are tagged even when the bank no longer serves their settlement credits (Nordea serves only ~1–2 months of card history). Seeds are gathered from ALL booked cash debits including the current/anchor month. Hard limit: a billing identity that changed (new counterparty/reference) before the card's served history begins can never seed, so those months stay unattributed; a fingerprint-tagged month whose card ledger lacks the cycle's purchases gets the collapsed line but no drill-down (the breakdown action emits nothing empty).

The backfilled transaction history of cash/savings links also powers the cashflow **retrospective** (`calculateRetrospective`, `src/lib/retrospective.ts`, up to 24 months back) and **anchor-month actualization**: `getCurrentMonthActualsForAccount` (`src/lib/projection-inputs.ts`) feeds the anchor month's booked transactions into `calculateProjection` so the forecast reconciles against what's already cleared instead of double-counting it on top of the live synced anchor balance — see [projections-and-reconciliation.md](projections-and-reconciliation.md) §7.

## 11. UI surfaces

The Bank title, sticky account switcher and separate ledger search use the shared
material rails; chips, balances, transactions and link forms stay filled. Bank and
account rows constrain their own horizontal scrolling, with 44px bank buttons and
explicit pressed selection states; they must not widen the page. Sticky
offsets and appearance fallbacks follow [architecture.md](architecture.md) §17.

- **`/bank`** (`src/app/(dashboard)/bank/page.tsx`): Transactions, Spending and Subscriptions — [spending.md](spending.md) §2. **Refresh** calls `refreshBankConnection` for every connection in turn; A recent request produces a wait notice. A successful ledger refresh with a missing balance reports that gap in both Bank and Settings. The account summary shows a status only when something needs attention, with **Renew connection** when the consent is ending.
- **Settings → Accounts & Banking** (`src/components/bank/bank-connections-panel.tsx`): connect (ASPSP picker via `listBankAspsps`), reconnect, "Refresh now", disconnect, sync-run history, and the local link settings and statement closing-date editor of section 9. Deep-link: `/settings?tab=banking` (the `/bank` page and Overview banner both link there).
- **Overview and Home**: the same consent-renewal / sync-failing attention banner (`src/components/bank/bank-attention-banner.tsx`, shared by `BannerStack` and `HomeDashboard`), driven by `getBankConnectionsNeedingAttention`; its action button routes to `/bank`, where the "Renew consent" button lives.
- Cashflow `credit-card` and `bank-actual` lines deep-link to `/bank`.

Bank and Settings use `describeBankAccountSync` in `src/lib/bank-sync-display.ts` to show the
account sync time (`lastSyncedAt`) and balance fetch time (`lastBalanceAt`). Matching
times appear once. Missing or undated balances are labeled. The fetch timestamp
does not establish the bank’s reference day or when each card figure changed.
A partial/error connection attempt uses `lastSyncAt`
separately (`getLatestNonSuccessfulAttempt`), since one account can fail while others
succeed. Settings also separates connection attempts from account success timestamps.
Manual and background sync notifications refresh the page and connection panel;
unsaved account-name drafts survive those refreshes. A successful sync only describes
the data supplied by the bank API; a transaction visible in the bank app can still be
absent from that feed.

## 12. Logging & privacy

- **IBANs are never logged** and always masked in the UI via `maskIban` (`src/lib/bank-utils.ts`): `FI••••1234`.
- Default logging uses `redactBankError` (`client.ts`) — error **codes** only (`BankApiError.code`/`apiCode`/HTTP status); for non-bank errors only the error name, since messages may carry PII. Persisted fields (`lastError`, run results) store codes only.
- `describeBankError` appends the API's `detail` body (truncated) and is used **only** under `BANK_SYNC_VERBOSE` — never persisted.
- The REST client never logs request bodies, tokens, or amounts. The session-secret file is read by an uncached accessor and never logged.
- All server logs carry an ISO-timestamp prefix (`installTimestampedConsole` in `src/lib/server-logger.ts`, installed from `instrumentation.ts`). Sync logs are prefixed `[bank-sync]`, scheduler logs `[bank-scheduler]`.

## 13. Troubleshooting

For a bank outage or scheduled maintenance, check the ASPSP status page in the
[Enable Banking control panel](https://enablebanking.com/docs/api/control-panel/#aspsp-status). Its reported-disruptions
view separates ongoing, planned, and historical incidents; see the
[platform update](https://enablebanking.com/blog/2026/09/09/changelog-august-2026).
Sampolio uses the hosted REST API, so aggregation-core connector releases are
provider-side updates, not an application SDK dependency to upgrade. The RSA
application credential is distinct from the provider's bank-facing PSD2
certificates; do not change JWT signing to follow core cryptographic enum changes.

Provider mapping changes can still affect stored data. The booked-reference guard
(section 6) preserves the affected account when the reference changes but the
payload still matches exactly. It does not migrate historical identities or
merge duplicates already stored. Assess affected-bank history before manual
maintenance; do not merge booked rows by amount/date alone or force a reconnect
as a generic cure. Account identification hash sets support matching when an
additional identification basis, such as an IBAN, appears.

| Symptom | Cause | Fix / where to look |
|---|---|---|
| Settings shows "not configured", no Connect button works | One of the three `ENABLE_BANKING_*` env vars missing — `getBankConfig()` returns null | Set the env vars ([operations.md](operations.md)); scheduler logs `[bank-scheduler] Enable Banking not configured — scheduler idle` |
| Bank data needs review / `TRANSACTION_REFERENCE_CHANGED` | A complete fetch contains a suspected booked-reference replacement | The affected account is preserved. Review history before maintenance; ordinary syncs/reconnect do not clear the warning. See section 6. |
| Syncs stopped; connection shows expired or revoked; Overview/Home banner | Consent past `consentExpiresAt`, bank returned `EXPIRED_SESSION`/`CLOSED_SESSION`/`REVOKED_SESSION`, or the session status read during the identity backfill was terminal (section 6) — `nextSyncDueAt` is cleared, scheduler skips it | User must **Reconnect**/"Renew consent" (`/bank` or Settings → Accounts & Banking); renewal keeps all links/config |
| Consent granted for a shorter or longer period than expected | We request `min(bank max, 365d)` from `GET /aspsps` `maximum_consent_validity`, falling back to 180d when that lookup fails or the bank publishes none — and the bank may still grant less than asked | Compare "consent valid until" with the "· bank max Nd" note on the same line in Settings → Accounts & Banking; the granted `access.valid_until` is always authoritative. A stale cached ASPSP list clears after `ASPSP_INFO_CACHE_TTL_MS` (6h) or a restart |
| "Just refreshed — please wait a few minutes" on Refresh now / `/bank`'s Refresh | `MIN_MANUAL_REFRESH_INTERVAL_MS` (5 min) since `lastSyncAt` not yet elapsed | Wait; the scheduled sync also runs every ~8h |
| Sync run says `BAD_RESPONSE` during transaction fetching | Malformed JSON/envelope, repeated continuation token, or more than 50 pages needed | Stored transactions and the failed link's cursor remain unchanged; inspect provider status and response shape without logging tokens or financial data. Persistent page-limit failures need a separately designed windowed backfill, not a success marker on truncated data |
| Audit shows `pendingFetchOk: false` while booked sync succeeds | Pending request failed or its page chain was incomplete | Expected nonfatal behavior: partial pending rows are discarded and existing holds are not pruned, including on shared accounts |
| Sync run says `RATE_LIMITED` | ASPSP 429 / `ASPSP_RATE_LIMIT_EXCEEDED` | Automatic 6h backoff; scheduled budget is 3/day per **underlying account** (shared across users' links via `linkIdentityKey`); manual refreshes are attended and exempt |
| Joint account synced by two users: one user's sync-run log shows `skippedFresh` / no new fetch | Cross-user fan-out — the other user's sync already fetched this cycle and wrote both copies (section 6) | Expected; data is current. A manual Refresh now always fetches |
| An account is gone after renewing the consent | It wasn't selected at the bank this time; Settings lists it as left out (`formerAccounts`, section 5) | Renew again and select it: settings and history come back |
| Account connected but still shows its manual/starting balance | No sync has written a current-month `bank-sync` snapshot yet, or the link has no `linkedFinancialAccountId` | Set the linked account in Settings; run Refresh now; check the sync-run log |
| Bank data stays stale after a scheduled sync | Live stream or authenticated cache synchronization failed; `synced` cacheLife is the fallback | Check `/api/data-events` and `synchronizeDataChanges`; reconnect should refetch without a browser reload |
| Retrospective/history shallower than expected; raising `BACKFILL_DAYS` did nothing | Deep history is only served in the ~1h fresh-session window; `syncCursor.backfilledThrough` is already set | **Reconnect** the connection — `reconcileLinks` clears the cursor and the post-SCA sync re-runs the deep backfill |
| Sync run says `AUTH_FAILED` (generic 401/403) | Application authentication or access failed; this alone does not establish expired user consent | Check application credentials, JWT configuration, and access permissions; scheduling continues and repeated failures trigger the attention banner. Reconnect only when consent is explicitly expired or revoked |
| Connection failing repeatedly without expiring | Non-expiry error (e.g. persistent 400) — status stays `active`, `consecutiveSyncFailures` grows | Banner appears at 3 consecutive failures; set `BANK_SYNC_VERBOSE=1` to see the API's raw (unsanitized) error detail in the logs |
| Duplicate-looking transactions suspected | Same-content dupes are deduped by `entry_reference` / synthetic key (idempotent merge); a pending whose booked twin was rewritten (e.g. counterparty gains an `UNKNOWN*` prefix) is fuzzy-promoted (amount+currency+date window) or pruned once a pending-inclusive fetch re-covers it | Check `dedupKey`s in the ledger data; a lingering pending clears on the next PDNG-successful sync whose window includes it (within `PENDING_RECONCILE_LOOKBACK_DAYS`); see `src/lib/bank/dedup.ts` tests |
| No pending ("reserved") transactions for a bank; ledger dates lag the bank app by 1–3 days | The ASPSP doesn't serve them: S-Pankki returns zero rows under every `transaction_status` and no `transaction_date`/`value_date` on booked rows (probe 2026-07-28) | Nothing app-side — bank-API limitation. Nordea/OP serve the data and get pending rows + purchase-date display |
| Pending rows appear on manual refresh but seem stale later in the day | Unattended (scheduled) runs fetch PDNG only on the first sync of the UTC day (`shouldFetchPending`) to stay within the 4/day unattended allowance | Expected; a manual Refresh now always re-fetches pendings, and a booked twin fuzzy-promotes the stale pending on any run |

Focused regression coverage: `reference-drift.test.ts`, `sync-pagination.test.ts`,
`connect.test.ts`, callback route tests, and bank feedback/banner component tests.
`e2e/bank-feedback.spec.ts` checks callback messages and responsive review warnings
in Chromium; `SAMPOLIO_FIXTURE_REFERENCE_REVIEW=1` seeds the warning only in the
isolated synthetic browser fixture (`e2e/seed.ts`).
