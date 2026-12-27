# Database agent guide

Read the [storage reference](../../../docs/storage-reference.md) for table keys, module examples,
cache profiles, and per-entity invariants. [Architecture §6](../../../docs/architecture.md#6-db-layer--on-disk-storage)
covers storage layout and [operations](../../../docs/operations.md#8-encryption-maintenance) covers key rotation.

## SQLCipher and storage boundaries

- Auth and finance JSON documents share one SQLCipher database. Open it lazily through
  `sqlite/client.ts` so module evaluation during a Next build does not open a database. Keep the
  key derivation label and the cipher/key/verification ordering. Preserve fail-closed bootstrap.
  Backups use the verified encrypted `VACUUM INTO` snapshot. Ordinary `db.backup()` is unkeyed.
  Avatars are plain files and excluded from personal JSON exports.
- Validate user and entity IDs with `assertSafeId`, and Split storage months with `assertChunkMonth`,
  before a value becomes a row key or path. Use `sqlite/docs.ts` helpers with bound values. Keep
  finance JSON exact and ordered lists keyed by `seq`. Related finance rows do not cascade through
  foreign keys. Delete and restore them explicitly in the same transaction.
- For a new table, update `FINANCE_TABLES`, and for personal rows update `USER_SCOPED_TABLES` and
  the relevant `USER_DATA_GROUPS`. Use UUIDv4 and ISO timestamps. Generate and review additive SQL
  with `pnpm db:generate`; only the runtime migrator opens the keyed database. Cover round-trip
  order, export, Replace, and account deletion for new personal records on a temporary encrypted DB.

## Writes, authorization, and cache

- Keep each read-modify-write in one synchronous `inTx`. Perform live ownership, eligibility and
  reviewed-value checks inside that transaction. Async action-level reads then writes are separate.
  Shared records require action-layer membership checks. Split writes recheck under the per-group
  lock, and commit ledger, summary, Undo, and recurrence changes together where applicable. Preserve
  former members’ balances. Account deletion takes ordered Split locks and commits local cleanup and
  identity changes together before external revocations.
- Personal deletes use `moveToTrash` and `RESTORABLE`; add matching invalidation tags. Read exports
  uncached. Keep restore checks and writes atomic, including reconciliation conflicts, ordered
  history and optional-group semantics. Read the [storage transaction details](../../../docs/storage-reference.md#data-directory-structure)
  for bank delivery, card assignments, monthly check-in, concurrent edits, and shared records.
- Wrap reads with `cached.ts` and use parent/entity tags matching the write. Use `synced` for
  background bank writes and all balance snapshot reads. Export background-capable reads via
  `backgroundSafe(cachedFn, directFn)`. Mutating actions use `@/lib/cache-tags` so invalidation and
  scoped notifications travel together. Keep live notification authorization and membership reads
  uncached.
