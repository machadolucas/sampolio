# Sampolio — AI Agent Instructions

This is a self-hosted personal-finance app: Next.js 16 App Router, TypeScript
strict, app-owned shadcn/Base UI controls, Tailwind v4, Better Auth 1.7.22 (password + passkeys),
Zod/RHF, ECharts/Chart.js, and `date-fns`. Use `pnpm`. All data (users/auth
and every financial entity, as JSON document rows) lives in one SQLCipher
SQLite DB (`src/lib/db/sqlite/`). Enable Banking is optional, read-only, and documented in
[`docs/bank-sync.md`](docs/bank-sync.md).

## Working rules

- Treat the repository as public. Never commit real household data, secrets,
  tokens, identifying names, or production fixtures. Synthetic tests use Alex,
  Sam, and `*@example.com`; real-data parity tests belong in gitignored
  `*.local.test.ts` files.
- Preserve the existing operational choices: the single SQLCipher DB, LAN/prod topology,
  pinned Node runtime, and the preview/prod data boundary. Do not invent
  equipment, schedules, active state, or credentials.
- Use `date-fns`, `uuid.v4`, Finnish `fi-FI` formatting, and types centralized
  in `src/types/index.ts`. Use `formatCurrency`/`formatCents` for displayed
  money and `calculateNetSalary` / `calculateTaxedIncomeNet` for income math.
- All mutations need authentication, Zod validation, the DB layer, the correct
  `updateTag`, an `ApiResponse<T>`, and a global success/error toast. Use the
  one global `ConfirmDialog`; never mount another. Server actions are the
  backend boundary; the only API routes are Better Auth (`/api/auth/[...all]`),
  the bank callback, the session-gated avatar route, and notification-only
  `/api/data-events` (domain reads/writes remain server actions).
- DB module read-modify-writes run in one synchronous transaction (`inTx`),
  but an action that reads, awaits and then writes is not serialized. Shared
  mortgages and split groups are action-layer access-controlled because their
  tables are not user-scoped. Split writes recheck access under the single-node group mutex and preserve former members’ balances.
  Self-deletion takes ordered Split locks and removes shared memberships and the
  account together in `commitAccountDeletion`. Keep remaining limits visible in [`docs/known-gaps.md`](docs/known-gaps.md).

## Where to look

- Product surfaces: [Cashflow](src/app/(dashboard)/cashflow/AGENTS.md),
  [Overview](src/app/(dashboard)/overview/AGENTS.md), and
  [Settings](src/app/(dashboard)/settings/AGENTS.md).
- Shared layers: [components](src/components/AGENTS.md),
  [server actions](src/lib/actions/AGENTS.md), and [encrypted storage](src/lib/db/AGENTS.md).

Long-form references:

- [Component inventory](docs/component-reference.md) and [storage reference](docs/storage-reference.md).

- [`docs/architecture.md`](docs/architecture.md): routes, actions, storage,
  encryption, cache tags, auth (Better Auth, passkeys, SQLCipher), proxy, PWA,
  testing, and tooling.
- [`docs/projections-and-reconciliation.md`](docs/projections-and-reconciliation.md):
  projection, anchoring, actuals, wealth, reconciliation, compaction, scenarios.
- [`docs/mortgage.md`](docs/mortgage.md): shared mortgage data, math, actuals,
  ownership, and workflows.
- [`docs/features.md`](docs/features.md): Split, Budgets, Goals, Trips,
  dashboards, onboarding, and command palette.
- [`docs/operations.md`](docs/operations.md): launchd/Caddy, deploy, backups,
  encryption maintenance, environment, and production-copy workflow.
- [`docs/bank-sync.md`](docs/bank-sync.md): all Enable Banking details.
- [`docs/spending.md`](docs/spending.md): categories and shop rules, Bank tabs,
  subscriptions, search box, money alerts.
- [`docs/known-gaps.md`](docs/known-gaps.md) and
  [`docs/improvements.md`](docs/improvements.md): verified gaps and backlog.

Docs are current-state references. Anchor factual claims to a file and symbol,
avoid changelog language, and give each fact one authoritative home.

## Architecture conventions

Server actions in `src/lib/actions/` follow authenticate → Zod parse → DB
operation → cache invalidation → `ApiResponse<T>`. Read actions use cached DB
wrappers where appropriate. Use tags such as
`user:{userId}:accounts`, `user:{userId}:account:{accountId}:recurring`,
`user:{userId}:debts`, `user:{userId}:investments`, `user:{userId}:reconciliation`,
`user:{userId}:bank-connections`, `user:{userId}:spending`, `users`, `app-settings`, and `all-data`; the
full inventory is in `src/lib/actions/AGENTS.md` and `docs/architecture.md`.

Deletes of personal entities go through `moveToTrash` and offer Undo
(`useUndoToast`). Readers used by background work are exported through
`backgroundSafe` (`src/lib/db/read-mode.ts`). Form dialogs pass `draft` so closing
them asks before discarding.

DB modules store each entity's JSON in a finance table (`sqlite/schema/finance.ts`)
through the `sqlite/docs.ts` helpers, check every id with `assertSafeId`
(`UnsafePathError`), and wrap read-modify-writes in `inTx`; add entities with
the pattern in `src/lib/db/AGENTS.md`. Server code reads the session only through `auth()`
(`src/lib/auth.ts`, old `{ user: { id, email, name, role } }` shape); clients use
`useSession`/`authClient` from `src/lib/auth-client.ts`. Keep Better Auth's
`cookieCache` off and `freshAge: 0`; passkey registration is instead gated to
sessions younger than 10 minutes (`src/lib/auth/constants.ts`). The SQLCipher
key is HKDF-SHA256 of `ENCRYPTION_KEY` (`sqlite/key.ts`); rotate it only as
documented in [`docs/operations.md`](docs/operations.md).

The UI uses Base UI, TanStack Table, DayPicker and Tailwind with AppContext from
`src/components/layout/app-layout.tsx`; do not add Redux/Zustand. Client
freshness goes through `src/lib/hooks/use-data-refresh.ts`: every successful
mutation calls `notifyDataChanged()`, every data view subscribes with
`useDataRefresh`; import action `updateTag` from `src/lib/cache-tags.ts` so
scoped live notifications publish too (rules in `docs/architecture.md` §13). Use the
shared `ToastProvider`, `AlertBanner`, `KpiTile`, `HelpHint`, `EmptyState`,
delayed loading/skeletons, and lazy heavy charts. Use shared page/control materials
from `ui/page-header.tsx` (contracts in `src/components/AGENTS.md`). Every canvas chart uses
`ChartExplain` plus a tested description in `src/lib/chart-descriptions.ts`.
Use `CATEGORY_COLORS`/`getCategoryColor`, `plainTerm`/`helpText`, and shared
hooks/utilities instead of local copies.

Every new UI must work at roughly 390 px and 1280 px with no horizontal
overflow. Tailwind `lg` (1024 px) separates mobile and desktop chrome; use CSS
visibility for hydration-safe layout. Keep tap targets at least 44 px, charts
fluid, tables responsive/frozen as appropriate, and dialogs safe-area aware.
The PWA shell, service worker, material tokens, and `CACHE_VERSION` rules are in
`docs/architecture.md`; preserve them.

Motion is CSS-first and feedback-only: use `--motion-fast/base/slow`, shared
entrance/press/collapse primitives, and `useReducedMotion`. Never add
`transition: all`, long/list-stagger animations, input press effects, or filled
entrance animations. The sanctioned celebration and jiggle exceptions are
documented in `docs/architecture.md` §17.

Simple mode collapses detail without removing access. It is resolved by
`AppLayout`, uses `plainTerm`, and controls nav through `nav-config.tsx` and
`bottom-nav-prefs.ts`; Home's feature grid and the command palette remain full.
Demo mode is device-local UI masking: it masks display formatting only, never
inputs or exports. Formatters use the `globalThis` flag. Retained messages use
`DemoMoney`. Follow the memo and chart rules in `docs/features.md` §10.

## Adding things

For a new entity: define types, DB file, cached reads, server actions and Zod
schema, UI, tests, and projection integration when needed. For a new page:
create it under `src/app/(dashboard)/`; add the type, shared `navItems`,
`NAVIGATION_PAGE_IDS`, command-palette command/path, and `PROTECTED_PREFIXES`.
The dashboard group already wraps/authenticates pages; `/` is Home and
`/overview` is the wealth page. Keep all four nav surfaces in sync.

## Projection and feature invariants

`calculateProjection` is the sole cashflow engine; full rules are in
[`docs/projections-and-reconciliation.md`](docs/projections-and-reconciliation.md).
Taxed income projects at frozen `netAmount`; snapshots are last-write-wins per
entity/month (a manual one is the month's opening balance, a bank-sync one a live
balance carrying its stored `monthStartBalance`). Monthly check-in saves all
confirmed rows and completion in one transaction. Settings cleanup preserves all
check-in history. An override replaces one occurrence. Card-paid expenses
enter the bill once. Their expected reimbursements remain cash income.
Injected mortgage, budget, card, goal, and trip lines are read-only. What If uses the same
projection inputs. Each confirmed application checks the reviewed account, currency, month,
and target revision before changing the plan. Retried additions reuse the reviewed change ID.

Split receipt and recurring rule edits preserve the saved allocation unless explicitly changed. Review historical charges and removals before saving a rule. Keep Split reports, wealth and goal funding pools separate by currency. Never infer who paid from net balances.
Shared mortgage, Budgets, Goals, Trips, Split, avatars, and self-service have
their authoritative references in `docs/features.md`, `docs/mortgage.md`, and
the nested action/component/DB guides. Do not duplicate their mechanics here.

## Safety, testing, and operations

Known limitations include action-level read-then-write races, no cross-currency conversion,
Finnish locale, bounded bank retrospective depth, bank-specific transaction
gaps, per-process proxy and action rate limits and login lockout, plaintext avatar
files excluded from personal JSON backups, and local-only real-data parity.
JSON exports contain unmasked financial records even in Demo mode. Keep the root
limitations and [`docs/known-gaps.md`](docs/known-gaps.md) honest.

Use Node 26 from `.nvmrc` and the `packageManager` version in `package.json`. Run `pnpm lint`
and `pnpm exec vitest run <path>` for focused checks. Use `pnpm dev` for preview on 4999
and [the synthetic fixture workflow](docs/operations.md#synthetic-acceptance-and-host-limits)
for browser and production-build checks. The browser scripts already wrap the host heavy-job
script. On the production host wrap other heavy commands and stop on exit 75.

Source the preview
environment from its configured dot-files; never point development at the
production port 3999 or live data. To test real records, copy the live data
one way into the gitignored repo `./data`, inject its secrets through the
preview configuration, and never write back. `next dev` keeps Enable Banking
and the production HA webhook off (`src/lib/dev-isolation.ts`); never opt in
(`SAMPOLIO_DEV_EXTERNAL_APIS=1`) while running on copied data. Run lint and tests before a
deploy; deployment is only performed on an explicit deploy request.

## Documentation discipline

After a substantial implementation, update the relevant root, nearest nested,
and topical docs in the same change. Edit the root `AGENTS.md` directly;
`.github/copilot-instructions.md` links to it for Copilot.
Do not edit historical docs. Validate links, current-state claims, and size
limits before handoff. Claude-specific preview commands have a tool-neutral
equivalent: use the configured preview launcher or run the same Next dev
command with the copied `./data` environment, then inspect the app in any
available browser/UI automation and assert the viewport has no overflow.

For code sessions, bump `package.json` `version` once: patch for fixes/polish,
minor for a feature or noticeable behavior change, major for a data-model or
storage-format change. Docs-only or config-only sessions do not bump it. This single-maintainer
repo commits directly to `main`; do not open PRs unless explicitly requested.

[Verify documentation](.agents/skills/verify-documentation/SKILL.md) and
[deploy to production](.agents/skills/deploy-prod/SKILL.md) live under `.agents/skills`,
with Claude Code aliases under `.claude/skills`. Read a selected skill fully before acting.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
