# Overview Page (`/overview`)

The **wealth dashboard**. It is a normal page at `/overview` — the root `/` is the separate Home dashboard (`src/app/(dashboard)/page.tsx` → `HomeDashboard`), which does not redirect here.

## Key File

`page.tsx` — Client component (`'use client'`) that loads everything through **one** aggregate read (`getOverviewData`, see Data Flow), assembles the wealth projection in the browser, then renders the KPI/chart components.

The title/check-in action uses `PageHeader`, quick actions use `MaterialToolbar`,
and projection controls use a solid `ControlGroup`; KPI/chart data stays filled.
Shared material contracts live in `src/components/AGENTS.md`.

## Features

### Currency
`getWealthCurrencies` finds the available currencies. When there are several, the
header picker selects one for `buildOverviewSnapshot`. Switching reuses the loaded data and its `asOf` date. `selectWealthCurrency` filters the input
before `assembleWealthProjection`, so history, forecast, and current balances share one currency.
If switching or refreshing fails, keep the full last successful snapshot, including its currency. An account-free
Split position can stand alone, with the other tiles behind “See all balances”.
The account and currency beside “View month details” identify the Cashflow target
even without bank history. Euribor reminders cover all mortgages.

### KPI Tiles (grouped)
Shared `KpiTile` components (`src/components/ui/kpi-tile.tsx` — zero-delta change
badges render as muted "unchanged", never "+€0,00") organized into three `KpiGroup`
sections (`src/components/overview/kpi-group.tsx`): **Net** (Net Worth, Liquid
Assets), **Assets** (Cash, Investments, Receivables, Home equity, positive Split
balance), **Debts & liabilities** (Debts, Credit cards, Mortgage share, negative
Split balance). The grid is 2-col on mobile / 3-col on `lg`. In **Simple mode** only
Net Worth + Cash render, with a "See all balances" expander revealing the full
groups. Tile semantics:
- **Net Worth**: Sum of all assets minus liabilities (includes mortgage equity and **folds in credit-card liabilities**). Its "vs last month" delta (`netWorthChangeSinceLastMonth`, `src/lib/wealth-history.ts`) compares with last month's end in the recorded history, without credit cards on either side (past card debt isn't stored; the label says so), and is hidden when last month is missing or only estimated
- **Liquid Assets**: Cash + investments
- **Cash**: Total across cash accounts in the selected currency — uses each account's latest snapshot balance (bank-sync or check-in) when one exists (`currentCashBalances` in `src/lib/wealth-assembly.ts`), falling back to `startingBalance`. The list behind the tile shows the same balance and where it comes from (`describeCashBalance`, `getCashAccountDetails`)
- **Investments**: Total investment valuations
- **Receivables**: Money owed to the user
- **Debts**: Outstanding liabilities (shown as negative)
- **Credit cards**: Total outstanding across synced credit cards (shown as negative; from `getCardLiabilities`), with an "available of limit" subline + utilization bar when the bank exposes limits. The bar's fill still tracks utilization, but its color reads health rather than the tile's own (liability) severity: green below 50%, yellow 50–80%, red at/above 80%, via `KpiTile`'s `progressSeverity` prop (independent of `severity`, which stays `"danger"` for the icon/value). The tile flags estimated balances. The projected summary shows any current debt left uncovered at the horizon and links to Banking settings. Never also enter a card as a Debt.

The reminder banners all render through `BannerStack` (`src/components/overview/banner-stack.tsx`, built on the shared `AlertBanner`); the header "Monthly check-in" button hides while the check-in banner shows (`isCheckInBannerVisible`) so the banner is the single entry point.

The native title button is the keyboard action for each `KpiTile`; its sibling HelpHint remains independently operable (never nest interactive elements). Clicking a KPI card opens the **EntityListDrawer** (`src/components/ui/entity-list-drawer.tsx`) for Cash/Investments/Receivables/Debts — showing all entities of that type with create/edit/archive actions. The Net Worth tile instead opens the plain-words **NetWorthExplainDialog** (`src/components/overview/net-worth-explain-dialog.tsx`), and the Mortgage share / Credit cards / Split balance tiles navigate to their owning pages (`/mortgage`, `/bank`, `/split`).

### Status Hero Card
`StatusHeroCard` (`src/components/ui/status-hero-card.tsx`, props `{ userName, summary, currency }`) renders `deriveHeroSummary` (`src/lib/overview-hero.ts`, pure/tested) over the per-account cash projections:
- **Net** = Σ each active account's current-month whole-month net — its `netChange` for a forecast row (the same number as Cashflow's "Net left"); for a bank-actualized row, whose `netChange` only holds what is still to come, `endingBalance − openingBalance` (booked so far + remaining), or the planned totals when `openingBalance` is unknown.
- **End balance** = the wealth projection's current-month `cashAccountsTotal` (it applies the engine's coverage fallbacks), else Σ the rows' `endingBalance`.
- **"vs last month"** only when **every** account has a previous-month row (forecast or bank retrospective); a delta that rounds to €0,00 (`isZeroMoney`) hides the row — never a zero arrow. `summary` null (no current-month row) shows the "add your income and bills" prompt.
- Money strings are built at render time, not in a number-keyed `useMemo`, so Demo mode masks them (`docs/features.md` §10).

### Wealth Distribution Bar ("Where your wealth sits")
`WealthDistribution` (`src/components/overview/wealth-distribution.tsx`) — a slim CSS
segmented bar + legend showing how the **current** asset total splits across Cash,
Investments, Receivables, Home equity and a positive Split balance. Rendered directly
below the KPI tiles in **both display modes** (deliberately outside the chart grid,
which Simple mode hides). A dumb display component: it takes the page's `kpiValues`
(already in the display currency), `displayCurrency` and `isSimple` —
nothing is fetched or converted.

- Only categories above €0.005 form segments. The card renders `null` only when **no**
  asset is positive. A single positive category still renders (a 100% bar is a real
  answer, and hiding it would make the card appear only once a second asset exists).
- Colors come from the shared `WEALTH_COLORS` map in `src/lib/wealth-chart-style.ts` (via
  `rgb(key)`), so a category reads the same here as in the breakdown chart; the Split
  balance uses the `split` indigo entry.
- Not a canvas chart, so it deliberately has **no** `ChartExplain` integration — the bar
  is `role="img"` with a generated `aria-label` ("Wealth distribution: Cash 60%,
  Investments 40%."), and the legend + footer carry the same information as text. Tiny
  non-zero segments keep a `0.375rem` minimum width so they stay visible.
- Title/labels via `plainTerm`/`helpText` (`wealthMix`, plus `receivables`,
  `homeEquity`, `investments`, `splitBalance`), with a `HelpHint` next to the title.
- The footer deducts debts, credit cards and any negative categories (including cash,
  Split or home equity) from the sum of positive segments to reach the Net Worth KPI.
  Home equity already includes the mortgage liability.

Tested in `src/components/overview/wealth-distribution.test.tsx` (jsdom).

### Net Worth Projection Chart
`WealthChart` shows forecast bars with the net line drawn above them. **Show net worth only** switches to `NetWorthChart` with solid past months and a dashed forecast when history is available. The Total / Liquid controls apply to both charts, their descriptions, the projected figure and its change from today. See `src/lib/wealth-chart-style.ts` for signed categories. The Liquid Assets KPI remains gross.

`HORIZON_MONTHS` selects 6M, 1Y, 3Y or 5Y. Both charts and the summary use the same end month, counting from this month (61 forecast points at 5Y). The line can also show up to 24 earlier month ends, with the historical card omission disclosed in both scopes when there is current card debt.

### Plan Check Card ("Plan vs reality")
`PlanCheckCard` (`src/components/overview/forecast-vs-actual-card.tsx`) — purely presentational; the page passes the selected currency's first active account's `{ monthly, retrospective }` from the aggregate's `wealth.cashProjections` (the server keeps one retrospective per currency after calculating history). Two views behind a segmented month toggle, default chosen by `pickDefaultView` (this-month when actualized and the month is under way, else last closed month):

- **Last month (deviation)**: `comparePlanToActual` (`src/lib/forecast-vs-actual.ts`, pure/tested) joins the **recurring** part of the current plan (`source === 'recurring' | 'planned-repeating'` only — one-offs would flood the list with fake "under plan" rows; injected card/mortgage/budget lines excluded) against the last retrospective month's actuals, using `spendingCategory` then `guessItemCategory` on the merchant name. Card-settlement actual lines (`source === 'credit-card'`) are dropped symmetrically — card-tagged plan items never appear in the cash breakdown either. Top-4 off-plan rows with worded verdicts ("€X more/less than planned", red/green), a bullet bar (actual fill + plan tick), and a `.collapse-grid` expander listing the actual merchant lines. Show all positive uncategorized spending separately. Count only funded categories as on plan. Without a categorized plan show neutral actuals, and when all spending is uncategorized suppress comparisons. `status: 'on'` inside `onPlanTolerance` = max(€5, 3% of planned).
- **This month (progress)**: `summarizeMonthProgress` over the actualized `monthly[0]` lines — top-5 categories by planned, neutral "€X of €Y" (progress, never judged), expanders mirror `month-details-panel` (paid tag / "€X left" tag / line-through).

Copy via `plainTerm`/`helpText` (`planCheck`, `overPlan`/`underPlan`/`onPlan`, `lastMonthBaseline`, `paidOfPlanned`). Returns `null` only when there's neither a retrospective nor an actualized month (manual accounts); otherwise empty views render an `EmptyState`. It is the sole card in the chart grid's right column, with a full-width text "View month details" button → `/cashflow` beneath it.

### Quick Action Buttons
The Quick actions toolbar opens `CashflowItemModal` for Add Income and Add Expense.
Add Receivable and Add Debt go directly to their forms via `EntityModalRouter`.
Balance tiles still open the list for that category.

### Last Reconciled Date
Shows when data was last reconciled. Clicking opens the reconciliation wizard.

### Shared Mortgage Summary & Euribor Reminder
If the user is a member of a shared mortgage, the page computes their current-month equity/liability/stake (via the mortgage engine) and folds equity into net worth. It also surfaces a **reminder banner** when a mortgage's yearly Euribor rate is due for an update (`isEuriborUpdateDue` from `src/lib/mortgage-utils.ts`).

### Bank Consent Renewal Banner
When a bank connection's consent is approaching expiry (`getBankConnectionsNeedingAttention`), a **reminder banner** appears prompting reconnection; it deep-links to `/settings?tab=banking`.

## Data Flow

1. `fetchData` calls **one** server action, `getOverviewData()` (`src/lib/actions/dashboard-data.ts`): the required wealth inputs and optional history (`gatherWealthWithHistory` in `src/lib/wealth-inputs.ts` — accounts, investments/receivables/debts + child rows, latest snapshot per entity, per-account projections, mortgages, card liabilities, split net) plus non-critical reminder inputs (last completed check-in, budgets, check-in-reminder preference, bank attention) that fall back instead of failing.
2. The browser runs `assembleWealthProjection` (`src/lib/wealth-assembly.ts`, pure; 60 months from the current month) and keeps the original data, selected currency, filtered inputs and forecast as the **last successful snapshot**; every tile, chart and card derives from it. The current mortgage slice uses the first forecast month, so a mortgage starting later contributes zero today.
3. On failure an error `AlertBanner` with **Retry** appears. After an earlier success the last good numbers stay on screen ("Showing the balances from the last successful load"); on a first-load failure the page renders only the heading and the banner — never totals computed from missing data. A failed wealth part names itself (`WealthInputError.part`, e.g. "Couldn't load your shared mortgages").
4. User interactions (create/edit) happen via modals/drawers that call server actions. The entity drawer refreshes through `appContext.refreshData` → `notifyDataChanged()`, which refetches AppLayout's shared account list and the page's `fetchData` (subscribed with `useDataRefresh`).
5. `NetWorthChart`, `WealthChart` and `EntityListDrawer` are `next/dynamic` (client-only); the drawer mounts on first open.

## Focused verification

Use `src/lib/overview-hero.test.ts` for summary arithmetic, `wealth-distribution.test.tsx` for the
allocation component, and `e2e/wealth-currencies.spec.ts` in the synthetic browser harness for
switching denominations and keeping the page coherent after refresh.

## Dependencies

- `src/lib/actions/dashboard-data.ts` — `getOverviewData` (the page's only read)
- `src/lib/wealth-inputs.ts` — server-side gathering of the wealth inputs (`WealthInputError`)
- `src/lib/wealth-assembly.ts` — pure assembly (`assembleWealthProjection`, `currentCashBalances`, `summarizeCardCredit`, `pickBudgetBanner`)
- `src/lib/overview-hero.ts` — hero summary + net-worth month-over-month badge
- `src/lib/wealth-projection.ts` — Wealth projection calculation (folds in mortgage equity)
- `src/lib/mortgage-projection.ts` / `src/lib/mortgage-utils.ts` — Mortgage engine + Euribor-due check
- `src/components/charts/net-worth-chart.tsx` / `wealth-chart.tsx` — Main charts; pure scoped/color helpers live in `src/lib/wealth-chart-style.ts`
- `src/components/ui/entity-list-drawer.tsx` — Entity list panel
