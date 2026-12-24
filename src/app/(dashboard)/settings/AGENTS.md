# Settings Page (`/settings`)

User preferences, banking, and administration panel.

## Key File

`page.tsx` — The shared Base UI **TabView**. Tabs (`tabKeys`): `general`, `finance`, `banking`, `data` (hidden in Simple display mode), `admin` (admin users only, also hidden in Simple mode), `account` (visible in BOTH modes — account safety is never gated behind Advanced), `about`. The active tab is **deep-linkable** via `?tab=<key>` (e.g. `/settings?tab=banking`) — a controlled `activeIndex` reads the query param on load and updates the URL on tab change. Other pages link straight to a tab (e.g. the Overview reconnect banner → `/settings?tab=banking`).

The title uses `PageHeader`; tab selection and preference groups use shared inset
control materials while each settings form stays on a filled card (component contracts
in `src/components/AGENTS.md`).

`loadPreferences` subscribes to shared data refreshes with generation guards.
Unsaved category and tax-default drafts remain intact; `AppLayout` independently
refreshes persisted display mode and mobile navigation preferences. Reminder controls stay
disabled until the first successful preference read, so an initial default cannot
be toggled before the saved value arrives.

## Tabs

### General
- **Mobile navigation** (`MobileNavCard`, `src/components/settings/mobile-nav-card.tsx`, rendered between the Display Mode and Appearance cards): pick 1–4 pages for the mobile bottom bar and drag them into order. A preview row mimicking the real bar hosts **jiggle-mode reorder** (shared guidance in `src/components/AGENTS.md`); a chip grid over **all** `navItems` does the selecting (the jiggle hook swallows clicks inside `[data-jiggle-item]`, so selection can never live in the preview), and the greyed trailing "More" cell is never registered with the hook because it is always the last tab. Every change persists via `updateBottomNavIds` (`UserPreferences.bottomNavIds`) with optimistic `AppContext.setBottomNavIds` + rollback/toast on failure; "Reset to default" (shown only while customized) sends `null` and clears the key. Resolution for both the card and the real bar goes through `resolveBottomNavIds` (`src/lib/bottom-nav-prefs.ts`) — an explicit pick wins in both display modes.
- Appearance: dark/light mode and **Reduce transparency** toggles via `ThemeProvider`; both are device-local, with OS fallback, cross-tab updates and denied-storage memory fallback. Reduced transparency makes material surfaces opaque.
- **Reminders**: "Monthly check-in reminders" InputSwitch → `updateCheckInReminders` (`UserPreferences.checkInRemindersEnabled`, default on). Off hides the Overview check-in banner; the Overview header button, ⌘M, and the palette command remain. A sub-toggle "Also notify on this device" → `updateCheckInNotifications` (`checkInNotificationsEnabled`, default off, disabled while reminders are off) requests browser Notification permission on enable (denied ⇒ toast + revert) and drives the local check-in notification (`CheckinNotifier`, one per month via the service worker).
- **Push notifications**: five InputSwitch rows (New/Edited/Deleted expenses, Settle-ups, Recurring expenses) → `updateSplitNotificationPrefs` (`UserPreferences.splitNotificationPrefs`, **opt-out** — absent key ⇒ on; the UI always sends the full five-key record). Optimistic toggle + toast, rollback on failure. `getSplitNotifyStatus()` gates an info `AlertBanner` when the server lacks `HA_WEBHOOK_URL` (toggles still save). Delivery itself is the split → Home Assistant webhook — see `docs/features.md` §1 and `docs/features.md` §1.
- Keyboard shortcuts display: `⌘K` palette, `⌘I` add income, `⌘E` add expense, `⌘M` "Start monthly check-in"
- Every `InputSwitch` (dark mode, reminders, device notifications, self-signup) has a `useId`-prefixed `inputId` bound to a `<label htmlFor>` on the actual interactive button; the tax-default `InputNumber`s use `useId`-based `inputId`s; removed-category chips are real `<button>`s ("Restore {cat}")
- Accounts management: open the accounts drawer to view/create/edit/archive cash accounts

### Finance
- **Categories management**: view active categories (built-in defaults + custom), remove defaults (moved to a "removed" list), add custom, restore removed. Saved via `updatePreferences()`. Defaults in `src/lib/constants.ts` (`ITEM_CATEGORIES`); every item form offers the result through `resolveItemCategories` (`src/lib/category-utils.ts`).
- **Tax & contribution defaults**: tax rate (%), contributions rate (%), other deductions (fixed). Saved in `UserPreferences.taxDefaults`; used as defaults for new salary configs.

### Accounts & Banking
- Renders `BankConnectionsPanel` (`src/components/bank/bank-connections-panel.tsx`) — connect/reconnect/disconnect banks via Enable Banking (**read-only** PSD2 AIS sync) and configure each linked account (role, anchor cash account, exclude, card statement/due day, expected monthly spend, custom name) with autosave + field tooltips. Individual statement closing dates have explicit save and clear controls.
- When the feature is **unconfigured** (no `ENABLE_BANKING_*` env), the panel shows a "not configured" notice and offers local settings for already stored links. Remote bank controls require a configured integration. See `docs/bank-sync.md`.

### Data & Storage
- **Export Data**: `exportUserData()` (`src/lib/actions/data-transfer.ts`) assembles every user-scoped entity — accounts with their items, investments, debts, receivables, goals, budgets, **trips**, reconciliation history, preferences — into one JSON envelope at `EXPORT_VERSION` **2** (`src/lib/schemas/data-transfer.schema.ts`), downloaded client-side as `sampolio-export-<date>.json`. It reads straight from the DB (`readUserDataForExport` in `src/lib/db/data-transfer.ts`, never the `'use cache'` wrappers), so the file matches what is stored. Excludes shared mortgages/split groups and all bank data (listed in the payload's `notIncluded`).
- **Import Data**: hidden file input → client-side JSON parse → a dialog showing the file's account count with a "replace all" checkbox (default **merge** = upsert by id; replace requires an extra destructive `confirmDialog`). Runs `importUserData(payload, { mode })`. The whole payload is validated first (domain rows incl. accounts/recurring/planned/budget months and trips; at most `MAX_IMPORT_ROWS_PER_ARRAY` 20 000 rows per array and `MAX_IMPORT_ROWS_TOTAL` 50 000 overall); any failure rejects the import and names the failing path. Trip rows need safe ids, `YYYY-MM-DDTHH:mm` start/end with the end after the start and at most `MAX_IMPORT_TRIP_DAYS` (1830) apart, a real `expectedReimbursementMonth`, and `rates.countryRates`. A **v1** backup (no `trips` key) still imports: no trips are restored and replace mode keeps the current `trips/` directory — the dialog says so up front, the replace confirm lists what is wiped accordingly, and the response carries a warning; `ImportCounts.trips` is `null` then. Orphaned `paidByCardLinkId` refs are stripped. Each response warning becomes a "warn" toast. Bank data is never touched.
- Preview then run history compaction via `previewHistoryCompaction` / `compactHistory` (`src/lib/actions/maintenance.ts`; the run is confirmed through the global `confirmDialog`)
- Prunes accumulated reconciliation snapshots/sessions/adjustments and expired per-occurrence overrides ("expired one-time changes to repeating items"); keeps the latest snapshot per entity, is anchor-gated and idempotent (projections stay byte-identical), and never touches mortgage data — mechanics in `docs/projections-and-reconciliation.md` §10

### Admin (visible only to admin users)
- **Allow self-signup**: toggle public registration
- **Manage Users**: opens `UsersModal` for user CRUD (create, edit roles, deactivate)
- **Force Revalidate Caches**: calls `revalidateAllCaches()` to clear all Next.js caches

### Account (both display modes)
Renders `AccountPanel` (`src/components/settings/account-panel.tsx`, dynamic-imported like `BankConnectionsPanel`); actions in `src/lib/actions/account.ts` (all session-scoped).
- **Change password**: RHF + `changePasswordSchema` (same `passwordPolicySchema` as sign-up); `changeMyPassword` calls Better Auth `changePassword` (re-verifies the current password, revokes other sessions, keeps passkeys).
- **Passkeys** (`src/components/settings/passkeys-panel.tsx`): list from `listMyPasskeys` (name, Synced tag, added / last-used dates); **Add passkey** = `authClient.passkey.addPasskey()` (default name from the AAGUID, else the browser, e.g. "Safari on iPhone" — `src/lib/passkey-name.ts`), rename/delete via `authClient.passkey.updatePasskey` / `deletePasskey`. A cancelled browser prompt is silent. If the session is older than 10 min the server answers `PASSKEY_REAUTH_REQUIRED`; the panel then shows "For security, sign in again to add a passkey." with **Sign in again** (sign out → `/auth/signin?callbackUrl=/settings?tab=account`).
- **Recent sign-in required**: `resetMyData` and `deleteMyAccount` refuse unless the session is younger than 10 minutes (`requireRecentSignIn`); the error ("sign out and sign in again, then retry within 10 minutes") surfaces as the action's error toast.
- **Danger zone — Start fresh** (`resetMyData`): dialog lists exactly what is wiped (all owned financial data incl. bank connections, which are disconnected with best-effort EB consent revoke) vs. kept (login, preferences, shared split groups/mortgages untouched); a confirmation checkbox gates the button, then a second `confirmDialog` (danger) fires the action. Afterwards `refreshData()` + `router.refresh()`.
- **Danger zone — Delete account** (`deleteMyAccount`): opening the dialog calls `getAccountDeletionPreflight`; blockers (nonzero split balance, sole owner of a shared group/mortgage with other members, only active admin with other active users) render as an actionable checklist that disables deletion. With no blockers the dialog shows the deletion summary and requires **typing the account email** to enable the danger button, then a final `confirmDialog`. On success: toast + `authClient.signOut()` + `router.push('/auth/signin')`. The action re-runs the preflight server-side — never trusts the client.

### About
- App name and version (from `package.json`)
- Link to GitHub repository

## Server Actions Used

- `src/lib/actions/user-preferences.ts` — Read/update preferences
- `src/lib/actions/bank.ts` — Bank connections (Enable Banking) — connect/reconnect/refresh, link config
- `src/lib/actions/data-transfer.ts` — JSON backup export/import
- `src/lib/actions/maintenance.ts` — History compaction preview/run
- `src/lib/actions/admin.ts` — User management, app settings (admin only)
- `src/lib/actions/app-info.ts` — App version

## Feedback

Transient save results (admin settings, categories, tax defaults, export/import)
use the global `useToast()`. Persistent inline `Message`s remain only for the
compaction preview/result, which the user reads while deciding.
