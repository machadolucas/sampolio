# Component agent guide

Read the [component reference](../../docs/component-reference.md) before changing an existing
surface or shared primitive. It maps components and preserves their feature-specific contracts.
[Architecture §17](../../docs/architecture.md#17-shared-ui-implementation-rules) owns app-wide
material, motion, and responsive rules.

## Shared UI and feedback

- Use app-owned Base UI/Tailwind controls from their individual `@/components/ui/*` modules. Keep
  charts in separate, lazy imports. Use `PageHeader` for the title/action rail, `MaterialToolbar`
  for bounded controls, and `ControlGroup` for solid inset groups. Keep data cards and overlay
  bodies opaque. Avoid nested blur planes, including around controls that already own an inset rail.
- Preserve keyboard operation, labelled controls, unique field IDs, at least 44 px hit targets,
  mobile safe areas, reduced motion and reduced transparency. Use `scrollRef` for a `DataTable`'s
  viewport. Check both the mobile and desktop presentation when changing layout.
- Use one queued `ConfirmDialog` in `AppLayout` and never call browser `confirm()`. Keep the opener’s
  focus target and default destructive confirmation to Cancel. Use global toast feedback. Subscribe
  money-bearing surfaces to AppContext and use `DemoMoney` in retained toasts and confirmations.
  Demo masks display only, including memoized chart descriptions and tooltips, without resetting drafts.

## Data refresh and edits

- Each successful shared-component mutation calls `notifyDataChanged()`. Server-data views subscribe
  through `useDataRefresh`, returning a refetch promise so a change during the read queues a fresh
  fetch. Keep scoped `LiveData` notifications behind their cache barrier and ignore stale responses.
- Capture the record and account when opening an editor. Keep dirty drafts and their reviewed values
  across refreshes and display-mode changes. The entity drawer refreshes its lists and read-only
  balances separately. Use the existing patch builders and keep saved precision in numeric editing.
- Use React Hook Form and Zod. Connect errors to the actual input with `aria-invalid`,
  `aria-describedby`, and `useId`-based IDs. Only the primary button submits. Dialogs use
  `useFormSubmit` so Enter commits focused localized numbers before validation. Keep pending saves
  disabled and use `null` for intentional clears on optional action fields.
- `InputNumber` uses `number | null` and Finnish locale parsing. Date controls use local dates,
  and month controls use `YYYY-MM`. Use shared `fi-FI` formatters. Read the
  [form contracts](../../docs/component-reference.md#form-pattern) before changing these primitives.

## Charts

- Use the shared chart wrappers, theme and reduced-motion behavior. Give canvas charts a
  `ChartExplain` description with matching values. Use `escapeHtml` for user-controlled ECharts
  HTML tooltips. Details and chart-specific rules are in the
  [chart inventory](../../docs/component-reference.md#charts).
