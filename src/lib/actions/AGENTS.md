# Server Actions (`src/lib/actions/`)

Domain reads and writes use Next.js Server Actions. The authenticated
notification-only event stream is documented in `docs/architecture.md` §13.

## Architecture

Action entry points start with `'use server'` and export async functions. Keep reusable helpers that
accept an explicit `userId` in server-only modules so they cannot be invoked by the client.
The entry point follows this pattern:

1. **Authenticate**: `const session = await auth()` — reject if no session
2. **Validate**: Use Zod schema to parse input
3. **Execute**: Call DB layer functions from `src/lib/db/`
4. **Invalidate cache**: Import `updateTag(tagName)` from `@/lib/cache-tags` for affected data; it expires Next's cache and publishes scoped live changes. Code that can also run outside an action uses that module's `invalidateTags`. The client announces success with `notifyDataChanged()` (`docs/architecture.md` §13)
5. **Return**: `ApiResponse<T>` = `{ success: boolean; data?: T; error?: string }`

Ids that become path segments are validated at the boundary with `idSchema` /
`yearMonthSchema` / `chunkMonthSchema` (`src/lib/schemas/id.schema.ts`); the DB layer
re-checks them (`src/lib/db/AGENTS.md`).

`getCashflowItems` scopes card choices to its account with `cardOptionsFor`. `getCashflowPage` asks for `cardReview`, which is absent when clear, null if card bills could not be calculated, or a count and the first repair target.

### Partial updates: absent keeps, `null` clears

Update schemas accept `null` on optional fields as the explicit "clear this field"
signal, because React drops `undefined` keys from server-action payloads (a form that
sends `undefined` would silently keep the old value). After parsing, map the present
nulls with `clearNullsInPatch(patch, keys)` (`src/lib/patch-utils.ts`): a present `null`
becomes `undefined`, which the DB layer's `{ ...stored, ...patch }` merge then clears,
while an absent key stays absent so a toggle-only patch (`{ isActive: false }`) never
clears unrelated fields. Used by `accounts.ts`, `debts.ts`, `investments.ts`, `recurring.ts`, `planned.ts`,
`salary.ts`, and `taxed-income.ts` (a cleared custom rate makes the DB layer recompute the
frozen net). Covered by `partial-updates.test.ts`.

## Action Files

| File | Entity | Operations |
|------|--------|------------|
| `bank-page.ts` / `cashflow-page.ts` / `split-page.ts` / `onboarding.ts` / `recap.ts` | Page reads | One request per page or step, like `dashboard-data.ts`; no tags of their own |
| `spending.ts` / `search.ts` | Spending categories, search box | `categorizeTransaction` checks the live account and purchase in the write transaction. `removeMerchantRule` requires the reviewed values. `searchEverything` keeps healthy matches and flags partial reads. See `docs/spending.md` §§1–3. |
| `undo.ts` | Undo | `undoDelete(undoId)` restores personal batches through `undoPersonalDelete`. Split entries delegate to `restoreSplitExpense` for a fresh membership check under the group lock. Only committed restores invalidate tags. |
| `accounts.ts` | Cash accounts | CRUD with rolling durations or a fixed end month. `getCashAccountDetails` includes the balance source and snapshot month. |
| `recurring.ts` | Recurring income/expenses | CRUD (scoped to account) |
| `planned.ts` | One-off/repeating items | CRUD (scoped to account) |
| `salary.ts` | Salary configurations | CRUD (scoped to account); every mutation also invalidates the account's `recurring` tag (the linked `Salary: {name}` recurring item is written by the DB layer); create/update/delete cascade-recompute salary-linked taxed incomes (`recomputeSalaryLinkedTaxedIncomes`, invalidating the `taxed-income` tag when rows changed) |
| `investments.ts` | Investment accounts | `getInvestmentDetails` includes the latest opening amount and month alongside the starting valuation. CRUD + contribution/withdrawal management (contribution writes also invalidate `user:{userId}:investments`, whose batch read embeds them) |
| `debts.ts` | Debts/liabilities | `getDebtDetails` includes rates, payments, the latest opening and a principal baseline across all debt snapshots. `setReferenceRate` takes the reviewed id and signed rate for replacements, null for additions. `createExtraPayment` takes a calendar month, positive amount and the displayed currency. Child writes also invalidate `user:{userId}:debts`. |
| `receivables.ts` | Receivables | CRUD, `getReceivableDetails` for the whole drawer, and repayment recording. Explicit blank text and zero expected payment clear optional values on edit. |
| `taxed-income.ts` | Bonuses/holiday pay | CRUD (scoped to account) |
| `reconciliation.ts` | Balance verification | Snapshot, adjustment and session reads and maintenance |
| `check-in.ts` | Monthly check-in | `getCheckInReminderStatus(expectedUserId, month)` authenticates and returns only a due flag. `getCheckInEntities` sends active identities only. `getCheckInExpected` supplies opening estimates and fixed-loan terms. Its optional loan ID and currency limit recovery to one matching debt, skipping unrelated projections. Save validates a nonempty batch of unique type/id pairs for a current or past month, commits once, then invalidates reconciliation and affected entity tags. |
| `shared-mortgages.ts` | Shared mortgages | CRUD + members/rates/costs/payments/snapshots/actuals (member-scoped, not user-scoped). `loadMortgageForMember` rejects an unsafe mortgage id; actions taking a positional sub-id (rate, cost, payment, snapshot, linked account) answer "… not found" for an unsafe one, and `guarded()` turns any thrown I/O or `UnsafePathError` into an `ApiResponse` error |
| `budgets.ts` | Trip/project budgets | CRUD + lines/funding/expense log + confirm/unconfirm. Per-diem funding sources may carry `linkedTripId` (EUR-only budget; one budget per trip — validated in `resolveTripLinkedAmount`); reads hydrate the amount from the trip's live per-diem via `hydrateBudgetFundingFromTrips` |
| `goals.ts` | Financial goals | CRUD. Dates use `yearMonthSchema`. The DB checks the merged active goal, its linked account and injection terms. |
| `trips.ts` | Trips (Vero.fi per diem) | CRUD (UI on the merged `/budgets` page; `/trips` redirects) |
| `data-transfer.ts` | Personal JSON backup | `exportUserData` reads uncached personal records. `importUserData` validates mode and file, checks local bank mappings, writes through `writeUserDataFromExport` and invalidates the user tag on success. Returns file counts, warnings and `reviewBankLinks`. See [Settings](../../app/(dashboard)/settings/AGENTS.md) for merge and replace scope. |
| `split-groups.ts` | Split groups (Splitwise replacement) | CRUD + members/expenses/settle-up/recurrence + `updateSplitGroupMemberRole` (owner-gated, refuses demoting the last owner, checked under the group lock) + `removeSplitGroupMember` (owner-gated) / `leaveSplitGroup` (any member) sharing `removeMemberLocked` (uncached re-read under the lock; refuses a non-zero net or the last owner) + generic `MEMBER_LOOKUP_ERROR` for any failed email lookup in `createSplitGroup`/`addSplitGroupMember` + `updateSplitExpense`/`deleteSplitExpense` (locate by id under the lock, `mergeExpenseDetails` checks touched fields for `preserveSplit` edits, allocation changes check the editor’s `expectedUpdatedAt` and require explicit consent for missing payer or share details) + CSV import + `catchUpGroupRecurrences` (re-reads the group uncached inside the lock; `onePerMonth` guard for monthly/yearly rules; notifies only created rows; returns `{ generated, changed }` — `changed` for new rows and exact retries that recheck the summary) + `getSplitExpenseExists` (authenticated, membership-checked, safe-id uncached boolean lookup; failures remain unknown when reconciling saved bank-link candidates) + `getMySplitLinkCandidates` (read-only projection for the bank ledger's exact/heuristic/recovered matching on one account or all; links translated to the viewer's own copy of a shared account) + `findMyBankTransaction` (the viewer's own row behind an entry, or null) + `confirmSplitBankLink` (authenticated expense-link confirmation) + `reviewBankRepayment` / `recordBankRepayment` (incoming transfer settlement and existing-payment linking, [workflow](../../../docs/features.md#bank-transaction-linking)) + `getSplitInsights` (membership and per-group reads under the lock, reports by currency up to today or a specific closed month, archived groups included) + `markSplitGroupSeen` (membership-checked, monotonic per-group seen-watermark into `UserPreferences.splitLastSeenAt`) (member-scoped, not user-scoped; per-group in-process mutex around every group, member, rule and expense write; `invalidateGroup` passes the expense months a write touched, or `allMonths` for bulk writes; integer cents. `withCurrentGroup` rechecks access, any archive guard and the ordered `reviewedMemberIds` inside the mutex. Bank-backed creation validates canonical server transaction metadata and checks duplicates there, returning details for explicit acknowledgement. `saveRecurringRule` recomputes dates and rows under that lock and requires a matching review for missed expenses or pruning. It commits the rule and its ledger changes in one transaction. `reviewedRule` checks the opening revision on edits, toggles and deletion). Every mutating action also calls `notifySplitActivity` (`src/lib/split-notify.ts`) after its write + `invalidateGroup`: `createSplitExpense`/`quickAddSplitExpense` ⇒ `expense.created`, `updateSplitExpense` ⇒ `expense.updated`, `confirmSplitBankLink` ⇒ `expense.updated` only when the link changes, `deleteSplitExpense` ⇒ `expense.deleted` (uses the removed row from the locked locate/delete; payment rows notify nothing), `recordSettleUp` and newly created bank repayments ⇒ `payment.recorded`, `saveRecurringRule` and `catchUpGroupRecurrences` ⇒ one `expense.generated` per new row (author = the rule's payer). The call only *schedules* the POST (`after()`), so it is safe inside `withGroupLock` and can never fail or delay the mutation |
| `projection.ts` | Cash flow projection | `getProjection(accountId, filters?)` only — Zod-validates the id (`idSchema`) and filters (`startDate`/`endDate` as `yearMonthSchema`, categories, item types/kinds), then calls `computeAccountProjection` (`src/lib/account-projection.ts`, server-only plain module shared with `dashboard-data.ts`). The response carries `monthly`, `retrospective`, `categories`, `salaryConfigs`, `taxedIncomes` and an account summary — no yearly rollups. Input gathering + transfer helpers live in `src/lib/projection-inputs.ts`, shared with scenarios — plain server module, NOT 'use server', so the userId-taking helpers are never client-invokable; bank reads go through a per-request memoized `BankDataLoader` (`createBankDataLoader`) |
| `dashboard-data.ts` | Page aggregates (read-only) | `getOverviewData`, `getHomeData`, `getGoalsPageData` — one round trip per page instead of dozens of serial actions (Next runs client-invoked actions one at a time). Each authenticates once, rejects any argument (`z.tuple([])`), fans out in parallel over the cached readers and shared helpers (`gatherWealthInputs` in `src/lib/wealth-inputs.ts`, `computeAccountProjection`, reused read actions), and returns one `ApiResponse`. Overview returns `historyByCurrency` and `wealth.splitNetByCurrency`. Its wealth inputs are **required** (a failed part fails the action, naming it via `WealthInputError.part`); reminders, Home's parts and the Home glance are non-critical and fall back (logged). No mutations and no tags of their own — pages call them again after a mutation. Home shows a retry on `splitGroupsFailed`. `getSplitListData` in `split-page.ts` can report a chart failure separately. `getSplitGroupPage` returns the complete recent period alongside ledger pagination. Split recurrence catch-up stays a separate client call (it mutates) |
| `scenario.ts` | "What If?" projection | Read-only, ephemeral — never persisted. Same inputs/transfers/card-exclusion as `getProjection` (absolute balances match the cashflow page); card bills recomputed from the modified item lists |
| `scenario-apply.ts` | Save one reviewed change | `applyScenarioChange` accepts one reviewed change. Additions carry `mod.changeId`; edits and removals carry the reviewed target and revision. `commitScenarioChange` checks the current month, account, denomination, and target under the write transaction, then the action expires the recurring or planned tag and returns an Undo id for planned deletions. See `scenario-apply.test.ts` for retries and stale or foreign reviews. |
| `bank.ts` | Bank sync (Enable Banking, PSD2 AIS) | Connect/reconnect/refresh, disconnect (publish current and former ledgers, spending, connection and runs before the provider call, return only `revokeFailed`), validated partial link edits via `patchBankAccountLink` (expire accounts too when the target flag changes), per-month card closing dates (`setCardStatementCloseOverride`), card billing and current liabilities by cycle (`getCardLiabilities`, see [bank-sync.md](../../../docs/bank-sync.md) §10), Home balance glance (`getHomeBankGlance`: non-excluded links with a transaction in the last 30 days — the link's `syncCursor.lastBookingDate` answers without decoding the ledger, else a ledger scan by `txDisplayDate`; cards via `effectiveCardNumbers`; labels never expose raw IBANs) — **read-only**; hard-disables when unconfigured |
| `euribor.ts` | Euribor prefill | `fetchCurrentEuribor12m` — ECB Data Portal fetch (5s timeout, 6h in-memory TTL, always-graceful failure); prefills the mortgage Euribor dialog, never auto-applies |
| `admin.ts` | Users & app settings | User CRUD (passwords validated with `passwordPolicySchema`; rows carry `passkeyCount`; deactivate/password reset revoke sessions, keep passkeys; delete = soft delete), `listUserPasskeys`, `removeUserPasskeys` (explicit "Remove passkeys"), settings (admin only, re-checked from the DB) |
| `maintenance.ts` | Data maintenance | `previewHistoryCompaction` returns the reviewed batch id, counts and month ranges. `compactHistory` validates that id, moves matching expired overrides to one Undo entry and invalidates affected planned tags. |
| `auth.ts` | Authentication | `signUp` (Better Auth `signUpEmail`; gating/policy enforced in the auth hooks; signs the user in via `nextCookies`), `checkSignupEnabled` |
| `account.ts` | Account self-service | `changeMyPassword` rechecks the password and revokes other sessions, keeping passkeys. `listMyPasskeys` lists the current user's keys. `updateMyAvatar` accepts a data URI or null. `resetMyData` and `deleteMyAccount` require recent sign-in and the reviewed id to match the session. Start fresh uses `resetOwnedData`. Deletion checks the typed email, takes ordered Split locks, rechecks sign-in age and calls `commitAccountDeletion` with the review id from `getAccountDeletionPreflight`. Publish affected user and shared tags after commit. Bank revocation and avatar cleanup return separate warning flags. |
| `user-preferences.ts` | User preferences | Read/update preferences (categories, display mode, tax defaults, check-in reminders/notifications with an expected user ID, `updateBankAccountOrder` — bank-link display order, and `updateSplitGroupOrder` — split-group display order, both sanitized against current ids). `updateBottomNavIds` stores the mobile bottom-nav tabs (`bottomNavIds`: 1–4 `NavigationPage` ids validated with `z.enum(NAVIGATION_PAGE_IDS)` from the plain `@/lib/bottom-nav-prefs`, deduped; `null` writes `undefined` so the key is dropped and the per-display-mode defaults apply again). `updateSplitNotificationPrefs(event, enabled)` and `updateMoneyAlertPrefs(kind, enabled)` validate and save one choice each. Missing Split keys default on and missing money alert keys default off. |
| `user-profiles.ts` | User profiles (display) | `getUserProfiles(userIds)` → `{ id, name, avatarUrl? }` for any authenticated user (no email/role — safe for cross-user member/actor displays) |
| `app-info.ts` | Settings | `getSettingsData` reads authenticated settings fields, the app version and a Home Assistant configuration flag |
| `data-changes.ts` | Live cache synchronization | `synchronizeDataChanges()` authenticates, rejects arguments, reads uncached viewer scopes, expires pending tags using Next directly, and acknowledges them after the response; returns an opaque `DataChangeState` revision without publishing another edit |

Split and mortgage creation and invitations use `requireActiveSharedAccounts` inside the write transaction. Check the actor, each resolved invitee and the current email mapping. Adding a member also requires live ownership.

`getSplitEntry` (`split-groups.ts`) checks group membership and returns the live expense or payment by id. Absence is a successful `null` response. `getSplitGroupPage` (`split-page.ts`) can include this lookup via `entryId` and returns `linkedEntry` separately from the paginated ledger.

## Cache Tags

After mutations, invalidate the appropriate cache tag:

```
user:{userId}:accounts
user:{userId}:account:{accountId}:recurring
user:{userId}:account:{accountId}:planned
user:{userId}:account:{accountId}:salary
user:{userId}:account:{accountId}:taxed-income
user:{userId}:investments
user:{userId}:debts
user:{userId}:receivables
user:{userId}:reconciliation
user:{userId}:budgets
user:{userId}:goals
user:{userId}:spending         (shop rules + single category choices)
user:{userId}:trips
user:{userId}:mortgages        (a member's mortgage membership list)
mortgage:{mortgageId}          (member-agnostic; one updateTag reaches every member)
user:{userId}:split-groups     (a member's split-group membership list)
split-group:{groupId}          (member-agnostic doc) + :summary (running balances) + :expenses (whole-history readers)
split-group:{groupId}:expenses:{YYYY-MM}   (one month chunk)  + :expense-chunks (every month — bulk writes)
user:{userId}:bank-connections
user:{userId}:bank-connection:{connectionId}                       (+ :runs for its sync-run log)
user:{userId}:bank-account:{linkedAccountId}:transactions
users                          (admin operations)
app-settings                   (admin operations)
all-data                       (admin cache clear)
```

> Scenarios (`scenario.ts`), projections (`projection.ts`) and the page aggregates (`dashboard-data.ts`) are read-only and use **no** tags of their own.

## Adding a New Server Action

1. Create file in this directory with `'use server'` at top
2. Define Zod schema for input validation
3. Follow the authenticate → validate → execute → invalidate → return pattern
4. Add cached query wrapper in `src/lib/db/cached.ts` if data is read frequently
5. Use descriptive cache tags following the `user:{userId}:entity-type` pattern
