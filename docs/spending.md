# Spending, subscriptions, search and money alerts

What happens with bank transactions besides anchoring forecasts. The sync itself is
documented in [bank-sync.md](bank-sync.md), Split links in [features.md](features.md) §1.

## 1. Categories

One place decides a transaction's category: `createCategorizer` (`src/lib/spending.ts`,
pure). First match wins:

1. the user's choice for that linked account and transaction (`transaction_category`),
2. the user's rule for the shop (`merchant_rule`), keyed by `merchantKey(name)`: lower-case
   words without numbers and company forms, so receipt numbers don't make new shops;
3. the card network's merchant category code (`categoryForMerchantCode`, ISO 18245);
4. `guessItemCategory` from the name; otherwise it stays `Uncategorized`.

`BankDataLoader.categorizer()` (`src/lib/projection-inputs.ts`) hands the same decision to
current-month actuals, the retrospective and the Plan check. It never rejects: a failed
read falls back to guessing, because losing a category must not lose the bank rows behind
a forecast.

`buildSpendingEntries` turns every non-excluded ledger into purchases and refunds.
`findOwnTransfers` excludes payments to another linked IBAN. The reporting account's
own IBAN alone is inconclusive. Inferred cash transfers require two booked rows on
different accounts, opposite amounts in the same currency within three days, no merchant
codes and no conflicting account numbers. Each side must uniquely prefer the other,
weighing account evidence before date proximity. Card payments use the matcher in
[bank-sync.md](bank-sync.md) §10, giving payments to a known card IBAN first claim on
its settlement. A cash credit counts as a refund only if a purchase shares its currency
and merchant key from a name or remittance. A refund lowers its category.
`myShare` holds the viewer's
own part of a purchase shared in Split, whoever split it (on a joint account that can be the
other member, [features.md](features.md) §1); `onlyMyShare` applies it.

Reads and writes: `src/lib/actions/spending.ts` (`getSpendingData`, `getSubscriptions`,
`categorizeTransaction`, `removeMerchantRule`), tag `user:{userId}:spending`. The shop name of
a rule comes from the user's own ledger. `saveBankTransactionCategory` in
`src/lib/db/spending.ts` checks the current, included account and the exact row in the
transaction that saves the choice. Choosing a shop rule clears that purchase’s override.
Other individual choices still take priority. JSON backups carry rules only.

`shopRuleKey` requires a name or the first line of remittance with a letter after
normalization. A generic bank code, “Other”, punctuation or a bare number can still
appear as an individual purchase. These labels cannot identify a shop for category
rules, cash refunds, subscriptions or usual-price comparisons. A large payment can
still trigger an alert without a shop name.

## 2. The Bank page (`/bank`)

Three tabs, kept in the address as `?view=spending|subscriptions`; `?account=` (a linked
account id or `all`), `?tx=` and `?month=` complete it. `BankLedgerTable` reveals and
expands the linked row before removing `tx` from the address. It uses `filtersForTransaction`
in `src/lib/transaction-search.ts` to clear only filters that hide the row and announces the
adjustment. Reduced motion skips the flash and scroll animation. Amounts and search text
stay out of the address.

- **Transactions**: `getBankPageData` returns connections, order, suggestions, budgets and the
  first ledger in one request; `getBankLedger` serves the others when chosen. **All accounts**
  (`ALL_ACCOUNTS_ID`) searches every ledger at once. Its rows name their account and lead
  there to be split or added to a budget, and show what is already split. Search and filters are
  the pure `matchesTransaction` (`src/lib/transaction-search.ts`): words in any order, an
  amount by its first digits, dates by purchase date.
- **Spending** (`spending-view.tsx`): month total against a usual month (median of up to six
  finished months, `typicalByCategory`), a 13-month chart, then category → shop → purchase.
  Months before the first synced purchase are unknown, not zero. Only the most used currency
  is counted and the page says how many purchases that leaves out. `CategorizeDialog`
  shows the original amount and any different personal share. `ShopRules` stays available
  with no purchases and below the connection prompt after the last disconnect. Legacy
  duplicates show which rule takes precedence. Remove duplicates before reassigning
  that shop. Removal checks the reviewed version and offers Undo.
- **Subscriptions** (`subscriptions-view.tsx`): `detectSubscriptions` (`src/lib/subscriptions.ts`)
  finds charges that keep a monthly, quarterly or yearly rhythm on any account or card, needs
  three of them (two for yearly), and drops shops also visited in between and anything that
  stopped. `priceChange` is set only for a price that was stable before. A charge already in
  the plan opens What If with that item left out; any other opens the item form prefilled.

**Add to a budget** (`addTransactionToBudget`): a settled payment becomes one entry in one
budget, with `bankLink` back to the row. Date, amount and shop are read from the ledger; the
duplicate check covers all of the user's budgets in the same database transaction.

## 3. Search box

`searchEverything` in `src/lib/actions/search.ts` searches the signed-in user’s cash accounts,
cashflow items, investments, debts, receivables, goals, budgets, trips, Split groups and
expenses, and bank transactions. It accepts 2–100 trimmed characters. It allocates up to
20 slots in rounds across matching sources, then displays each source together. Each
source contributes up to five results except cashflow items (five per account, ten in all).
Split expenses and bank transactions use the newest five by display date, with a stable
key to break ties. `keepNewest` retains only those matches while scanning the history.
The search and ledger both prepare transaction filters once with `createTransactionMatcher`.

A failed account item read, ledger or Split month leaves other matches available and sets
`partial`. Logs use fixed source labels. The query stays out of storage, logs and URLs
(`next.config.ts` disables development logging of server-action arguments).

The [command palette](features.md#7-onboarding-wizard--command-palette) shows only the
current query’s results. It waits 200 ms after typing and issues at most one data search
at a time while open. A data-change notification repeats the current search. A failed
or partial response offers Retry alongside any available commands and matches.

## 4. Money alerts

`src/lib/money-alerts.ts`, opt-in per kind (`UserPreferences.moneyAlertPrefs`, Settings →
General → Push notifications):

| Kind | When |
|---|---|
| `below-zero` | an account in the black is forecast to end this month or the next two below zero |
| `connection` | a consent ends soon or has ended, or updates keep failing (`isSyncFailing`) |
| `unusual-charge` | three times the usual at a known shop and at least 50 more, or a first purchase of 200 or more that beats everything in a year of at least 30 purchases |

The bank scheduler runs them for each user whose connection just synced, and once a day for
everyone else, so a dead connection still speaks up. A server without bank sync sends none.

- **Background reads**: `'use cache'` functions only work inside a request. `withoutCache()`
  (`src/lib/db/read-mode.ts`) makes the readers wrapped in `backgroundSafe()` go straight to the
  database. A new reader used by projections or spending needs that wrapper, or its alert
  check fails (logged); `money-alerts.test.ts` runs with a cache that throws.
- **Recipient checks**. `runMoneyAlerts` checks the current active recipient and opt-in
  immediately before each send. `beginMoneyAlertRun` allows one run per user in this
  process. Start fresh, disconnect and hard deletion cancel any remaining sends.
  An already submitted webhook can still arrive.
- **Once each**. `claimAlert` records the key before sending. A refusal releases only
  that run’s claim for retry. A timeout counts as delivered. Recovery releases `sync-failing`.
- **No amounts**: alerts appear on lock screens. They do name the account, bank or shop.
- **Delivery**: `postWebhook` (`src/lib/split-notify.ts`), the same Home Assistant webhook and
  payload shape as Split, with `event: 'alert.<kind>'` and a fixed `group` of id `alerts`.
