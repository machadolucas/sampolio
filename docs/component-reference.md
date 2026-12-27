# Sampolio component reference

For working rules, start with the [component agent guide](../src/components/AGENTS.md).
Short paths such as `ui/` and `layout/` are relative to `src/components/`.

## UI Framework

App-owned shadcn/ui components use **Base UI** behavior primitives and Tailwind v4 styles. Import individual modules from `@/components/ui/*`; `components.json` records the Base UI registry configuration. The UI foundation and source provenance are documented in `docs/architecture.md`. Do not introduce a component barrel that eagerly loads chart dependencies.

- `button`, `input`, `input-number`, `select`, `date-picker`, `controls` — accessible form controls; compatibility import modules (`input-text`, `dropdown`, `calendar`, etc.) re-export these app-owned contracts.
- `dialog` / `sheet` — Base UI modal focus management, optional maximize, caller-controlled dismissal; narrow dialogs become safe-area-aware bottom sheets. Dialog close controls have a 48px minimum target and a visible mobile label; optional footers remain outside the scrolling body. Dialogs do not support free dragging/resizing.
- `confirmation` — one queued Base UI AlertDialog host; details below. Popup menus focus their connected anchor before invoking a command, so a confirmation captures a durable return target; on close they preserve focus already moved into another dialog or alert dialog (`ui/menu.tsx`).
- `data-table` — TanStack Table sorting, pagination (first/previous/direct-page/next/last), expansion and pinned columns; declarative `Column` children describe columns. Use `scrollRef` for the real `[data-slot="table-scroll"]` viewport. The rounded opaque `table-surface` clips the shared controls and table together; keep scrolling on the inner viewport.
- `chart` — `react-chartjs-2` wrapper registering the used Chart.js families; `chart-theme` applies theme-aware neutral chrome per instance without changing datasets, callbacks or chart identity, and turns canvas animation off under reduced motion. ECharts remains separate and lazy-loaded; with its `dark` theme set `backgroundColor: 'transparent'`, or it paints its own box, and `animation: !useReducedMotion()`.
- `page-header` — `PageHeader` supplies a nonsticky glass title/action rail; `MaterialToolbar` adds a bounded control rail with optional sticky placement; `ControlGroup` is a solid inset group inside cards or glass. Never nest blur planes. `TabView` and `Steps` already own their inset rail: do not wrap them in another group. Shared layer/offset contracts live in `docs/architecture.md` §17.
- `tooltip` — explicit trigger/content composition; never target a global CSS selector.

**Material and accessibility**: system font, green semantic tokens, opaque data cards/forms, strongly filled overlays and glass chrome (`src/app/globals.css`); reserve glass for bounded navigation/control surfaces. Switch tracks stay 48×30px without flex shrink, with a 44px hit area. Use at least 44px targets, native labels, full-contrast helper/error text, explicit disabled states, and the shared reduced-motion/transparency preferences. Icons use `lucide-react` or existing `react-icons` families. Use semantic card/muted/border tokens for neutral surfaces; preserve financial/category colors. Overlay headers own their blur, with opaque content/footer and no filtered parent. Money-bearing route boundaries must subscribe to AppContext to update immediately on Demo toggles without remounting drafts (see `docs/features.md` §10).

## Directory Structure

### `charts/`
Data visualization components:
- `net-worth-chart.tsx` and `wealth-chart.tsx` — Chart.js history/forecast line and signed stacked breakdown with a net line on top. Both use the caller's full forecast range, `wealthCategoriesForScope` / `computeScopedNetWorth` (`src/lib/wealth-chart-style.ts`) and `describeWealthForecast`. Total includes signed Split balances. Liquid is cash plus investments less debts and cards.
- `monthly-flow-chart.tsx` — ECharts Sankey diagram for income → expenses flow (gross salary **and** gross taxed income split into deduction outflows via `isGrossSource`)
- `cashflow-waterfall-chart.tsx` — ECharts waterfall chart for balance progression
- `expense-treemap-chart.tsx` — ECharts treemap for expense proportions
- `scenario-comparison-chart.tsx` — lazy ECharts "Balance over time" line chart for the Playground (dashed Current plan vs solid With changes, zero markLine, red diamonds at negative changed month ends)
- `split-spend-chart.tsx` — lazy monthly bars from `splitSpendSeries`, matching the exact amounts and `describeSplitSpend` in `SplitInsightsPanel`. Default to category. Attribute only complete payer records.
- `split-net-chart.tsx` — lazy monthly net points with a single scale and zero reference. The first monthly change uses `viewerNetBaseline`.

Charts mix ECharts (`echarts-for-react`, preferred for Sankey/waterfall/treemap) and Chart.js (`ui/chart.tsx`, also used by budget and mortgage views). Feature-specific charts live with their feature: see `mortgage/mortgage-charts.tsx` + `mortgage/mortgage-sankey.tsx` and `budgets/budget-month-chart.tsx`.

- **No barrel**: there is no `charts/index.ts` — import each chart from its own module (a barrel would drag the ECharts charts' side effects into every importer and defeat `next/dynamic` code-splitting).
- **Escape tooltip HTML**: an ECharts `tooltip.formatter` string is assigned to `innerHTML`, so every user-controlled value in it (names, categories, labels, axis values) must go through `escapeHtml` (`src/lib/html-escape.ts`) — a co-member's name like `<img onerror=…>` would otherwise run as script. Canvas-rendered label/axis formatters do not need it. Every ECharts chart above plus `mortgage-sankey.tsx` does this.

#### Cashflow chart behavior

Use the [Cashflow guide](../src/app/(dashboard)/cashflow/AGENTS.md) for data
loading, account selection and edit routing. Here `page.tsx` refers to that route.

All three charts below are **ECharts-based and lazy-loaded** via `next/dynamic({ ssr: false })` in `page.tsx` (each with a short placeholder), so the heavy ECharts bundle stays out of the cashflow page's initial JS. While the page's data loads it renders `ChartsPageSkeleton` (instant-shell pattern) rather than a full-page spinner.

All three also carry the **"Explain this chart"** system (see the [component guide](../src/components/AGENTS.md)): an Explain button, "how to read" cue rows, a generated plain-words description (from `src/lib/chart-descriptions.ts`), and — uniquely to this trio — a step **tour** (`useChartTour`/`ChartTourBar`) whose steps highlight live chart elements via ECharts `dispatchAction`. The tour steps live inside each chart file next to the option builders they reference.

**Monthly Flow Chart** (Sankey diagram):
- `src/components/charts/monthly-flow-chart.tsx`
- Visualizes income sources flowing through the budget to expense categories
- Uses **gross** amounts for both salary and taxed income (taxes/contributions/deductions as orange outflow nodes that click through to the owning config/item), while the Selected Month banner shows **net** — a caption under the card header states this explicitly so the two "Income" figures don't read as a bug. `page.tsx` synthesizes the taxed-income flows (`Gross: {name}` inflow + Tax/Contributions/Other-deduction outflows, `linkedEntityId` = the taxed income's id) from the `taxedIncomes` array `getProjection` returns, mirroring the salary synthesis; the chart's deduction split generalizes over both via `isGrossSource` (`'salary' | 'taxed-income'`) in `monthly-flow-chart.tsx`
- Clickable nodes — clicking an item opens its edit modal
- A linked credit-card bill becomes its own amber "Card: X" node (via the `cardBreakdowns` prop, fetched with `getCardStatementBreakdownForAccount`); it drills down to the individual card transactions as leaf nodes. This works on **retrospective months too**: the retro engine collapses a matched cash-side bill-payment debit into a `source: 'credit-card'` line keyed by the card link id, and the breakdown action's past-month fallback reconstructs the settled cycle (see `docs/bank-sync.md`)
- Month Details lists all statement transactions, showing merchant refunds as signed reductions. The Sankey and treemap group refunds into the remaining net amount so their widths and areas sum to the bill.
- **Actualized month balancing**: item flows keep their **planned** amounts while the Savings/Deficit flow uses the adjusted `netChange`, so the page passes `MonthFlowData.alreadySettledNet` (`netChange − planned net`) and the chart adds a slate balancing flow — an "Already Paid" source into Budget when positive (expenses already settled out of today's balance) or a Budget → "Already Received" outflow when negative (income already banked). Without it the Budget node's outflows exceed its inflows and the widths lie

**Cashflow Waterfall Chart**:
- `src/components/charts/cashflow-waterfall-chart.tsx`
- Shows balance progression month-by-month as a waterfall
- Each bar shows the net change, building on the previous month's ending balance
- **Defaults its visible window to "now + next ~12 months"** (the first forecast month at the left edge) via the dataZoom `start`/`end`; the slider + inside-drag let the user pan back to the retrospective or out to the far future. A "Now" markLine sits at the actual→forecast boundary; retrospective bars are desaturated.

**Expense Treemap Chart**:
- `src/components/charts/expense-treemap-chart.tsx`
- Proportional visualization of expenses by category and individual items

### `layout/`
- `use-layout-preference.ts` — `AppLayout` owns independent pending saves for display mode and bottom tabs. `beginRead` guards against older refreshes, and a failed save restores the last confirmed choice.
- `app-layout.tsx` — Main layout wrapper with AppContext provider. Manages drawer state, the shared account list (`accounts` + `accountsLoaded`, flipped in the same transition as the list — pages such as Cashflow read accounts from here instead of fetching their own), refresh callbacks, sidebar state. This is the central state hub. `ReconcileWizard` and `OnboardingWizard` are `next/dynamic` and mount only once first opened (`reconcileMounted`/`onboardingMounted`), then stay mounted. The lg+ Demo indicator pill is rendered here (fixed, z-45); below `lg` it lives inside `MobileTopBar`.
- `mobile-top-bar.tsx` — Mobile (< lg) floating top bar: hamburger, truncating brand, **Add shared expense**, search; while demo mode is on, a 44px "Demo" pill sits in the bar's own flow **before** Search (tap turns demo mode off), so toolbar actions never cover scrolling amounts. Desktop quick-add lives in the sidebar. Mobile toolbar glass is a clipped background sibling of the controls; `AppLayout` supplies a solid mobile status-bar safe-area cap (native iPhone verification remains required).
- `sidebar-nav.tsx` — Left navigation sidebar with the app routes (from the shared `nav-config.tsx` via `useVisibleNavItems()`, which filters to `simpleModeVisible` entries in Simple display mode), search and 44px **Add shared expense** quick actions above the independently scrolling route list (collapsed quick-add uses a centered Plus and tooltip; the monthly check-in lives on Overview + ⌘M/palette, not in the chrome), user menu (`useUserMenuItems` in `nav-config.tsx`: a name+email template inside the clickable Account menu item, full-contrast name + muted truncated email; theme/display-mode/sign-out items use an icon+label template with `flex items-center gap-2`), theme toggle, collapse button.
- `bottom-nav.tsx` — Mobile (< lg) floating capsule bottom bar: N+1 equal cells — the user's 1–4 chosen tabs (resolved by `resolveBottomNavIds` from `src/lib/bottom-nav-prefs.ts`, i.e. `UserPreferences.bottomNavIds` or the per-display-mode defaults) plus a fixed "More" cell that opens the drawer. Labels/icons come from `navItems`; the sliding active pill and cells share the same unpadded inner track, with `100 / cells` width; outer capsule padding must not enter their geometry.
- `brand-logo.tsx` — Inline-SVG brand mark (euro coin + rising chart, money-green) mirroring `public/icons/icon.svg`; gradient id scoped with `useId()` since the sidebar/top-bar/drawer are all mounted at once. Used as the logo in all nav surfaces and the auth pages (replaced the old 💰 emoji).

### `modals/`
Entity create/edit forms:
- `cashflow-item-modal.tsx` — Unified modal for income/expense items (RHF + `zodResolver(cashflowItemSchema)`, `src/lib/schemas/cashflow-item.schema.ts`). Handles recurring, one-off (incl. reimbursement tracking: expect-reimbursement checkbox + expected month + pending/received status on edit), salary, and Gross income (taxed income: salary-tax-settings toggle or custom rates, live net preview, skip-occurrence chips) types; its list view is two sections — Regular items (monthly-equivalent summary cards + "≈ / month" column) and One-time items (upcoming strip + month-sorted table). Largest and most complex modal. `CashflowItemModal` binds edits to the account that loaded the item. Existing unavailable card assignments stay visible and can be cleared. A new unavailable prefill requires an explicit payment choice.
- `occurrence-form.tsx` — One month of a repeating item (another amount, or skipped), shown inside `cashflow-item-modal.tsx` when it is opened from a month: "Every time / Only March 2027".
- `users-modal.tsx` — Admin user management (incl. a Passkeys count column and a per-user **Remove passkeys** action in the edit dialog)
- `index.ts` — Modal exports. Import `charts/` modules directly to preserve lazy loading.

`ui/entity-modal-router.tsx` passes `createOnly` to `ui/entity-list-drawer.tsx` for direct Add actions. These open the form without a list read and return to the opener. Manage and balance tiles open the list. The forms share `useEntitySave` to handle pending writes, retries and feedback.

### `mortgage/`
Shared-mortgage UI: `mortgage-setup-wizard.tsx`, `mortgage-ledger-table.tsx`, `mortgage-charts.tsx`, `mortgage-sankey.tsx`, `mortgage-history-strips.tsx`, `mortgage-extra-payments.tsx`, `mortgage-panels.tsx`, `mortgage-dialogs.tsx`, `mortgage-terms-dialog.tsx`, `mortgage-month-explainer.tsx` (the step-by-step "How is this calculated?" sheet; `docs/mortgage.md` §6), `mortgage-reconcile-dialog.tsx`, `mortgage-import-dialog.tsx`.

### `budgets/`
Trip/project budget UI (`budget-card.tsx` is a `next/link` to `/budgets/{id}`; `budget-expense-log.tsx` renders a stacked `lg:hidden` list beside its desktop table): `budgets-section.tsx` (the Budgets half of the merged "Trips & Budgets" page at `/budgets`, `<section id="budgets">`), `budget-setup-wizard.tsx`, `budget-card.tsx`, `budget-verdict-card.tsx`, `budget-coverage-bars.tsx`, `budget-vs-actual-bars.tsx`, `budget-expense-log.tsx`, `budget-month-chart.tsx`, `budget-panels.tsx`, `budget-dialogs.tsx`, `budget-confirm-dialog.tsx`, `budget-export-dialog.tsx`, `budget-templates.ts`.

### `split/`
`SplitBalanceSummary` shows open balances by direction and currency on Home and Split. `SplitInsightsPanel` holds the date and currency controls and expandable monthly figures. `GroupPeriodCard` uses the server cutoff and supplements the visible ledger with missing recent entries.
`useSplitMemberReview` in `split-member-review.tsx` tracks ordered member IDs for expense and recurrence drafts. Quick-add refreshes groups on request after a rejected save. A membership change needs an explicit review for new allocations. The expense editor shows the opening row with `RecordedExpenseSplit` and patches receipt details by default. Only “Change amount or split” initializes `draftFromExpense`. Confirm replacing net-only balances with `ReplacementSummary` in the global confirmation dialog. `RecurrenceRuleDialog` keeps the opening split until an explicit change and retains invalid typed dates with Calendar’s `invalidInput` and `onInvalidInput`. It shares `saveWithRecurrenceReview` with `RecurrenceList` for historical changes.
Split-group UI (Splitwise replacement): quick-add sheet (amount field first + autofocused), expense/settle/recurrence/import dialogs, activity feed, shared history search and filter controls (matching rules in `docs/features.md` §1), category icons, `group-period-card.tsx` — the detail page's "Last 30 days" insights card (default-open `.collapse-grid` details with two CSS mini-treemaps — "By category" on `getCategoryColor`, "Who paid" on `getAvatarColor`, rects from the pure `computeTreemapLayout` in `src/lib/treemap-layout.ts`; each is `role="img"` labelled with names+percentages, money in legends/tooltips only — plus top expenses / `describeGroupPeriod` sentences; pure math in `computeGroupPeriodInsights`, deliberately no ECharts import) — and `bank-link-details-dialog.tsx` — display-only dialog for a linked bank transaction the viewer has no copy of (member, bank, date, amount, counterparty; never an IBAN). Expense rows open the editor from their main button and expose a separate row menu; payment rows open the menu. Titles wrap at every breakpoint. Quick-add and expense editor actions stay in persistent footers. The editor delegates confirmation and deletion to optional `onDelete(): Promise<boolean>`, closes only on true, and restores Delete focus after a cancelled or failed attempt once re-enabled. Split workflows and deletion reconciliation are in `docs/features.md` §1.

### `goals/`
Financial goals use `planGoals` per currency. A goal with a missing or mismatched account shows a review message instead of progress or milestones.
- `goal-card.tsx` — Progress bar, on-track/behind/achieved tag, projected reach date, edit/archive/delete actions.
- `goal-dialog.tsx` — Create/edit dialog (RHF + `zodResolver(goalSchema)`); account choices show their currency. A filled target keeps its denomination until the user accepts a change and reviews the amount.

### `trips/`
Trip per-diem UI (rendered as the Trips section of the merged `/budgets` page; `/trips` redirects there):
- `trips-section.tsx` — The Trips half of the merged "Trips & Budgets" page (`<section id="trips">`, rendered first).
- `trip-card.tsx` — Summary card for a trip (status, elapsed duration from `computeTripHours`, total per diem, expected reimbursement month). Trip and goal cards are focusable destinations for `useHighlightParam` (see `docs/features.md` §4).
- `trip-dialog.tsx` — Create/edit dialog (day list, per-country segments, free-meal counts, rate snapshot).
- `per-diem-breakdown.tsx` — Day-by-day per-diem calculation breakdown.

### `bank/`
Enable Banking (PSD2 AIS, **read-only** sync) UI:
- `bank-connections-panel.tsx` — Connect/reconnect/disconnect banks. Distinguish a failed revoke from a failed local disconnect. Per-linked-account config (role cash/credit-card, anchor account, exclude, card statement/due day, manual credit limit, expected monthly spend, custom name) with per-account queued saves, Retry for failed edits and field tooltips. The cash picker shows only active same-currency targets and offers to detach invalid mappings. The statement closing-date editor saves or clears a single month. Accounts left out of the latest consent (`formerAccounts`) are named below the list. The card summary line renders `effectiveCardNumbers` (owed/available/limit, each independent). Rendered in **Settings → Accounts & Banking**. Callback feedback uses the safe `connection-feedback.ts` mapper and opens this tab explicitly; cancellation and superseded attempts are informational. Distinguish incomplete imports or unavailable balances from failed connections. Reference-review warnings share `bank-sync-display.ts` copy with `/bank` and `bank-attention-banner.tsx`; mechanics and limitations live in `docs/bank-sync.md` §6.
- `AccountSummary` and `AccountLinkRow` share `describeBankAccountSync` for account and balance fetch times. Refresh feedback checks `missedBalance` after errors and reference warnings.
- `account-picker.tsx` — Sticky bank-tab row (connection/consent status dots, hidden for a single connection) + account-chip row (name + balance/owed); drives the `/bank` page's selected account.
- `bank-ledger-table.tsx` — Imported transaction ledger for one linked account or all of them: search box, infinite-scroll desktop DataTable (rows revealed as the inner scroll area nears its end) with a "Split" flag-pill column, and compact month-grouped mobile rows — each row has a named native details button and a pointer-row shortcut that toggle expansion; the "already split" pill and Split-this button sit between the title and the amount (inner buttons `stopPropagation`), so the amount + chevron form a constant-width right rail and amounts right-align across rows. Exact links, recovered pending→booked suggestions, and heuristic matches carry existing split details for duplicate warnings; the split flow can confirm a suggestion or explicitly acknowledge listed expense ids before creating another row. Incoming booked and pending credits open `BankRepaymentDialog` to record or link a payment. Rendered on the `/bank` page, whose `useBankSplitCandidates` hook preserves confirmed saves during candidate refreshes (see `docs/features.md` §1 "Bank-transaction linking").
- `account-picker.tsx` — sticky bank/account chip switcher with **jiggle-mode reorder** (`docs/architecture.md` §17 Motion guidance): a long-press enters the mode, and **one shared jiggle state drives two `useJiggleReorder` instances** — the bank-tabs row reorders connections, the account-chips row reorders accounts within the active connection. Every move persists the flat id order to `UserPreferences.bankAccountOrder` (`updateBankAccountOrder`) immediately, and the page applies it via the pure `sortConnectionsByAccountOrder` (`src/lib/bank-utils.ts`) to the picker, the link list, and the default selection. (The old ⇅-button + ◀/▶ nudge-arrow reorder was removed in favor of jiggle mode.)

- `spending-view.tsx`, `subscriptions-view.tsx`, `categorize-dialog.tsx`, `shop-rules.tsx`, `add-to-budget-dialog.tsx`, `transaction-toolbar.tsx`, `account-summary.tsx` — the Bank tabs and their parts (`docs/spending.md` §2). `connect-bank-form.tsx` is shared by Settings and onboarding.

### `home/`, `recap/`, `playground/`
Home's outlook, Coming up and recap-offer cards; the recap dialog; What If's `scenario-results.tsx` (aligned month ends) and `apply-changes.tsx` (confirmed changes from the reviewed run). Behavior in `docs/features.md` §5 and §8.

### `onboarding/`
- `onboarding-wizard.tsx` — 5-step guided setup: Welcome → Cash Account → Income (salary rates prefill from the user's `taxDefaults`) → Expenses → Done (asks the detail level and persists it as the display mode; lands on Home). Shown to new users who haven't completed onboarding.

### `providers/`
Context providers wrapped around the app:
- `theme-provider.tsx` — SSR-safe dark/light mode and device-local reduced-transparency stores; root prepaint resolves saved theme/OS preference before hydration, with memory fallback if storage is denied.
- `toast-provider.tsx` — one Base UI Toast provider in `AppLayout`. Use `success` for routine confirmations, `show` for independent lifetimes and actions such as Undo. Shared `Dialog` clears the routine slot on opening. See `docs/architecture.md` §17.
- `celebration-provider.tsx` — `useCelebration().celebrate('checkmark' | 'confetti')`: the celebration overlays (split-expense create / settle-up; see `docs/architecture.md` §17 Motion guidance). The checkmark is a ~900ms badge-pop with an expanding ring + 6-dot burst + check draw (every keyframe uses `forwards` since the overlay unmounts). Mounted inside `ToastProvider` in `AppLayout`; returns `false` under reduced motion so callers fall back to flash-highlight + toast.

### `settings/`
- `check-in-reminders-card.tsx` — `useCheckInReminders` owns the two saved preferences and pending writes. The card watches browser permission separately via `useNotificationPermission`.
- `push-notifications-card.tsx` — `usePushNotifications` lives on the Settings page so pending switches survive tab changes. The card labels each switch and describes which details may appear on the phone.
- `recently-deleted.tsx` — drops expired rows at the next deadline, ignores stale reads and refreshes the list after restore attempts.
- `personal-backup-card.tsx` — `PersonalBackupCard` validates the selected file and previews the restore. `PersonalBackupResult` stays above the tabs if imported preferences change the display mode.
- `history-cleanup-card.tsx` — shows expired edits by account and month range. Rechecks an open preview on data changes and offers Undo for the confirmed batch.
- `account-panel.tsx` renders the profile picture, password form, `PasskeysPanel` and danger zone. Start fresh and `DeleteAccount` capture the reviewed account and use global confirmation focused on Cancel. `AccountDeletionNotice` displays the result on sign-in or in the dialog. See the [Settings guide](../src/app/(dashboard)/settings/AGENTS.md).
- `passkeys-panel.tsx` — add/rename/delete passkeys (Better Auth passkey client) + the `PASSKEY_REAUTH_REQUIRED` "sign in again" prompt.
- `mobile-nav-card.tsx` — Settings → General "Mobile navigation" card: pick 1–4 bottom-nav tabs (chip grid over all `navItems`) and drag-reorder them in a preview row driven by `useJiggleReorder`; the greyed trailing "More" cell is never registered with the hook. Calls `AppContext.setBottomNavIds`, disables repeat saves and reports the result via toast. "Reset to default" sends `null`.

### `overview/`
Pieces of the `/overview` wealth dashboard:
- `banner-stack.tsx` — the page's reminder banners (check-in, Euribor, bank consent, budget) on the shared `AlertBanner`, plus `isCheckInBannerVisible`
- `kpi-group.tsx` — titled grid section wrapping the `KpiTile`s (Net / Assets / Debts & liabilities)
- `net-worth-explain-dialog.tsx` — plain-words, row-by-row breakdown of the net-worth sum (opened from the Net Worth tile)
- `wealth-distribution.tsx` — `WealthDistribution`: "Where your wealth sits", a slim CSS segmented bar + legend of the current asset split (Cash / Investments / Receivables / Home equity / positive Split balance), colored from the pure `src/lib/wealth-chart-style.ts` shared `WEALTH_COLORS`. Not a canvas chart, so no `ChartExplain`: the bar is `role="img"` with a generated `aria-label` and the legend/footer repeat it as text. Renders in both display modes.
- `forecast-vs-actual-card.tsx` — `PlanCheckCard`: "Plan vs reality" (pure engine in `src/lib/forecast-vs-actual.ts`)

### `reconcile/`
- `reconcile-wizard.tsx` — `CheckInForm` reads opening balances for each new dialog opening. Advanced mode offers Month → Balances → Review, with differences by currency. Simple mode goes straight to the current month. Clear a balance to skip it. Active fixed-installment rows show the projected count and payment controls, collapsed in Simple mode. `refreshLoan` replaces only a conflicting schedule and recomputes variance against any typed opening. The dialog guards unsaved balances and debt terms and blocks dismissal while saving. Only Save calls `saveMonthlyCheckIn` (see `docs/projections-and-reconciliation.md` §9).

### `ui/`
Shared UI components:
- `command-palette.tsx` — Cmd+K command palette with search, navigation, and action commands (incl. `action-demo-mode` toggle). Use Base UI focus management, keep the active option visible and bind keyboard activation to the search input. Global shortcuts yield to other dialogs and confirmations. See `docs/spending.md` §3.
- `jiggle-reorder.tsx` — shared iOS-style jiggle-mode reorder primitive (`useJiggleReorder` hook + `JiggleModeBar` pill); long-press → mode, drag/arrow-keys reorder; wobble on `[data-jiggle-inner]`, drag on `[data-jiggle-item]`; pure math in `src/lib/reorder-utils.ts`. Used by /split (group list), /bank (account-picker), and Settings → General (`settings/mobile-nav-card.tsx` bottom-nav tab preview). See `docs/architecture.md` §17 Motion guidance.
- `user-avatar.tsx` — `<UserAvatar>`: renders a user's avatar image (from `/api/avatars/[userId]`) or initials on a deterministic `getAvatarColor` hsl hash (`src/lib/avatar-utils.ts`), with `contrastTextColor` (`src/lib/color-contrast.ts`) selecting a readable foreground. Profiles resolved via the `useUserProfiles` hook (`src/lib/hooks/use-user-profiles.ts`, module cache + inflight dedup).
- `avatar-editor-dialog.tsx` — `AvatarEditorDialog`: drop/paste/browse → EXIF-normalized ≤2048px source → `react-easy-crop` round crop + zoom (lazy-loaded dependency) → 256×256 WebP q0.85 (JPEG fallback), saved via `updateMyAvatar` / admin `updateUser`.
- `entity-list-drawer.tsx` — Slide-in drawer showing lists of entities by type (cash, investments, receivables, debts) with inline create/edit/archive forms. Each category loads in one request. A failed refresh keeps the previous list and offers Retry. Receivables show the balance source and a direct Record repayment action. `Sheet` takes `suspended` while a sibling form is open to keep the controls underneath inert.
- `ReferenceRateForm` in the drawer shows the previous rate and the annual rate with margin. Replacing a rate requires its reviewed id and value. `ExtraPaymentForm` distinguishes history before the latest opening from planned payments and explains the separate Cashflow entry.
- `entity-modal-router.tsx` — Routes entity types to the correct create/edit form
- `kpi-tile.tsx` — `KpiTile`: the shared KPI card with an optional `HelpHint`. The amount scales to the card width using its formatted or masked text. `AmountGroups` keeps the sign with the first digits and permits breaks between thousands groups. Changes below one currency unit render as muted "unchanged" when a change label is present.
- `alert-banner.tsx` — `AlertBanner`: shared reminder/attention banner (check-in, Euribor, bank consent, budget warnings) with optional action button and dismiss
- `help-hint.tsx` — `HelpHint`: tap/hover "?" affordance showing plain-language help text (`src/lib/plain-language.ts`). A `::before` pseudo-element grows the hit area around the 16px glyph without changing layout — 44px on coarse pointers (`pointer-coarse:`), 24px for mouse so it never covers neighboring labels/inputs (tight callers add spacing on coarse pointers). The text is also rendered sr-only and linked via `aria-describedby`, because screen readers never announce the tooltip.
- `load-error.tsx` — `LoadError`: "Couldn't load …" + Retry for a failed read (never the empty state); `stale` when older data stays on screen
- `saved-number.tsx` — `SavedNumber`: number setting that saves once per finished edit, not per digit
- `empty-state.tsx` — `EmptyState`: shared icon + title + body + action block for empty lists
- `debt-progress-card.tsx` — Compact debt payoff progress card (uses `getDebtPayoffInfo` from `lib/debt-utils.ts`). "% paid" is measured against `getDebtOriginalPrincipal` (the max of `initialPrincipal`, `Debt.originalPrincipal` — captured before the first check-in overwrites `initialPrincipal` — and the debt's snapshot balances), with "remaining" projected at the end of `currentMonth`. A positive balance caps the displayed percentage at 99.9%. Simple mode computes schedules for visible debts, Advanced for the expanded debt.
- `status-hero-card.tsx` — `StatusHeroCard` props `{ userName, summary: HeroSummary | null, currency }`; `summary` comes from `deriveHeroSummary` (`src/lib/overview-hero.ts`); money strings are built at render time so demo masking applies (see the Overview `AGENTS.md`)
- `form-primitives.tsx` — Shared form field building blocks (`MonthPicker` takes an `inputId` so a `<label htmlFor>` can target it; `HelpTip`, `ItemCard`, `SubEntityList`)
- `delayed-loading.tsx` — `DelayedSpinner` / `DelayedSkeleton`: loading indicators that appear only after ~300ms (via `useDelayedFlag` in `lib/hooks/use-delayed-flag.ts`), so fast loads never flash a spinner
- `chart-explain.tsx` — the "Explain this chart" system: `ChartExplain` wrapper (button + inline `.collapse-grid` panel + sr-only description via `aria-describedby`), `ChartExplainButton`/`ChartExplainPanel` (canned `ReadCue[]` rows with `ChartCueSwatch` shapes + a generated "in plain words" list), `useChartExplain` (panel state; defaults open in Simple mode), and `useChartTour`/`ChartTourBar` (step tours with ECharts `dispatchAction` highlights — cashflow trio only). Descriptions come from the pure `src/lib/chart-descriptions.ts` (unit-tested); money formatting is demo-mask-aware (`demoMasked` in describe `useMemo` deps). Every canvas chart must integrate this — see `docs/architecture.md` §17 chart guidance.
- `skeletons.tsx` — content-shaped page skeletons (`KpiGridSkeleton`, `ChartsPageSkeleton`, `ListPageSkeleton`, `HomeSkeleton` (Home's glance/balances/activity region), `SplitDetailSkeleton`) used in place of full-page spinners on heavy pages (instant-shell pattern); size each block to the real content so the swap never shifts layout

Motion conventions (tokens, `animate-fade-in`/`rise-in`/`scale-in`, `.pressable`, `.collapse-grid`, the global reduced-motion kill-switch) live in `docs/architecture.md` §17 Motion guidance — clickable cards get `pressable` (which now includes a guarded hover shadow; extra `hover:shadow-md` is optional), tappable text rows get `transition-colors` + `active:bg-*`, and entrance classes go on once-mounted wrappers only.
- `index.ts` — Barrel exports

## Patterns

### Modal/Drawer Flow
1. User clicks action button → AppContext's `openDrawer()` sets drawer state
2. `EntityModalRouter` reads drawer state and renders the appropriate modal
3. Modal calls server action on save → cache invalidated → `notifyDataChanged()` (directly, or via `refreshData()` / `onDataChange`)
4. Every mounted view subscribed with `useDataRefresh(refetch)` re-fetches — in this tab and the user's other tabs (`src/lib/hooks/use-data-refresh.ts`, `docs/architecture.md` §13)
5. Submit buttons show `loading` while awaiting; on success the modal closes and a `useToast()` toast confirms; on hot paths the parent updates optimistically and reconciles via the background refetch (see root `AGENTS.md` → "Working rules")

Rule: a shared component that calls a mutating server action announces success itself with `notifyDataChanged()` (it may be mounted anywhere — the global quick-add, the bank ledger, a page), and any view that shows server data subscribes with `useDataRefresh`. A parent callback that only refreshes its own state is not enough.

`LiveData` in `AppLayout` supplies scoped server notifications to the same bus
after its cache barrier (`docs/architecture.md` §13). Return the refetch promise
from subscriptions so changes during a read queue another round. Guard initial
and manually triggered reads against stale responses; preserve loaded content
and form drafts. `EntityListDrawer` refreshes the list and read-only balance sources while retaining the row captured at edit time. The four parent forms use `src/lib/entity-edit-patches.ts` to submit only changes from that row. Keep saved precision on blur (`editDecimals`) and use explicit clears for optional fields.

`CheckinNotifier` in the same layout uses the shared session and opts into
foreground checks only for accounts with reminders and browser notifications
enabled. Sign-out handlers call `dismissCheckInNotifications` before signing out.

### Form Pattern

Preserve dirty drafts across data refresh and display-mode changes. Bind a form to the record and
account it loaded, and use the owning action’s current review fields when a financial write requires
confirmation.
All forms use React Hook Form with Zod validation:
```tsx
const { register, handleSubmit, formState: { errors } } = useForm<FormData>({
  resolver: zodResolver(formSchema),
  defaultValues: { ... }
});
```

Dialog forms submit on Enter through `useFormSubmit` (`src/lib/hooks/use-form-submit.ts`):
```tsx
const onFormSubmit = useFormSubmit(save, { disabled: saving });
<form onSubmit={onFormSubmit} noValidate>
  …fields…
  <Button type="button" label="Cancel" onClick={onClose} />
  <Button type="submit" label="Save" loading={saving} />
</form>
```
Only the primary button is `type="submit"`; every other button inside the form is `type="button"`. The hook blurs only a focused `[data-commit-on-submit]` number field and runs the latest `save` on the next tick, after the locale-aware commit reaches React state. To clear an optional field, send `null` (an absent key keeps the stored value — see `src/lib/actions/AGENTS.md`). Stateful dialogs that stay mounted reset their fields on the closed→open transition during render (e.g. `mortgage-dialogs.tsx`).

- `InputNumber` wraps Base UI NumberField: controlled `number | null`, `fi-FI` parsing/formatting, raw intermediate text, bounds and precision; currency defaults to two decimals. `onValueChange` reports changes and `onValueCommitted` reports completed edits. Empty means `null`, never an option sentinel or `NaN`.
- `Calendar` uses `Date | null` at the UI boundary, typed Finnish day entry plus keyboard DayPicker, and local datetime input; `date-picker.tsx`'s `MonthPicker` uses `YYYY-MM | null`; the `form-primitives.tsx` adapter retains `string` with empty-string clearing for existing forms. Respect min/max and preserve local dates without UTC conversion. Merge DayPicker default `rdp-*` classes when styling; they define navigation geometry. Anchor the popup to the input wrapper, retain viewport collision handling and verify all date rows remain reachable near viewport edges.
- `Dropdown`/`MultiSelect` normalize scalar values (including zero/false), object options and groups; only `null` clears a single selection. `SelectButton` permits clearing by default; set `allowEmpty={false}` when the choice is required.
- RHF errors connect the actual control's `aria-invalid`/`aria-describedby` to a unique error id and announced message. Use `useId` prefixes for label/error ids because Next can retain inactive route instances. Password strength uses the shared policy, not length alone.

### Confirmations, dates
- `demo-money.tsx` — pass a `DemoMoney` element with `currency` and either `amount` or `amountCents` to confirmations and toast messages. Its AppContext subscription keeps retained amounts in sync with Demo across tabs.
- The one `<ConfirmDialog />` in `AppLayout` serves queued requests. `confirmDialog({...})` focuses the action, or **Cancel** when `severity: 'danger'`; `requestConfirmation({...}): Promise<boolean>` defaults to **Confirm / Cancel**, reject focus. Explicit labels/focus override either API. Resolve/callbacks run after dismissal; the next request crosses a closed focus boundary, preventing double activation. Sign-out/unmount cancels pending requests. Never mount another receiver or call browser `confirm()` (`src/test/no-native-confirm.test.ts`).
- Display dates through the fi-FI helpers in `src/lib/constants.ts` — `formatDate`, `formatDateTime`, `formatDayMonth` (bare `YYYY-MM-DD` parsed as a local date) — and months through `formatYearMonth`, never ad-hoc `toLocaleDateString` calls.
