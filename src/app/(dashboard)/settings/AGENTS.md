# Settings Page (`/settings`)

User preferences, banking, and administration panel.

## Key File

`page.tsx` — The shared Base UI **TabView**. Tabs (`tabKeys`): `general`, `finance`, `banking`, `data` (hidden in Simple display mode), `admin` (admin users only, also hidden in Simple mode), `account` (visible in BOTH modes — account safety is never gated behind Advanced), `about`. A tab unavailable in the current mode or role falls back to General. The active tab is **deep-linkable** via `?tab=<key>` (e.g. `/settings?tab=banking`) — a controlled `activeIndex` reads the query param on load and updates the URL on tab change. Other pages link straight to a tab (e.g. the Overview reconnect banner → `/settings?tab=banking`).

The title uses `PageHeader`; tab selection and preference groups use shared inset
control materials while each settings form stays on a filled card (component contracts
in `src/components/AGENTS.md`).

`loadPreferences` refreshes `getSettingsData` with generation guards and a
retryable `LoadError`. Category and tax drafts survive refreshes. The two
forms are disabled before the first successful load and during their respective
saves. Reminders and phone switches also wait for saved values. `AppLayout`
independently refreshes display mode and mobile navigation preferences.

## Tabs

### General
- **Mobile navigation** (`MobileNavCard`, `src/components/settings/mobile-nav-card.tsx`, rendered between the Display Mode and Appearance cards): pick 1–4 pages for the mobile bottom bar and drag them into order. A preview row mimicking the real bar hosts **jiggle-mode reorder** (shared guidance in `src/components/AGENTS.md`); a chip grid over **all** `navItems` does the selecting (the jiggle hook swallows clicks inside `[data-jiggle-item]`, so selection can never live in the preview), and the greyed trailing "More" cell is never registered with the hook because it is always the last tab. The layout saves each choice via `updateBottomNavIds` and the picker waits for confirmation before accepting another change. "Reset to default" (shown only while customized) sends `null` and clears the key. Resolution for both the card and the real bar goes through `resolveBottomNavIds` (`src/lib/bottom-nav-prefs.ts`) — an explicit pick wins in both display modes.
- Appearance: dark/light mode and **Reduce transparency** toggles via `ThemeProvider`; both are device-local, with OS fallback, cross-tab updates and denied-storage memory fallback. Reduced transparency makes material surfaces opaque.
- **Reminders** uses `CheckInRemindersCard`. Monthly check-in reminders default on for Home and Overview. Turning them off pauses browser delivery while keeping the account opt-in. The Overview header, ⌘M and command palette remain available. Browser notifications default off. A user can grant permission here when already opted in elsewhere or turn off an existing opt-in even if the browser blocks notifications. Both saves require the same signed-in account that began the edit. See `docs/features.md` for delivery.
- **Push notifications** uses `PushNotificationsCard` in both modes. The money and Split groups show their own enabled counts, phone message contents and availability of Home Assistant delivery. Each switch saves independently and its pending state survives tab changes. A failed save reloads preferences. See `docs/spending.md` for opt-in money alerts and `docs/features.md` for opt-out Split updates.
- Keyboard shortcuts display: `⌘K` palette, `⌘I` add income, `⌘E` add expense, `⌘M` "Start monthly check-in"
- Every `InputSwitch` (dark mode, reminders, browser notifications, self-signup) has a `useId`-prefixed `inputId` bound to a `<label htmlFor>` on the actual interactive button; the tax-default `InputNumber`s use `useId`-based `inputId`s; removed-category chips are real `<button>`s ("Restore {cat}")
- Accounts management: open the accounts drawer to view/create/edit/archive cash accounts

### Finance
- **Recently deleted** uses `getRecentlyDeleted` and `undoDelete` for the signed-in user. Restore rules are in `docs/architecture.md` §6.
- **Categories management**: view active categories (built-in defaults + custom), remove defaults (moved to a "removed" list), add custom, restore removed. Saved via `updateCategories()`. Defaults in `src/lib/constants.ts` (`ITEM_CATEGORIES`); every item form offers the result through `resolveItemCategories` (`src/lib/category-utils.ts`).
- **Tax & contribution defaults**: tax rate (%), contributions rate (%), other deductions (fixed). Saved in `UserPreferences.taxDefaults`; used as defaults for new salary configs.

### Accounts & Banking
- Renders `BankConnectionsPanel` (`src/components/bank/bank-connections-panel.tsx`) — connect/reconnect/disconnect banks via Enable Banking (**read-only** PSD2 AIS sync) and configure each linked account (role, anchor cash account, exclude, card statement/due day, expected monthly spend, custom name) with autosave + field tooltips. Individual statement closing dates have explicit save and clear controls.
- When the feature is **unconfigured** (no `ENABLE_BANKING_*` env), the panel shows a "not configured" notice and offers local settings for already stored links. Remote bank controls require a configured integration. See `docs/bank-sync.md`.

### Data & Storage
- **Personal backup** uses `exportUserData()` in `src/lib/actions/data-transfer.ts`. The unencrypted `sampolio-export-<date>.json` file includes accounts and their items, investments, debts, receivables, goals, budgets, trips, shop rules, reconciliation history (including bank-derived balances) and preferences. Demo mode leaves the file unmasked. The payload's `notIncluded` lists exclusions, including shared mortgages, Split groups, bank connections, transactions, individual category assignments, sync history, sign-in details and avatars.
- `PersonalBackupCard` loads `parseBackup` from `src/lib/schemas/data-transfer.schema.ts` on file selection. The review shows format, date and file counts. `importUserData` independently validates on the server. The first failing field is reported. The caps are 20 000 rows per array and 50 000 counted records overall, including embedded check-in rows. Trip dates must be ordered within `MAX_IMPORT_TRIP_DAYS` (1830), with a valid reimbursement month and country rates.
- **Merge** updates matching ids regardless of age and keeps unrelated rows. **Replace** requires the global confirmation and clears the included groups before restore. An omitted `trips` (v1) or `merchantRules` (v1–2) section preserves existing records. An empty array clears that section on Replace. Both modes overwrite preferences in full when supplied and preserve them when null. Bank and shared records stay in place, though cash account links may need review.
- Shop rule ids must be unique and each key must match its shop name. Older backups can contain multiple rules for one shop. Both preview and receipt flag these for review in Bank. Merge checks retained rules in `assertMerchantRuleMerge`.
- Debt history needs unique debt ids, unique payment and rate ids per debt, and one rate per month. Payments can carry a calendar day or a month and must have a positive amount. A merge that conflicts with retained rates or payment terms fails as a whole.
- `PersonalBackupResult` shows counts and warnings above the tabs, including a banking link when applicable. Counts describe file rows, including updates. A missing card link switches the expense to direct cash. Existing but unconfigured card tags stay intact with a warning.
- **Clean up expired changes**: `HistoryCleanupCard` previews dated edits and skips by account. The shared confirmation explains what happens if a forecast moves back. Cleanup preserves all reconciliation history and gives the batch one Undo entry. Mechanics in `docs/projections-and-reconciliation.md` §10.

### Admin (visible only to admin users)
- **Allow self-signup**: toggle public registration
- **Manage Users**: opens `UsersModal` for user CRUD (create, edit roles, deactivate)
- **Force Revalidate Caches**: calls `revalidateAllCaches()` to clear all Next.js caches

### Account (both display modes)
Renders `AccountPanel` (`src/components/settings/account-panel.tsx`, dynamic-imported like `BankConnectionsPanel`); actions in `src/lib/actions/account.ts` (all session-scoped).
- **Change password**: RHF + `changePasswordSchema` (same `passwordPolicySchema` as sign-up); `changeMyPassword` calls Better Auth `changePassword` (re-verifies the current password, revokes other sessions, keeps passkeys).
- **Passkeys** (`src/components/settings/passkeys-panel.tsx`): list from `listMyPasskeys` (name, Synced tag, added / last-used dates); **Add passkey** = `authClient.passkey.addPasskey()` (default name from the AAGUID, else the browser, e.g. "Safari on iPhone" — `src/lib/passkey-name.ts`), rename/delete via `authClient.passkey.updatePasskey` / `deletePasskey`. A cancelled browser prompt is silent. If the session is older than 10 min the server answers `PASSKEY_REAUTH_REQUIRED`; the panel then shows "For security, sign in again to add a passkey." with **Sign in again** (sign out → `/auth/signin?callbackUrl=/settings?tab=account`).
- **Recent sign-in required**: `resetMyData` and `deleteMyAccount` refuse unless the session is younger than 10 minutes (`requireRecentSignIn`); the error ("sign out and sign in again, then retry within 10 minutes") surfaces as the action's error toast.
- **Danger zone — Start fresh** (`resetMyData`). The dialog and final confirmation identify the reviewed account. The server requires the matching signed-in user and blocks overlapping resets while revocations are pending. One local transaction removes all owned financial records including bank data, rules, Undo and alert history. Sign-in, avatar, preferences, Split groups and shared mortgages stay. Mortgage payments may need a new cash account link. A persistent notice distinguishes unconfirmed bank revocation from an unknown reset outcome. See [bank-sync.md](../../../../docs/bank-sync.md) §5.
- **Danger zone — Delete account**. `DeleteAccount` loads `getAccountDeletionPreflight` on opening and on retry. Unsettled Split balances, shared records left without an owner and the last active admin with other active users block deletion. Review distinguishes records deleted as sole member from shared history that stays with the household. Remaining mortgage shares stay unchanged. Require the reviewed email and a final global confirmation focused on Cancel. A lost response means the outcome is unknown. On success all sessions are revoked. The sign-in page consumes a five-minute, single-use `sessionStorage` receipt containing only a timestamp and flags for avatar cleanup and unconfirmed bank access. If storage is unavailable, the dialog displays the receipt before navigation.

### About
- App name and version (from `package.json`)
- Link to GitHub repository

## Server Actions Used

- `src/lib/actions/user-preferences.ts` — Read/update preferences
- `src/lib/actions/bank.ts` — Bank connections (Enable Banking) — connect/reconnect/refresh, link config
- `src/lib/actions/data-transfer.ts` — JSON backup export/import
- `src/lib/actions/maintenance.ts` — Preview and remove expired occurrence changes
- `src/lib/actions/admin.ts` — User management, app settings (admin only)
- `src/lib/actions/app-info.ts` — `getSettingsData` returns the settings fields, app version and a delivery configuration flag

## Feedback

Transient save results use the global `useToast()`. The import receipt,
cleanup preview and errors also appear inline. A successful cleanup uses the shared Undo toast.
For destructive flows, cover lost responses and account changes with the focused tests under
`src/components/settings/`. Use `e2e/account-reset.spec.ts` and `e2e/account-deletion.spec.ts`
only with the synthetic browser harness.
