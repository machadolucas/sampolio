"use client";

/**
 * "Where your wealth sits" — the current distribution of the user's assets,
 * rendered on /overview right below the KPI tiles (both display modes).
 *
 * Deliberately a slim CSS segmented bar + legend, not a canvas chart: it shows
 * one snapshot (no time axis, no series) so it needs neither ECharts/Chart.js
 * nor the `ChartExplain` machinery — the legend and the plain-words footer
 * already say everything the bar says. Colors come from the shared
 * `WEALTH_COLORS` map in `lib/wealth-chart-style.ts`, so a category reads the same
 * here as in the net-worth breakdown chart.
 *
 * Dumb display component: every number arrives already computed in the display
 * currency (the page's `kpiValues`); nothing is fetched or converted here.
 */

import { Card } from "@/components/ui/card";
import { HelpHint } from "@/components/ui/help-hint";
import { rgb } from "@/lib/wealth-chart-style";
import { formatCurrency } from "@/lib/constants";
import { plainTerm, helpText } from "@/lib/plain-language";
import type { Currency } from "@/types";

/** A value below this (half a cent) is treated as zero — no segment, no footer. */
const EPSILON = 0.005;

/** Keys of the shared wealth-color map (kept in sync via `rgb`'s signature). */
type WealthColorKey = Parameters<typeof rgb>[0];

interface Segment {
  /** Stable key — also picks the category color. */
  key: WealthColorKey;
  label: string;
  /** Amount in the display currency. */
  value: number;
  /** Share of the asset total, 0–1. */
  share: number;
}

interface WealthDistributionProps {
  values: {
    cashTotal: number;
    investmentsTotal: number;
    receivablesTotal: number;
    mortgageEquity: number;
    splitNetTotal: number;
    debtsTotal: number;
    cardLiabilitiesTotal: number;
    netWorth: number;
  };
  currency: Currency;
  isMixedCurrency: boolean;
  isSimple: boolean;
}

/** "a", "a and b", "a, b and c" — plain-words list for the footer sentence. */
function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

export function WealthDistribution({
  values,
  currency,
  isMixedCurrency,
  isSimple,
}: WealthDistributionProps) {
  const categories: Array<Omit<Segment, "share"> & { deductionLabel: string }> = [
    { key: "cash", label: "Cash", value: values.cashTotal, deductionLabel: "cash shortfall" },
    {
      key: "investments",
      label: plainTerm("investments", isSimple),
      value: values.investmentsTotal,
      deductionLabel: "negative investment balances",
    },
    {
      key: "receivables",
      label: plainTerm("receivables", isSimple),
      value: values.receivablesTotal,
      deductionLabel: "negative receivables",
    },
    {
      key: "homeValue",
      label: plainTerm("homeEquity", isSimple),
      value: values.mortgageEquity,
      deductionLabel: "negative home equity",
    },
    {
      key: "split",
      label: plainTerm("splitBalance", isSimple),
      value: values.splitNetTotal,
      deductionLabel: "shared expenses",
    },
  ];
  const assets = categories.filter((category) => category.value > EPSILON);
  const assetTotal = assets.reduce((sum, category) => sum + category.value, 0);

  // Nothing owned yet (a brand-new account) — a bar of nothing says nothing.
  // A single segment DOES render: "all of it is cash" is a real answer, and
  // hiding it would make the card appear only once a second asset exists.
  if (assets.length === 0) return null;

  const segments = assets.map<Segment>((asset) => ({ ...asset, share: asset.value / assetTotal }));
  const title = plainTerm("wealthMix", isSimple);
  const barLabel = `${title}: ${segments
    .map((s) => `${s.label} ${Math.round(s.share * 100)}%`)
    .join(", ")}.`;

  // Home equity already includes the loan share. Deduct negative equity once,
  // along with other negative categories excluded from the positive asset bar.
  const deductions = [
    { label: "debts", amount: values.debtsTotal },
    { label: "credit cards", amount: values.cardLiabilitiesTotal },
    ...categories.map(({ deductionLabel, value }) => ({ label: deductionLabel, amount: -value })),
  ].filter(({ amount }) => amount > EPSILON);
  const deductionTotal = deductions.reduce((sum, { amount }) => sum + amount, 0);

  return (
    <Card>
      <div className="flex items-baseline justify-between gap-x-3 gap-y-1 flex-wrap mb-3">
        <h2 className="text-lg font-semibold text-foreground">
          {title}
          <HelpHint text={helpText("wealthMix")} />
        </h2>
        <span className="min-w-0 wrap-anywhere text-sm text-muted-foreground">
          Assets{" "}
          <span className="tabular-nums font-medium text-foreground">
            {formatCurrency(assetTotal, currency)}
          </span>
          {isMixedCurrency && (
            <span className="ml-2 text-xs">(mixed currencies)</span>
          )}
        </span>
      </div>

      {/* The bar. Segment widths are exact shares; a tiny-but-nonzero
                category keeps a sliver of width so it stays visible (min-width
                is a hard floor, and flex shrinking absorbs the overflow). */}
      <div
        role="img"
        aria-label={barLabel}
        className="h-3 rounded-full overflow-hidden flex bg-muted"
      >
        {segments.map((s) => (
          <span
            key={s.key}
            className="h-full"
            style={{
              width: `${s.share * 100}%`,
              minWidth: "0.375rem",
              background: rgb(s.key),
            }}
          />
        ))}
      </div>

      {/* Legend */}
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
        {segments.map((s) => (
          <span
            key={s.key}
            className="inline-flex items-center gap-1.5 min-w-0"
          >
            <span
              aria-hidden
              className="w-2.5 h-2.5 rounded-sm shrink-0"
              style={{ background: rgb(s.key) }}
            />
            <span className="min-w-0 wrap-anywhere text-sm text-foreground">
              {s.label}
            </span>
            <span className="min-w-0 wrap-anywhere text-sm tabular-nums font-medium text-foreground">
              {formatCurrency(s.value, currency)}
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {Math.round(s.share * 100)}%
            </span>
          </span>
        ))}
      </div>

      {deductionTotal > EPSILON && (
        <p className="mt-3 wrap-anywhere text-xs text-muted-foreground">
          After {formatCurrency(deductionTotal, currency)} of {joinWords(deductions.map(({ label }) => label))},
          your net worth is {formatCurrency(values.netWorth, currency)}.
        </p>
      )}
    </Card>
  );
}
