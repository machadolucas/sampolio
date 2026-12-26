# Feature reference — Split, Budgets, Goals, Trips, Dashboards

Deep reference for the features outside the core cashflow/wealth engines. Conventions
(server-action pattern, `ApiResponse<T>`, cache tags, SQLCipher document storage) live in the
root `AGENTS.md`; projection anchoring and transfer injection are detailed in
[projections-and-reconciliation.md](projections-and-reconciliation.md); bank sync in
[bank-sync.md](bank-sync.md); the mortgage in [mortgage.md](mortgage.md); the overall
system picture in [architecture.md](architecture.md).

## 1. Split groups (shared expense splitting — Splitwise replacement)

### Shared-entity model & access control

A `SplitGroup` is a shared, multi-user entity (like `SharedMortgage`). Storage
(`src/lib/db/split-groups.ts`; tables in [`src/lib/db/AGENTS.md`](../src/lib/db/AGENTS.md)):

```
split_group               # group meta + members + recurrence rules
split_expense             # one row per expense/payment: groupId, id, yearMonth (storage month), seq
split_group_summary       # SplitGroupSummary (running balances + month index)
split_group_member_index  # userId → groupIds reverse index
```

`loadGroupForMember` in `src/lib/actions/split-groups.ts` checks the id and session
against group membership. `withCurrentGroup` rechecks access against the uncached
group inside the write lock. Group settings, deletion, managing other members and
CSV import require an owner. Archived groups reject additions. Member removal and
self-service exit share `removeMemberLocked`. Leaving and role changes must keep an
owner. `hasUnsettledSplitBalance` checks both the summary and ledger before a member
leaves or a group is deleted. Members are added by email via `findUserByEmail`.
Unknown and inactive addresses produce the generic `MEMBER_LOOKUP_ERROR`.

Expense, quick-add and recurrence dialogs submit the ordered `reviewedMemberIds`.
If the list changes, review the payer and shares again. Other draft fields stay in
place. `checkAllocation` rejects explicit participants or positive weights for
departed members. `assertFormerMemberBalancesUnchanged` checks the combined change
in cents for each former member inside the ledger transaction, including undo,
bulk replacement and recurrence pruning. Existing balances are never auto-settled.

The creator is an `owner`. Group, member, and rule writes all run under `withGroupLock`.
`setDefaultSplitGroup` stores `defaultSplitGroupId` in the user's preferences (used by
the quick-add modal).

**Cache tags** (`invalidateGroup`): `split-group:{id}`, `split-group:{id}:summary`,
`split-group:{id}:expenses` (whole-history readers), plus each member's
`user:{userId}:split-groups` — one invalidation reaches every member. Month chunks are
cached per month (`split-group:{id}:expenses:{YYYY-MM}`), so a write passes the months it
touched; bulk writes (import, prune, group delete) pass `allMonths`, which fires
`split-group:{id}:expense-chunks`. Cached readers in `src/lib/db/cached.ts`.

### Money model — INTEGER CENTS, Splitwise-compatible signs

All split money is **integer cents** (`toCents`/`fromCents` in
`src/lib/split-utils.ts`; the Zod schemas enforce `z.number().int()`). Every row
(`SplitExpense` in `src/types/index.ts`, a discriminated union of
`kind: 'expense'` → `SplitExpenseItem` and `kind: 'payment'` → `SplitPayment`) carries
`netByUserId` — cents per member, summing to 0 — as the **canonical** balance
contribution: **`net > 0` ⇒ the member is OWED, `net < 0` ⇒ the member OWES.** This is
the same sign convention as the Splitwise CSV export, so imports copy the numbers
directly. A member's running balance = Σ net across rows.

### Pure engine (`src/lib/split-utils.ts`, unit-tested)

- `resolveSplit(memberIds, amountCents, spec)` reduces a `SplitSpec`
  (`paidByUserId` + `splitMode` + optional `splitConfig` / `participantUserIds`) to
  `{ netByUserId, paidBy, owed }`. Single-payer model. It throws on a non-positive or
  fractional amount, a payer outside the group, or a negative split value, and checks
  its result with `assertBalancedSplit` (paid and owed shares each total the amount, no
  negative share, nets sum to 0) so nothing unsettleable reaches the stored rows.
  `splitSpecSchema` (`src/lib/schemas/split.schema.ts`) additionally requires a non-empty
  `splitConfig` for `exact`/`percent`/`shares`, weights summing above 0, and unique
  `participantUserIds`. Modes:
  - `equal` — even split with the remainder cents handed to the first ids in order
    (deterministic: 10.00 / 3 → 3.34 / 3.33 / 3.33);
  - `full` — payer owes nothing; the other participants split the whole amount;
  - `exact` — `splitConfig` is cents per member and **must sum exactly** to the total
    (throws otherwise);
  - `percent` / `shares` — `splitConfig` values are weights (a positive total is
    required); allocation uses the **largest-remainder method** (ties broken by index)
    so parts sum exactly.
- `paymentNet(from, to, amount)` → `{ [from]: +amount, [to]: -amount }` (a settle-up
  raises the payer's balance).
- `computeMemberBalances(members, rows)` sums `netByUserId` per member.
- `suggestSettleUp(balances)` — greedy debt simplification: largest debtor pays largest
  creditor until all balances zero out (fewest transfers for 2 members; general for n).
- `paymentsInvolving(balances, userId)` — the suggested payments that involve one member.
  In a group of three or more, a member's net is not owed by one particular person: the
  group page, the group list and Settle up name people only from these suggestions.
- `generateOccurrenceDates(rule, upToInclusive)` — date-grained recurrence
  (`daily | weekly | biweekly | monthly | yearly` from `anchorDate`). The n-th
  occurrence is computed **from the anchor** (`occurrenceAt`), never chained from the
  previous one, so month-end anchors clamp per month (Jan 31 → Feb 28 → Mar 31) and
  Feb 29 per year. `firstUnpostedIndex` jumps to the period containing the cursor
  and checks its clamped date. `nextSplitOccurrence` and generation share this logic.
  Generation stops at the inclusive end date or 10 000 iterations per call.
- `guessCategory(title)` — keyword lookup (Finnish + English merchant words), fallback
  `'General'`. Used by `quickAddSplitExpense` when no category is given.

### Storage strategy & concurrency

- **Rows grouped by storage month**: each expense is one `split_expense` row with its
  `yearMonth`; a month's rows keep their order (`seq`). Add, edit (which may move a row
  to another month) and delete **delta-update** the summary (`applySummaryDelta` in
  `src/lib/db/split-groups.ts`: subtract the removed row's contribution, add the new one;
  O(1), no other month read; `monthsWithData` is the distinct `yearMonth` list) in the
  same transaction as the row write. `rebuildSummary` (full recompute from all rows) runs
  for imports and approved rule additions (`writeExpenseBatch`), occurrence
  pruning, an exact-key retry (repairs a summary that drifted), a missing
  summary, and a delete of the row that set `lastActivityAt`. `locateExpense` is an
  indexed lookup by id.
- `SplitGroupSummary` = `{ netByUserId, expenseCount, paymentCount, lastActivityAt?,
  monthsWithData, updatedAt }` — the hot reads (balances, month index) never read
  history.
- **Per-group in-process mutex**: `withGroupLock(groupId, fn)` in
  `src/lib/split-group-lock.ts` chains promises per group id (the chain map lives on
  `globalThis`, so every server-action bundle shares one lock per group), serializing
  an action's read-then-write of the group doc, expense rows, summary and rule cursors
  (each DB call is already one transaction; the lock spans the awaits between them).
  Shared by the split actions and `deleteMyAccount`. Non-reentrant. Correct only because
  the app is a single node (`next start`).

### Recurrence — materialized, not computed

Unlike the cashflow projection (which expands recurring items on the fly), split
recurrence **writes real rows**. `SplitRecurrenceRule`s are embedded in the group doc
(`addRecurrenceRule` / `updateRecurrenceRule` / `deleteRecurrenceRule`).

**Saving a rule.** `RecurrenceRuleDialog` snapshots the opening rule. It sends changed
fields and the original `updatedAt`. Editing the title or schedule keeps the stored
split, including weighted or selected-member shares. “Change split” opens the editor.
`ruleAllocation` previews the amounts and flags missing payers or participants.
`RecurrenceList` shows the next date, pause or end status, and rules needing review.
The editor keeps an invalid typed date visible until corrected or cleared.

`saveRecurringRule` in `src/lib/actions/split-groups.ts` calculates only the edited
rule's changes under the group lock. An omitted end date keeps the saved one and
`null` clears it. For a shorter schedule, `planRecurrenceRuleUpdate` checks the
generated tail even if a prior run stopped before saving its cursor.
`getGeneratedSplitExpenses` finds the actual entries. `splitOccurrenceDate` reads
their original scheduled date from `occurrenceKey`, including for moved entries.

Adding any past date or removing any generated entry returns a review without writing.
`saveWithRecurrenceReview` asks for confirmation with counts, totals, dates, balance
change and any edited or bank-linked removals. The second request recomputes the plan
under the lock. The review token binds the proposed rule, actor, roster, dates and
removed rows. Changes require a fresh review. A truncated date range is refused.
The DB commits the template, new expenses, pruning, summary and cursor in one
transaction. Authored changes advance the rule revision. Catch-up alone does not.
Pausing and deleting a rule leave posted rows intact. Resuming can add missed dates.
Shortening can remove edited entries permanently. Extending again creates new rows.

**Automatic catch-up.** Home runs `catchUpGroupRecurrences` after first paint for
groups with active rules. Group detail runs it before its first load. This is a
request-scoped server action (`updateTag`), separate from the bank scheduler.
It rechecks membership and the uncached group under `withGroupLock`, skips archived
groups and rules with unresolved shares or invalid schedules, and advances the
cursor on success. A failure leaves that rule's cursor for retry.

Each date gets an `occurrenceKey` of `${ruleId}:${YYYY-MM-DD}`.
`upsertExpenseByOccurrence` preserves an existing entry including its edits and
bank link. `getMovedSplitOccurrences` loads cross-month moves once per catch-up with
due dates. Monthly and yearly rules allow one entry per scheduled month. Moving a
March charge to April still leaves room for April's charge. Cache invalidation
covers changed rules and touched months. `generated` counts newly created rows.
`changed` tells callers to refresh balances after additions or an exact-key retry
that rebuilt the summary. Only newly created rows trigger notifications.

### Splitwise CSV import

- `parseCsv` (`src/lib/split-csv.ts`) is a real RFC 4180 parser: quoted commas, `""`
  escapes, CR/LF/CRLF, BOM strip.
- `parseSplitwiseCsv` expects `Date,Description,Category,Cost,Currency,<member…>`
  (member columns are signed net balances summing to ~0), skips blank separator rows and
  the trailing `Total balance` footer, flags `Payment`-category rows, requires a
  non-empty per-row currency and a `YYYY-MM-DD` date, and parses amounts leniently
  (`parseAmountToCents`: `93,20`, `1.234,56`, `1,234.56`, currency symbols, Unicode
  minus). Rows whose member balances don't sum to 0 get a non-fatal warning. A file
  containing more than one currency is rejected outright (fatal error, no rows kept).
- The import dialog (`src/components/split/split-import-dialog.tsx`) auto-maps each
  member column to a group member by fuzzy first-name match and requires every column to
  be mapped. `importSplitwiseCsv` checks ownership, distinct current members, group
  currency, column count and an exact zero net on every submitted row. Payments
  require one payer and one recipient with matching amounts (`paymentParties`).
  An invalid entry rejects the batch. Imported rows have `source: 'import'` and
  `netByUserId` from `buildNetByUserId`. Expenses omit `paidBy` and `owed`
  because the file contains only net balances. `bulkImportExpenses` writes the
  rows and rebuilds the summary once in a single transaction, optionally
  replacing existing history.

### Bank-transaction linking

`SplitExpenseItem.bankLink?: SplitExpenseBankLink` is an optional, denormalized
pointer to the bank transaction an expense was created from: `txId`,
`linkedAccountId`, `ownerUserId` (whose bank connection), `bookingDate`, `amount`,
`currency`, and optional `counterpartyName`/`bankName` — denormalized so other
group members can see basic details without access to the owner's bank data, and
deliberately **never carries an IBAN**. It is created by the bank ledger's
"Split this" action or by confirming a detected suggestion. Both paths use
authenticated server validation, which stamps `ownerUserId` and builds the
stored metadata from the owned bank transaction. `updateSplitExpenseSchema`
excludes `bankLink` on both edit paths. `updateSplitExpense` keeps the link from
the locked ledger read even when the entry moves to another month.

**Shared accounts.** Two members who both linked a joint account each have their own
copy of its ledger ([bank-sync.md](bank-sync.md) §6), and a link names a row in the
copy it was made from. `src/lib/bank/ledger-copies.ts` (server-only) translates:
`createLedgerCopies(viewer, account?)` finds the viewer's own row behind a link by row
id, else by the same account (`linksShareIdentity`) and the same bank reference
(`dedupKey`), amount and currency. It answers only with the viewer's rows.
`idsInEveryCopy` lists the ids one transaction has across copies, for uniqueness
checks. Everything below works on translated links, so it makes no difference which
member split a purchase. Stored links are never rewritten by a read.

Bank ledger rows show an **"already split" flag** (filled pill = linked, dashed
pill = suggestion), for one account and in **All accounts**, computed by the pure
`matchTransactionsToSplits` (`src/lib/bank-split-match.ts`, unit-tested). Matching runs
in three passes: all exact links first (every entry on the same transaction is exposed
as a related match, so a purchase split twice shows "split · 2"), then strict
pending→booked recovery, then greedy one-to-one guesses. Recovery is a **suggestion**
when a booked row has a new id: it requires the same linked account, currency, signed
cents, a strong non-generic merchant match, and a purchase date within ±3 days;
if the old pending row is still present it must be pending. It remains
unconfirmed until the user chooses to confirm it. A link whose account was
disconnected is suggested by the same content rules in the one-to-one pass, closest
booking day first.

Unlinked heuristic candidates use the same currency, exact cents, and purchase
date within ±3 calendar days, with merchant affinity preferred before distance.
The duplicate warning also considers amounts within the greater of 100 cents
or 2% when merchant identity strongly matches. Candidates come from the read-only action
`getMySplitLinkCandidates(months, linkedAccountId?)`. Entries made from a bank
transaction (`getBankLinkedSplitRows`) are returned whatever their month and also from
archived groups; unlinked ones come from active groups, in the asked months and the
months next to them, read only where a group's `summary.monthsWithData` has them. When
the lookup fails, `/bank` says so with a Retry: a missing label would read as "not split
yet".

`useBankSplitCandidates` (`src/lib/hooks/use-bank-split-candidates.ts`) keeps
server candidates separate from confirmed saves, per linked account and expense
id. The bank page adds the server-returned expense before its modal closes, so
the chip appears immediately in both ledger layouts. Delayed, failed or
incomplete candidate reads cannot erase it. Only the latest request for that
account can release a confirmed save: an echo must match the group, expense and
bank-link transaction, account and owner. When a successful nonempty-month read
omits a saved expense, `getSplitExpenseExists` checks its group and id against
uncached storage; only a definitive absence releases the pin. Failed checks and
superseded reads retain protection. Later server edits and deletions then apply
normally. The ledger stays mounted, preserving search, expanded rows and
desktop column visibility.

The bank ledger warns before creating a possible duplicate and shows the
existing split title, group, date, and amount. The user can cancel or explicitly
acknowledge the listed expense ids to add another row. The server repeats the
check inside the per-group mutex, so concurrent saves cannot bypass the warning;
the bank link is built from the authenticated user's server-loaded transaction
and canonical date, amount, currency, merchant, and bank name. A dedicated
`confirmSplitBankLink` action verifies ownership and group membership, confirms
an eligible suggestion or pending manual match, preserves the financial split,
and only emits `expense.updated` when a link actually changes. An entry already linked
through another member's copy needs no confirming.

A single confirmed flag on `/bank` navigates to
`/split/{groupId}?expense={id}&month={YYYY-MM}` (scroll + flash-highlight).
Suggestions open a review dialog with both records and **Confirm link**; multiple
confirmed matches open a list of linked expenses. That list and the duplicate warning
name who added each entry. On the split group detail page,
a `bankLink` marks the row with a small inline bank glyph in the subtitle and adds a
"View bank transaction" item to the row menu. It opens the transaction in the viewer's
own ledger (`findMyBankTransaction` → `/bank?account=…&tx=…`), also when another member
of a shared account added the entry. Without a copy of it, `BankLinkDetailsDialog`
(`src/components/split/bank-link-details-dialog.tsx`) shows the member, bank, date,
amount, and counterparty.

**Repayments from incoming transfers.** On a positive booked or pending Bank
row, **Record repayment** opens `BankRepaymentDialog`. Select an active group
in the transfer currency and the member who paid you. A two-person group
preselects the other member. The dialog shows the amount suggested by the
group's settlement calculation and warns when a new payment exceeds it.
`recordBankRepayment` records the full transfer in cents on its displayed bank
date, with the signed-in account owner as recipient. The group counts it as a
payment and displays its bank link in the row menu.

`reviewBankRepayment` offers existing payments from the selected payer to the
recipient with matching currency and cents within three calendar days. Confirming
one attaches the bank details and preserves its original date, notes, and balance
contribution. The user can explicitly identify a separate transfer. The save
rechecks the bank amount, group membership, and current matches. A new payment
emits one `payment.recorded` notification.

The Bank ledger marks confirmed transfers **Repayment recorded** and opens the
payment in Split. On a shared account every member sees the mark, but only the
recipient is offered reviews (`receivedByOther`), and the transfer can be recorded
once, from either copy.
`SplitPayment.bankLink` stores the bank status and displayed transaction date
alongside the usual bank details. If a booked credit replaces a pending ID,
the ledger offers a review when the account, sender, currency, and dates agree
within three days. Reconnecting equal amounts preserves both IDs on the same
payment. A changed amount opens a comparison with the saved payment. Deleting
a linked payment frees the transfer for recording again.

### Overview fold-in

`getMySplitNetBalance()` sums the logged-in user's net across all groups, archived ones
included (archiving hides a group, it doesn't forgive what is owed) —
**summaries only**, no chunk reads. `gatherWealthInputs` reads it (`splitNetCents`) and
`buildWealthProjectionData` (`src/lib/wealth-assembly.ts`) passes it as
`WealthProjectionData.splitNetTotal` (`src/lib/wealth-projection.ts` adds it flat to net
worth, mirroring the card-liability fold-in) and shows a **"Split balance" KPI** when
non-zero (green when owed, red when owing). It replaces any manually-kept receivable
mirroring Splitwise totals — **such a manual receivable must be deleted** or the amount
is double-counted. Split balances are *not* injected into the cashflow projection.

### Archiving, deleting and correcting

- **Archive** (`updateSplitGroup({ isArchived })`, owners): hides the group for everyone, stops
  repeating expenses and refuses new entries (`loadGroupForMember(…, { adding: true })`).
  Balances stay. Bringing it back moves every rule's cursor to today, so nothing that was
  "due" meanwhile appears. Archived groups sit under their own heading on `/split`.
- **Delete** (`deleteSplitGroup`, owners): only when every member's net is zero, checked
  uncached under the group lock. It removes the group for everyone and has no Undo.
- **Correct a payment** (`updateSplitPayment`): payer, date and amount. A payment linked to a
  bank transaction keeps its amount and recipient.
- **Undo a deleted entry** (`restoreSplitExpense` through `undoDelete`, see
  [architecture.md](architecture.md) §6). Under the group lock the action checks the
  person who deleted it and the current membership of everyone with a balance, payment
  or share in the row. The DB checks for bank links updated since deletion across copies
  of the account. Older duplicate links can coexist. Each delete or restore commits the
  row, summary and Undo entry together. One successful expense restore schedules one
  "added" notice. Payment restores and rejected attempts send none.

### UI map

Both pages load through one request (`src/lib/actions/split-page.ts`: `getSplitListData`,
`getSplitGroupPage`; the group page adds due repeating expenses first when it opens).

- `/split` (`src/app/(dashboard)/split/page.tsx`, nav "Split") — group list;
  `group-form-dialog.tsx` creates/edits groups; in edit mode every member sees a
  **"Leave group"** button (global `confirmDialog`, then `leaveSplitGroup`; the server
  errors — unsettled balance, last owner — surface as a toast). Group cards render in a responsive
  grid (`grid-cols-1 md:grid-cols-2`, single column on mobile) with equal-height
  cards; each is a clickable `<Link>` with a hover tint/border affordance. A group
  card shows a "new activity" dot when `summary.lastActivityAt >
  splitLastSeenAt[groupId]` (hidden when the group has no watermark baseline yet)
  and member `<UserAvatar>`s. The page also renders:
  - an **"Across all groups" summary card** — the viewer's aggregated pairwise
    position per counterparty (with avatars), from the pure `aggregatePairwiseNets`
    (`src/lib/split-insights.ts`): it sums each group's `suggestSettleUp` output so it
    always agrees with what each group's settle-up screen would say. Cross-currency
    positions stay separate with a "(mixed currencies)" note. Styled with a muted
    (`bg-gray-50`/`dark:bg-gray-900/40`) surface, distinct from the group cards'
    white/dark-gray cards, so its non-interactive, aggregate nature reads at a glance.
  - an always-expanded **Insights** section — `getSplitInsights(monthsBack = 12)`
    (`src/lib/actions/split-groups.ts`; cached summaries → overlapping months' chunks →
    the pure `computeSplitInsights`) drives two lazy ECharts: `split-spend-chart.tsx`
    (stacked spend, **By member (default) / By category / By group** toggle; tooltips append each
    series' share of the month total as a percentage, and By-member mode also renders
    in-bar `{pct}%` labels — suppressed under 8% or on empty months so thin slices stay
    clean. Category mode buckets the engine's full `spendByCategory` through the pure
    `bucketSpendByCategory(insights, 8)` — top-8 categories by window total plus an
    aggregated 'Other' — and colors each category via `getCategoryColor`, never
    positionally) and `split-net-chart.tsx` (running viewer-net line with a zero
    markLine over green/orange **monthly-change bars**; the first month's bar is
    measured against `insights.viewerNetBaseline` — the position just before the
    window — and when a large standing balance dwarfs the deltas the bars move to a
    hidden second y-axis whose zero is pixel-aligned with the primary axis's zero, so
    they stay readable without lying about their anchor). **Spend**
    counts `kind === 'expense'` rows only. **Paid attribution**: native rows use exact `paidBy` shares; net-only
    **imported rows credit each member `max(0, net)` — a documented LOWER BOUND** (a
    payer who also consumed shows only their net), mirroring the imported-row fallback
    in `buildSplitBudgetEntries`. **Running net** baselines each group just before the
    window (`totalNetByUserId[viewer] − Σ window viewer net`) then accumulates
    month-by-month, summed across groups. Each chart's plain-words description
    (`describeSplitSpend`/`describeSplitNet`, `src/lib/chart-descriptions.ts`) covers the
    whole window AND the current month: "This month so far: €X" (or "No shared expenses
    yet this month"), a typical-month comparison (average over nonzero prior months,
    emitted only at ≥2 of them), a mode-aware "This month, {X} leads instead" when the
    current month's top group/category/payer differs from the window's, and the net
    chart's "This month it moved up/down €X so far".
  - Group cards **reorder via jiggle mode** (the Motion guidance in
    [`architecture.md`](architecture.md#17-shared-ui-implementation-rules)): a long-press
    enters the mode, drag/drop or arrow keys reorder, and the flat id order persists to
    `UserPreferences.splitGroupOrder` (`updateSplitGroupOrder`, sanitized against the
    current group ids). The jiggle-reorder math is strictly one-dimensional (item
    centers from `offsetTop`), so the grid collapses to a single column for the
    duration of jiggle mode and reverts to the 2-up grid once it exits.
- `/split/[id]` — balance banner, a **"Last 30 days" insights card**
  (`src/components/split/group-period-card.tsx`, between the banner and the recurring
  rules; hidden when the group has no expenses): total spend headline and a
  default-**open** `.collapse-grid` expander holding two small **CSS mini-treemaps**
  side by side (1-col on mobile) — "By category" (top 5 + an 'Other' bucket, tiles
  tinted `getCategoryColor`, top-3 legend with amounts) and "Who paid" (tiles tinted
  each member's `getAvatarColor`, avatar/name/%/amount legend) — both laid out by the
  pure slice-and-dice `computeTreemapLayout` (`src/lib/treemap-layout.ts`, unit-tested);
  each treemap is `role="img"` whose label carries names + percentages only (money
  lives in the legends and `title` tooltips). Below them: top-3 single expenses and
  plain-words sentences from `describeGroupPeriod`. Collapsed, the card is just the
  headline + toggle. All math in the pure
  `computeGroupPeriodInsights(members, rows, fromDate, toDate)`
  (`src/lib/split-insights.ts`) over the already-loaded expense chunks — the 30-day
  window spans at most two calendar months, always inside the initial 3-chunk load, so
  the card needs no extra fetch. Payments count only toward `settledCents`; imported
  rows use the same `max(0, net)` lower-bound paid attribution (a caveat note shows
  when any are in-window). Then an **Expenses / Activity** toggle (Activity reuses
  `SplitActivityFeed` with `showGroup={false}`, fetched lazily via
  `getSplitActivity(30, groupId)` — the same action as Home's cross-group feed, now
  taking an optional `groupId`), month-paginated ledger (padded, rounded sticky month headings within filled group cards; older
  months load via **infinite scroll** — an IntersectionObserver sentinel with
  `rootMargin` 300px, re-observed on each reveal + view switch, mirroring
  `bank-ledger-table.tsx`, wraps the kept "Load older months" button as the a11y
  fallback + loading indicator — driven by `summary.monthsWithData`; when the loaded
  window is empty but older months exist the empty state says "Nothing this month"
  with a load-older action instead of "No expenses yet"), recurring rules
  (`recurrence-rule-dialog.tsx`), Settle-up (`settle-up-dialog.tsx`, prefilled from
  `getSettleUpSuggestions`), Import. The main row button opens the expense editor
  (or the row menu for a payment); a separate trailing button opens row actions.
  Expense subtitles show payer, total and adder with first names ("You" for self);
  imported rows without `paidBy` omit the payer. Titles wrap, including unbroken
  names; below `lg` the title sits above date, category and net, while desktop
  aligns the date, category, title and net. The net indicator stacks "you lent" /
  "you borrowed" over the amount, or shows "—" for zero. Delete from the editor
  or row menu confirms the saved title and amount; linked expenses explain that
  the original bank transaction remains. On success the page removes the row and
  activity, then refreshes the authoritative summary and balances. Rule
  pause/resume uses optimistic updates. A row with a
  `bankLink` shows an inline bank glyph in its subtitle and a "View bank transaction" menu item.
- **Linked entries.** `?expense={id}&month={YYYY-MM}` resolves the current entry by
  id through `getSplitGroupPage` and the member-checked `getSplitEntry`. The month
  in an old link may predate an edit. The page highlights the ledger row or shows
  a separate dismissible card above the toolbar if Activity, pagination or filters
  hide it. This keeps the current search and avoids reading intervening months.
  The page removes only the two link parameters after locating the row or
  reporting a missing entry. Navigation and URL cleanup use `scroll: false` so
  the page controls the final scroll position. `hasOpenDialog` defers focus to
  an open popup while allowing the row to receive focus under a success toast.
  A failed read leaves the link for Retry. Selecting
  an expense in Activity also uses `getSplitEntry` before opening the editor.
  Loading older months advances the cursor only on success.
- **Search group history.** Expenses and Activity share the query and applied filters
  while the group is open. Typing a search or opening Filters loads the full ledger
  through the member-authorized `getSplitExpenses(groupId)`. The page reuses these
  rows across queries and refreshes them on data changes. `filterSplitHistory` in
  `src/lib/split-history-search.ts` matches titles, notes, categories, involved
  members, payment descriptions and exact amounts (such as `12,50` or `12.50`).
  Date, category, person and entry type combine. Date uses the expense or payment
  date with inclusive custom bounds. Person includes payers and members sharing
  the cost, both parties to a payment, and members with a nonzero imported net.
  Expenses groups matches by ledger month. Activity orders them by creation time.
  Both views count all matches and reveal 30 at a time.
- **Celebrations**: creating a split expense (in-group dialog and the global
  quick-add) fires a ~1.5s checkmark badge-pop (an expanding ring ripple + a 6-dot
  burst, then a 450ms check draw), and a settle-up fires a ~1.5s canvas confetti
  burst, via `useCelebration()`
  (`src/components/providers/celebration-provider.tsx`) — two of the three sanctioned
  exceptions to the ≤250ms motion rule ([architecture.md](architecture.md#17-shared-ui-implementation-rules); the jiggle-mode
  wobble is the third). Under reduced motion `celebrate()` returns `false` and callers
  fall back to the flash-highlight row + toast.
- **New since last visit**: `UserPreferences.splitLastSeenAt?: Record<groupId, ISO>`
  is a per-group watermark written by `markSplitGroupSeen(groupId, seenAt)`
  (`src/lib/actions/split-groups.ts`; membership-checked,
  `markSplitGroupSeenSchema` ISO datetime, future-clamped, monotonic forward-only,
  merged into the latest record in one transaction by `advanceSplitGroupSeen`). The detail page snapshots the watermark **at
  mount** (never updated during the visit) and marks rows created after it **by
  other members** with a primary dot (+ sr-only "New"); it persists the watermark
  forward via dwell-marking — `useDwellSeen` (`src/lib/hooks/use-dwell-seen.ts`, IO
  threshold 0.5, ~1.6s continuous dwell) feeds `computeSeenWatermark`
  (`split-utils.ts`, pure): a **contiguous frontier** from the newest row (own rows
  auto-pass; a never-on-screen row is never marked), debounced 2s with an unmount
  flush. A first-ever visit shows no dots and stamps the baseline to now. Accepted
  edges: your own off-page quick-adds self-dot until you open the group, and the
  watermark only considers loaded months.
- **Global quick-add** (44px sidebar action in `sidebar-nav.tsx`, 44px mobile toolbar action in `mobile-top-bar.tsx`, both using `AppLayout.openSplitQuickAdd`) opens the
  `entityType: 'split-expense'` drawer → `QuickAddSplitModal`
  (`quick-add-split-modal.tsx`): title + amount is enough — `quickAddSplitExpense`
  defaults to *you paid, split equally, today*, with `guessCategory` and
  "Save & add another". The **amount field is first and autofocused** (the daily-driver
  hot path is "enter a number"); `split-expense-dialog.tsx` mirrors the amount-first
  order and autofocuses amount only when creating. Accepts an optional `bankLink`
  (prefilled by the bank ledger's "Split this"); after a successful save the modal
  fire-and-forget calls `setDefaultSplitGroup` so the next quick-add preselects the
  last-used group. Quick-add and group expense dialogs keep Cancel and save
  controls in a persistent safe-area footer. The editor also offers Delete;
  cancellation or failure preserves its draft, and dismissal is guarded while
  saving or deleting.
- **Shared `<SplitEditor>`** (`split-editor.tsx`; logic in `src/lib/split-draft.ts`,
  unit-tested): the single "how to split" UI used by quick-add, group add/edit
  (`split-expense-dialog.tsx`) and recurring dialogs. Presets `me-equal` / `me-full` /
  `other-equal` / `other-full` plus **Custom** (pick payer; split by exact amounts or
  percentages). `resolveDraftSpec` maps the draft to the engine's `exact`/`percent`
  modes; members left blank **auto-absorb the remainder equally** (with two people, one
  entered value fills the other), with errors when entered values exceed the
  total / 100%. Recurring rules use `draftFromSpec` only for explicit split edits.
- **Edit expense.** `SplitExpenseDialog` keeps the record as opened.
  `RecordedExpenseSplit` shows actual payer and owed amounts for native entries
  and signed balance changes for net-only imports. The `preserveSplit` path of
  `updateSplitExpense` accepts only changed description, category, date and note
  fields. `mergeExpenseDetails` applies them to the latest row under the group lock.
  Independent edits survive and conflicting changes to the same field prompt
  review. A null note clears it. An unchanged retry returns the saved row without
  another write or activity notification. This also works for zero-cost imports
  and settled expenses involving former members.
- **Change amount or split.** `draftFromExpense` checks presets against recorded
  cents. It uses exact amounts when a changed roster or rounded percentages
  would redistribute cents. Unknown payers require a choice. Allocation edits
  check the opening revision and reviewed members. If the payer or shares are
  missing, `ReplacementSummary` compares each affected member’s recorded and
  proposed balance before the user confirms. “Keep recorded split” discards
  the proposed allocation and keeps the receipt edits.
- `split-activity-feed.tsx` renders the cross-group feed (see Home, §4);
  `category-icon.tsx` maps categories to icons. Split categories are
  `SPLIT_CATEGORIES` in `src/lib/constants.ts` (mirrors Splitwise's set).

The detail page applies confirmed saves through `src/lib/split-ui-state.ts` before
celebration: one row per id, summary/balance deltas, and a creation-ordered activity
entry. Read generations reject responses predating a save or deletion. A saved
backdated month is revealed and reconciled with an authoritative read; deletion
refreshes the summary and balances without applying a second local delta.
Expense and settlement dialog drafts reset on opening, not on live data refreshes.
`getSplitActivity` uses `getRecentExpenses` to query the newest creations across all
storage months, capped at 100 per group before taking the cross-group limit.

### Home Assistant notifications

Split mutations POST one JSON payload to a Home Assistant webhook, which fans it out
to the recipients' phones (HA owns the delivery policy; Sampolio owns the payload).
Engine: `src/lib/split-notify.ts` — a **plain server module, NOT `'use server'`**
(synchronous exports, and the transport must never become a client-invokable
endpoint). Emitted **post-response** through `after()` from `next/server` — the only
use of that hook in the codebase — so a slow or dead Home Assistant can never fail or
delay a save.

**Configuration.** `getSplitNotifyConfig()` needs `HA_WEBHOOK_URL` (the full webhook
URL, secret id included) **and** `AUTH_URL` (the deep-link base, trailing slash
stripped). Either missing/blank ⇒ null ⇒ the feature is hard-disabled with **zero
network calls**, mirroring `getBankConfig()`. Under `next dev` only a loopback webhook
is used (to test, point `HA_WEBHOOK_URL` at a local listener); production's webhook
from `.env` is ignored unless `SAMPOLIO_DEV_EXTERNAL_APIS=1` ([`docs/operations.md`](operations.md) §10). See
[`docs/operations.md`](operations.md) §9.

**Events and their author.**

| Event | Raised by | `author` |
|---|---|---|
| `expense.created` | `createSplitExpense`, `quickAddSplitExpense` | the acting member |
| `expense.updated` | `updateSplitExpense` | the acting member |
| `expense.deleted` | `deleteSplitExpense` | the acting member |
| `payment.recorded` | `recordSettleUp`, `recordBankRepayment` when creating a payment | the **recorder** (may differ from the payer) |
| `expense.generated` | `saveRecurringRule` or `catchUpGroupRecurrences` (one per new row) | the **rule's payer** (matches the row's `createdByUserId`) |

**Recipients and opt-out.** `recipients` = the group's members **minus the author**,
minus anyone who turned that event off. Each entry is `{ id, name, email }` (the
`author` object deliberately carries no email). The per-user opt-out lives in
`UserPreferences.splitNotificationPrefs?: Partial<Record<SplitNotifyEvent, boolean>>`
— **opt-out semantics**: an absent object, an absent key, or `true` all mean
*notify me*; only an explicit `false` disables (`isSplitNotifyEnabled`). No migration
was needed and new event types default to on. Preferences are read with the **plain**
db read (not the `'use cache'` wrapper — `after()` runs outside a reliable cache
scope). UI: Settings → General → **"Push notifications"** (both display modes) with
five toggles — New expenses / Edited expenses / Deleted expenses / Settle-ups /
Recurring expenses. `updateSplitNotificationPrefs` saves one event at a time.
`getSettingsData().data.pushConfigured` tells the panel whether the server has a
webhook. When it lacks one, an info `AlertBanner` says so and the toggles still save.

**Skip rules.** No POST at all when: the feature is unconfigured; `recipients` is
empty (a solo group, or every other member opted out — `buildSplitWebhookPayload`
returns `null`); or a **payment** row is deleted (`deleteSplitExpense` snapshots the
row first and only notifies for `kind === 'expense'`).

**Timeout & redaction.** One `fetch` per event, aborted after **5s**
(`SPLIT_NOTIFY_TIMEOUT_MS`). `postWebhook` never rejects: a non-2xx logs
`Split webhook delivery failed ({event}): HTTP {status}`, a throw logs the event plus
the error's `name`. The **webhook URL is never logged** (it embeds the secret webhook
id) and neither is any payload content (names, emails, titles, amounts). Delivery is
best-effort — no retry, no queue, no delivery log.

**Payload contract.** `message` is prebuilt (fi-FI money via `formatCents`) so the HA
automation needs no formatting logic; `url` deep-links to the group.

```jsonc
{
  "event": "expense.created",          // one of the five above
  "ts": "2026-03-04T10:20:30.000Z",   // ISO event timestamp
  "message": "Alex added 'Groceries' — €42,50 in Flatmates",
  "url": "https://money.example.com/split/g1",
  "group":  { "id": "g1", "name": "Flatmates", "emoji": "🏠", "currency": "EUR" },
  "author": { "id": "a1", "name": "Alex" },
  "recipients": [
    { "id": "s1", "name": "Sam", "email": "sam@example.com" },
    { "id": "k1", "name": "Kim", "email": "kim@example.com" }
  ],
  // present for the four expense.* events only
  "expense": {
    "id": "e1", "title": "Groceries", "category": "Food",
    "amountCents": 4250, "currency": "EUR",
    "date": "2026-03-04", "source": "manual"   // 'recurring' for expense.generated
  },
  // present for payment.recorded only
  "payment": { "fromUserId": "s1", "toUserId": "a1", "amountCents": 4250, "currency": "EUR" }
}
```

Message shapes (single quotes around the title, em dash before the amount):

- `expense.created` — `{Author} added '{title}' — {amount} in {group}`
- `expense.updated` — `{Author} updated '{title}' — {amount} in {group}`
- `expense.deleted` — `{Author} deleted '{title}' — {amount} in {group}`
- `expense.generated` — `Recurring expense '{title}' — {amount} added in {group} (paid by {payer})`
- `payment.recorded` — `{Payer} paid {Payee} {amount} in {group}`, plus
  ` (recorded by {Author})` **only** when a third member logged it

An unknown member id renders as `Someone`. The pure builder + opt-out gate +
transport are unit-tested in `src/lib/split-notify.test.ts`.

## 2. Budgets (trip/project budgets with grant funding)

### Storage & access

A `Budget` is user-scoped and stored as **one document** (a `budget` row) with
`lines`, `fundingSources`, and `expenseEntries` embedded (`src/lib/db/budgets.ts`). One read/write per edit, one cache tag
`user:{userId}:budgets`. Actions in `src/lib/actions/budgets.ts` load via
`loadOwnBudget` (session user only).

### Pure engine (`src/lib/budget-utils.ts`)

- `expandBudgetLines` expands one-off lines (their `month`, clamped into the period)
  and monthly lines (their `startMonth…endMonth` range, clamped) into per-month costs.
- `allocateFunding` — deterministic greedy allocation of funding to planned costs:
  **restricted** sources (`restrictedToCategories` non-empty) go first, most
  constrained first (fewest allowed categories, ties by list order); each walks its
  allowed categories by **descending uncovered cost** (ties alphabetical). A restricted
  source's leftover is `unusableSurplus` — it can never pay other categories and is
  never netted against out-of-pocket. Unrestricted sources then fill remaining costs the
  same way; their surplus stays usable. (Deliberately greedy, not max-flow — see the
  function comment.)
- `expandFundingReceipts` — when usable money arrives: `upfront` → first month;
  `monthly` → even split across the period; `specific-month` → that month (clamped).
- `computeFeasibility(budget)` → `{ totalCosts, totalFunding, usableFunding,
  unusableSurplus, outOfPocket, freeSurplus, allocation, perMonth[] }` where
  `outOfPocket = max(0, totalCosts − usableFunding)` and each `BudgetMonthRow` carries
  planned costs, funding received, net, and cumulative net. Computed client-side on the
  budget page and server-side for injection.
- `computeActualsRollup` — planned vs. actual per category and claimed vs. usable per
  funding source, from the expense log. **Entries dated outside the period still
  count** ("real trips bleed at the edges").
- `computeBudgetTransfers(budget)` — the injected lines (below), converted by
  `budget.exchangeRate ?? 1`.

**Per-diem sources** always store `amount = perDiemRate × perDiemDays`
(`calcPerDiemTotal`; recomputed by `withPerDiemAmount` on every save in the actions).

**Trip-funded per-diem sources** (`BudgetFundingSource.linkedTripId?`): a per-diem
funding source can instead draw its amount from a linked `Trip`'s live per-diem total.
The funding schema requires **rate + days XOR `linkedTripId`**, and rejects
`linkedTripId` on any non-per-diem funding type. The stored `amount` is a write-time
snapshot; `hydrateBudgetFundingFromTrips(budget, trips)` (pure, `budget-utils.ts`)
re-derives it from `calculatePerDiem(trip).total` at **read time** in `getBudgets` /
`getBudgetById` and in `getBudgetTransfersForAccount` — a missing/deleted trip leaves
the stored snapshot standing. Linking requires **`budget.currency === 'EUR'`**, and a
trip funds **at most one budget** (`resolveTripLinkedAmount` scans every budget's
funding sources; conflict → a curly-quote "already funds …" error). The funding dialog's
per-diem editor offers a `SelectButton` "From a trip | Manual rate × days"; the trip
options show live per-diem totals, already-linked trips are disabled, and picking one
prefills the source name + `specific-month` timing at the trip's reimbursement month. A
**"New trip" button** in trip mode creates a trip without leaving the budget: it opens
`TripDialog` layered over the funding dialog, prefilled from the budget (name,
`linkedAccountId`, reimbursement month = `budget.endMonth`; `TripDialog` takes an
optional create-only `initial` prop and its `onSaved` passes the created `Trip`
through); on save the funding dialog auto-selects the new trip and refreshes the page's
trips list via `onTripsChanged`. A funding row shows "from trip: {name}" deep-linked to
`/budgets#trips` (amber hint if the trip was deleted), and the `TripCard` shows a
"Funds: {budget}" tag.

**Double-count guard**: a trip whose per-diem already reaches cashflow through a budget
must NOT also inject its own `source: 'trip'` reimbursement income —
`tripIdsFundedByActiveBudgets(budgets)` (confirmed && `!isArchived` && `linkedAccountId`
&& a per-diem source with `linkedTripId`) is subtracted inside
`getTripTransfersForAccount`. A draft or archived budget doesn't suppress the trip
(the money isn't reaching cashflow yet, so the trip keeps injecting). The
`confirmBudget` toast mentions the handoff, and deleting a trip that funds a budget warns.

### Confirm / unconfirm & cashflow injection

`status: 'draft' | 'confirmed'` is changed **only** by `confirmBudget` /
`unconfirmBudget`. `confirmBudget(budgetId, { linkedAccountId, exchangeRate? })`
requires the budget to be unarchived and — when the budget currency differs from the
account currency — a positive `exchangeRate` (`1 budget unit = X account units`).
`unconfirmBudget` reverts to `'draft'` but keeps `linkedAccountId`/`exchangeRate` so
re-confirming is one click. `updateBudget` refuses a currency change that would leave a
confirmed, linked budget without a rate.

`getBudgetTransfersForAccount` (`src/lib/projection-inputs.ts`) selects budgets with
`status === 'confirmed' && !isArchived && linkedAccountId === accountId` and injects up
to **2 aggregated read-only lines per month** (one expense = planned costs, one income =
usable funding received; amounts > 0.005 only) as the 8th parameter of
`calculateProjection` — rendered with `source: 'budget'` and deep-linking to
`/budgets/{id}`. Errors never break the cashflow projection. Elapsed confirmed months
disappear behind the reconciliation anchor naturally — see
[projections-and-reconciliation.md](projections-and-reconciliation.md).

**Regular income** (`includeRegularIncome`) is pulled into the budget page
**display-only** via the existing `getProjection` (excluding `source === 'budget'`
lines); it never enters the out-of-pocket math and is never injected back — no double
counting by construction.

### Expense log & CSV export

Entries can come from a bank row, once (`bankLink`; [spending.md](spending.md) §2).
`BudgetExpenseEntry.date` is a plain `'YYYY-MM-DD'` string (month = `date.slice(0, 7)`,
never `new Date()` parsing). Exports (`src/lib/budget-csv.ts` on top of
`src/lib/csv-utils.ts`): `buildExpenseLogCsv` (itemized spending log with a total row)
and `buildBudgetSummaryCsv` (planned vs. spent per category + funding-source section).
`toCsv` emits **semicolon delimiter + UTF-8 BOM + CRLF + comma decimals**
(`formatCsvNumber`) so files open correctly by double-click in fi-FI Excel;
`downloadCsv` triggers the browser download.

Budget UI categories come from the short `BUDGET_CATEGORIES` list in
`src/lib/constants.ts` (Accommodation, Travel, Local transport, Food, Insurance, Fees,
Equipment, Other) — not the cashflow `ITEM_CATEGORIES`.

### UI

`/budgets` is the merged **"Trips & Budgets"** page (nav entry `budgets`, label
"Trips & Budgets", `MdLuggage`): two stacked sections — Trips first
(`src/components/trips/trips-section.tsx`, `<section id="trips">`) then Budgets
(`src/components/budgets/budgets-section.tsx`, `<section id="budgets">`, the budget
list with `budget-card.tsx`) — fetched together (`Promise.all([getBudgets, getTrips,
getAccounts])`, one `loaded` flag + `useDataRefresh` subscription). `/budgets/[id]` is the
single-page budget editor, unchanged. Components in `src/components/budgets/`:
`budget-setup-wizard.tsx` (4 steps: "The plan",
"What it costs", "Who's paying", "Does it add up?"; templates in
`budget-templates.ts`), `budget-verdict-card.tsx` (feasibility headline),
`budget-coverage-bars.tsx`, `budget-vs-actual-bars.tsx`, `budget-month-chart.tsx`,
`budget-expense-log.tsx`, `budget-confirm-dialog.tsx`, `budget-export-dialog.tsx`,
`budget-dialogs.tsx` / `budget-panels.tsx` (line/funding editors).

## 3. Goals

Financial targets tracked against a projection, surfaced at **`/goals`**
(`src/app/(dashboard)/goals/page.tsx`): a budgets-style card grid with a
`ProgressBar`, on-track/behind/achieved `Tag`, projected reach date, archived
toggle, and a create/edit dialog (`src/components/goals/goal-dialog.tsx`, RHF +
`zodResolver(goalSchema)`; the account dropdown appears for `account-balance`
goals — `goalSchema` superRefines `linkedAccountId` required then — and a manual
amount input for `manual` goals). Nav entry `goals` in `nav-config.tsx`
(`MdFlag`; with the default tabs it lands in the mobile "More" drawer in Advanced
mode, while in Simple mode it is one of the four default bottom tabs, replacing
Overview — see `DEFAULT_BOTTOM_NAV_IDS_SIMPLE` in `src/lib/bottom-nav-prefs.ts`;
either way a user can put it on the bottom bar from Settings → General → Mobile
navigation) and a `nav-goals` command in the command palette.

**Along the way**: a manual goal has "+ Add money" (`addToGoal`; a negative amount takes money
out). Goals can carry an `emoji`. Each quarter is celebrated once
(`useGoalMilestones`, stored as `celebratedMilestone` by `recordGoalMilestone`): a check mark at
25, 50 and 75 %, confetti at 100 %, only text under reduced motion.
`/goals?goal={id}` reveals the card even when its archived section is collapsed.

**Goal type**: every goal is either a **reserve** (default; money set aside and
kept — never removed from a projection) or a **spend** goal (an amount you plan to
actually spend at the target date). A spend goal tracked against an account
balance, with a target date, may opt into **`injectIntoCashflow`**: the target
amount is then injected as a real read-only expense line (`Goal: {name}`, category
`Goals`, `source: 'goal'`) in the linked account's cashflow at the target month —
see `getGoalTransfersForAccount` in
[projections-and-reconciliation.md](projections-and-reconciliation.md) §5. The
single predicate deciding whether a goal injects,
`goalInjectsIntoCashflow(goal)` (`src/lib/goal-utils.ts`), is shared by that
gatherer and the goal-plan engine below — it requires `goalType === 'spend'`,
`injectIntoCashflow: true`, a `targetDate`, `trackingMethod ===
'account-balance'`, a `linkedAccountId`, and not archived.

**Priority & the joint funding plan**: an optional `priority` (lower funds
first; unset sorts after every prioritized goal, ordered by target date, then
name — `compareGoalsForPlan`) lets goals that compete for the same money queue
up realistically instead of each pretending it has the whole pool to itself.
Active goals are planned jointly by `computeGoalPlan(goals, cashProjections,
wealthProjections)`:

- **Pools**: an account-balance goal draws on its linked account's balance;
  a net-worth goal draws on total net worth. **Every** non-manual goal's claim
  (its `targetAmount`, held as a constant reservation) also reduces the
  net-worth pool — an account reservation is spoken-for wealth at the
  whole-net-worth level too, so a net-worth goal sees less headroom once an
  earlier account-balance goal has claimed its share.
- **The double-claim guard**: an injecting goal's claim drops to **0** from its
  target month onward — by then the expense line has already removed the money
  from the projection, so reserving it again would double-count it. The
  injecting goal's own evaluation, symmetrically, **adds its target amount
  back** for months at/after the target date, so its own feasibility is judged
  against the pre-spend balance.
- Manual goals are **standalone** — no pool, no claims, unaffected by (and
  invisible to) the plan.
- Each `GoalPlanEntry` also carries `competingGoalIds` (earlier goals sharing a
  pool), `claimedAheadNow`, and `requiredMonthlySaving` (`max(0, targetAmount −
  currentAmount) / monthsUntil(targetDate)`, `null` with no target date, once
  already reached, or `targetDatePassed: true`). `GoalCard` surfaces these as an
  "After N other goal(s)" caption and a "Save ~€X/mo…" line.

Archived goals are **not** planned jointly (no claims to reason about) and keep
the standalone `calculateGoalProgress` path.

**Progress data comes from one aggregate read**, `getGoalsPageData`
(`src/lib/actions/dashboard-data.ts`): goals, all accounts (archived included, for the
picker and the missing-account warning), and — whenever **any** active non-manual goal
exists (an account-balance goal's claim needs the net-worth pool too, not just
net-worth goals) — the wealth inputs from `gatherWealthInputs`, which also project every
(archived) goal-linked account (`extraProjectionAccountIds`) without adding it to the
wealth totals. The page reuses those per-account series for account-balance goals and
runs `assembleWealthProjection` (`src/lib/wealth-assembly.ts`, shared with Overview) in
the browser. A failed load shows an error `AlertBanner` with Retry and keeps the last
loaded goals (never an empty "no goals" state). A goal whose linked account no longer
exists shows a warning on its card (progress 0). Amounts display in the goal's currency, no conversion. The backend:

- **Type** `Goal` (`src/types/index.ts`): `targetAmount`, `currency`,
  `targetDate?: string` (**`YYYY-MM`**), `trackingMethod`, `linkedAccountId?`,
  `currentManualAmount?`, `goalType?: 'reserve' | 'spend'` (readers default
  missing to `'reserve'` — **no migration of stored goals**), `priority?: number
  | null`, `injectIntoCashflow?: boolean`, `isArchived?`, plus
  `CreateGoalRequest` / `UpdateGoalRequest`.
- **DB** (`src/lib/db/goals.ts`): one `goal` row per goal; `getGoals` returns goals **sorted by name**
  (archived ones included).
- **Cached queries**: `cachedGetGoals` / `cachedGetGoalById` in `src/lib/db/cached.ts`,
  tag `user:{userId}:goals`.
- **Actions** (`src/lib/actions/goals.ts`): `getGoals`, `getGoalById`, `createGoal`,
  `updateGoal` (accepts `isArchived`), `deleteGoal` — standard auth + Zod + `updateTag`.
  The action-layer Zod schemas mirror the client `goalSchema`'s `superRefine`:
  `injectIntoCashflow: true` requires `goalType === 'spend'`, a `targetDate`, and
  `trackingMethod === 'account-balance'`, or the request is rejected server-side
  even if a client bypasses the form. Clearing `priority` must send `null`
  (`.nullable()`) — `undefined` is dropped by server-action serialization.
- **Form schema**: `goalSchema` in `src/lib/schemas/goal.schema.ts` (no
  schema-level `.default()` on `goalType` — that would diverge zod's input/output
  types and break the RHF resolver's inference; the dialog always sends an
  explicit value).
- **Pure engine** (`src/lib/goal-utils.ts`):
  - `calculateGoalProgress(goal, cashProjections?, wealthProjections?)` →
    `{ currentAmount, targetAmount, percentComplete (clamped [0,100]),
    projectedAmountAtTarget, onTrack, projectedDate }`. Tracking methods:
    - `'manual'` — `currentAmount = currentManualAmount`; on-track ⇔ 100%;
    - `'account-balance'` — reads the linked account's monthly projections
      (current = first month's `startingBalance`; `projectedDate` = first month
      whose `endingBalance ≥ target`);
    - `'net-worth'` — same logic against `WealthProjectionMonth.netWorth`.
  - `computeGoalShifts` (`src/lib/goal-impact.ts`) — which goals a What If scenario moves.
  - `goalInjectsIntoCashflow(goal)` — the injection predicate (see above).
  - `compareGoalsForPlan(a, b)` — the joint-plan ordering (see above).
  - `computeGoalPlan(goals, cashProjections, wealthProjections): { entries:
    GoalPlanEntry[] }` — the joint funding plan (see above). Caller passes
    **active** goals only.

  Goals only **read** projections for their own progress computation; the one
  exception is an injecting spend goal, which **writes back** a real expense
  line via `GoalTransfer` (§5 of
  [projections-and-reconciliation.md](projections-and-reconciliation.md)) —
  every other goal type/mode still never feeds back into the cashflow/wealth
  engines.

## 4. Trips (Vero.fi per-diem calculator)

Tax-exempt per-diem allowances for business travel, surfaced as the **Trips section
of the merged "Trips & Budgets" page at `/budgets`**
(`src/components/trips/trips-section.tsx`, `<section id="trips">`, rendered above
the Budgets section; `/trips` is a server `redirect('/budgets')` for old links and
stays in `PROTECTED_PREFIXES`): a Goals-style card grid (name, destination,
departure→return date/time + duration, status `Tag`, per-diem total, linked
account, reimbursement month, quick status-advance button) with a collapsed
"reimbursed" section, and a create/edit dialog
(`src/components/trips/trip-dialog.tsx`, RHF + `zodResolver(tripSchema)`) plus a
presentational `PerDiemBreakdown` component. There is no separate `trips` nav entry
(the `budgets` entry covers both; hidden in Simple mode — reachable from Home's
feature grid); the command palette keeps a `nav-trips` command ("Go to Trips (per
diem)") routing to `/budgets`. Cashflow, Budget Funding and search link to
`/budgets?trip={id}#trips`. Like Goals, `TripsSection` uses `useHighlightParam`
to expand the matching section, focus and highlight the card, and keep the
section open after removing the target parameter. The month on a trip card is
the expected reimbursement month. Marking it reimbursed records a status,
without recording the actual payment date.

**The rules** (Finnish Tax Administration decisions VH/6575/00.01.00/2025 for 2026 and
929/2026 for 2027, implemented in `src/lib/per-diem-utils.ts` against the euro amounts in
`src/lib/per-diem-rates.ts`):

- The trip is measured from departure to return date/time
  (`computeTripHours` — parses both as **local** date/times and diffs epoch ms at
  minute precision; a trip crossing a DST transition is off by ±1h from the literal
  wall-clock span, an accepted simplification). Each full 24h slice from departure
  is a "travel day" earning a **full** per diem at that slice's country rate
  (the domestic full amount, else that country's listed rate, or the default for an unlisted
  destination).
- The trailing remainder slice (R hours left over):
  - **No full day at all** (whole trip < 24h), domestic: R > 10h → full (€54);
    R > 6h → partial (€25); else nothing.
  - **No full day at all, foreign**: R ≥ 10h → the country's full per diem (§13:
    "lasting a minimum of 10 hours"); under 10h the **domestic** provisions and
    amounts apply instead (R > 6h → domestic partial €25); else nothing.
  - **≥ 1 full day, remainder lands back in Finland**: R ≥ 2h → extra partial
    (€25); R > 6h → extra full (€54) instead (checked full-first, since R > 6h
    implies R ≥ 2h).
  - **≥ 1 full day, remainder abroad**: R > 10h → full country rate; R > 2h → half
    the country rate (`half-foreign`); else nothing.
- **Free meals**: a full or half-foreign day is halved at 2+ free meals (§13
  defines foreign "free meals" as two meals); a domestic partial day is halved at
  1+ free meal (§12). A per-day manual `overrideAmount` always wins, applied
  after the meal reduction.
- Each day is rounded to cents; the trip total is the sum.

**Per-day country attribution & simplifications**: `TripDay.countryCode` is
editable per day (a `Dropdown` in the day editor) — the day list defaults every
full slice to the trip's `destinationCountry` and the remainder slice to the last
full day's (possibly edited) country, or the destination when there's no full
day (`generateTripDays`), but a multi-leg trip is modeled entirely through these
per-day overrides, not a route. There's no kilometre/mileage allowance — only the
daily per-diem. `generateTripDays` re-runs on every start/end/destination change
and preserves existing per-day edits (country/meals/override) by matching the new
slice's calendar date against the old one, falling back to the same slice index
when dates shifted (a simple, deterministic rule, not a diff/merge).

**Rates by year and snapshotting**: `src/lib/per-diem-rates.ts` holds the official amounts
per calendar year. Every `Trip` stores the rates it uses (`TripRateSnapshot` with its
`year`; absent = 2026), prefilled by `buildTripRates(start, end)` and editable in a
collapsed "Per-diem rates" panel, so a later table never alters a planned or reimbursed
trip. Each decision covers "business travel or part thereof" in its own year: a trip
crossing New Year also stores `ratesNextYear`, and `calculatePerDiem` uses it for days
dated after the departure year. An untouched new trip follows its dates; a saved trip or
hand-edited amounts stay put, and `rateNotice` offers the right year's amounts (or says
that a year has none yet) in the dialog and on the card. Reimbursed trips show no notice.

**Cashflow injection**: a trip with `status !== 'reimbursed'` injects
`calculatePerDiem(trip).total` as a read-only `source: 'trip'` income line
("Per diem: {name}") in its linked account's cashflow at
`expectedReimbursementMonth` — see `getTripTransfersForAccount` in
[projections-and-reconciliation.md](projections-and-reconciliation.md) §5.
Advancing status to `'reimbursed'` (a one-click action on the trip card) stops the
injection; the card surfaces that consequence as a hint the moment a trip is
marked `'completed'`. A trip whose per-diem is **already funded through an active
(confirmed, account-linked) budget** via `linkedTripId` also stops injecting its own
line — the guard `tripIdsFundedByActiveBudgets` in `getTripTransfersForAccount` (see
§Budgets → "Double-count guard") — so the budget's funding-income line isn't
double-counted. The backend:

- **Type** `Trip` (`src/types/index.ts`): `destinationCountry`, `startDateTime` /
  `endDateTime` (**`YYYY-MM-DDTHH:mm`**, local), `days: TripDay[]`, `rates:
  TripRateSnapshot`, `linkedAccountId`, `expectedReimbursementMonth` (**`YYYY-MM`**),
  `status: 'planned' | 'completed' | 'reimbursed'`, `notes?`, plus
  `CreateTripRequest` / `UpdateTripRequest`.
- **DB** (`src/lib/db/trips.ts`): one `trip` row per trip; `getTrips` returns trips sorted by
  `startDateTime` descending (newest first).
- **Cached queries**: `cachedGetTrips` / `cachedGetTripById` in
  `src/lib/db/cached.ts`, tag `user:{userId}:trips`.
- **Actions** (`src/lib/actions/trips.ts`): `getTrips`, `getTripById`,
  `createTrip`, `updateTrip`, `deleteTrip` — standard auth + Zod + `updateTag`.
- **Form/action schema**: `tripSchema` / `updateTripSchema` in
  `src/lib/schemas/trip.schema.ts` (day/rate-snapshot sub-schemas; refines
  `endDateTime > startDateTime`).
- **Pure engine** (`src/lib/per-diem-utils.ts`, unit-tested): `computeTripHours`,
  `computeSliceCount`, `generateTripDays`, `resolveDayRate`, `calculatePerDiem(trip)
  → { days: TravelDayBreakdown[], total }`.

Trips only **write** into the cashflow projection via this one injected income
line — there's no other read-back, and (unlike Goals) there's no joint-funding
plan to reason about since a per-diem total is a fixed, self-contained
computation rather than a pool claim.

## 5. Home dashboard (`/`)

`src/app/(dashboard)/page.tsx` renders
`HomeDashboard` (`src/components/home/home-dashboard.tsx`, client) inside the dashboard
group's authenticated shell. Its data comes from
**one** aggregate read, `getHomeData` (`src/lib/actions/dashboard-data.ts`): glance,
bank strip, bank attention, split groups with balances, and split activity, each part
resolving empty (logged) on failure instead of failing the page. It shows:

- a **bank-connection attention banner** (`BankAttentionBanner`, shared with Overview's
  `BannerStack` — see [bank-sync.md](bank-sync.md) §11) when a connection needs attention
  (expired/expiring consent or a failing sync), from `getBankConnectionsNeedingAttention`;
  its action button routes to `/settings?tab=banking`, where every connection can be
  reconnected, or to `/bank` when the bank data needs review;
- a **top glance row** — bank balances first, the projection beside them:
  - an **"Accounts & cards" strip**: compact per-account tiles (2-col grid) from the
    `getHomeBankGlance` action — every non-excluded bank link with at least one
    transaction in the last 30 days (the link's `syncCursor.lastBookingDate` answers
    it without decoding the ledger; an older or missing cursor falls back to scanning
    the ledger by `txDisplayDate`, any status — a pending row counts as activity); cash/savings tiles show `lastBalance` (negative in red), card tiles
    show live used amount `/ limit` (`effectiveCardNumbers`) with a thin used-ratio bar
    (amber at ≥80%; no bar when no limit is known). Tiles link to `/bank`, follow the
    user's `bankAccountOrder`, format each in its own currency (no aggregate), and the
    strip disappears entirely when bank sync is unconfigured or nothing was active;
  - the **outlook card** (`src/components/home/outlook-card.tsx`) for the first non-archived
    account. With a bank link it shows **safe to spend** (`computeSafeToSpend`,
    `src/lib/home-outlook.ts`): the balance now, minus what the current month still expects to
    pay. Income that hasn't arrived is left out, and money reserved for goals is named
    separately, not subtracted. Without a bank link it shows the projected end-of-month
    balance (`computeHomeGlance`). Tapping it opens the calculation in words;
- **Coming up** (`coming-up-card.tsx`, `computeUpcoming`): the next 14 days. A date comes from the
  item's `dueDay`, the card's due day, the mortgage's debit date (`getDebitDate`) or the usual day in
  the bank history (`usualDay`); without any, the line says "sometime this month". Each line
  links to what it is (`src/lib/line-links.ts`);
- **reminders** through Overview's `BannerStack` (check-in, Euribor, budget), and a **recap offer**
  (`recap-offer.tsx`, `recapToOffer`): the finished month until the 10th, or the year from
  15 December through January. Dismissing is per device;
- a material greeting header (adding a shared expense happens via the sidebar or
  mobile toolbar quick-add — see §1 — without covering content);
- one merged **Split card**: an overall-position line from `aggregatePairwiseNets`'
  `totalByCurrency` (single currency → colored owed/owe amount; several → a neutral
  "Balances across multiple currencies" — never a naive cross-currency sum), an
  "All groups" link, per-group **tiles** in a 2-col (3-col ≥sm) grid (emoji, name,
  counterparty avatar, "you're owed / you owe €X" phrase that wraps rather than
  truncates), then a divided **Recent activity** section: `getSplitActivity(5)` (reads
  each group's five newest creations across all storage months) rendered by `SplitActivityFeed`
  (`emptyText="No recent activity"`), showing each actor's `<UserAvatar>` and
  `added by {actorName}` ("added by You" for own rows); clicking an event navigates to
  its group;
- a **feature grid** built from the shared `navItems` (minus `home`).

After the first paint it runs `catchUpGroupRecurrences` (a mutation, so a separate
call) only for groups with an active recurrence rule and re-reads `getHomeData` when any
result reports `changed` (§1); it refetches through `useDataRefresh` (any data change, other tabs, returning to the app).

### Monthly recap and year in review

`src/lib/monthly-recap.ts` (pure, tested) builds up to five cards about a finished month or the
year so far: net worth, spending, what stood out, Split and goals. A card without data is
left out. `getRecapData` (`src/lib/actions/recap.ts`) returns figures only; the sentences are
built in the browser so Demo mode masks them. Opened from Home, the search box
("Monthly recap", "Year in review") and after a check-in (`AppContext.openRecap`).

## 6. Overview (`/overview`)

`src/app/(dashboard)/overview/page.tsx` (client component) is the wealth dashboard; its
own `AGENTS.md` in the same directory has the full breakdown, including the data flow
(one `getOverviewData` read, the error/Retry behavior, and the hero derivation in
`src/lib/overview-hero.ts`). Summary:

- **KPI tiles**: net worth = cash + investments + receivables − debts − card
  liabilities + mortgage equity + split net. Rendered with the shared `KpiTile`
  (`src/components/ui/kpi-tile.tsx`; zero-delta badges suppressed) in **grouped
  sections** — Net / Assets / Debts & liabilities (`KpiGroup`,
  `src/components/overview/kpi-group.tsx`, 2-col grid on mobile). In **Simple mode**
  only Net Worth + Cash show, behind a "See all balances" expander; jargon-y tile
  titles use their plain-language wording there (`plainTerm` from
  `src/lib/plain-language.ts`, e.g. Receivables → "Money owed to you"), and dense
  tiles carry a `HelpHint` "?" tooltip in both modes. Clicking the **Net Worth tile**
  opens `NetWorthExplainDialog` (`src/components/overview/net-worth-explain-dialog.tsx`),
  a plain-words row-by-row breakdown whose rows mirror the net-worth sum exactly.
  Cash uses each
  account's **latest snapshot balance** (bank-sync or manual reconciliation, from the
  aggregate's `latestSnapshots` map, `cachedGetLatestSnapshotsByEntity`) with
  `startingBalance` as fallback (`currentCashBalances` in `src/lib/wealth-assembly.ts`). A **"Credit cards"** tile (negative, from
  `getCardLiabilities`) appears when outstanding > 0, with an available-of-limit
  subline + utilization bar when the bank exposes limits; a **"Split balance"** tile
  appears when the net ≠ 0 (see §1) — under Assets when positive, under Debts when
  negative. Clicking a tile opens the `EntityListDrawer`
  (`src/components/ui/entity-list-drawer.tsx`) for create/edit/archive.
- **Wealth distribution bar** ("Where your wealth sits", `WealthDistribution` in
  `src/components/overview/wealth-distribution.tsx`): a slim CSS segmented bar + legend
  below the KPI tiles showing how the current asset total splits across Cash,
  Investments, Receivables, Home equity and a positive Split balance — colored from the
  shared pure `WEALTH_COLORS` map (`src/lib/wealth-chart-style.ts`), `role="img"` with a generated `aria-label` (no
  `ChartExplain`, since it is not a canvas chart), shown in **both** display modes, with
  a footer deducting debts, cards and negative balances from positive segments to reach the Net Worth KPI.
- **Banners** (all via the shared `AlertBanner` in `BannerStack`,
  `src/components/overview/banner-stack.tsx`): monthly **check-in due** (`isCheckInDue` checks
  the latest completed session against the current month). The reminder opens the
  wizard and can be turned off via `UserPreferences.checkInRemindersEnabled` in
  Settings → General → Reminders, for bank-synced users who rarely need manual
  check-ins. Other banners cover **Euribor due** (`isEuriborUpdateDue`, see [mortgage.md](mortgage.md)),
  and **bank consent renewal** (`getBankConnectionsNeedingAttention`, deep-links to
  `/settings?tab=banking` — see [bank-sync.md](bank-sync.md)). The Overview header's
  "Monthly check-in" button is the primary check-in affordance, but it **hides while
  the check-in reminder banner shows** (`isCheckInBannerVisible`) so there is a single
  entry point; it is deliberately **not** in the sidebar/top-bar chrome (still
  reachable via ⌘M and the command palette).
- **Net-worth projection chart** — Overview offers a forecast breakdown and a line
  with past month ends. Both charts and the projected balance use the same selected
  horizon and scope. Total includes the signed Split balance and mortgage equity.
  Liquid subtracts debts and credit cards from cash and investments. The separate
  Liquid Assets tile shows the gross amount. See `src/app/(dashboard)/overview/AGENTS.md`
  for controls and `src/lib/wealth-chart-style.ts` for the shared calculations.
- **This-month impact panel**: top income/expense lines for the current month; account
  balance lines use the same `currentCashBalances` values as the Cash KPI.
- Mortgage equity/liability come from running `calculateMortgageProjection` for the
  member's active mortgages and folding positions into the wealth projection
  (`mortgageProjections` + `currentUserId` guard in `src/lib/wealth-projection.ts`).

## 7. Onboarding wizard & command palette

- **Onboarding** (`src/components/onboarding/onboarding-wizard.tsx`). Where bank sync is
  configured, the first step offers **Connect my bank** (`ConnectBankForm`, shared with Settings).
  The bank's redirect comes back to Settings with the wizard still open, and
  `getOnboardingBank` then supplies the balance and the regular payments to accept
  (`bank-step.tsx`). By hand it asks for an account, income (a simple amount, or a full salary
  prefilled from `UserPreferences.taxDefaults`) and expenses. Both end with the level of detail
  (display mode). Everything is saved in one go at the end (`src/lib/onboarding-save.ts`):
  going back never duplicates anything and a failed save resumes where it stopped.
- **Command palette** (`src/components/ui/command-palette.tsx`): navigation commands
  `nav-home`, `nav-split`, `nav-overview`, `nav-cashflow`, `nav-mortgage`,
  `nav-budgets` ("Go to Trips & Budgets"), `nav-goals`, `nav-trips` ("Go to Trips
  (per diem)" — routes to `/budgets`, same as `nav-budgets`), `nav-bank`,
  `nav-playground`, `nav-settings` (each with a path in the
  `executeCommand` `paths` map) and action commands `action-reconcile`,
  `action-add-income`, `action-add-expense`, `action-add-split-expense`, plus a dynamic
  `dynamic-add` entry: typing "add 12,50 lunch feb" (`src/lib/quick-add-parse.ts`; English
  or Finnish months, comma or point decimals) opens the item form with the values filled in,
  as a one-off when a month is named. From two letters on it also finds the user's own data
  ([spending.md](spending.md) §3). The Base UI dialog keeps keyboard focus inside the palette.
  Arrows move the selected row into view and Enter in Search opens it. Escape or Close returns
  focus to the previous control. The Demo command names the action for the current mask state.
  New pages must add both a `nav-config.tsx` entry and a palette
  command (see root `AGENTS.md`, "Adding things").

## 8. Playground ("What If?", `/playground`)

Ephemeral scenario explorer: `runScenarioProjection` (`src/lib/actions/scenario.ts`)
clones the live projection inputs, applies the requested modifications
(`add-income` / `add-expense` / `remove-item` / `modify-amount`; an `add-*` mod may
carry `isOneOff`/`scheduledDate` to model a one-off event), and runs the real
engine twice — nothing is persisted and no cache tag exists. Engine details in
[projections-and-reconciliation.md](projections-and-reconciliation.md). The page
(`src/app/(dashboard)/playground/page.tsx`, subtitle "Test changes against your real
plan — the same account, income, and bills as your Cashflow — without saving
anything.") adds the account picker, the modification form, and the
current-vs-modified delta view on top, plus:

- **Templates over real items**: besides the add-income/add-expense templates,
  "Cancel something" and "Change an amount" use the account's
  real items (`getScenarioItems`) in a grouped Dropdown and emit
  `remove-item`/`modify-amount` mods.
- **One-off events**: the frequency picker's "Once" option + a month picker send
  `isOneOff: true`/`scheduledDate` ('YYYY-MM'); `applyScenarioModifications` turns
  those into a synthetic one-off `PlannedItem` (`scenario-…` id) instead of a
  recurring item.
- **Staged changes**: "Add another change" stacks 2–3 modifications (chips with
  remove) so one run can answer "raise **and** a new car payment"; a filled form
  joins the run implicitly, keeping the single-change flow one tap.
- **Comparison chart**: a lazy ECharts "Balance over time" line chart
  (`src/components/charts/scenario-comparison-chart.tsx`) draws the dashed Current
  plan vs the solid With-changes series over the full horizon, with a dashed zero
  markLine and a red null-gapped overlay series tracing below-zero stretches
  (deliberately **not** an ECharts `visualMap`, which ECharts 6 applies unreliably
  to 1-D line data).
- **KPIs**: end balance current/modified/difference plus a **"Lowest point"** tile
  (minimum `endingBalance` + its month, red when below zero).
- **Recent runs**: a session-local list of the last 5 runs' labels + end-balance
  deltas for quick comparison (component state only — nothing stored).
- **Your goals move**: goals whose month changes (`goalShifts`), computed with the same joint
  plan as the Goals page (§3), with this account's forecast swapped for the changed one.
- **Putting it in the plan** (`src/components/playground/apply-changes.tsx`): new items are created on
  tap. Changes to existing ones ask first: a repeating item **ends** after the current month
  (`endDate`), so its history stays; something that hasn't happened yet is removed; a new
  amount applies from now on. A salary opens its own form.
- **From a subscription**: `/playground?account={id}&cancel={itemId}` starts with that item left out.

## 9. Data-integration conveniences

- **Recurring-transaction suggestions** (`/bank`): `detectRecurringCandidates`
  (`src/lib/recurring-detection.ts`, pure/tested — ≥3 consecutive months, day ±3,
  amount ±20% of median, one charge/month, no matching tracked item by name or
  amount, and **still recurring**: the latest occurrence must be in the current
  or previous month, else the pattern is treated as stopped and skipped)
  drives `gatherRecurringSuggestions` (`src/lib/recurring-suggestions.ts`), part of the Bank page's
  one request. It also counts the account's mortgage transfers of the last 12 months as covered,
  so the mortgage is never proposed. `RecurringSuggestions` shows one line until opened;
  **Add to plan** creates the item with its usual day, hiding one is per device
  (localStorage `sampolio-dismissed-suggestions`).
- **"Split this" from a bank row** (`/bank` ledger): spend rows get a Split-this
  action — a desktop column and, on mobile, a button that's a **sibling** of the
  row's expand chevron (visible without expanding; nested buttons are invalid
  HTML) — that opens `QuickAddSplitModal` prefilled (`initial` prop: title =
  counterparty, amount, date, `guessCategory`, plus `bankLink` so the created
  expense is linked back to the transaction — see §1 "Bank-transaction linking")
  — hosted inside `bank-ledger-table.tsx`, no drawer plumbing. Duplicate
  warnings, recovered pending→booked suggestions, and confirmation behavior
  are defined in §1 "Bank-transaction linking" above; the ledger shows the
  corresponding flag pill. Positive booked and pending rows offer **Record repayment** as described in the same section.
- **Plan check card** (Overview): `PlanCheckCard`
  (`src/components/overview/forecast-vs-actual-card.tsx`, purely presentational — the
  page passes the primary account's `monthly` + `retrospective` from the
  `getOverviewData` aggregate) with two views behind a month toggle, default via
  `pickDefaultView`. **Last month**: `comparePlanToActual`
  (`src/lib/forecast-vs-actual.ts`, pure/tested) joins the *recurring* part of the
  current plan (one-off planned items and injected card/mortgage/budget lines
  excluded; past forecasts aren't stored) with the last retrospective month's actuals
  by spending category, falling back to merchant-name guesses. The comparison
  excludes card settlements and shows positive uncategorized spending separately.
  Without a categorized baseline or with only uncategorized spending, the card
  avoids a verdict. See `src/app/(dashboard)/overview/AGENTS.md` for row rules. **This month**: `summarizeMonthProgress` over the actualized current
  month — "€X of €Y" progress per category, never judged, expanding to per-item
  paid/"€X left" tags. Hidden only when there's neither a retrospective nor an
  actualized month.
- **Euribor prefill**: `fetchCurrentEuribor12m()` (`src/lib/actions/euribor.ts`)
  fetches the latest 12-month Euribor from the ECB Data Portal
  (series `FM.M.U2.EUR.RT.MM.EURIBOR1YD_.HSTA`, csvdata, 5s timeout, 6h in-memory
  TTL, always-graceful failure) and prefills the Euribor dialog's rate while the
  field still holds its opening default, with a "Prefilled from ECB Data Portal —
  confirm before saving" note. Never auto-applies.
- **Browser check-in notifications** use the account opt-in
  `UserPreferences.checkInNotificationsEnabled` and separate browser permission.
  `CheckinNotifier` in `AppLayout` checks on open and foreground return.
  `getCheckInReminderStatus` verifies the account and returns only whether the
  browser month is due, using `isCheckInDue` from `src/lib/checkin-utils.ts`.
  Months ahead of the server must wait until check-in can save them.
  A generic local notification omits dates and amounts. Delivery uses the service
  worker or, without worker support, the browser Notification constructor.
  `sampolio-checkin-notified:<userId>` in localStorage records the delivered
  month. An existing browser-wide `sampolio-checkin-notified-YYYY-MM` marker
  still covers its own month. Web Locks serialize simultaneous tabs where
  available. Without storage the notifier skips delivery. Signing out, disabling
  reminders or saving the current month cancels pending work in the tab.
  The worker focuses an existing Overview without navigating it, or asks the
  browser to open `/overview`. There is no background push service.
- **Budget ↔ split link**: see §Budgets (`linkedSplitGroupId`) — the viewer's share
  of a linked group's expenses in the budget period renders read-only via
  `buildSplitBudgetEntries` (`src/lib/budget-utils.ts`); never persisted, never in
  feasibility/cashflow math.

## 10. Demo mode (UI-only money masking)

A device-local privacy toggle for showing the app to friends: when on, every monetary value
rendered through `formatCurrency` (and its wrapper `formatCents`) is replaced by a fixed
placeholder mask `€✱✱✱,✱✱` (U+2731 asterisks, U+2212 negatives) — chart *shapes* stay real,
only their axis/label/tooltip text masks. Mechanism (`src/lib/demo-mode.ts`):

- **A process-wide flag on `globalThis`, not React state.** `formatCurrency` is a pure formatter
  called from hundreds of non-component call sites (chart option builders, table cell renderers,
  CSV builders) that can't subscribe to context, so a single boolean
  (`setDemoMask`/`isDemoMasked`) lets every formatter branch synchronously. The slot lives on
  `globalThis` (not a module-scoped `let`) because production chunking may instantiate a shared
  module once per chunk graph — a module-local flag set by AppLayout's copy could then disagree
  with the copy a lazy chart chunk's tooltip formatter reads, leaving masked/unmasked values that
  survive a toggle until a reload. `AppLayout` is the sole writer and syncs it **during render**
  (before returning JSX) from `demoMode`, so the first paint after a toggle already formats
  correctly. `demo-mode.ts` has **zero imports** so `constants.ts` can import it without a cycle.
- **Subscribe at stable route boundaries.** Writing the global formatter flag does not
  trigger React renders. Money-bearing route children retained by AppLayout must
  subscribe to `useAppContext()` even when they need no other layout state; this
  includes HomeDashboard, GoalsPage, SplitGroupDetailPage and BankConnectionsPanel.
  Preserve component identity across toggles so drafts, searches and expanded rows
  survive. Do not key the entire page/app by Demo mode.
- **Persistence is per-device** localStorage (`DEMO_MODE_STORAGE_KEY = 'demo-mode'`), NOT a
  `UserPreferences` field — it's about the screen you're showing, not the account. AppLayout also
  listens for `storage` events, so toggling in one tab/window (e.g. the installed PWA) updates
  every other open tab of the origin. The SSR-safe device store resolves before the money-bearing
  subtree becomes visible; AppLayout keeps it mounted with `visibility: hidden`, `inert` and
  `aria-hidden` plus a skeleton until ready, preserving chart measurements and preventing an
  unmasked first paint without suppressing server-rendered children.
- **No exempt pages**: every page masks, `/mortgage` and `/split` included.
- **NOT masked**: `formatRate`, input fields, and CSV/JSON exports (only display formatting).
- **Chart-memo dep + remount-key rule** (future code must follow): any ECharts `option` `useMemo`
  that calls `formatCurrency` MUST list `demoMasked` (`useAppContext().demoMasked`) in its deps,
  AND the `<ReactEChartsCore>` element carries `key={demoMasked ? 'masked' : 'plain'}` so a toggle
  remounts the instance — a fresh option/instance is the only guarantee that no internally-cached
  label or tooltip string survives the flip. Done for monthly-flow, cashflow-waterfall,
  expense-treemap, scenario-comparison, split-spend, split-net, mortgage-sankey (Chart.js charts
  rebuild options during render and their tooltip callbacks read the flag at hover time — no key
  needed).
- **No money strings in number-keyed memos** (future code must follow): a `useMemo` whose
  deps are only the numbers must not call `formatCurrency` — the result would keep real
  amounts after a toggle. Either list `demoMasked` in the deps or format at render time,
  as `StatusHeroCard` (`src/components/ui/status-hero-card.tsx`) does for the Overview
  hero's summary text.
- **Tables and selectors** update in place. The Bank and Mortgage ledgers, projection
  table, budget log and Cashflow account picker subscribe to AppContext. The shared
  `DataTable` and `Dropdown` invoke their cell and option templates during render, so Demo
  changes preserve optional columns, scroll position and open choices.
- **Retained messages** carry `DemoMoney` elements (`src/components/ui/demo-money.tsx`).
  They subscribe to AppContext and format the amount when displayed. This covers queued
  confirmations, success messages assembled before an async save, and Base UI's separate
  alert announcement. Keep editable amounts in the original draft.
- **Toggle surfaces**: the user-menu item (`nav-config.tsx`) and the command palette
  (`action-demo-mode`). A "Demo" indicator pill (eye-off icon, click to exit) shows while it
  is on: at `lg`+ AppLayout renders it fixed at the top right (z-45, above the chrome,
  below overlays); below `lg` it sits inside `MobileTopBar`'s own flow alongside the shared-expense and Search
  actions (44px tap targets), with a truncating brand so the chrome does not overflow or cover amounts. Context exposes
  `demoMode`/`demoMasked`/`setDemoMode`.

## 11. Simple vs Advanced display mode

`UserPreferences.displayMode` (`'simple' | 'advanced'`) drives a per-user progressive-disclosure
mode, read from `useAppContext().displayMode`. Conventions:

- **Resolution**: `AppLayout` resolves an *unset* preference to **`simple` for users who have not
  completed onboarding** and `advanced` for pre-existing accounts (`app-layout.tsx`). Onboarding's
  Done step asks "How much detail do you want to see?" and persists the choice via `setDisplayMode`.
- `useLayoutPreference` keeps display mode and mobile tab saves independent. Settings
  and the user menu show the result of a mode change. A successful write refreshes
  other tabs. An older read cannot overwrite a pending or newly confirmed choice.
- **Collapse, never remove**: simple mode hides complexity behind expanders ("See all balances",
  "Show details") or falls back to the advanced UI — no feature becomes unreachable. Current scope:
  Overview (Net Worth + Cash tiles only; plain-language KPI labels via `plainTerm`), Cashflow
  ("Money in / Money out / Left over" banner with a sentiment sentence; charts + all-months table
  behind "Show details"), Mortgage (`MyMortgageSummaryCard` personal card; per-loan cards and
  advanced charts hidden), Settings (Data & Storage + Admin tabs hidden), and the reconcile wizard
  (one screen with the current month’s opening balances and a single "Save check-in" button).
- **Nav slimming**: nav entries carry `simpleModeVisible` in `nav-config.tsx`; every surface renders
  from `useVisibleNavItems()` (sidebar, drawer) or, for the bottom-nav, from
  `resolveBottomNavIds()` — whose per-mode defaults `DEFAULT_BOTTOM_NAV_IDS` /
  `DEFAULT_BOTTOM_NAV_IDS_SIMPLE` (`src/lib/bottom-nav-prefs.ts`) swap Overview for Goals in
  Simple mode. Simple mode shows Home, Split, Cashflow, Goals, Settings; everything else
  stays reachable from Home's feature grid (which deliberately lists **all** `navItems`) and the
  command palette. A user's own bottom-nav pick (`UserPreferences.bottomNavIds`, chosen in
  Settings → General → Mobile navigation) overrides the default in BOTH modes.
- **Explain-the-number dialogs**: the Home glance tile and the Overview Net Worth KPI open
  plain-words breakdowns (`home-dashboard.tsx` dialog, `net-worth-explain-dialog.tsx`) built from
  data already on the page — display-only, in both modes.

## 12. User avatars

Optional per-user profile picture, shown wherever a person is displayed (split balance
banner/detail, settle-up dropdowns, activity-feed actors, split list cards + summary rows, Home
split widget, mortgage member cards + members dialog, admin users table + edit dialog, Settings →
Account "Profile picture" block).

- **Storage is a PLAIN, UNENCRYPTED binary** at `data/users/{id}/avatar.webp` (256×256 WebP) —
  deliberate: it enables zero-decrypt streaming + HTTP caching, and an avatar is low-sensitivity.
  It is **excluded from the JSON backup** (`data-transfer.ts` never touches it). `User.avatarVersion?: number`
  is the only encrypted-record field; `setUserAvatar(userId, Buffer | null)` (`src/lib/db/users.ts`)
  writes/removes the file and bumps the version.
- **Serving avatars**. `src/app/api/avatars/[userId]/route.ts` requires a session, a safe
  user id and a current avatar version on a user who has not been deleted. Responses use `Cache-Control: private, max-age=31536000, immutable`, and a `?v={avatarVersion}`
  cache-buster from `avatarUrlFor`. Node runtime (needs `fs`). In `proxy.ts`, cookie-bearing requests are exempt
  from rate limiting and this path is not auth-redirected.
- **Read path**: `PublicUser.avatarUrl` is computed by `toPublicUser` / `avatarUrlFor`
  (`db/users.ts`); `UserProfile { id, name, avatarUrl? }` is returned by `getUserProfiles`
  (`src/lib/actions/user-profiles.ts`) to **any** authenticated user (no email/role leaked, so it
  is safe for cross-user member displays). Client: `<UserAvatar>` (`src/components/ui/user-avatar.tsx`,
  renders the image or initials on a deterministic `getAvatarColor` hsl hash from `avatar-utils.ts`),
  the `useUserProfiles` hook (`src/lib/hooks/use-user-profiles.ts`), and `AvatarEditorDialog` (drop/paste/browse → EXIF-normalized ≤2048px
  source → `react-easy-crop` round crop + zoom [lazy-loaded dependency] → 256×256 WebP q0.85,
  JPEG fallback). The hook batches overlapping requests in groups of up to 50 ids.
  Successful refreshes remove omitted profiles. Failed reads preserve the last result.
  A superseded response cannot bring back an invalidated name or photo.
- **Write path**: `updateMyAvatar` (`actions/account.ts`, self); admin `updateUser` accepts an
  `avatarDataUri` field (`avatarDataUriSchema` in `src/lib/schemas/user.schema.ts`).
- **Cache invalidation is the `users` tag only** — the avatar is **never denormalized** into shared
  split/mortgage docs (those carry names only), and is **not** in the session JWT (cookie size);
  every avatar render resolves through the route + `useUserProfiles`.
