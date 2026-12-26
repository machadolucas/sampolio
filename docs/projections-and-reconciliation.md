# Projections & Reconciliation — deep reference

How Sampolio computes every number: the three projection engines, the reconciliation
(anchoring) system that keeps them honest, and everything that feeds them. This is the
deep reference linked from the root `AGENTS.md` and the per-page `AGENTS.md`
files. Related docs: [bank-sync.md](bank-sync.md) (where synced balances/transactions
come from), [mortgage.md](mortgage.md) (the mortgage amortization engine whose output is
injected here), [features.md](features.md) (budgets/split, whose outputs also fold in),
[architecture.md](architecture.md) (server actions, caching, storage).

## 1. Overview

Three pure engines compute numbers; server actions gather their inputs:

| Engine | File | Output | Direction |
|---|---|---|---|
| Cashflow projection | `src/lib/projection.ts` → `calculateProjection` | `MonthlyProjection[]` per cash account | forward from the anchor |
| Retrospective | `src/lib/retrospective.ts` → `calculateRetrospective` | `MonthlyProjection[]` (`isActual: true`) | backward from the anchor, real bank data only |
| Wealth projection | `src/lib/wealth-projection.ts` → `calculateWealthProjection` | `WealthProjectionMonth[]` (net worth) | forward, all entity types |

All three are pure functions (no I/O). One account's cashflow + retrospective is computed
by `computeAccountProjection` (`src/lib/account-projection.ts`, server-only, not a
server action), shared by `getProjection` (`src/lib/actions/projection.ts`) and the
dashboard aggregate reads (`src/lib/actions/dashboard-data.ts`). The wealth projection's
inputs are gathered **server-side** by `gatherWealthInputs` (`src/lib/wealth-inputs.ts`:
entities + child rows, one `cachedGetLatestSnapshotsByEntity` read, per-account
`computeAccountProjection`, the member's mortgages, card liabilities via
`getCardLiabilities`, and `getSplitBalanceTimeline`) and returned by `getOverviewData` /
`getGoalsPageData`. `getWealthCurrencies` lists currencies with active positions, starting
with the first active cash account. When there are no positions it falls back to EUR.
`selectWealthCurrency` filters entities and chooses the matching Split balance before
`assembleWealthProjection` (`src/lib/wealth-assembly.ts`) runs. The same selection
feeds Overview's tiles, both projection charts, net-worth goals and scenario impacts.
There is no exchange-rate conversion.

`gatherWealthWithHistory` also builds up to 24 prior month ends per currency for
Overview and recaps via `computeWealthHistory`. A history failure can leave current
inputs intact if the required current balances are readable. The synchronous
`getSplitBalanceTimeline` reader in `src/lib/db/split-groups.ts` checks current membership
including archived groups. It uses the running summary and indexed monthly sums
after the oldest requested close to calculate today's net and each closed balance
in integer cents. Future dates, even later this month, contribute to neither.
`splitNetTotal` is in currency units in history and forecast rows. Forecasts hold
today's signed balance flat. See [known-gaps.md](known-gaps.md) item 26 for limits.

**Reconciliation is the anchoring backbone.** Every engine re-bases on the latest
`BalanceSnapshot` per entity via `resolveAnchor` (`src/lib/projection.ts`), so a monthly
check-in — or a bank sync — moves every forecast to reality without editing any entity's
genesis data.

## 2. Cashflow projection (`calculateProjection`)

```ts
calculateProjection(
  account: FinancialAccount,
  recurringItems: RecurringItem[],
  plannedItems: PlannedItem[],
  taxedIncomes: TaxedIncome[] = [],
  filters?: ProjectionFilters,
  latestSnapshot?: BalanceSnapshot | null,
  mortgageTransfers: MortgageTransfer[] = [],
  budgetTransfers: BudgetTransfer[] = [],
  cardBillTransfers: CardBillTransfer[] = [],
  currentMonthActuals?: CurrentMonthActuals | null,
  goalTransfers: GoalTransfer[] = [],
  tripTransfers: TripTransfer[] = []
): MonthlyProjection[]
```

- **Month list** (`generateMonthList`): starts at the anchor month; ends at
  `account.customEndDate` if set, else `anchor + planningHorizonMonths − 1` — a rolling
  horizon measured from the anchor, so the forward window never shrinks between
  check-ins. For a fixed end month, `AccountForm` sends `planningHorizonMonths: -1`
  and a calendar month. `validateHorizon` in `src/lib/db/accounts.ts` checks the
  merged dates when the range changes. The first and last months count toward
  the 600-month maximum. A stored custom end takes precedence over any rolling
  duration. Clearing the end alone on a `-1` account restores the 36-month default.
  The list is capped at `MAX_MONTH_ITERATIONS` (2400 months, exported from
  `src/lib/projection.ts`), which also bounds occurrence expansion
  (`getPlannedRepeatingOccurrences` requires every step to advance) and the budget month
  ranges (`monthRange` in `src/lib/budget-utils.ts`); the wealth sub-engines
  (`src/lib/wealth-projection.ts`) and the mortgage engine (`src/lib/mortgage-projection.ts`)
  walk months with `createMonthStepper` (`src/lib/month-stepper.ts`, same forward-only,
  `MAX_MONTH_ITERATIONS`-bounded guard). A malformed stored month such as `NaN-NaN`
  truncates output instead of hanging the server.
- **Running balance**: starts at `anchor.startBalance`; each month's
  `endingBalance = startingBalance + totalIncome − totalExpenses` chains into the next.

### Per-month item expansion

- **Recurring items** — `isRecurringItemActiveInMonth`: must be `isActive`, within
  `startDate..endDate`, and on an occurrence month: `getIntervalMonths` maps frequency to
  months (`monthly`=1, `quarterly`=3, `yearly`=12, `custom`=`customIntervalMonths`
  floored, falling back to 1 when missing, non-finite or below 1) and the item fires when
  `monthsBetween(startDate, month) % interval === 0`.
- **One-off planned items** (`kind: 'one-off'`): fire in their `scheduledDate` month.
- **Repeating planned items** (`kind: 'repeating'`): occurrences generated by
  `getPlannedRepeatingOccurrences` from `firstOccurrence` at the frequency interval,
  bounded by the item's `endDate` and the projection window.
- **Shared items**: any of the above with `isShared` contributes
  `amount × (shareRatio ?? 0.5)`.
- **Reimbursements**: a one-off with `isReimbursable`, `reimbursementStatus: 'pending'`
  and `expectedReimbursementMonth` additionally emits an income line
  `Reimbursement: {name}` (category `Reimbursement`) in that month, using the
  share-adjusted amount. The income still applies if the purchase was on a card
  or before the forecast anchor. A matching booked cash credit in the actualized
  month consumes the income through the usual matcher. A credit on the card
  itself cannot settle a cash reimbursement automatically.
- **Taxed income**: contributes **`netAmount`** (never `grossAmount`), `source:
  'taxed-income'`. One-off fires on `scheduledDate`; recurring uses
  `startDate`/`frequency`/`customIntervalMonths`/`endDate` with the same interval logic
  and skips any month listed in `skippedOccurrences` (one-offs ignore the field);
  must be `isActive`. The stored net is **frozen at write time**
  (`calculateTaxedIncomeNet`, `src/lib/taxed-income-utils.ts` — taxes the raw gross,
  unlike `calculateNetSalary`'s benefit-inclusive base); when a row has
  `useSalaryTaxSettings`, the salary actions cascade-recompute it on every salary
  config create/update/delete (`recomputeSalaryLinkedTaxedIncomes` in
  `src/lib/db/taxed-income.ts`, invalidating
  `user:{id}:account:{accountId}:taxed-income` only when numbers changed).
  `getProjection` returns the full `taxedIncomes` alongside `salaryConfigs` so the
  cashflow page can synthesize the gross→Tax/Contributions/Other-deduction Sankey
  flows for these lines, mirroring salary.

### Salary

There is no salary path inside the engine. A `SalaryConfig` stores a computed
`netSalary` (from `calculateNetSalary` in `src/lib/salary-utils.ts`: taxable benefits
increase the tax/contributions base but are not received as cash; net = gross − tax −
contributions − otherDeductions). When `isLinkedToRecurring`, the DB layer
(`src/lib/db/salary-configs.ts`) creates/updates a plain monthly recurring **income**
item `Salary: {name}` with `amount = netSalary` — the projection sees it as an ordinary
`source: 'recurring'` line. The `'salary'` member of the `ProjectionLineItem['source']`
union is never emitted by `calculateProjection`; `getProjection` returns `salaryConfigs`
alongside the projection purely for UI display.

### Filters (`ProjectionFilters`)

`startDate` skips months before it, `endDate` breaks the loop after it; `categories`,
`itemTypes` (`income`/`expense`) and `itemKinds` (`recurring`/`one-off`/`repeating`)
filter individual lines. Two subtleties:

- `filters.startDate` skips whole months **before applying their flows** — the first
  rendered month starts at the raw anchor balance, so balances under a start filter are
  not the same as the unfiltered projection's balances for those months. It is only safe
  at or before the anchor month (`AccountProjectionOptions.filters` in
  `src/lib/account-projection.ts`); for a short window pass `endDate` alone, as the Home
  glance does (`computeHomeGlance` in `src/lib/actions/dashboard-data.ts`).
- Injected transfer lines (mortgage/budget/card) are **not** subject to
  category/type/kind filters; only real items are.

### Output shape

`MonthlyProjection` (`src/types/index.ts`): `yearMonth`, `year`, `month`,
`startingBalance`, `totalIncome`, `totalExpenses`, `netChange`, `endingBalance`,
`incomeBreakdown`/`expenseBreakdown` (`ProjectionLineItem[]`), optional `isActual`
(retrospective months only). `ProjectionLineItem`: `itemId`, `name`, `amount` (always
positive), `category?`, `source` (union: `recurring | planned-one-off |
planned-repeating | salary | taxed-income | mortgage-payment | budget | credit-card |
bank-actual | goal | trip`), `isOverridden?`.

`calculateYearlyRollups` groups monthly rows into `YearlyRollup` per calendar year
(summed income/expenses, first month's `startingBalance`, last month's `endingBalance`,
plus the constituent `months`).

## 3. Anchoring (`resolveAnchor`)

```ts
resolveAnchor(genesisMonth, genesisBalance, latestSnapshot?, negate = false): ProjectionAnchor
// → { startMonth, startBalance }
```

If a snapshot exists **at or after** the genesis month, the projection re-bases on
`{ snapshot.yearMonth, snapshot.actualBalance }`; otherwise it falls back to genesis.
"Latest" snapshot means greatest `yearMonth` for that `(entityType, entityId)`
(`getLatestSnapshot` in `src/lib/db/reconciliation.ts` sorts by `yearMonth`), not the
most recent write. `negate: true` converts a debt snapshot's stored-negative balance back
to positive principal.

Genesis per entity type: cash account `startingDate`/`startingBalance`; investment
`valuationDate`/`startingValuation`; receivable `startDate`/`initialPrincipal`; debt
`startDate`/`initialPrincipal` (with `negate`).

Account edits preserve the currency of check-ins and bank snapshots and cannot move the start month past a previously eligible opening.
Use Monthly check-in to update an anchored cash or debt balance. The next bank sync can supersede a manual cash opening in the same month.
Investment edits change the starting valuation separately from the latest check-in.

**What a snapshot's balance means** (`src/lib/live-anchor.ts` header, `BalanceSnapshot` in
`src/types/index.ts`):

- A **manual** check-in snapshot (and genesis) for month M is the balance at the **start**
  of M — by definition, also for the current month (typing today's live bank balance into
  a current-month check-in counts that month's booked rows twice, §7).
- A **`source: 'bank-sync'`** snapshot's `actualBalance` is the **live** balance the bank
  reported, which already contains M's bookings through its as-of date. It carries the
  provenance written by `autoAnchorAccount` (§9, [bank-sync.md](bank-sync.md) "Balances &
  auto-anchoring"): `balanceType`, `balanceAsOf`, and `monthStartBalance` — the
  booked-basis balance at the start of M, computed **once at write time** from that sync's
  ledger. `balanceAsOf` is used only then, to derive `monthStartBalance`.
- A **legacy** bank-sync snapshot (no provenance fields) is read as a live booked balance
  as of the server-local date of `createdAt` (`liveAnchorAsOf`).

`resolveAnchor` itself is provenance-blind (`startBalance = actualBalance`); the
distinction matters for the **month-start balance O** of the anchor month
(`anchorMonthOpeningBalance`): a bank-sync snapshot's stored `monthStartBalance`; a
manual/genesis anchor's own balance; a legacy bank-sync snapshot's reconstruction — the
live balance minus M's booked rows through the local `createdAt` date
(`startOfMonthFromLive`). O plus the month's booked rows is where an actualized anchor
month starts (§7); O is also the retrospective's seed (§6) and the bank-sync variance
baseline (§9).

Consequences:

- A monthly check-in moves the anchor forward and re-bases every balance on the
  confirmed value; **the account's start month never needs editing** — the anchor
  supersedes genesis whenever a snapshot exists.
- The planning horizon is measured from the anchor (rolling window), so forecasts keep a
  constant forward depth.
- Bank sync writes anchor snapshots too (§9), so a linked account re-anchors to its real
  balance automatically.
- Elapsed months behind the anchor simply fall out of the forecast (and, for a
  bank-linked account, are replaced by the retrospective, §6).

## 4. Occurrence overrides

A single month of a recurring item is overridden by a one-off `PlannedItem` carrying
`isRecurringOverride: true`, `linkedRecurringItemId`, `scheduledDate` (the overridden
month) and optional `skipOccurrence`. Written by
`upsertRecurringItemOccurrenceOverride` (`src/lib/actions/planned.ts`), which updates
the existing override for that item+month or creates a new one seeded from the recurring
item's values. The DB layer (`src/lib/db/planned-items.ts`) persists all three flags —
dropping them on a write path re-introduces double counting. The month form
(`src/components/modals/occurrence-form.tsx`, the "Only {month}" side of the item form) accepts an amount of 0 and
`toOccurrenceOverridePayload` (`src/lib/schemas/occurrence-override.schema.ts`) saves it
as `skipOccurrence: true`, since the server schema only accepts positive override
amounts. Overrides belong to their series: the "View all items" list
(`cashflow-item-modal.tsx`) hides them, and deleting the recurring item
(`deleteRecurringItem`) or a salary with a linked recurring item (`deleteSalaryConfig`)
deletes its overrides too (`overrideSelections` in
`src/lib/db/planned-items.ts`), and Undo brings them back with it.

In `calculateProjection`, override items are **removed from regular planned-item
processing** and indexed as `recurringItemId → month → PlannedItem`. When the recurring
item fires in an overridden month:

- `skipOccurrence: true` → the occurrence is skipped entirely;
- otherwise the line uses the override's `name`/`amount`/`category` (falling back to the
  recurring item's), keeps the recurring item's `type` (an override cannot flip
  income↔expense), and is flagged `isOverridden: true`.

The override is therefore applied **in place of** that month's occurrence, never in
addition to it.

**Expiry.** The engine ignores overrides with `scheduledDate` earlier than
`projectionStart − 2 months`. `expiredOverrideCutoff(anchorMonth, currentMonth)`
in `src/lib/maintenance-utils.ts` takes the earlier of the anchor and current month,
then subtracts two months. This also protects card-bill forecasts, which read spend
from the open cycle on (`taggedSpendForMonth`). Editing or resetting an occurrence
leaves unrelated overrides alone. Settings offers an explicit cleanup (§10).

## 5. Injected read-only lines (the transfer pattern)

`computeAccountProjection` (`src/lib/account-projection.ts`) computes five transfer
arrays in parallel (`gatherProjectionInputs` in `src/lib/projection-inputs.ts` gathers
`mortgageTransfers`/`budgetTransfers`/`goalTransfers`/`tripTransfers`;
`computeCardBillTransfersForAccount` is called separately, see §5) and passes them as
positional args to `calculateProjection`: `mortgageTransfers`, `budgetTransfers`,
`cardBillTransfers`, then (after `currentMonthActuals`) `goalTransfers`, `tripTransfers`
— appended at the end so existing positional call sites (e.g. `src/lib/bank/sync.ts`)
compile unchanged. Each array is grouped per month inside the engine and emitted as
read-only lines; amounts ≤ 0.005 are dropped. Every gatherer is wrapped in try/catch — a
mortgage/budget/card/goal/bank failure logs and returns `[]`, never breaking the core
projection. Bank reads go through one per-request `BankDataLoader`
(`createBankDataLoader` in `projection-inputs.ts`), which memoizes the connection list
and each linked ledger so actuals, retrospective, card-payment sources and card bills
decode each ledger at most once.

| Transfer | Helper | Line | Deep link (cashflow `handleEditItem`) |
|---|---|---|---|
| `MortgageTransfer` | `getMortgageTransfersForAccount` | `Mortgage: {name}`, category `Housing`, `source: 'mortgage-payment'`, `itemId` = mortgageId | `/mortgage` |
| `BudgetTransfer` | `getBudgetTransfersForAccount` | `Budget: {name}` (expense) / `Budget: {name} (funding)` (income), `source: 'budget'`, `itemId` = budgetId | `/budgets/{id}` |
| `CardBillTransfer` | `computeCardBillTransfersForAccount` | `Card: {name}` (+ ` (estimate)`), category `Credit cards`, `source: 'credit-card'`, `itemId` = bank-link id | `/bank` |
| `GoalTransfer` | `getGoalTransfersForAccount` | `Goal: {name}` (expense), category `Goals`, `source: 'goal'`, `itemId` = goalId | `/goals` |
| `TripTransfer` | `getTripTransfersForAccount` | `Per diem: {name}` (income), `source: 'trip'`, `itemId` = tripId | `/budgets#trips` |

- **Mortgage**: for each non-archived shared mortgage whose member record for this user
  has `linkedAccountId === accountId`, the full amortization engine runs
  (`calculateMortgageProjection`, horizon = genesis + longest term + 24 months) and the
  member's per-month `monthlyDeposit` becomes the transfer. It tracks rate resets and
  reconciled actuals automatically. See [mortgage.md](mortgage.md).
- **Budget**: budgets with `status === 'confirmed' && !isArchived && linkedAccountId ===
  accountId` run through `computeBudgetTransfers` (`src/lib/budget-utils.ts`): per budget
  month, aggregate planned costs → one expense line, allocated usable funding → one
  income line, both multiplied by `budget.exchangeRate ?? 1` (so amounts arrive in the
  account's currency). Before that, each budget's funding sources are passed through
  `hydrateBudgetFundingFromTrips(budget, trips)` so a trip-linked per-diem source
  (`linkedTripId`) contributes the trip's **live** per-diem total (the stored amount is a
  write-time snapshot; a deleted trip leaves the snapshot standing) — see
  [features.md](features.md) §Budgets.
- **Card bills**: for each bank link with `accountRole === 'credit-card'`,
  `!isExcluded`, and `linkedFinancialAccountId === accountId`:
  - **Real bills** from `computeCardBilling` (`src/lib/bank/card-billing.ts`, pure): the
    firm bill for the most recent closed statement (balance =
    `lastStatementBalance` if known, else net cycle spend), due on the next
    `paymentDueDay` after the nominal close (`basis: 'statement'`); plus the **previous** closed
    statement's bill (from its `cycleSpend` only — `lastStatementBalance` never applies to
    it) while its due month is still current-or-future, so the current month's already-due
    bill doesn't disappear mid-month when `now` crosses the statement day.
  - **The open cycle's bill** (`basis: 'open-cycle'`, emitted when cycle config exists
    and the computed amount exceeds €0.005): actual booked+pending spend so far + the cycle forecast
    (`taggedSpendForMonth` for the cycle's spend month + `expectedMonthlySpend`)
    pro-rated over the fraction of the cycle still ahead — real transactions drive the
    number and the flat estimate only fills the not-yet-elapsed remainder. Labeled
    "(cycle in progress)" in the cashflow line.
  - **Forecast bills** (`basis: 'forecast'`) run through the account's custom end
    month when set, otherwise through `currentMonth + max(planningHorizonMonths ?? 120, 1)`.
    `computeCardBillTransfersForAccount` caps the range at the caller's earlier
    `endDate` and at `MAX_MONTH_ITERATIONS` months ahead. Real and open-cycle bills
    are always kept. The amount equals
    `taggedSpendForMonth` (expenses tagged with this card, see below) for the cycle's
    spend month (`due − 1` month when `paymentDueDay <= statementDay`, else `due`) + the
    card's `expectedMonthlySpend` buffer; always `isEstimate: true`, labeled "(estimate)".

**Card purchases and cash income.** Pass the full recurring and planned lists
to `calculateProjection`. Its `isDirectCashItem` excludes card-tagged expense
debits from cash. Pending reimbursement income is independent (§2). The tagged
purchase contributes to the bill via `taggedSpendForMonth` in
`src/lib/projection-inputs.ts`. A recurring item's payment method governs
its overrides, including a skip. Override rows never add spend or income
independently. `computeCardBillTransfersForAccount` keeps successful cards'
bills if another card fails, and reports incomplete results to Cashflow.
See [bank-sync.md](bank-sync.md) for the assignment rules.

- **Goals**: a goal injects only when `goalInjectsIntoCashflow(goal)`
  (`src/lib/goal-utils.ts`) is true — the single predicate, shared by
  `getGoalTransfersForAccount` and the goal-plan engine — requiring
  `goalType === 'spend'`, `injectIntoCashflow: true`, a `targetDate`,
  `trackingMethod === 'account-balance'`, a `linkedAccountId`, and not archived. One
  transfer per qualifying goal, at its `targetDate`, `amount = targetAmount`. See
  [features.md](features.md) §Goals for the joint funding-plan engine
  (`computeGoalPlan`) that reasons about these claims across competing goals.
- **Trips**: `getTripTransfersForAccount` (`src/lib/projection-inputs.ts`) emits one
  transfer per trip whose `status !== 'reimbursed'` and `linkedAccountId === accountId`,
  at `expectedReimbursementMonth`, `amount = calculatePerDiem(trip).total` (the pure
  Vero.fi per-diem engine, `src/lib/per-diem-utils.ts`, run against the trip's
  snapshotted `TripRateSnapshot` — see [features.md](features.md) §Trips). Marking a
  trip `'reimbursed'` stops the injection, same as a settled budget/goal. It is **also**
  suppressed for any trip whose per-diem already reaches cashflow through an active
  budget: `tripIdsFundedByActiveBudgets(budgets)` (`src/lib/budget-utils.ts`; confirmed,
  not archived, account-linked, with a per-diem funding source carrying `linkedTripId`)
  is subtracted so the budget's funding-income line and the trip's own income line don't
  double-count (a draft/archived budget doesn't suppress it — the money isn't reaching
  cashflow yet). See [features.md](features.md) §Budgets → "Trip-funded per-diem sources".

## 6. Retrospective (bank-actual past months)

Separate from the forecast, `getProjection` returns `retrospective:
MonthlyProjection[]` — past months rebuilt **purely from real booked bank
transactions**, no Sampolio forecast items. `computeAccountProjection` builds it only
when asked (`withRetrospective`: `getProjection` and the primary account of
`getOverviewData`; the Home glance skips it).

**Gathering** (`getRetrospectiveForAccount`, `src/lib/account-projection.ts`): collects
all bank links with `accountRole` `'cash'` or `'savings'`,
`linkedFinancialAccountId === accountId`, `!isExcluded`; flattens their transaction
ledgers; resolves the same anchor as the forecast; calls `calculateRetrospective`.
Returns `[]` when no such link exists or there are no transactions, so non-bank accounts
are untouched.

**Engine** (`calculateRetrospective`, `src/lib/retrospective.ts`):

- `RETROSPECTIVE_MONTHS_BACK = 24` — the cap on months reconstructed (matches the
  ~24-month bank backfill window; the practical limiter is how much history was
  backfilled — see [bank-sync.md](bank-sync.md)).
- **Booked only**: `tx.status !== 'booked'` is skipped (pending may still change).
  Months at/after `anchor.startMonth` are ignored — that is the forecast's territory.
- **Grouping** (`groupKeyFor`): counterparty name → first line of `remittanceInfo` →
  `bankTransactionCode` → `'Other'`. Credits (`amount > 0`) become income groups, debits
  expense groups, both with positive magnitudes; the group's `category` hint is the
  first non-empty `bankTransactionCode`. Line `itemId` is the deterministic
  `bank-actual:{accountId}:{yearMonth}:{kind}:{name}`; `source: 'bank-actual'`.
- **Card-payment collapse** (optional `cardPayments` input, gathered by
  `getCardPaymentSourcesForAccount` in `projection-inputs.ts`): a debit matching one of
  the account's cards' booked settlement credits — same currency, exact cents and booking dates within ±4 days
  (`matchCardPaymentsWithFingerprints` over `matchCardPayments`,
  `src/lib/bank/card-payment-match.ts`, pure/greedy/one-to-one; exact matches also teach
  fingerprints for older months — [bank-sync.md](bank-sync.md) §10) —
  is pulled out of counterparty grouping and aggregated into one expense line per card:
  `itemId` = the card **link id**, name `Card: {cardName}`, category `'Credit cards'`,
  `source: 'credit-card'`. Month totals are conserved. The link-id `itemId` is what
  keys the cashflow page's per-month `cardBreakdowns` map, so the Sankey/treemap expand
  the line into the card's purchases (the breakdown action's past-month fallback slices
  the settled cycle — see [bank-sync.md](bank-sync.md) §10). Omitting `cardPayments`
  yields the plain grouping.
- **Backward balance chaining**: walking from the month just before the anchor, each
  month's `endingBalance` equals the next month's `startingBalance`, seeded with the
  anchor month's month-start balance O (§3; `anchorMonthStartBalance`, which
  `gatherProjectionInputs` always supplies — the same O the forecast starts an actualized
  month from) — so the newest past month ends at the balance the anchor month opened
  with, for every anchor kind.
- **Contiguity**: a month with zero transactions stops the walk (keeps the balance chain
  continuous). The walk is **not** bounded by the account's Sampolio `startingDate` —
  real bank history is valid regardless of when the account was created here.
- Every row carries `isActual: true`; rows are returned oldest→newest.

**UI** (`src/app/(dashboard)/cashflow/page.tsx`): actual months render to the left of
the forecast; clicking a `bank-actual` line deep-links to `/bank`; the Add Income / Add
Expense buttons are disabled on actual months ("Past months show real bank data and
cannot be edited").

## 7. Current-month actualization (`applyCurrentMonthActuals`)

For a bank-linked cash account, the anchor balance is normally the **LIVE synced
balance** (§3) — it already reflects everything paid or received so far. Running the full
monthly forecast on top of that anchor would double-count whatever has already cleared.
`calculateProjection` fixes this only for the month where `yearMonth ===
anchor.startMonth`, via its optional 10th parameter `currentMonthActuals:
CurrentMonthActuals | null` (`{ transactions: ActualTxLike[]; openingBalance?: number }`,
`src/lib/projection.ts`); line matching runs only when `transactions` is non-empty. The
engine itself stays clock-free; callers decide which anchor month is actualized.

**One rule for every anchor source** (`src/lib/live-anchor.ts`):

- **Which month**: `shouldActualizeAnchorMonth(anchorMonth, anchorLiveAsOf,
  currentMonth, hasBookedRowsInAnchorMonth)` (re-exported by `projection-inputs.ts`) — the
  anchor month is the current calendar month (any anchor source), **or** an earlier month
  that is either anchored on a bank-sync balance (the sync went stale: consent expired or
  failing) or anchored on a manual/genesis balance and has booked rows in the linked
  ledger (`hasBookedRowsInMonth`), so the calendar rolling over never switches that month
  from "opening + bookings" back to a pure forecast (no balance jump). A future anchor
  month never actualizes; an earlier manual/genesis anchor month without booked rows
  (e.g. no bank link) is forecast in full.
- **Inputs**: `anchorMonthActuals(month, O, ledger)` builds `CurrentMonthActuals` =
  `{ openingBalance: O, transactions: EVERY booked row of M currently in the linked
  cash/savings ledgers }` (no as-of cutoff). `getCurrentMonthActualsForAccount(userId,
  accountId, account, storedSnapshot, bankData)` returns it, or `null` when the month is
  not actualized; a failed ledger read yields no rows (a stored `monthStartBalance` is
  still honoured).
- **Engine**: when `openingBalance` is set and the list starts at the anchor month,
  `calculateProjection` starts M at `round2(O + Σ rows)` instead of the anchor snapshot's
  balance — so a booking after the balance's as-of date is neither lost nor counted twice
  — and matches exactly those rows against the forecast lines (below). The actualized row
  keeps `startingBalance` = that live booked balance and exposes
  `MonthlyProjection.openingBalance` = O. `ProjectionInputs.latestSnapshot` is the stored
  snapshot, unchanged.

**Algorithm** (`src/lib/current-month-actuals.ts`, pure, unit-tested):

- **Phase 1 — exact match**: greedy one-to-one pairing between forecast lines and booked
  transactions, sign-aware (expense↔debit, income↔credit), within amount tolerance
  `max(€1, 5%)` (`ACTUAL_AMOUNT_TOLERANCE_ABS`/`ACTUAL_AMOUNT_TOLERANCE_PCT`). Candidate
  pairs are ranked by name affinity (normalized substring match against the transaction's
  counterparty/remittance-info/transaction-code, with injected `Mortgage:`/`Card:`/`Budget:`
  prefixes stripped from the line name first), then smallest amount delta, then earliest
  `bookingDate`. A matched line contributes `remainingAmount: 0`, `isPaid: true`,
  `matchedTxId`.
- **Phase 2 — category-gap blend**: for expense lines with policy `'full'` that have a
  category and went unmatched in phase 1, unmatched booked debits are categorized via
  `guessItemCategory`; per category, `remaining = max(0, plannedInCategory −
  unmatchedSpendInCategory)`, split proportionally across that category's unmatched lines.
  Uncategorizable debits reduce nothing. Income lines are never gap-blended.
- **Policies** (`ActualMatchPolicy`), assigned per line by `calculateProjection` before
  calling into the module:
  - `'exact-only'` — income lines (any source), `mortgage-payment` lines, statement-basis
    `credit-card` bills, and recurring/planned expense lines whose item is flagged
    `isFixedAmount` (the item modal's "Fixed amount" checkbox; a recurring item's flag
    also governs its overridden occurrences). Never gap-reduced — a fixed-price bill is
    either exact-matched Paid or stands at its full amount, and it is excluded from its
    category's blend denominator.
  - `'full'` — recurring and planned (one-off/repeating) expense lines without
    `isFixedAmount`. Eligible for both phases.
  - `'none'` — `budget` and `goal` lines, and open-cycle/forecast-basis `credit-card`
    bills, left at their planned amount untouched (the open cycle already blends
    actual-vs-forecast spend inside `computeCardBilling`; re-actualizing it here would
    double-adjust it). `trip` lines are income, so they fall under the `'exact-only'`
    income policy above, not this one.
- **Totals semantics**: line items keep `amount` as the planned/effective amount;
  `remainingAmount`/`isPaid`/`matchedTxId` on `ProjectionLineItem` carry the
  actualization result. The actualized month's `totalIncome`/`totalExpenses` are the
  **Σ remaining amounts** (so `netChange = totalIncome − totalExpenses` and
  `endingBalance = startingBalance + netChange` still hold, and later months chain from
  the corrected ending balance exactly as before), while `plannedTotalIncome`/
  `plannedTotalExpenses` on `MonthlyProjection` preserve the original planned sums for
  "€X of €Y planned" UI. The row is flagged `isActualized: true`.
- **Pending transactions are excluded** from the transaction set entirely — a bank pending
  row can still change id/amount/counterparty on booking (see [bank-sync.md](bank-sync.md)
  §6, `mergeTransactions`), and the anchor balance itself is booked-first
  (`ANCHOR_BALANCE_PRIORITY` in `src/lib/bank/mappers.ts`), so matching against pendings
  would be matching against data that hasn't settled into the anchor yet.
- **`autoAnchorAccount`'s variance baseline** (`src/lib/bank/sync.ts` →
  `expectedLiveBalance`) compares start-of-month balances (§9); when projecting from an
  earlier prior anchor to the current month (`plannedOpeningBalance`) it actualizes that
  anchor's month by the same `shouldActualizeAnchorMonth` rule as the forecast.
- Wiring: `getLinkedCashBankTransactions(userId, accountId, bankData)`
  (`src/lib/projection-inputs.ts`, shared with the retrospective path) and
  `getCurrentMonthActualsForAccount` (a bank problem never breaks the projection).
  `gatherProjectionInputs` returns `currentMonthActuals` and `anchorMonthStartBalance`
  (its `openingBalance`, else the anchor balance); both `computeAccountProjection` and
  `runScenarioProjection` pass `currentMonthActuals` through to `calculateProjection`
  (see §11).

## 8. Wealth projection (`calculateWealthProjection`)

Input is `WealthProjectionData` (`src/lib/wealth-projection.ts`): cash accounts + their
precomputed `cashProjections` (from `computeAccountProjection`, via
`gatherWealthInputs`), investments + contributions,
receivables + repayments, debts + reference rates + extra payments, per-entity snapshot
maps (`investmentSnapshots`/`receivableSnapshots`/`debtSnapshots`), optional
`mortgageProjections` (+ parallel `mortgageNames`) and `currentUserId`, optional
`cardLiabilities` (`CardLiability[]` from `src/types/index.ts`), and optional
`splitNetTotal` (a scalar — positive = owed to the user).

`indexMonths` builds one lookup per series before walking the forecast. Each source
keeps its first row for a duplicate month. The entity calculations anchor on
`resolveAnchor`.

- **Investments** (`calculateInvestmentProjection`): monthly growth rate =
  `(1 + annualGrowthRate/100)^(1/12) − 1`; each month adds growth + contributions −
  withdrawals. A one-off uses `scheduledDate`. Recurring contributions start
  in `startDate` and run through the optional `endDate` inclusive. Custom schedules
  repeat every `customIntervalMonths` months (1–1200). A legacy custom schedule
  without an interval continues monthly. Zero annual growth keeps contributions
  and withdrawals as the only modeled changes.
- **Receivables** (`calculateReceivableProjection`): monthly interest =
  `annualInterestRate/100/12` when `hasInterest`; a month uses the recorded repayments
  if any. Expected repayments apply only from the requested forecast start onward.
  The balance floors at 0 and the projection stops when repaid. Model the deposit
  separately in Cashflow to include that income in projected cash.
- **Debts** (`calculateDebtAmortization`): anchor resolved with `negate = true` (debt
  snapshots are stored negative). Rate via `getEffectiveRate`: `none` → 0, `fixed` →
  `fixedInterestRate`, variable → most recent `DebtReferenceRate` at/before the month +
  `referenceRateMargin`. `amortized` debts: `interest = principal × rate/12`,
  `principal = monthlyPayment − interest`. `fixed-installment` debts: pay
  `installmentAmount` while installments remain — the remaining count starts from the
  reconciled `debt.remainingInstallments` when anchored, else `totalInstallments`.
  `debtPaymentMonth` groups positive extra payments by calendar month, preserving any
  stored day. Payments before the opening do not reduce it again. Record cash outflows
  separately in Cashflow. For new or changed schedules, `debtScheduleError` requires a positive
  monthly payment or a positive installment amount and whole count. Switching
  to installments sets the remaining count to the new total. Older incomplete schedules allow renames.

Per month, `WealthProjectionMonth` carries exactly: `cashAccountsTotal`/`Breakdown`,
`investmentsTotal`/`Breakdown`, `receivablesTotal`/`Breakdown` and
`debtsTotal`/`Breakdown` (debt principal positive here; it is subtracted in the sum),
plus the optional `mortgageEquityTotal`, `mortgageLiabilityTotal`, `mortgageStakeTotal`,
`mortgagesBreakdown`, `cardLiabilitiesTotal`, `cardLiabilitiesBreakdown`, `splitNetTotal`, and
`netWorth`:

```
netWorth = cash + investments + receivables − debts
         + (mortgageEquityTotal ?? 0)          // guarded: only when data.mortgageProjections && data.currentUserId
         − (cardLiabilitiesTotal ?? 0)          // current card debt less covered payments
         + (splitNetTotal ?? 0)                 // signed member balance, constant in the forecast
```

Mortgage equity is the current member's `equity` (= `stake − liability`) from each
`MortgageProjectionMonth.members` row. `assembleWealthProjection` derives the current
mortgage slice from the first aggregate month. A future mortgage contributes zero
until its first projected row. `splitNetTotal` is constant across the forecast.

`cardPaymentsByMonth` matches each share of current card debt (see
[bank-sync.md](bank-sync.md) §10) to the active, same-currency payer's cash projection.
The expense must have `source: 'credit-card'`, the card link as `itemId`, the same
`dueDate` and the same `cardStatementCloseDate`. Two cycles can be due on one day
after a short February. `computeCardBillTransfersForAccount` passes the statement
close through `CardBillTransfer.statementCloseDate` for real cycles only.

A payment reduces debt in integer cents by at most its cycle's share and the remaining
cash debit. A booked payment already reflected in a reported card balance cannot
reduce it again. For a ledger-only estimate, an exact cash match with `matchedTxId`
also covers that share because cycle spend excludes settlements. Any uncovered
balance stays in the forecast, including when a payer is missing or its cash projection
ends early. No projected buffer or future-only bill can retire extra debt.

When months fall outside an entity's projection rows, the source matters.

- A **cash account** past its own projection coverage carries forward the **last
  projected `endingBalance`** flat (never the genesis `startingBalance`, which would
  collapse accumulated cash in the tail months); a month before coverage still falls
  back to `startingBalance`.
- For **debts and receivables**, `projectDebt` and `projectReceivable` keep the
  terminal balance even if no rows fall in the requested range. `indexSchedule`
  uses that balance after coverage ends. A payoff or a zero check-in therefore
  stays at zero. If the month safety bound cuts a schedule short, its remaining
  balance still counts. Months before the anchor fall back to `initialPrincipal`
  for debts and `currentBalance` for receivables. The exported check-in and drawer
  helpers return only the schedule rows.

## 9. Reconciliation

### Data model (`src/types/index.ts`, storage in `src/lib/db/reconciliation.ts`)

- **`BalanceSnapshot`**: `entityType` (`cash-account | investment | receivable |
  debt`), `entityId`, `yearMonth`, `expectedBalance` (system projection),
  `actualBalance` (reported), `variance = actual − expected`, `source?`
  (`'manual' | 'bank-sync'`, default `'manual'`), `createdAt`, and — only on bank-sync
  snapshots written by `autoAnchorAccount` — the optional provenance fields
  `balanceType`, `balanceAsOf`, `monthStartBalance` (§3). **Debt snapshots store
  negative balances** (the wizard negates on write; `resolveAnchor(…, negate: true)`
  converts back).
- **`ReconciliationAdjustment`**: `snapshotId`, `category` (`untracked-income |
  untracked-expense | valuation-change | interest-adjustment | data-correction |
  other`), `amount`, `description?`.
- **`ReconciliationSession`**: `yearMonth`, `status` (`in-progress | completed`),
  `startedAt`, `completedAt?`, embedded `snapshots`/`adjustments` arrays. One session
  per month (re-starting a month reuses its id and keeps its snapshots/adjustments).

All three are per-user ordered lists (`balance_snapshot`, `reconciliation_adjustment`,
`reconciliation_session` rows with a `seq` column; `src/lib/db/reconciliation.ts`). Cache
tag: `user:{id}:reconciliation`.

### `createBalanceSnapshot` — last-write-wins per entity/month

The DB function upserts by `(entityType, entityId, yearMonth)`, keeping the existing id
and replacing everything else (including `source`). Its optional last parameter
`bankProvenance` sets `balanceType`/`balanceAsOf`/`monthStartBalance`; a write without
it (a manual reconciliation replacing a bank-sync row) drops the old values. So for the
**current month**: a bank sync supersedes an older manual snapshot (the bank is
authoritative for a linked account), and a later manual reconciliation supersedes the
bank value until the next sync. Bank sync only ever writes the current month
(`autoAnchorAccount` in `src/lib/bank/sync.ts`), so historical manual reconciliations are
never overwritten. Bank-sync anchor snapshots are written only for `cash`/`savings`
links with a `linkedFinancialAccountId`; credit-card links feed the card-liability path
instead, not `BalanceSnapshot`s.

**Bank-sync variance** compares start-of-month balances: `expectedBalance =
plannedOpening + (actualBalance − monthStartBalance)` (`expectedLiveBalance` in
`src/lib/live-anchor.ts`), so `variance = actual opening − planned opening`, independent
of the sync day or the balance type served. `plannedOpeningBalance` takes the prior
anchor's O (§3) when the prior anchor is in the same month; otherwise it runs
`calculateProjection` from the prior snapshot (full item lists, `endDate` = this
month, actualizing the prior anchor's month when `shouldActualizeAnchorMonth` says so)
and reads the month's `startingBalance`. Mortgage/budget/card-bill transfers are not
injected there (background tick, no cached reads), so a month boundary between syncs can
still carry their difference. No variance is recorded (`expectedBalance =
actualBalance`) when no planned row exists for the month. A balance whose opening is only
an estimate (`openingIsEstimate` from `bankSnapshotProvenance`: a historical
available-type balance) is never written at all — the previous anchor stays (see
[bank-sync.md](bank-sync.md)).

### Monthly check-in (`src/components/reconcile/reconcile-wizard.tsx`)

1. **Month.** Advanced mode offers the current month and past months in this and the
   previous two calendar years. Simple mode opens the current month directly. Each
   opening has its own draft and request identity. Going back to the same month keeps
   edits. Switching months with edits asks before discarding them. Viewing a month
   leaves session status and reminders unchanged.
2. **Opening balances.** `getCheckInEntities` and `getCheckInExpected` in
   `src/lib/actions/check-in.ts` load active entities and suggested openings, keyed by
   type and id. Cash uses `expectedCashBalance` on a projection ending in the selected
   month. An actualized row uses `openingBalance` because `startingBalance` already
   includes booked transactions. Investments, receivables and debts use
   `expectedInvestmentBalance`, `expectedReceivableBalance` and `expectedDebtState`
   (`src/lib/reconcile-prefill.ts`). An unavailable opening stays blank. A failed
   request offers retry. To confirm zero, enter zero. Clear a balance to skip that row.
   - Before the entity's start or its latest snapshot, **History only** rows use a
     recorded manual opening or a bank snapshot's `monthStartBalance` when available.
     Saving a historical row preserves newer balances and loan terms.
   - Debt principal is entered as positive. Its variance is expected minus actual.
     Fixed-installment loans show remaining payments at the opening, before that month’s payment. Both modes save the opening count.
     Only an explicit edit sends a new payment amount. Amortized loans and historical openings have no installment controls.
3. **Review and save.** Advanced mode groups differences by currency and lists edits
   and omissions. Simple mode saves directly from the balances screen. Every nonblank
   row is confirmed, even when unchanged. An entered balance without a forecast
   supplies both the expected and the actual value, giving zero variance.
   - The `saveMonthlyCheckIn` action validates the month and entries, then the DB
     function of the same name (`src/lib/db/reconciliation.ts`) checks ownership,
     active status and currency. One synchronous transaction upserts the manual
     snapshots, patches applicable entity fields and marks the session complete.
     A failure rolls back the batch. A changed installment schedule or anchor requires review. Reloading terms preserves typed balances and other drafts.
     A correction reuses the month's session and snapshot ids. Independent successful same-month writes still follow §3.
   - The opening updates cash `startingBalance` (preserving `startingDate`),
     investment `currentValuation`, receivable `currentBalance` and debt
     `initialPrincipal` plus any supplied terms. Debt snapshots store negative
     expected and actual values. `originalPrincipal` keeps the first pre-check-in
     principal for `getDebtOriginalPrincipal` in `src/lib/debt-utils.ts`.
   - For money owed to you, enter a nonnegative opening. `receivableBalanceAt`
     in `src/lib/receivable-balance.ts` takes the latest manual opening between
     the start and the requested month, or the original principal. It subtracts
     only recorded repayments from that opening month through the requested month
     in cents. The balance is zero before the start and cannot fall below zero.
     Modeled interest and expected payments belong to the forecast. For a past
     month end, `computeWealthHistory` prefers the following month's confirmed
     opening when available and otherwise uses the recorded balance for that month.

### What a snapshot does to each projection

- **Cash**: forecast re-bases at `{month, actualBalance}` — or, when that month is
  actualized (§7), at its month-start balance O plus the month's booked rows; the
  retrospective chains backward from O.
- **Investment / receivable**: valuation/balance re-bases at the snapshot month.
- **Debt**: principal re-bases (negated back to positive); when anchored, a
  fixed-installment debt prefers the reconciled `remainingInstallments` over
  `totalInstallments`.

## 10. History compaction

Settings → Data & Storage → **Clean up expired changes** removes only expired
one-time edits and skips for recurring items (§4). `computeCompactionPlan`
(`src/lib/maintenance-utils.ts`) requires a valid override id, account, linked
series id and month on a one-off row. It leaves card-tagged and reimbursement
rows alone. A malformed cash snapshot month excludes that account from cleanup.

All reconciliation snapshots, adjustments and sessions stay. Older openings
feed `computeWealthHistory`, backdated check-ins and legacy debt progress.
Completed sessions supply Cashflow markers and reminders even when the most
recent balance comes from a bank. Shared mortgages are outside the plan.

`previewHistoryCompaction` and `compactHistory` in `src/lib/actions/maintenance.ts`
use uncached, user-scoped reads in `src/lib/db/maintenance.ts`. The preview shows
counts and month ranges by account. Confirmation supplies a digest of the reviewed
batch. `removeExpiredOverrides` recomputes the plan, rejects changes and calls
`moveToTrash` for the whole matching batch in one transaction. Each affected
account's planned tag expires after commit. Undo remains available for 24 hours
in Settings → Finance → Recently deleted. Moving a forecast back to a removed
month can restore the series' usual amount or make a skipped payment reappear.

`src/lib/actions/maintenance.test.ts` verifies that history, completion dates and
adjustments survive, and exercises stale previews, rollback and Undo.
`src/lib/maintenance-utils.test.ts` covers the cutoff and cashflow parity.

## 11. Scenarios / "What If?" (`runScenarioProjection`)

`src/lib/actions/scenario.ts`. Ephemeral by construction: no stored entity, no cache
tag; the result lives only in the response.

`gatherProjectionInputs` supplies the same full item lists, taxed incomes,
anchor, transfers and actuals used by `getProjection`. The current run passes
these to `calculateProjection`. The modified run applies
`applyScenarioModifications` in `src/lib/scenario-utils.ts` and recomputes
card bills from the modified lists. Each run independently includes pending
reimbursement income. The full rows are used for goal shifts. `ScenarioResult`
sends aligned `yearMonth` and `endingBalance` pairs from the current local month
onward, the end summary, goal changes, bank rematch warnings and the reviewed
changes. Missing booked payments, transfer reads, card bills, or a missing
comparable horizon prevent a partial comparison. Individual saves are covered
in [features.md](features.md) §8.

`runScenarioSchema` validates a nonempty array with one change per existing item
and unique change ids. The preview checks each target against the gathered plan.

- `add-income` / `add-expense` — a positive synthetic amount on a recurring item
  starting this local month (monthly by default). With `isOneOff: true`, a
  `scheduledDate` within the displayed forecast is required. The synthetic
  planned or recurring id is `scenario-` followed by the change UUID.
- `remove-item` — ends a repeating item that has started after the current month (`endDate`),
  the same change "End …" makes to the real plan, and drops anything that hasn't happened yet;
- `modify-amount` — replaces `amount` on the matching recurring **or** planned item.

Both runs share the same anchor (`latestSnapshot`), taxed incomes, occurrence
overrides, and mortgage/budget/goal/trip transfer injections, and both apply the
`paidByCardLinkId` exclusion — so scenario absolute balances match the cashflow
page. Card-bill lines are recomputed from the **modified** item lists for the
modified run, so modifying or removing a card-tagged expense correctly flows
into (or out of) that card's bill. The same `currentMonthActuals` (§7) is passed
to **both** runs, so a bank-linked account's anchor month is actualized
identically in `current` and `modified` — the modified run re-matches
transactions against its own (possibly modified) lines automatically, since
`applyCurrentMonthActuals` re-runs inside `calculateProjection` for each call.

## 12. Invariants & footguns

- **Never count money twice.** A shared mortgage must not also exist as a `Debt`; a
  linked credit card must not also exist as a `Debt`; the split net balance replaces any
  manual Splitwise receivable; an expense tagged `paidByCardLinkId` must stay excluded
  from direct cash (it lives inside the card bill). Retain the expected cash reimbursement.
- **Taxed income uses `netAmount`**, never `grossAmount`. Salary reaches the projection
  only as a linked recurring item whose amount is `calculateNetSalary` output.
- **Override flags must survive every write path.** Dropping
  `isRecurringOverride`/`linkedRecurringItemId`/`skipOccurrence` in the DB layer turns
  an override back into a regular one-off → the month double-counts.
- **Debt snapshots are stored negative.** Anything reading them for a debt engine must
  pass `negate: true` to `resolveAnchor` (or `Math.abs`); anything writing them must
  negate first.
- **"Latest snapshot" = greatest `yearMonth`**, not newest `createdAt`. Reconciling an
  old month behind an existing newer snapshot does not move the anchor.
- **Snapshot upsert is last-write-wins per entity/month** — nothing in
  `db/reconciliation.ts` privileges `manual` over `bank-sync`; ordering in time decides.
- **Transfers bypass filters.** Injected mortgage/budget/card lines ignore
  `ProjectionFilters`; only real items are filtered.
- **`filters.startDate` skips flows, not just rows** — balances under a start filter
  begin at the anchor balance regardless of the skipped months' net changes.
- **Injection helpers must never throw.** Each returns `[]` on failure; keep that
  contract when adding a new transfer type, or one broken integration kills the whole
  cashflow page.
- **The retrospective stops at a gap month** and ignores anything at/after the anchor;
  its newest month's `endingBalance` must equal the anchor month's opening balance by
  construction (O, §3) — if those diverge, the anchor and the transaction set were
  resolved inconsistently.
- **Actualization only applies at the anchor month, and only with booked
  transactions.** Build `currentMonthActuals` with `anchorMonthActuals` (O + **every**
  booked row of the month — never an as-of subset, or rows booked after the sync are lost
  from the balance); passing pendings into it would match against transactions that can
  still change id/amount on booking.
- **A bank-sync snapshot's variance must compare openings.** `expectedLiveBalance` compares
  O against the planned opening; comparing the live balance against a baseline already
  actualized for the month being written would hide the very drift it's meant to
  surface.
- **Scenario runs must share one `currentMonthActuals`.** Passing it to only one of
  `current`/`modified` (or a stale copy across the two calls) would make the Playground's
  absolute balances diverge from what the cashflow page shows for the same month.
- **Keep all check-in history.** A balance can be needed for past month ends
  even after a later snapshot becomes the forecast anchor.
- **Override cleanup must use `expiredOverrideCutoff`** (anchor clamped to the current
  month, `− 2` months), the same window `calculateProjection` uses — a calendar-based
  cutoff could delete an override a stale-anchored projection still reads.
