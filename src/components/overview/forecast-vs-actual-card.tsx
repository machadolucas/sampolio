"use client";

import { useId, useMemo, useState } from "react";
import { Card } from "@/components/ui/card";
import { Tag } from "@/components/ui/tag";
import {
  comparePlanToActual,
  pickDefaultView,
  summarizeMonthProgress,
  type PlanCheckView,
} from "@/lib/forecast-vs-actual";
import { guessItemCategory } from "@/lib/category-utils";
import {
  formatCurrency,
  formatYearMonth,
  formatYearMonthShort,
  getCategoryColor,
} from "@/lib/constants";
import { plainTerm, helpText } from "@/lib/plain-language";
import { getCurrentYearMonth } from "@/lib/projection";
import { UNCATEGORIZED } from "@/lib/spending";
import { HelpHint } from "@/components/ui/help-hint";
import { EmptyState } from "@/components/ui/empty-state";
import { useTheme } from "@/components/providers/theme-provider";
import { useAppContext } from "@/components/layout/app-layout";
import type { Currency, MonthlyProjection, ProjectionLineItem } from "@/types";
import { MdExpandMore } from "react-icons/md";

/** How many ranked rows each view shows. */
const MAX_DEVIATION_ROWS = 4;
const MAX_PROGRESS_ROWS = 5;
/** Items listed inside an expanded row before "+N more". */
const MAX_EXPANDED_ITEMS = 5;

interface RowStyles {
  bodyText: string;
  mutedText: string;
  trackBg: string;
  tickBg: string;
  rowActive: string;
}

/**
 * One expandable category row: header line (color dot, name, chevron, verdict),
 * a bullet bar, a sub-line, and the collapsible item list. Module-level so
 * toggling a row never remounts it — the `.collapse-grid` height transition
 * only plays on a surviving element.
 */
function PlanCheckRow({
  category,
  verdict,
  barMaxWidthPct,
  fillPct,
  tickPct,
  subLine,
  items,
  renderItem,
  open,
  onToggle,
  styles,
  mutedText,
}: {
  category: string;
  verdict: React.ReactNode;
  barMaxWidthPct: number;
  fillPct: number;
  tickPct?: number;
  subLine: string;
  items: ProjectionLineItem[];
  renderItem: (item: ProjectionLineItem) => React.ReactNode;
  open: boolean;
  onToggle: () => void;
  styles: RowStyles;
  mutedText: string;
}) {
  const panelId = useId();

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className={`w-full min-h-11 rounded px-1 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent-500 ${styles.rowActive}`}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-sm">
          <span className="flex items-center gap-1.5 min-w-0">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: getCategoryColor(category) }}
              aria-hidden
            />
            <span className={`wrap-anywhere ${styles.bodyText}`}>{category}</span>
            <MdExpandMore
              size={14}
              className={`shrink-0 opacity-40 transition-transform ${open ? "rotate-180" : ""}`}
              aria-hidden
            />
          </span>
          <span className="min-w-0 wrap-anywhere text-xs">{verdict}</span>
        </div>
        <div
          className={`relative h-2 rounded mt-1.5 ${styles.trackBg}`}
          style={{ width: `${barMaxWidthPct}%`, minWidth: 24 }}
        >
          <div
            className="absolute inset-y-0 left-0 rounded"
            style={{
              width: `${fillPct}%`,
              backgroundColor: getCategoryColor(category),
            }}
          />
          {tickPct !== undefined && (
            <div
              className={`absolute w-0.5 -inset-y-0.5 ${styles.tickBg}`}
              style={{ left: `${tickPct}%` }}
              aria-hidden
            />
          )}
        </div>
        <div className={`text-xs mt-1 ${styles.bodyText}`}>{subLine}</div>
      </button>
      <div
        id={panelId}
        className={`collapse-grid ${open ? "is-open" : ""}`}
        inert={open ? undefined : true}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="pl-4 pr-1 pb-2 space-y-0.5">
            {items.length === 0 && <p className={`text-xs ${mutedText}`}>No payments matched this category.</p>}
            {items.slice(0, MAX_EXPANDED_ITEMS).map((item) => renderItem(item))}
            {items.length > MAX_EXPANDED_ITEMS && (
              <div className={`text-xs ${mutedText}`}>
                +{items.length - MAX_EXPANDED_ITEMS} more
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function hasPlanCheck(monthly: MonthlyProjection[], retrospective: MonthlyProjection[]): boolean {
  return retrospective.length > 0 || !!monthly[0]?.isActualized;
}

/**
 * "Plan check" — two views on how the plan is holding up:
 *
 *  • This month: how much of each category's plan the bank has recorded as paid
 *    so far (progress, deliberately not judged as good or bad).
 *  • Last closed month: the biggest per-category gaps between the plan and what
 *    the bank actually recorded, stated in words ("€120 more than planned").
 *
 * Purely presentational — the Overview page passes both projections in. Hidden
 * entirely when there is neither a retrospective nor an actualized month (no
 * synced bank account).
 */
export function PlanCheckCard({
  monthly,
  retrospective,
  accountName,
  currency,
}: {
  monthly: MonthlyProjection[];
  retrospective: MonthlyProjection[];
  accountName: string;
  currency: Currency;
}) {
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const displayMode = useAppContext()?.displayMode ?? "advanced";
  const isSimple = displayMode === "simple";

  const current = monthly[0];
  const lastActual = retrospective[retrospective.length - 1];
  const hasMonthView = Boolean(current?.isActualized);
  const hasLastView = Boolean(lastActual);

  const [view, setView] = useState<PlanCheckView>(() =>
    pickDefaultView(new Date(), monthly[0], retrospective.length > 0),
  );
  const [openRow, setOpenRow] = useState<string | null>(null);

  function switchView(next: PlanCheckView) {
    setView(next);
    setOpenRow(null);
  }

  // This-month view: progress against the plan, all sources included (an
  // already-paid card bill or mortgage payment is real progress too).
  const progress = useMemo(
    () => summarizeMonthProgress(current?.expenseBreakdown ?? []),
    [current],
  );

  // Last-month view: the plan baseline is only the RECURRING part of the
  // current plan (recurring items + repeating planned items). One-off planned
  // items belong to their own specific month — comparing this month's
  // one-offs against last month's reality would flood the list with huge fake
  // "under plan" rows — and injected lines (card bill, mortgage, budget) book
  // under unguessable merchant names, so both stay out.
  const comparisons = useMemo(() => {
    if (!lastActual) return [];
    const plan = (current?.expenseBreakdown ?? []).filter(
      (i) => i.source === "recurring" || i.source === "planned-repeating",
    );
    // Retrospective line "categories" are raw bank transaction codes —
    // recategorize by merchant name so they can join the plan's
    // ITEM_CATEGORIES vocabulary (best effort; unmatched → Uncategorized).
    // Card-settlement lines ("Card: X") are dropped symmetrically with the
    // plan side: card-tagged plan items never appear in the cash breakdown
    // either, so neither side of the comparison sees card purchases.
    const actuals: ProjectionLineItem[] = lastActual.expenseBreakdown
      .filter((i) => i.source !== "credit-card")
      .map((i) => ({
        ...i,
        category: i.spendingCategory ?? guessItemCategory(i.name, "expense") ?? undefined,
      }));
    return comparePlanToActual(plan, actuals);
  }, [current, lastActual]);

  if (!hasPlanCheck(monthly, retrospective)) return null;

  const showToggle = hasLastView && hasMonthView;
  // A view with no data can't be shown even if it's the selected one.
  const activeView: PlanCheckView =
    view === "month" && !hasMonthView
      ? "last"
      : view === "last" && !hasLastView
        ? "month"
        : view;

  const mutedText = "text-muted-foreground";
  const bodyText = "text-foreground";
  const trackBg = "bg-muted";
  const tickBg = "bg-foreground";
  const rowActive = isDark ? "active:bg-card" : "active:bg-muted";
  const toggleActive = isDark
    ? "bg-muted text-foreground shadow-sm font-medium"
    : "bg-card text-foreground shadow-sm font-medium";
  const periodButton = "inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-3 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-accent-500";

  const rowStyles: RowStyles = {
    bodyText,
    mutedText,
    trackBg,
    tickBg,
    rowActive,
  };

  // ── Last-month (deviation) view ──────────────────────────────────────────
  const categorized = comparisons.filter((c) => c.category !== UNCATEGORIZED);
  const hasCategorizedPlan = categorized.some((c) => c.planned > 0);
  const unmatchedTotal =
    comparisons.find((c) => c.category === UNCATEGORIZED)?.actual ?? 0;
  const allUnmatched = unmatchedTotal > 0 && !categorized.some((c) => c.actual > 0);
  const deviationRows = allUnmatched ? [] : categorized
    .filter((c) => hasCategorizedPlan ? c.status !== "on" : c.actual > 0)
    .slice(0, MAX_DEVIATION_ROWS);
  const onPlanCount = allUnmatched ? 0 : categorized.filter((c) => c.status === "on" && c.planned > 0).length;
  const deviationMax = Math.max(
    ...deviationRows.map((r) => Math.max(r.planned, r.actual)),
    1,
  );

  // ── This-month (progress) view ───────────────────────────────────────────
  const progressRows = progress.slice(0, MAX_PROGRESS_ROWS);
  const progressMax = Math.max(...progressRows.map((r) => r.planned), 1);
  const progressPlannedTotal = progress.reduce((s, p) => s + p.planned, 0);
  const smallerCount = progress.length - progressRows.length;
  const smallerPlanned = progress
    .slice(MAX_PROGRESS_ROWS)
    .reduce((s, p) => s + p.planned, 0);

  return (
    <Card>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-foreground">
            {plainTerm("planCheck", isSimple)}
            <HelpHint text={helpText("planCheck")} />
          </h2>
          <p className="text-sm wrap-anywhere text-muted-foreground">{accountName} · {currency}</p>
        </div>
        {showToggle && current && lastActual && (
          <div
            role="group"
            aria-label="Comparison month"
            className={`inline-flex flex-wrap items-center rounded-lg p-0.5 ${isDark ? "bg-card" : "bg-muted"}`}
          >
            <button
              type="button"
              aria-pressed={activeView === "month"}
              onClick={() => switchView("month")}
              className={`${periodButton} ${activeView === "month" ? toggleActive : mutedText}`}
            >
              {formatYearMonthShort(current.yearMonth)}
            </button>
            <button
              type="button"
              aria-pressed={activeView === "last"}
              onClick={() => switchView("last")}
              className={`${periodButton} ${activeView === "last" ? toggleActive : mutedText}`}
            >
              {formatYearMonthShort(lastActual.yearMonth)}
            </button>
          </div>
        )}
      </div>
      {(activeView === "month" || (hasCategorizedPlan && !allUnmatched)) && (
        <p className={`mb-3 text-xs ${mutedText}`}>
          {activeView === "month" ? (
            current && current.yearMonth !== getCurrentYearMonth()
              ? `What you paid in ${formatYearMonth(current.yearMonth)}, out of that month's plan.`
              : "What you've paid so far out of this month's plan."
          ) : (
            <>
              {plainTerm("lastMonthBaseline", isSimple)}
              <HelpHint text={helpText("lastMonthBaseline")} />
            </>
          )}
        </p>
      )}

      {activeView === "last" ? (
        <>
          {(!hasCategorizedPlan || allUnmatched) && (
            <p className={`mb-2 text-sm ${mutedText}`}>
              {!hasCategorizedPlan ? "No categorized plan to compare." : "No payments matched a category."}
            </p>
          )}
          {deviationRows.length > 0 && (
            <div className="space-y-1">
              {deviationRows.map((row) => {
                const rowMax = Math.max(row.planned, row.actual, 1);
                const isOver = row.delta > 0;
                const rowKey = `dev-${row.category}`;
                return (
                  <PlanCheckRow
                    key={rowKey}
                    open={openRow === rowKey}
                    onToggle={() =>
                      setOpenRow(openRow === rowKey ? null : rowKey)
                    }
                    styles={rowStyles}
                    mutedText={mutedText}
                    category={row.category}
                    verdict={hasCategorizedPlan ?
                      <span
                        className={isOver ? "text-red-500" : "text-green-500"}
                      >
                        {formatCurrency(Math.abs(row.delta), currency)}{" "}
                        {plainTerm(isOver ? "overPlan" : "underPlan", isSimple)}
                      </span> : formatCurrency(row.actual, currency)
                    }
                    barMaxWidthPct={(rowMax / deviationMax) * 100}
                    fillPct={(row.actual / rowMax) * 100}
                    tickPct={hasCategorizedPlan ? (row.planned / rowMax) * 100 : undefined}
                    subLine={hasCategorizedPlan
                      ? `spent ${formatCurrency(row.actual, currency)} · planned ${formatCurrency(row.planned, currency)}`
                      : `Spent in ${formatYearMonth(lastActual.yearMonth)}`}
                    items={row.actualItems}
                    renderItem={(item) => (
                      <div
                        key={item.itemId}
                        className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs"
                      >
                        <span className={`min-w-0 wrap-anywhere ${bodyText}`}>
                          {item.name}
                        </span>
                        <span className={`whitespace-nowrap ${mutedText}`}>
                          {formatCurrency(item.amount, currency)}
                        </span>
                      </div>
                    )}
                  />
                );
              })}
            </div>
          )}
          {onPlanCount > 0 && (
            <p className={`text-sm ${deviationRows.length > 0 ? "mt-3" : ""} ${mutedText}`}>
              {onPlanCount} {deviationRows.length > 0 ? "other " : ""}
              {onPlanCount === 1 ? "category" : "categories"} on plan.
            </p>
          )}
          {unmatchedTotal > 0 && (
            <dl className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border pt-3 text-sm">
              <dt className={mutedText}>Uncategorized spending</dt>
              <dd className="min-w-0 wrap-anywhere font-medium tabular-nums text-foreground">
                {formatCurrency(unmatchedTotal, currency)}
              </dd>
            </dl>
          )}
        </>
      ) : progressRows.length === 0 ||
        progressPlannedTotal === 0 ||
        !hasMonthView ? (
        <EmptyState title="No plan for this month yet." className="!py-6" />
      ) : (
        <>
          <div className="space-y-1">
            {progressRows.map((row) => (
              <PlanCheckRow
                key={`prog-${row.category}`}
                open={openRow === `prog-${row.category}`}
                onToggle={() =>
                  setOpenRow(
                    openRow === `prog-${row.category}`
                      ? null
                      : `prog-${row.category}`,
                  )
                }
                styles={rowStyles}
                mutedText={mutedText}
                category={row.category}
                verdict={
                  <span className={mutedText}>
                    {`${formatCurrency(row.paidSoFar, currency)} of ${formatCurrency(row.planned, currency)}`}
                  </span>
                }
                barMaxWidthPct={(row.planned / progressMax) * 100}
                fillPct={
                  row.planned > 0
                    ? Math.min(100, (row.paidSoFar / row.planned) * 100)
                    : 0
                }
                subLine={`${formatCurrency(row.paidSoFar, currency)} ${plainTerm("paidOfPlanned", isSimple)}`}
                items={row.items}
                renderItem={(item) => (
                  <div
                    key={item.itemId}
                    className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs"
                  >
                    <span className="flex items-center gap-1 min-w-0 flex-wrap">
                      <span
                        className={`wrap-anywhere ${bodyText} ${item.isPaid ? "line-through text-muted-foreground" : ""}`}
                      >
                        {item.name}
                      </span>
                      {item.isPaid && (
                        <Tag
                          value={plainTerm("paidAlready", isSimple)}
                          className="text-xs !py-0 !px-1"
                          severity="success"
                        />
                      )}
                      {!item.isPaid &&
                        item.remainingAmount !== undefined &&
                        item.remainingAmount < item.amount && (
                          <Tag
                            value={`${formatCurrency(item.remainingAmount, currency)} left`}
                            className="text-xs !py-0 !px-1"
                            severity="info"
                          />
                        )}
                    </span>
                    <span className={`whitespace-nowrap ${mutedText}`}>
                      {formatCurrency(item.amount, currency)}
                    </span>
                  </div>
                )}
              />
            ))}
          </div>
          {smallerCount > 0 && (
            <p className={`text-xs mt-3 ${mutedText}`}>
              {`+${smallerCount} smaller ${smallerCount === 1 ? "category" : "categories"} · ${formatCurrency(smallerPlanned, currency)} planned`}
            </p>
          )}
        </>
      )}
    </Card>
  );
}
