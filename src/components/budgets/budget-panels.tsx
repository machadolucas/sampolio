"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { InputSwitch } from "@/components/ui/input-switch";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { MdAdd, MdDelete, MdEdit, MdLink } from "react-icons/md";
import { formatCurrency, formatYearMonthShort } from "@/lib/constants";
import { getMonthsBetween } from "@/lib/projection";
import {
  deleteBudgetLine,
  deleteBudgetFundingSource,
} from "@/lib/actions/budgets";
import { BudgetLineDialog, BudgetFundingDialog } from "./budget-dialogs";
import { BUDGET_TEMPLATES } from "./budget-templates";
import type {
  Budget,
  BudgetLine,
  BudgetFundingSource,
  BudgetFundingType,
  Currency,
  FinancialAccount,
  Trip,
} from "@/types";
import type { FundingAllocation } from "@/lib/budget-utils";
import { notifyDataChanged } from "@/lib/hooks/use-data-refresh";
import { lineHref } from "@/lib/line-links";

const FUNDING_TYPE_LABELS: Record<BudgetFundingType, string> = {
  grant: "Grant",
  "per-diem": "Daily allowance",
  other: "Other",
};

function PanelRow({
  children,
  onClick,
  editLabel,
}: {
  children: React.ReactNode;
  onClick: () => void;
  editLabel: string;
}) {
  return (
    <div
      className="flex justify-between items-center gap-2 px-1.5 py-1 sm:px-2 sm:py-1.5 rounded cursor-pointer transition-colors text-sm hover:bg-accent group"
      onClick={onClick}
    >
      {children}
      <Button
        icon={<MdEdit />}
        text
        severity="secondary"
        size="small"
        aria-label={editLabel}
        className="shrink-0 min-h-11 min-w-11"
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      />
    </div>
  );
}

function DeleteRowButton({
  onDelete,
  label,
}: {
  onDelete: () => void;
  label: string;
}) {
  return (
    <Button
      icon={<MdDelete />}
      text
      severity="danger"
      size="small"
      // Hover-reveal only makes sense with a pointer (lg+ desktop); mobile has no
      // hover state, so the button stays visible below lg or it would be unreachable.
      aria-label={label}
      className="!p-1 opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100 shrink-0"
      onClick={(e) => {
        e.stopPropagation();
        onDelete();
      }}
    />
  );
}

// ── "What it costs" ──────────────────────────────────────────────────────────

export function BudgetLinesPanel({
  budget,
  onChanged,
}: {
  budget: Budget;
  onChanged: (b: Budget) => void;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editLine, setEditLine] = useState<BudgetLine | null>(null);
  const [template, setTemplate] = useState<{
    name: string;
    category: string;
    kind: "monthly" | "one-off";
  } | null>(null);

  const monthCount = getMonthsBetween(budget.startMonth, budget.endMonth) + 1;
  const total = budget.lines.reduce(
    (sum, l) => sum + l.amount * (l.kind === "monthly" ? monthCount : 1),
    0,
  );

  const openCreate = (prefill?: {
    name: string;
    category: string;
    kind: "monthly" | "one-off";
  }) => {
    setEditLine(null);
    setTemplate(prefill ?? null);
    setDialogOpen(true);
  };

  const handleDelete = (line: BudgetLine) =>
    confirmDialog({
      message: `Remove “${line.name}”?`,
      header: "Remove cost",
      acceptLabel: "Remove",
      rejectLabel: "Keep it",
      severity: "danger",
      accept: async () => {
        const res = await deleteBudgetLine(budget.id, line.id);
        if (res.success && res.data) {
          notifyDataChanged();
          onChanged(res.data);
        }
      },
    });

  return (
    <Card>
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-base font-semibold">What it costs</h3>
        <Button
          label="Add"
          icon={<MdAdd />}
          text
          size="small"
          onClick={() => openCreate()}
        />
      </div>

      {budget.lines.length === 0 ? (
        <div>
          <p className="text-sm text-muted-foreground mb-3">
            Add your first cost — rough guesses are fine.
          </p>
          <div className="flex flex-wrap gap-2">
            {BUDGET_TEMPLATES.map((t) => (
              <Button
                key={t.name}
                label={`+ ${t.name}`}
                outlined
                size="small"
                className="!py-1 !px-2 !text-xs"
                onClick={() => openCreate(t)}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-0">
          {budget.lines.map((line) => (
            <PanelRow
              key={line.id}
              editLabel={`Edit ${line.name}`}
              onClick={() => {
                setEditLine(line);
                setTemplate(null);
                setDialogOpen(true);
              }}
            >
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <span className="truncate">{line.name}</span>
                <Tag
                  value={line.category}
                  severity="warning"
                  className="text-xs !py-0 !px-1 shrink-0"
                />
              </div>
              <div className="flex items-center gap-1 whitespace-nowrap shrink-0 text-right">
                <span className="text-right">
                  {formatCurrency(line.amount, budget.currency)}
                  <span className="text-muted-foreground text-xs ml-1">
                    {line.kind === "monthly"
                      ? "/ month"
                      : formatYearMonthShort(line.month ?? budget.startMonth)}
                  </span>
                </span>
                <DeleteRowButton
                  label={`Delete ${line.name}`}
                  onDelete={() => handleDelete(line)}
                />
              </div>
            </PanelRow>
          ))}
          <div className="flex justify-between items-center gap-2 px-1.5 sm:px-2 pt-2 mt-1 border-t surface-border text-sm font-semibold">
            <span>Total for the whole period</span>
            <span className="text-right shrink-0">
              {formatCurrency(total, budget.currency)}
            </span>
          </div>
        </div>
      )}

      <BudgetLineDialog
        visible={dialogOpen}
        budget={budget}
        line={editLine}
        prefill={template}
        onHide={() => setDialogOpen(false)}
        onSaved={onChanged}
      />
    </Card>
  );
}

// ── "Who's paying" ───────────────────────────────────────────────────────────

export interface RegularIncomeInfo {
  monthlyAverage: number;
  currency: Currency;
  accountName: string;
  partial: boolean; // account projection ends before the budget does
}

export function BudgetFundingPanel({
  budget,
  allocation,
  isSimple,
  regularIncome,
  trips,
  accounts,
  tripToBudgetName,
  onToggleRegularIncome,
  onChanged,
  onTripsChanged,
}: {
  budget: Budget;
  allocation: FundingAllocation;
  isSimple: boolean;
  regularIncome: RegularIncomeInfo | null;
  trips: Trip[];
  // Accounts for the funding dialog's inline "New trip" flow.
  accounts: FinancialAccount[];
  // tripId → name of ANOTHER budget already funded by that trip (this budget
  // excluded) — passed through to the funding dialog's trip picker.
  tripToBudgetName?: Record<string, string>;
  onToggleRegularIncome: (include: boolean) => void;
  onChanged: (b: Budget) => void;
  // Bubbles up when a trip is created inline, so the page can refresh its trips.
  onTripsChanged?: () => void;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editSource, setEditSource] = useState<BudgetFundingSource | null>(
    null,
  );
  const [initialType, setInitialType] = useState<BudgetFundingType>("grant");
  const tripById = new Map(trips.map((t) => [t.id, t]));

  const openCreate = (type: BudgetFundingType) => {
    setEditSource(null);
    setInitialType(type);
    setDialogOpen(true);
  };

  const handleDelete = (source: BudgetFundingSource) =>
    confirmDialog({
      message: `Remove “${source.name}”? Logged expenses stay — they just won’t be tied to this money anymore.`,
      header: "Remove funding",
      acceptLabel: "Remove",
      rejectLabel: "Keep it",
      severity: "danger",
      accept: async () => {
        const res = await deleteBudgetFundingSource(budget.id, source.id);
        if (res.success && res.data) {
          notifyDataChanged();
          onChanged(res.data);
        }
      },
    });

  const surplusById = new Map(
    allocation.perSource.map((s) => [s.sourceId, s.unusableSurplus]),
  );

  return (
    <Card>
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-base font-semibold">Who&apos;s paying</h3>
        <Button
          label="Add"
          icon={<MdAdd />}
          text
          size="small"
          onClick={() => openCreate("grant")}
        />
      </div>

      {budget.fundingSources.length === 0 ? (
        <div>
          <p className="text-sm text-muted-foreground mb-3">
            Add grants or allowances to see what gets covered.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              label="+ A grant or stipend"
              outlined
              size="small"
              className="!py-1 !px-2 !text-xs"
              onClick={() => openCreate("grant")}
            />
            <Button
              label="+ A daily allowance"
              outlined
              size="small"
              className="!py-1 !px-2 !text-xs"
              onClick={() => openCreate("per-diem")}
            />
            <Button
              label="+ Something else"
              outlined
              size="small"
              className="!py-1 !px-2 !text-xs"
              onClick={() => openCreate("other")}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-0">
          {budget.fundingSources.map((source) => {
            const surplus = surplusById.get(source.id) ?? 0;
            const restricted = source.restrictedToCategories ?? [];
            return (
              <PanelRow
                key={source.id}
                editLabel={`Edit ${source.name}`}
                onClick={() => {
                  setEditSource(source);
                  setDialogOpen(true);
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate">{source.name}</span>
                    <Tag
                      value={FUNDING_TYPE_LABELS[source.type]}
                      severity="info"
                      className="text-xs !py-0 !px-1 shrink-0"
                    />
                  </div>
                  {source.linkedTripId &&
                    (() => {
                      const trip = tripById.get(source.linkedTripId);
                      return trip ? (
                        <p className="text-xs text-muted-foreground truncate flex items-center gap-1">
                          <MdLink size={12} className="shrink-0" />
                          <span className="shrink-0">from trip:</span>
                          <Link
                            href={lineHref("trip", trip.id)!}
                            scroll={false}
                            className="hover:underline truncate"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {trip.name}
                          </Link>
                        </p>
                      ) : (
                        <p className="text-xs text-yellow-800 dark:text-yellow-400">
                          Linked trip was deleted — keeping its last amount
                        </p>
                      );
                    })()}
                  {restricted.length > 0 && (
                    <p className="text-xs text-muted-foreground truncate">
                      only for {restricted.join(", ")}
                    </p>
                  )}
                  {surplus > 0.005 && (
                    <p className="text-xs text-yellow-800 dark:text-yellow-400">
                      {formatCurrency(surplus, budget.currency)} can&apos;t be
                      used — your costs in those categories are smaller
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 whitespace-nowrap shrink-0">
                  <span className="text-green-600">
                    +{formatCurrency(source.amount, budget.currency)}
                  </span>
                  <DeleteRowButton
                    label={`Delete ${source.name}`}
                    onDelete={() => handleDelete(source)}
                  />
                </div>
              </PanelRow>
            );
          })}
        </div>
      )}

      {/* Regular income — automatic, read-only context */}
      <div className="flex justify-between items-center gap-2 px-1.5 py-1 sm:px-2 sm:py-1.5 mt-2 border-t surface-border text-sm">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="opacity-80 truncate">Your usual income</span>
            <Tag
              value="automatic"
              severity="secondary"
              className="text-xs !py-0 !px-1 shrink-0"
            />
          </div>
          {budget.includeRegularIncome && regularIncome && (
            <p className="text-xs text-muted-foreground">
              about{" "}
              {formatCurrency(
                regularIncome.monthlyAverage,
                regularIncome.currency,
              )}
              /month from {regularIncome.accountName}
              {regularIncome.partial &&
                " (partial — the account forecast ends sooner)"}{" "}
              — shown for context, it keeps arriving either way
            </p>
          )}
          {budget.includeRegularIncome && !regularIncome && (
            <p className="text-xs text-muted-foreground">
              your salary keeps arriving while you&apos;re away
            </p>
          )}
        </div>
        <InputSwitch
          aria-label="Include your usual income"
          className="shrink-0"
          checked={budget.includeRegularIncome}
          onChange={(e) => onToggleRegularIncome(!!e.value)}
        />
      </div>

      <BudgetFundingDialog
        visible={dialogOpen}
        budget={budget}
        source={editSource}
        initialType={initialType}
        isSimple={isSimple}
        accounts={accounts}
        tripToBudgetName={tripToBudgetName}
        onHide={() => setDialogOpen(false)}
        onSaved={onChanged}
        onTripsChanged={onTripsChanged}
      />
    </Card>
  );
}
