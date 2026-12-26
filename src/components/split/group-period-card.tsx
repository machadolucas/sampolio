"use client";

/**
 * "Last 30 days" summary card for one split group (rendered on /split/[id]
 * between the balance banner and the recurring-rules card).
 *
 * Always-visible: the window's total spend and recorded payments.
 * The details expander carries two CSS mini
 * treemaps side by side, "By category" and "Who paid", laid out by the pure
 * slice-and-dice `computeTreemapLayout` (src/lib/treemap-layout.ts) and tinted
 * with each category's own color / each member's own avatar color, so both read
 * the same as everywhere else in the app. Under them sit the biggest single
 * expenses and the plain-words sentences.
 *
 * All arithmetic lives in the pure `computeGroupPeriodInsights`
 * (src/lib/split-insights.ts) — integer cents throughout. The treemaps are plain
 * divs, so the card still never pulls ECharts into the detail page's bundle.
 */

import { useMemo, useState } from "react";
import { format, parseISO, subDays } from "date-fns";
import { MdExpandMore } from "react-icons/md";
import { useAppContext } from "@/components/layout/app-layout";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useUserProfiles } from "@/lib/hooks/use-user-profiles";
import { contrastTextColor } from "@/lib/color-contrast";
import { getAvatarColor } from "@/lib/avatar-utils";
import { formatCents, formatDayMonth, getCategoryColor } from "@/lib/constants";
import { computeGroupPeriodInsights } from "@/lib/split-insights";
import { computeTreemapLayout } from "@/lib/treemap-layout";
import { describeGroupPeriod } from "@/lib/chart-descriptions";
import type { SplitExpense, SplitGroup } from "@/types";

/** Days covered by the window, inclusive of the supplied cutoff. */
const WINDOW_DAYS = 30;

/** Categories drawn individually; everything past this folds into "Other". */
const MAX_CATEGORY_TILES = 5;

/** Smallest tile (in % of the treemap box) that still fits a readable label. */
const LABEL_MIN_W = 22;
const LABEL_MIN_H = 26;

/** First name only ('You' for the viewer) — matches the detail rows' wording. */
function shortName(name: string, isMe: boolean): string {
  return isMe ? "You" : name.split(" ")[0];
}

/** "Groceries 40%, Dining out 25%" — the treemap's screen-reader equivalent
 * (percentages only: the visual carries no money either). */
function tilesLabel(tiles: { label: string; share: number }[]): string {
  return tiles
    .map((t) => `${t.label} ${Math.round(t.share * 100)}%`)
    .join(", ");
}

interface GroupPeriodCardProps {
  group: SplitGroup;
  expenses: SplitExpense[];
  /** Inclusive reporting cutoff (YYYY-MM-DD). */
  through: string;
  myUserId: string;
  onOpenExpense: (expenseId: string) => void;
}

interface PayerTile {
  key: string;
  label: string;
  member: { userId: string; name: string } | null;
  cents: number;
  share: number;
  color: string;
}

export function GroupPeriodCard({
  group,
  expenses,
  through,
  myUserId,
  onOpenExpense,
}: GroupPeriodCardProps) {
  const [open, setOpen] = useState(true);
  // The sentences bake money into strings inside a memo, so the demo-mask flag
  // has to stay in the deps or a toggle would strand stale text.
  const { demoMasked } = useAppContext() ?? {};

  const insights = useMemo(() => {
    const fromDate = format(subDays(parseISO(through), WINDOW_DAYS - 1), "yyyy-MM-dd");
    return computeGroupPeriodInsights(
      group.members,
      expenses,
      fromDate,
      through,
    );
  }, [group.members, expenses, through]);

  const payerIds = useMemo(
    () => insights.paidByMember.map((p) => p.userId),
    [insights],
  );
  const profiles = useUserProfiles(payerIds);

  const sentences = useMemo(
    () =>
      describeGroupPeriod(insights, group.members.length, (n) =>
        formatCents(n, group.currency),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCents output depends on demo mode
    [insights, group.members.length, group.currency, demoMasked],
  );

  // Category tiles: the leading few plus an "Other" bucket for the long tail.
  const categoryTiles = useMemo(() => {
    const cats = insights.topCategories;
    if (cats.length === 0) return [];
    const buckets = cats.slice(0, MAX_CATEGORY_TILES).map((c) => ({
      key: c.category,
      label: c.category,
      cents: c.cents,
      color: getCategoryColor(c.category),
    }));
    const restCents = cats
      .slice(MAX_CATEGORY_TILES)
      .reduce((s, c) => s + c.cents, 0);
    if (restCents > 0) {
      const existingOther = buckets.find((b) => b.key === "Other");
      if (existingOther) existingOther.cents += restCents;
      else
        buckets.push({
          key: "Other",
          label: "Other",
          cents: restCents,
          color: getCategoryColor("Other"),
        });
    }
    const total = buckets.reduce((s, b) => s + b.cents, 0);
    const rects = computeTreemapLayout(buckets.map((b) => b.cents));
    return buckets.map((b, i) => ({
      ...b,
      rect: rects[i],
      share: total > 0 ? b.cents / total : 0,
    }));
  }, [insights]);

  const payerTiles = useMemo(() => {
    const buckets: PayerTile[] = insights.paidByMember.map((p) => ({
      key: `member:${p.userId}`,
      label: shortName(p.name, p.userId === myUserId),
      member: { userId: p.userId, name: p.name },
      cents: p.cents,
      share: p.pct,
      color: getAvatarColor(p.userId),
    }));
    const neutral = [
      { key: "unknown", label: "Payer unknown", cents: insights.unknownPaidCents, color: "#6b7280" },
      { key: "former", label: "Former members", cents: insights.formerPaidCents, color: "#94a3b8" },
    ];
    for (const bucket of neutral) {
      if (bucket.cents > 0) {
        buckets.push({ ...bucket, member: null, share: bucket.cents / insights.totalSpendCents });
      }
    }
    const rects = computeTreemapLayout(buckets.map((p) => p.cents));
    return buckets.map((p, i) => ({ ...p, rect: rects[i] }));
  }, [insights, myUserId]);

  const categoryTreemapLabel = useMemo(
    () => tilesLabel(categoryTiles),
    [categoryTiles],
  );

  if (insights.expenseCount === 0 && insights.settledCents === 0) {
    return (
      <div className="rounded-xl border border-border bg-card px-4 py-3 mb-4">
        <p className="text-sm text-muted-foreground">
          No expenses or settle-up payments in the last 30 days.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 mb-4">
      {/* Headline */}
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Last 30 days
        </span>
        <span className="text-lg font-semibold">
          {formatCents(insights.totalSpendCents, group.currency)}
        </span>
      </div>

      {insights.settledCents > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Settle-up payments {formatCents(insights.settledCents, group.currency)}
        </p>
      )}

      {/* Details expander */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="mt-2 -mx-1 flex min-h-11 w-full items-center gap-1 rounded-md px-1 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
      >
        <span>{open ? "Hide details" : "Show details"}</span>
        <MdExpandMore
          size={18}
          aria-hidden
          className={`ml-auto text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          style={{ transitionDuration: "var(--motion-base)" }}
        />
      </button>
      <div
        className={`collapse-grid ${open ? "is-open" : ""}`}
        inert={open ? undefined : true}
      >
        <div>
          <div className="pt-1 flex flex-col gap-3">
            {(categoryTiles.length > 0 || payerTiles.length > 0) && (
              <div className="grid gap-4 sm:grid-cols-2">
                {categoryTiles.length > 0 && (
                  <div className="min-w-0">
                    <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      By category
                    </div>
                    <div
                      role="img"
                      aria-label={categoryTreemapLabel}
                      className="relative h-24 rounded-lg overflow-hidden"
                    >
                      {categoryTiles.map((t) => (
                        <div
                          key={t.key}
                          title={`${t.label} — ${formatCents(t.cents, group.currency)}`}
                          className="absolute rounded-[3px] border-2 border-border flex items-center justify-center overflow-hidden"
                          style={{
                            left: `${t.rect.x}%`,
                            top: `${t.rect.y}%`,
                            width: `${t.rect.w}%`,
                            height: `${t.rect.h}%`,
                            background: t.color,
                          }}
                        >
                          {t.rect.w >= LABEL_MIN_W &&
                            t.rect.h >= LABEL_MIN_H && (
                              <span
                                className="px-1 text-center text-[10px] font-medium leading-tight truncate"
                                style={{ color: contrastTextColor(t.color) }}
                              >
                                {t.label} {Math.round(t.share * 100)}%
                              </span>
                            )}
                        </div>
                      ))}
                    </div>
                    <ul className="mt-1.5 space-y-1 text-xs text-muted-foreground">
                      {insights.topCategories.map((t) => (
                        <li
                          key={t.category}
                          className="flex items-start gap-1.5 min-w-0"
                        >
                          <span
                            aria-hidden
                            className="mt-1 h-2 w-2 shrink-0 rounded-full"
                            style={{ background: getCategoryColor(t.category) }}
                          />
                          <span className="min-w-0 flex-1 wrap-anywhere">{t.category}</span>
                          <span className="shrink-0 tabular-nums">
                            {formatCents(t.cents, group.currency)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {payerTiles.length > 0 && (
                  <div className="min-w-0">
                    <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      Who paid
                    </div>
                    <div
                      role="img"
                      aria-label={tilesLabel(payerTiles)}
                      className="relative h-24 rounded-lg overflow-hidden"
                    >
                      {payerTiles.map((p) => (
                        <div
                          key={p.key}
                          title={`${p.label} — ${formatCents(p.cents, group.currency)}`}
                          className="absolute rounded-[3px] border-2 border-border flex items-center justify-center overflow-hidden"
                          style={{
                            left: `${p.rect.x}%`,
                            top: `${p.rect.y}%`,
                            width: `${p.rect.w}%`,
                            height: `${p.rect.h}%`,
                            background: p.color,
                          }}
                        >
                          {p.rect.w >= LABEL_MIN_W &&
                            p.rect.h >= LABEL_MIN_H && (
                              <span
                                className="px-1 text-center text-[10px] font-medium leading-tight truncate"
                                style={{ color: contrastTextColor(p.color) }}
                              >
                                {p.label} {Math.round(p.share * 100)}%
                              </span>
                            )}
                        </div>
                      ))}
                    </div>
                    <ul className="mt-1.5 space-y-1 text-xs text-muted-foreground">
                      {payerTiles.map((p) => (
                        <li
                          key={p.key}
                          className="flex items-center gap-1.5 min-w-0"
                        >
                          {p.member ? (
                            <UserAvatar
                              userId={p.member.userId}
                              name={p.member.name}
                              avatarUrl={profiles[p.member.userId]?.avatarUrl}
                              size={20}
                            />
                          ) : (
                            <span
                              aria-hidden
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ background: p.color }}
                            />
                          )}
                          <span className="min-w-0 flex-1 wrap-anywhere">{p.label}</span>
                          <span className="shrink-0 tabular-nums">
                            {Math.round(p.share * 100)}% ·{" "}
                            {formatCents(p.cents, group.currency)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {insights.topExpenses.length > 0 && (
              <ul className="flex flex-col gap-1 text-sm">
                {insights.topExpenses.map((e) => (
                  <li key={e.id}>
                    <button
                      type="button"
                      onClick={() => onOpenExpense(e.id)}
                      className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-muted"
                    >
                    <span className="min-w-0 flex-1 truncate">{e.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {formatDayMonth(e.date, { short: true })}
                    </span>
                    <span className="shrink-0 tabular-nums font-medium">
                      {formatCents(e.cents, group.currency)}
                    </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-muted-foreground">
              {sentences.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>

            {insights.unknownPaidCents > 0 && (
              <p className="text-xs text-muted-foreground">
                Some expenses have no complete record of who paid.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
