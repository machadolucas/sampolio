# Shared Mortgage — deep dive

The mortgage is one of Sampolio's two shared, multi-user entities (the other is the split
group). This document covers its data model, the amortization engine, actuals/reconcile,
ownership math, and its integration points. Conventions (server-action pattern, cache
tags, SQLCipher document storage) live in the root `AGENTS.md` and [`src/lib/db/AGENTS.md`](../src/lib/db/AGENTS.md); anchoring and transfer
injection into cashflow are detailed in
[projections-and-reconciliation.md](projections-and-reconciliation.md); the overall
storage/crypto picture is in [architecture.md](architecture.md).

## 1. Data model & storage

Unlike user-scoped entities (rows keyed by `userId`), a mortgage lives in **global,
non-user-scoped tables**; members reach it through the reverse index and the action-layer
member check. Tables (`src/lib/db/shared-mortgages.ts`):

```
mortgage                   # SharedMortgage (loans + members embedded)
mortgage_rate              # MortgageRateEntry (Euribor reset history)
mortgage_cost              # MortgageCostEntry (insurance / invoicing / service fees)
mortgage_extra_payment     # MortgageExtraPayment
mortgage_balance_snapshot  # MortgageBalanceSnapshot (drift re-anchors)
mortgage_actual            # MortgageActualEntry (recorded bank months)
mortgage_member_index      # userId → mortgageIds reverse index
```

- The reverse index (`getMortgageIdsForUser`) lets `getMortgagesForUser` read only the
  user's mortgages instead of scanning every shared mortgage. It is maintained
  by `createMortgage` / `addMortgageMember` / `removeMortgageMember` / `deleteMortgage`.
- Sub-entity writes are **upserts**: `setRate` upserts by `effectiveDate`; `setCost` by
  `type + loanId + effectiveDate`; `createBalanceSnapshot` by `loanId + yearMonth`;
  `setActual` by `loanId + yearMonth`. `deleteMortgage` cascades all five sub-dirs.

**Types** (`src/types/index.ts`): `SharedMortgage` (name, currency, `housePrice`,
`rateResetMonth`/`rateResetDay` — default 12 / 14 set in `createMortgage`, `loans[]`,
`members[]`, `isArchived`), `MortgageLoan` (kind `'asp' | 'regular'`, `initialPrincipal`,
`startDate`, `originalTermMonths` (payments from `startDate` to the last one), `paymentMode` `'annuity-fixed-term' | 'fixed-payment'`,
`margin`, `dayCount` `'actual/360' | '30E/360'`, optional `paymentDayOfMonth`,
`currentMonthlyPayment`, `aspSubsidy`). `rateResetMonth`/`rateResetDay` is the first day a
year's new rate accrues. `MortgageMember` (denormalized `email`/`name`,
`role` `'owner' | 'member'`, `initialPayment`, `loanSharePercent`,
`ownershipTargetPercent`, optional `linkedAccountId`).

**Access control** starts in the action layer.
`loadMortgageForMember(mortgageId, opts?)` in `src/lib/actions/shared-mortgages.ts`
checks `mortgage.members[].userId` against `session.user.id`; `opts.requireOwner`
additionally requires `role === 'owner'`. Owner-gated actions: `deleteMortgage`,
`addMortgageMemberByEmail`, `removeMortgageMember`, `updateMortgageMember`, and
`updateMortgage` only when `isArchived` is being changed. Everything else (rates, costs,
extra payments, snapshots, actuals/reconcile, loan edits) is open to any member. Members
are resolved by account email via `findUserByEmail`; `removeMortgageMember` refuses to
remove the only owner, and `updateMortgageMember` refuses to demote the only owner to
member (the guard that makes ownership transfer safe: promote another member, then
demote yourself). The creation and invitation transactions recheck active accounts and the
resolved email addresses. Invitations also verify the acting owner in the transaction.

**Cache tags** are keyed by mortgage id (member-agnostic) so one `updateTag` reaches
every member: `mortgage:{id}` plus `:rates`, `:costs`, `:payments`, `:snapshots`,
`:actuals`. Only the membership list uses `user:{userId}:mortgages`
(`invalidateForMembers` fans out both). Cached readers live in `src/lib/db/cached.ts`
(`cachedGetMortgageById`, `cachedGetMortgageProjectionData`, `cachedGetMortgageActuals`, …).

## 2. Amortization engine

`src/lib/mortgage-projection.ts` — pure functions, no I/O. Entry point:

```ts
calculateMortgageProjection(input: MortgageProjectionInput, endDate: YearMonth): MortgageProjectionMonth[]
```

where `input = { mortgage, rates, costs, extraPayments, snapshots, actuals? }`.

- **Sub-loans**: each `MortgageLoan` (e.g. ASP + regular) is projected independently by
  `projectLoan`, then merged per month. Months before a loan's `startDate` / after its
  payoff get a zero row. A safety guard caps the loop at `originalTermMonths × 2 + 24`.
- **Emission from genesis**: the schedule always starts at `getMortgageStartDate`
  (earliest loan `startDate`), so the ledger shows full history — no anchor trimming.
- **Interest** = `balance × rate × days / 360`, rounded to the cent in exact integer
  arithmetic (`accrueCents`). `getInterestDays` gives the days: 30 for `30E/360`; for
  `actual/360` with `paymentDayOfMonth` set, the days between the two real debits
  (`getDebitDate` in `src/lib/banking-days.ts`, which rolls a weekend or Finnish bank
  holiday to the next banking day); without a payment day, the calendar days of the period
  month, which is only an approximation.
- **Whole cents**: interest, principal, balance and installment are whole cents every
  month, as the bank books them. Interest, catch-up and subsidy are rounded separately.
- **Rate-reset catch-up** (`resetSegments`): a bank's notice period puts the first payment
  on a new rate later than the reset date. With real debit dates, that payment also carries
  the rate difference for the days from the reset date to the previous debit, on the
  balances of that time (negative when the rate fell). A reset inside the current period
  splits the period instead. A reset more than `MAX_CATCH_UP_PERIODS` (3) payments back
  belongs to an off-cycle entry and is ignored.
- **Rate resolution** (`getEffectiveAnnualRate`): the most recent `MortgageRateEntry`
  with `effectiveDate <= month`, plus the loan's `margin`. Months before the first entry
  fall back to the earliest entry; with no entries at all, just the margin.
  `euriborRate` is stored **excluding** the margin.
- **Annuity reset** (`annuity-fixed-term`, Finnish *tasaerä*): whenever the effective
  rate changes between months, `solveLevelPayment` finds the smallest whole-cent P+I
  payment that clears the balance by the last payment, over the real days of every
  remaining period, so the maturity stays fixed and the last installment is slightly
  smaller. Between resets the installment is constant.
  `fixed-payment` mode uses `currentMonthlyPayment` and never recomputes.
  `currentMonthlyPayment` also seeds month 1's level payment when present.
- **Time-effective costs** (`getEffectiveCost`): a `MortgageCostEntry` applies from its
  `effectiveDate` forward until a newer entry; earlier months keep the old value (0
  before the first entry). `loan-insurance` is per-loan (`loanId` required, validated in
  `setMortgageCost`); `invoicing-fee` and `service-fee` are mortgage-level — the
  invoicing fee is split evenly across the loans (`invoicingFeeShare`), the service fee
  is per-person (see §4). `calculateMortgageProjection` charges both mortgage-level fees
  only in months where at least one loan is active (`anyLoanActive`) — never before the
  first loan starts or after the last is paid off.
- **ASP subsidy** (`getAspSubsidyRate`): only for `kind === 'asp'` loans with
  `aspSubsidy.enabled`, within `eligibilityYears × 12` months of the loan start, and only
  when the effective rate exceeds `thresholdRate`. The state then pays
  `(rate − threshold) × subsidyShare` of the annual rate. It lowers what is charged
  (`scheduledPayment = installment − subsidy`) and never speeds up the principal. A
  catch-up corrects earlier subsidy too, so a month's subsidy can be negative.
- **Payoff month**: `projectLoan` caps the installment at `balance + interestAccrued`,
  so the final month charges only what is left.
- **Extra payments** (`MortgageExtraPayment`): applied in their month on top of the
  scheduled principal, capped so the balance never goes negative; `principalPaid` holds them.
  `mode: 'shorten-term'` keeps the installment and moves the loan's last payment month
  (`lastPayment` in `projectLoan`) to where that installment clears the balance, so later
  rate resets solve for the earlier end. `'lower-payment'` keeps the last payment month and
  re-annuitizes the reduced balance from the next payment on. In `fixed-payment` mode both
  only end the loan sooner. A row's `calc.term` says which end its installment was set for
  (`clearsBy`) and where the loan is heading (`endsIn`); `calc.extraPaymentIds` names the
  saved payments that come off the balance in that month.
- **Per-month output** (`MortgageProjectionMonth`): per-loan rows
  (`MortgageLoanProjectionMonth`, incl. `isActual` and `calc`, the debit dates, interest
  segments and installment behind the figures), summary totals (`totalRemaining`,
  `totalRepayment` = Σ P+I, `totalCharge` = Σ full bank charge, `totalInterest`,
  `totalSubsidy`, `totalInsurance`, mortgage-level `invoicingFee`/`serviceFee`), running
  cumulatives (`cumPrincipalPaid` etc.), `isHistorical`, `isAllActual`, and per-member
  positions (§4). Helpers: `getPayoffMonth` (first month `totalRemaining <= 0.005`),
  `getMemberPositionForMonth`.

## 3. Actuals, forecast carry-forward, drift snapshots

**`MortgageActualEntry`** — one recorded bank month per loan: `remaining` (end-of-month
balance), `repayment` (the bank's **full** charge incl. insurance + invoicing share),
`interest` (after subsidy), `insurance`, `subsidy` (defaults to 0; negative when the bank
takes some back). The others are positive magnitudes.

When `projectLoan` finds an actual for a loan-month it uses the figures **verbatim**
instead of computing them: `endingPrincipal = max(0, remaining)`,
`principalPaid = startingPrincipal − endingPrincipal`, `monthlyCharge = repayment`,
`scheduledPayment = repayment − insurance − invoicingFeeShare`. This makes the historical
ledger exact (see §7).

The row's `calc` still holds what the bank's rule gives for a recorded month, which is how
the explainer (§6) finds a month that was saved from an estimate.

**Forecast carry-forward**: each actual also sets the level payment to
`scheduledPayment + subsidy`, so
forecast months after the last actual hold the bank's current P+I installment until the
next Euribor reset re-annuitizes it — forecasts do not drift back to the model's own
annuity.

**A recorded month with an extra payment**: `repayment` may hold the extra payment (the
reconcile dialog prefills it that way) or leave it out, when the bank booked it on its own.
`projectLoan` takes the reading nearer to the installment in force, so the extra never
becomes the monthly installment. If the recorded `remaining` doesn't show it, it was paid
after that month's charge: it counts in the next month instead (`late` in `projectLoan`),
outside that month's charge, and is dropped when that month is recorded without it too or
starts from a drift snapshot. Its mode applies in the month where it counts.

Recorded figures can also show an extra payment that isn't saved, because it was never
entered or was deleted. A charge of more than twice the installment (last month's, the one
in force and the rule's) holds one. In the first recorded month it takes five times as much,
unless the figures fit the forecast, because the saved loan terms may simply be off. A
balance that falls by over half an installment more than the charge explains shows one too,
when the month before is recorded as well (otherwise the gap can be older). The row then has
it as `extraPayment` and the installment stays, but without a mode the loan keeps its end.
The recorded balance also wins over a saved amount that is far off.

**Drift snapshots** (`MortgageBalanceSnapshot`) are the lighter single-point correction:
the loan balance is reset to `actualBalance` at the **start** of the snapshot's month,
*inline* — earlier months stay untouched and forward months re-base from the observed
value. This is deliberately different from the cashflow engine's `resolveAnchor`
(`src/lib/projection.ts`), which starts the projection *at* the snapshot and discards
pre-anchor history — see
[projections-and-reconciliation.md](projections-and-reconciliation.md).

## 4. Ownership & equity

`deriveLoanShares(housePrice, initialPayments, targetPercents)` in
`src/lib/mortgage-utils.ts` is the single source of truth for the share split:

```
remainingToTarget_m = max(0, targetPercent_m × housePrice − initialPayment_m)
share_m             = remainingToTarget_m / Σ remainingToTarget
```

(even split if everyone is already at/over target). The member who paid less up front
carries a larger share of the monthly loan, which is what pulls both members toward
their targets over time. The **full-precision** fraction is stored as
`MortgageMember.loanSharePercent` and used as-is — rounding it would stop ownership from
converging exactly at payoff.

Per month, `calculateMortgageProjection` emits a `MortgageMemberPosition` for each member:

- `stake = initialPayment + loanSharePercent × initialLoanTotal` (constant; ≈ the
  member's target share of the house)
- `liability = loanSharePercent × totalRemaining`
- `equity = stake − liability`
- `ownershipPercent = equity / housePrice`; `leftToOwnTarget = ownershipTargetPercent × housePrice − equity`
- `monthlyDeposit = loanSharePercent × totalCharge + serviceFee` — the amount this member
  transfers to the loan account (their share of the full bank charge plus the per-person
  service fee).

**Net-worth fold-in**: `src/lib/wealth-projection.ts` adds the **current user's**
per-mortgage `equity` to net worth (liability/stake are exposed separately in
`mortgagesBreakdown` for the chart bands) — only when **both**
`data.mortgageProjections` and `data.currentUserId` are provided, so callers that don't
pass them are unaffected.
`getMyMortgageEquity` (`src/lib/actions/shared-mortgages.ts`) aggregates
equity/liability/stake across the user's non-archived mortgages for Overview KPIs.

**Invariant**: never also enter the mortgage as a `Debt` — equity already nets the
liability, so a `Debt` entry would double-count it.

## 5. Cashflow integration

Each member may set `MortgageMember.linkedAccountId` — their own cash account the monthly
transfer is paid from — via `setMyMortgageLinkedAccount(mortgageId, accountId | null)`.
This action is **not owner-gated** (any member, but only for their own row): it only
affects that member's private cashflow, never the shared mortgage math.

`getMortgageTransfersForAccount` (exported helper in `src/lib/projection-inputs.ts`, called by `gatherProjectionInputs` in the same file)
finds non-archived mortgages whose membership row links to the account, runs the engine
from genesis to `maxTerm + 24` months, and emits one `MortgageTransfer`
(`{ yearMonth, mortgageId, mortgageName, amount }`, type in `src/lib/projection.ts`) per
month where the member's `monthlyDeposit > 0.005`. `computeAccountProjection` passes
these as the 7th parameter of `calculateProjection`, which renders each as a **read-only
expense line with `source: 'mortgage-payment'`**. The line is not a stored entity; clicking it in the
cashflow UI deep-links to `/mortgage`. Errors in the mortgage path are caught and logged
so they never break the core cashflow projection. Details of transfer injection:
[projections-and-reconciliation.md](projections-and-reconciliation.md).

**Euribor reminder**: the Overview wealth assembly (`assembleWealthProjection` in
`src/lib/wealth-assembly.ts`) and the mortgage page call
`isEuriborUpdateDue(mortgage, rates)` (`src/lib/mortgage-utils.ts`) and show a banner
when due. "Due" = inside the window around the reset anchor
(`rateResetMonth`/`rateResetDay`): ≤ 7 days before the next reset or 0–60 days after the
last one, **and** no rate entry exists with `effectiveDate >= resetYearMonth` — so the
banner appears once a year and disappears as soon as the new rate is entered. In the
week before a reset the cycle asked for is the **upcoming** one (its rate is published
before the reset), otherwise the most recent reset; `resetYearMonth` in the returned
`EuriborDueInfo` names that cycle.

## 6. Workflows (UI)

All mortgage UI lives in `src/components/mortgage/` and renders on
`src/app/(dashboard)/mortgage/page.tsx`. The page is segmented into an in-page
`TabView` — **Overview** (hero + ownership + sub-loan cards) / **Charts** (horizon
selector, the seven lazy charts + a "Payoff at a glance" summary card) /
**Schedule** (ledger + history strips) / **Tools** (transfer comparison) — so
mobile isn't one ~7 000px scroll. Entry points: a header **"Update Euribor rate"**
button appears only while the update is due (plus the `AlertBanner` reminder);
everything else lives under a single **"Manage"** menu grouped Loan · Members ·
Data; per-month **Reconcile** stays on the ledger rows. The title/manage actions use
the shared material header, tabs use raised capsule selection, and horizon/schedule
controls use solid inset groups. Charts, ledger data and forms stay filled; shared
material contracts are in [architecture.md](architecture.md) §17.

The **Schedule** pane shows a year back and two years ahead until **Show all**; **Today** scrolls
to the current month. Tab and horizon stay in the address (`?tab=`, `?range=`).
It uses `MortgageLedgerTable` (`mortgage-ledger-table.tsx`)
over the shared TanStack-backed `DataTable`. Its explicit scroll viewport opens
centered on the current month, and the Month column stays pinned during horizontal
scrolling. Below the desktop breakpoint it also adjusts document scrolling when the
current row would sit behind mobile chrome or below the fold; bounds ignore hidden
retained layouts. Positioning retries stop after pointer, touch, wheel or keyboard
interaction, so initial centering does not fight subsequent navigation. Column controls hide optional details and reset visibility; Month and
total columns remain available. A changed loan/member/breakdown column set resets
the table layout. Month inputs use local `YYYY-MM` values; displayed money uses
the shared currency formatter, including Demo-mode masking.

- **Setup wizard** (`mortgage-setup-wizard.tsx`): five steps — Home, People, Loans,
  Rate & fees, Review. Validated by `mortgageSetupSchema`
  (`src/lib/schemas/mortgage.schema.ts`; ownership targets must sum to 100% within
  0.005). It calls `deriveLoanShares` live as down payments/targets are edited, then
  `createMortgage` writes the doc plus genesis rate/cost entries.
- **Euribor update** (`mortgage-dialogs.tsx`, also the rates strip in
  `mortgage-history-strips.tsx`): enter the new `euriborRate` and pick its
  **effective-from month**. The engine applies a rate from its `effectiveDate` month
  with no built-in lag — banks apply a reset only after their notice period (e.g. a
  mid-December reset hits payments from ~February), so the user encodes that lag in the
  chosen month. `suggestRateMonth` (`mortgage-utils.ts`) prefills it with the delay of the
  latest entered reset. The preview runs the engine with the candidate rate, so it shows the
  installment the schedule will use plus any catch-up in the first payment.
- **Loan terms** (`mortgage-terms-dialog.tsx`): payment day and last payment month per
  loan, and the rate reset date, via `updateMortgageLoan` / `updateMortgage`. These are
  what makes the schedule match the bank's payment plan to the cent.
- **"How is this calculated?"** (`mortgage-month-explainer.tsx` over the pure
  `src/lib/mortgage-explain.ts`): steps through one loan-month (days → interest → new rate,
  only in a reset month → payment) with the row's own `calc` figures. Opened from each loan
  card, the Simple-mode summary card and a month in the ledger. For a recorded month it
  compares the bank's interest with the rule (one cent of tolerance) and links a mismatch to
  Reconcile. The first payment is not checked, since the drawdown date isn't stored, and
  neither is a loan without a payment day.
- **Per-month reconcile** (`mortgage-reconcile-dialog.tsx`): the everyday path. Opened
  from a "Reconcile" button / per-row ✓ on elapsed forecast rows, prefilled with the
  projected per-loan figures beside the debit date and days of interest, to be compared
  with the bank statement. Confirm calls
  `reconcileMortgageMonth(mortgageId, entries)` → `bulkSetActuals(…, replaceAll=false)`
  (upsert; other months untouched), flipping the month forecast → actual. The ↩ on an
  actual row calls `revertMortgageMonth(mortgageId, yearMonth)` →
  `deleteActualsForMonth`, reverting it to a forecast.
- **Bulk import** (`mortgage-import-dialog.tsx`): paste/CSV of
  `month, loan, remaining, repayment, interest, insurance[, subsidy]` — the 7th
  `subsidy` column is optional (blank ⇒ €0). The loan token matches a loan **id, kind,
  or label** (case-insensitive); a header row is skipped; numbers accept fi formats
  (`1 234,56`); values are taken as absolute magnitudes, except the signed subsidy. A "Replace all existing imported
  history" checkbox (default **on**) maps to `importMortgageActuals`'s `replaceAll`,
  which clears all actuals before writing. `clearMortgageActuals` drops everything.
- **Correct a balance** (`DriftAdjustmentDialog` in `mortgage-dialogs.tsx`): records a
  drift snapshot (`recordMortgageBalanceSnapshot`, §3) for a loan and month. The balance
  input starts **empty** and Save stays disabled until a value is typed, so a habitual
  tap never records a €0 snapshot.
- **Extra payments**: `addMortgageExtraPayment` / `deleteMortgageExtraPayment` with
  `mode: 'shorten-term' | 'lower-payment'` (engine behavior in §2). The extra-payment
  and correct-a-balance dialogs stay mounted and reset their fields on every opening
  (closed→open transition during render). For a month that is already recorded, the
  extra-payment dialog says from when the payment counts (§3). `MortgageExtraPayments`
  (`mortgage-extra-payments.tsx`) lists the saved ones in the Schedule pane, in Simple mode
  only while there are any: what each does, from when it counts, or why it doesn't
  (`getExtraPaymentStanding`). Deleting asks first and names the loan's end with and without
  the payment. Recorded months keep their figures.
- **Confirmations**: every destructive mortgage action goes through the global
  `confirmDialog` — deleting the mortgage (for all members), reverting a month to
  forecast, clearing imported history, removing a member, and deleting an extra payment, a
  rate or a fee entry (`mortgage-history-strips.tsx`; the message notes every member's projection is
  recalculated).
- **Members dialog**: owner-gated add/remove/update (`addMortgageMemberByEmail`,
  `removeMortgageMember`, `updateMortgageMember`) — an owner sees a role dropdown
  (Owner/Member) on every member row instead of a static tag, so ownership transfer is
  just promoting the other member then demoting yourself; the linked-account picker
  inside it uses the non-gated `setMyMortgageLinkedAccount` (§5).
- **Transfer comparison** (`mortgage-transfer-comparison.tsx` + `mortgageOfferSchema`):
  an ephemeral, client-side simulator of a competing bank's refinancing offer — never
  persisted. Its term starts at the payments left on the current schedule
  (`remainingPayments`), so an extra payment that ended the loan sooner is compared fairly.

## 7. Verification guarantees

`src/lib/mortgage-projection.test.ts` (vitest) exercises the engine against the
synthetic fixture in `src/test/mocks.ts`. The accuracy guarantees below are
asserted by the gitignored local twin `mortgage-projection.local.test.ts`, which
runs the same engine against a reference spreadsheet's "Loan progress" table
spanning 41 months:

- **Auto-model accuracy** (no actuals): total remaining balance within **0.7%** at every
  checkpoint; each member's `monthlyDeposit` within **~€12**. The residual is the bank's
  irregular early payments (interest-only start) that no terms can predict.
- **Prediction from one payment**: seeded with the first normal payment, the engine stays
  within **€0.05** per loan for the next 37 months, through three rate resets.
- **Bank parity** (`mortgage-bank-parity.local.test.ts`, also gitignored): every date and
  amount of the bank's own repayment schedule to maturity (252 rows per loan), and seven
  booked months per loan, match **to the cent**.
- **Exactness with actuals**: with the bank's recorded rows imported, the ledger
  reproduces the spreadsheet **to the cent** (`toBeCloseTo(…, 2)`) — remaining balances,
  `totalInterest`, `totalCharge`, and member deposits — including the interest-only
  genesis month (zero principal), with `isActual`/`isAllActual` flagged.
- **Unit behaviors**: interest days (30E/360 = 30; actual/360 calendar-day and
  debit-to-debit variants, weekend and holiday rolls), the level-payment solver, rate-reset
  catch-up, split period and off-cycle entry, time-effective rate/cost lookups, ASP
  subsidy activation above threshold (and zero below / for regular loans) and its effect on
  the charge only, the explainer's steps and recorded-month check, both
  extra-payment modes, drift snapshots re-basing the month while leaving earlier history
  untouched, ownership identities (stakes sum to house price; `equity = stake − liability`
  exactly; ownership converges to 50/50 at payoff).
