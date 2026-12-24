"use client";

import { ControlGroup } from '@/components/ui/page-header';

import { Check, Undo2 } from "lucide-react";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DataTable } from "@/components/ui/datatable";
import { Column } from "@/components/ui/column";
import { InputSwitch } from "@/components/ui/input-switch";
import { HelpHint } from "@/components/ui/help-hint";
import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { useAppContext } from "@/components/layout/app-layout";
import {
  formatCurrency,
  formatYearMonthShort,
  formatRate,
} from "@/lib/constants";
import { getCurrentYearMonth } from "@/lib/projection";
import { getRateLoan } from '@/lib/mortgage-utils';
import type {
  SharedMortgage,
  MortgageProjectionMonth,
  Currency,
} from "@/types";

interface LedgerRow {
  yearMonth: string;
  label: string;
  isActual: boolean;
  isHistorical: boolean;
  hasCalc: boolean; // some loan is running, so the month can be explained
  rate: number;
  totalRemaining: number;
  totalCharge: number;
  totalInterest: number;
  totalSubsidy: number;
  totalInsurance: number;
  fees: number;
  perLoan: Record<
    string,
    { remaining: number; charge: number; interest: number; insurance: number }
  >;
  deposits: Record<string, number>;
}

/** What the schedule shows until "Show all": a year back and two years ahead. */
const MONTHS_BACK = 12;
const MONTHS_AHEAD = 24;

type Tone = "debt" | "cost" | "in" | undefined;
const toneClass: Record<string, string> = {
  debt: "text-red-500",
  cost: "text-amber-800 dark:text-amber-300",
  in: "text-blue-500",
};
// A vertical divider that starts a new column category.
const SEP = { borderLeft: "2px solid rgba(120,120,120,0.35)" } as const;

/** Column header with a teaching tooltip. */
function Hdr({ label, tip }: { label: string; tip: string }) {
  return (
    <span className="inline-flex items-center gap-1 justify-end w-full">
      {label}
      <HelpHint text={tip} />
    </span>
  );
}

export function MortgageLedgerTable({
  months,
  mortgage,
  currency,
  showBreakdown,
  onToggleBreakdown,
  isSimple,
  onReconcile,
  onRevert,
  onExplain,
}: {
  months: MortgageProjectionMonth[];
  mortgage: SharedMortgage;
  currency: Currency;
  showBreakdown: boolean;
  onToggleBreakdown: (v: boolean) => void;
  isSimple: boolean;
  /** Mark an elapsed forecast month as actual (opens the reconcile dialog). */
  onReconcile?: (yearMonth: string) => void;
  /** Revert a recorded actual month back to a forecast. */
  onRevert?: (yearMonth: string) => void;
  onExplain?: (yearMonth: string) => void;
}) {
  const cur = (v: number) => formatCurrency(v, currency);
  const currentMonth = getCurrentYearMonth();
  const demoMasked = useAppContext()?.demoMasked ?? false;

  // The next month still awaiting reconciliation (earliest elapsed forecast),
  // surfaced as a one-click action in the header.
  const monthToReconcile =
    months.find((m) => m.isHistorical && !m.isAllActual)?.yearMonth ?? null;

  const rows = useMemo<LedgerRow[]>(
    () =>
      months.map((m) => ({
        yearMonth: m.yearMonth,
        label: formatYearMonthShort(m.yearMonth),
        isActual: m.isAllActual,
        isHistorical: m.isHistorical,
        hasCalc: m.loans.some((l) => l.calc),
        rate: getRateLoan(m)?.effectiveAnnualRate ?? 0,
        totalRemaining: m.totalRemaining,
        totalCharge: m.totalCharge,
        totalInterest: m.totalInterest,
        totalSubsidy: m.totalSubsidy,
        totalInsurance: m.totalInsurance,
        fees: m.invoicingFee + m.serviceFee,
        perLoan: Object.fromEntries(
          m.loans.map((l) => [
            l.loanId,
            {
              remaining: l.endingPrincipal,
              charge: l.monthlyCharge,
              interest: l.interestPaid,
              insurance: l.insurance,
            },
          ]),
        ),
        deposits: Object.fromEntries(
          m.members.map((p) => [p.userId, p.monthlyDeposit]),
        ),
      })),
    [months],
  );

  // "Paid so far" — cumulative across recorded/elapsed months (≤ current month).
  const paidSoFar = useMemo(() => {
    const acc = {
      charge: 0,
      interest: 0,
      insurance: 0,
      fees: 0,
      deposits: {} as Record<string, number>,
    };
    for (const m of months) {
      if (!m.isHistorical) continue;
      acc.charge += m.totalCharge;
      acc.interest += m.totalInterest;
      acc.insurance += m.totalInsurance;
      acc.fees += m.invoicingFee + m.serviceFee;
      for (const p of m.members)
        acc.deposits[p.userId] =
          (acc.deposits[p.userId] ?? 0) + p.monthlyDeposit;
    }
    return acc;
  }, [months]);

  // Show the ASP-subsidy column whenever the mortgage has a subsidy-eligible loan
  // (so the column is present even in months/years the rate sits below the
  // threshold and the subsidy is €0) or any recorded month actually has one.
  const hasSubsidy =
    mortgage.loans.some((l) => l.kind === "asp" && l.aspSubsidy?.enabled) ||
    months.some((m) => m.totalSubsidy > 0.005);

  // Hundreds of rows with a dozen columns each are slow to build on a phone.
  const [showAll, setShowAll] = useState(false);
  const nowIndex = rows.findIndex((r) => r.yearMonth === currentMonth);
  const aroundNow =
    nowIndex < 0 ? rows : rows.slice(Math.max(0, nowIndex - MONTHS_BACK), nowIndex + MONTHS_AHEAD + 1);
  const canExpand = aroundNow.length < rows.length;
  const shownRows = showAll ? rows : aroundNow;

  // Forecast rows dimmed, recorded actuals solid; current month bolded + tagged.
  const rowClass = (row: LedgerRow) =>
    `${row.isActual ? "" : "text-muted-foreground"} ${row.yearMonth === currentMonth ? "ledger-current font-bold" : ""}`.trim();

  // Open the ledger centered on the current month (retried — the page re-renders
  // once its data loads, which resets the scroll position).
  const containerRef = useRef<HTMLDivElement>(null);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const center = useCallback(() => {
      const wrap = tableScrollRef.current;
      const row = wrap?.querySelector(
        "tr.ledger-current",
      ) as HTMLElement | null;
      if (!wrap || !row) return;
      const wrapRect = wrap.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      wrap.scrollTop +=
        rowRect.top - wrapRect.top - wrap.clientHeight / 2 + rowRect.height / 2;

      // On phones the wrapped controls can place the table below the fold.
      // Centering inside its own viewport alone cannot reveal an early row
      // when scrollTop clamps to zero, so coordinate the document scroll too.
      if (!window.matchMedia("(min-width: 1024px)").matches) {
        const chromeBounds = (slot: string) =>
          Array.from(document.querySelectorAll(`[data-slot="${slot}"]`))
            .map((element) => element.getBoundingClientRect())
            .find((rect) => rect.width > 0 && rect.height > 0);
        const visibleTop = Math.max(0, chromeBounds("mobile-top-bar")?.bottom ?? 0);
        const visibleBottom = Math.min(
          window.innerHeight,
          chromeBounds("bottom-nav")?.top ?? window.innerHeight,
        );
        const centeredRow = row.getBoundingClientRect();
        if (centeredRow.top < visibleTop || centeredRow.bottom > visibleBottom) {
          window.scrollBy({
            top: (centeredRow.top + centeredRow.bottom - visibleTop - visibleBottom) / 2,
            behavior: "instant",
          });
        }
      }
  }, []);
  useEffect(() => {
    const timers = [200, 500, 900, 1400].map((d) => setTimeout(center, d));
    // Retried positioning must yield as soon as the person starts interacting.
    // Do not listen to scroll: our own positioning also dispatches that event.
    const cancelCentering = () => timers.forEach(clearTimeout);
    const interactions = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    interactions.forEach((event) =>
      window.addEventListener(event, cancelCentering, { passive: true }),
    );
    return () => {
      cancelCentering();
      interactions.forEach((event) =>
        window.removeEventListener(event, cancelCentering),
      );
    };
  }, [center, months.length, showBreakdown, showAll]);

  // ── Build the columns as a keyed array (stable keys avoid header/body
  // misalignment when the breakdown toggles). ──
  type LoanField = "remaining" | "charge" | "interest" | "insurance";
  const cols: React.ReactNode[] = [];

  const valueCol = (opts: {
    key: string;
    header: React.ReactNode;
    get: (r: LedgerRow) => number;
    tone?: Tone;
    footer?: number;
    bold?: boolean;
    sep?: boolean;
    visibilityLabel?: string;
  }) => {
    const cls =
      `${opts.tone ? toneClass[opts.tone] : ""} ${opts.bold ? "font-semibold" : ""}`.trim();
    cols.push(
      <Column
        key={opts.key}
        header={opts.header}
        hideable={
          !opts.key.endsWith("-total") && typeof opts.header === "string"
        }
        visibilityLabel={opts.visibilityLabel}
        align="right"
        body={(r: LedgerRow) => <span className={cls}>{cur(opts.get(r))}</span>}
        footer={
          opts.footer !== undefined ? (
            <span className={opts.tone ? toneClass[opts.tone] : ""}>
              {cur(opts.footer)}
            </span>
          ) : undefined
        }
        style={{ minWidth: opts.bold ? "132px" : "112px" }}
        headerStyle={opts.sep ? SEP : undefined}
        bodyStyle={opts.sep ? SEP : undefined}
        footerStyle={opts.sep ? SEP : undefined}
      />,
    );
  };

  // A category = optional per-loan columns (breakdown) + the total column.
  const group = (opts: {
    field: LoanField;
    total: (r: LedgerRow) => number;
    label: string;
    tip: string;
    tone?: Tone;
    footer?: number;
    perLoanSuffix?: string;
  }) => {
    if (showBreakdown) {
      mortgage.loans.forEach((l, i) =>
        valueCol({
          key: `${opts.field}-${l.id}`,
          visibilityLabel: `${l.label}: ${opts.label}`,
          header: `${l.label}${opts.perLoanSuffix ?? ""}`,
          get: (r) => r.perLoan[l.id]?.[opts.field] ?? 0,
          tone: opts.tone,
          sep: i === 0,
        }),
      );
      valueCol({
        key: `${opts.field}-total`,
        header: <Hdr label={opts.label} tip={opts.tip} />,
        get: opts.total,
        tone: opts.tone,
        footer: opts.footer,
        bold: true,
      });
    } else {
      valueCol({
        key: `${opts.field}-total`,
        header: <Hdr label={opts.label} tip={opts.tip} />,
        get: opts.total,
        tone: opts.tone,
        footer: opts.footer,
        bold: true,
        sep: true,
      });
    }
  };

  // Month (with actual/forecast tag) + "Paid so far" footer label.
  const canReconcile = !!onReconcile;
  cols.push(
    <Column
      key="month"
      header="Month"
      frozen
      alignFrozen="left"
      body={(r: LedgerRow) => (
        <span className="whitespace-nowrap inline-flex items-center gap-1">
          {onExplain && r.hasCalc ? (
            <button
              type="button"
              className="min-h-11 rounded-md px-1 -mx-1 underline decoration-dotted underline-offset-4 transition-colors active:bg-muted"
              aria-label={`How ${r.label} is calculated`}
              onClick={() => onExplain(r.yearMonth)}
            >
              {r.label}
            </button>
          ) : (
            r.label
          )}
          <Tag
            value={r.isActual ? "actual" : "forecast"}
            severity={r.isActual ? "success" : "info"}
            className="ml-1 text-xs"
          />
          {/* Elapsed-but-unreconciled → offer to mark it actual. */}
          {canReconcile && r.isHistorical && !r.isActual && (
            <Button
              icon={<Check size={16} />}
              rounded
              text
              size="small"
              severity="success"
              aria-label={`Mark ${r.label} as actual`}
              tooltip="Mark this month as actual"
              tooltipOptions={{ position: "top" }}
              onClick={() => onReconcile?.(r.yearMonth)}
            />
          )}
          {/* Recorded actual → allow reverting to a forecast. */}
          {onRevert && r.isActual && (
            <Button
              icon={<Undo2 size={16} />}
              rounded
              text
              size="small"
              severity="secondary"
              className="text-muted-foreground hover:opacity-100"
              aria-label={`Revert ${r.label} to forecast`}
              tooltip="Revert to forecast"
              tooltipOptions={{ position: "top" }}
              onClick={() => onRevert(r.yearMonth)}
            />
          )}
        </span>
      )}
      footer={
        <span className="font-semibold whitespace-nowrap">Paid so far ▸</span>
      }
      style={{ minWidth: "190px" }}
    />,
  );
  cols.push(
    <Column
      key="rate"
      hideable
      visibilityLabel="Rate"
      header={
        <Hdr
          label="Rate"
          tip="Yearly interest rate = Euribor + the bank's fixed margin."
        />
      }
      align="right"
      body={(r: LedgerRow) => formatRate(r.rate)}
      style={{ minWidth: "90px" }}
      headerStyle={SEP}
      bodyStyle={SEP}
      footerStyle={SEP}
    />,
  );

  group({
    field: "remaining",
    total: (r) => r.totalRemaining,
    label: "Total remaining",
    tip: "What's still owed (the sum of the loan columns).",
    tone: "debt",
  });
  group({
    field: "charge",
    total: (r) => r.totalCharge,
    label: "Repayment",
    tip: "The bank's total charge this month for the loan (principal + interest + insurance + fee share).",
    perLoanSuffix: " pay",
    footer: paidSoFar.charge,
  });
  group({
    field: "interest",
    total: (r) => r.totalInterest,
    label: "Interest",
    tip: "The cost of borrowing this month (after any ASP subsidy). A cost, not principal.",
    tone: "cost",
    perLoanSuffix: " int.",
    footer: paidSoFar.interest,
  });

  if (hasSubsidy) {
    valueCol({
      key: "subsidy",
      header: (
        <Hdr
          label="ASP subsidy"
          tip="Interest the government covers on the ASP loan when the rate is above the threshold (money in)."
        />
      ),
      get: (r) => r.totalSubsidy,
      tone: "in",
      sep: true,
    });
  }

  if (!isSimple) {
    group({
      field: "insurance",
      total: (r) => r.totalInsurance,
      label: "Insurance",
      tip: "Loan protection insurance — a separate cost, not part of paying down the loan.",
      tone: "cost",
      perLoanSuffix: " ins.",
      footer: paidSoFar.insurance,
    });
    valueCol({
      key: "fees",
      header: (
        <Hdr
          label="Fees"
          tip="Invoicing fee + bank service fee this month (a cost)."
        />
      ),
      get: (r) => r.fees,
      tone: "cost",
      footer: paidSoFar.fees,
      sep: true,
    });
  }

  // Per-person transfers (what each member pays into the loan account).
  mortgage.members.forEach((m, i) =>
    valueCol({
      key: `deposit-${m.userId}`,
      header: (
        <Hdr
          label={`${m.name} transfers`}
          tip={`What ${m.name} pays into the loan account this month: their share of the charge + the per-person service fee.`}
        />
      ),
      get: (r) => r.deposits[m.userId] ?? 0,
      tone: "in",
      footer: paidSoFar.deposits[m.userId] ?? 0,
      bold: true,
      sep: i === 0,
    }),
  );

  return (
    <div ref={containerRef}>
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between mb-3 gap-3 sm:gap-4">
        <div>
          <h2 className="text-lg font-semibold">Payment schedule</h2>
          <p className="text-sm text-muted-foreground">
            <b className="text-green-600">Actual</b> rows are your confirmed
            bank figures; <b>forecast</b> rows (dimmed) are projected. Use the{" "}
            <Check size={14} className="inline text-green-600" aria-hidden /> on
            an elapsed month to mark it as actual.
          </p>
        </div>
        <ControlGroup aria-label="Payment schedule controls" className="sm:shrink-0">
          {nowIndex >= 0 && <Button label="Today" size="small" outlined onClick={center} />}
          {canExpand && (
            <Button
              label={showAll ? "Show less" : `Show all ${rows.length} months`}
              size="small"
              outlined
              onClick={() => setShowAll((all) => !all)}
            />
          )}
          {canReconcile && monthToReconcile && (
            <Button
              label={`Reconcile ${formatYearMonthShort(monthToReconcile)}`}
              icon={<Check size={16} />}
              size="small"
              severity="success"
              onClick={() => onReconcile?.(monthToReconcile)}
            />
          )}
          {!isSimple && (
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                Loan-by-loan breakdown
              </span>
              <InputSwitch
                aria-label="Loan-by-loan breakdown"
                checked={showBreakdown}
                onChange={(e) => onToggleBreakdown(e.value)}
              />
            </div>
          )}
        </ControlGroup>
      </div>

      {/* A new column set starts with default column visibility and widths. */}
      {/* `mortgage-ledger` scopes the mobile-density override in globals.css
          (smaller font + tighter cell padding + a narrower frozen Month column
          below lg) — desktop is untouched. */}
      <DataTable
        className="mortgage-ledger"
        // Remount when demo mode flips: DataTable's memoized internals keep
        // stale formatCurrency output across re-renders otherwise.
        key={`ledger-${showBreakdown ? "bd" : "flat"}-${isSimple ? "s" : "a"}-${hasSubsidy ? "sub" : ""}-${mortgage.loans.length}-${mortgage.members.length}-${demoMasked ? "masked" : "plain"}`}
        value={shownRows}
        scrollable
        scrollRef={tableScrollRef}
        showColumnVisibility
        scrollHeight="560px"
        size="small"
        stripedRows
        rowClassName={rowClass}
        dataKey="yearMonth"
      >
        {cols}
      </DataTable>

      <p className="text-xs text-muted-foreground mt-2">
        <span className="text-red-500 font-medium">Red</span> = balance still
        owed ·
        <span className="text-amber-800 dark:text-amber-300 font-medium">
          {" "}
          amber
        </span>{" "}
        = costs that don&apos;t reduce the loan (interest, insurance, fees) ·
        <span className="text-blue-500 font-medium"> blue</span> = money paid in
        (transfers, subsidy). The bold <b>Paid so far ▸</b> row totals
        everything paid up to the current month.
        {showBreakdown &&
          ' Each "Total" column equals the sum of the two loan columns to its left.'}
      </p>
    </div>
  );
}
