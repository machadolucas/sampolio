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

## Action files and access checks

Look up [module behavior](../../../docs/action-reference.md) before changing an
existing action. The [export list](../../../docs/architecture.md#5-server-action-inventory-srclibactions)
maps names to modules. Check the owning [database guide](../db/AGENTS.md)
before changing storage, permissions or transaction boundaries.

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

## Add or change an action

- Follow the entry-point sequence above. For a frequent read, check whether
  `src/lib/db/cached.ts` already has a wrapper with the right viewer scope.
  Match each write to the affected tags. Keep the scope as narrow as the read.
- Test validation failures, unauthenticated access, cross-account access and
  stale writes. Confirm that failed changes emit no success event. Exercise
  both the write and the next read, including a second viewer for shared data.
- Run the relevant focused tests from the repository root. Start with
  `pnpm test src/lib/actions/partial-updates.test.ts` for patch semantics,
  `shared-membership.test.ts` for group access or `data-changes.test.ts` for
  live changes. Use the host resource guard where required.
- Update the export inventory and behavior reference when the contract changes.
