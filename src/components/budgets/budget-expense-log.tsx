"use client";

import { ControlGroup } from '@/components/ui/page-header';

import { useState, useMemo, useId } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputText } from "@/components/ui/input-text";
import { InputNumber } from "@/components/ui/input-number";
import { Dropdown } from "@/components/ui/dropdown";
import { Calendar } from "@/components/ui/calendar";
import { DataTable } from "@/components/ui/datatable";
import { Column } from "@/components/ui/column";
import { Message } from "@/components/ui/message";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { MdAccountBalance, MdDelete, MdEdit } from "react-icons/md";
import Link from "next/link";
import { useIsMobile } from "@/lib/hooks/use-media-query";
import { BUDGET_CATEGORIES, formatCurrency, formatDate } from "@/lib/constants";
import { useToast } from "@/components/providers/toast-provider";
import { useAppContext } from "@/components/layout/app-layout";
import { budgetExpenseEntrySchema } from "@/lib/schemas/budget.schema";
import {
  addBudgetExpenseEntry,
  updateBudgetExpenseEntry,
  deleteBudgetExpenseEntry,
} from "@/lib/actions/budgets";
import { BudgetVsActualBars } from "./budget-vs-actual-bars";
import type { BudgetActualsRollup } from "@/lib/budget-utils";
import type { Budget, BudgetExpenseEntry } from "@/types";
import { useFormSubmit } from "@/lib/hooks/use-form-submit";
import { notifyDataChanged } from "@/lib/hooks/use-data-refresh";

/** Local-date ISO string (never UTC — a late-night entry must stay on its day). */
function dateToIso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isoToDate(iso: string): Date | null {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

export function BudgetExpenseLog({
  budget,
  rollup,
  onChanged,
}: {
  budget: Budget;
  rollup: BudgetActualsRollup;
  onChanged: (b: Budget) => void;
}) {
  const demoMasked = useAppContext()?.demoMasked ?? false;
  const toast = useToast();
  // Quick-entry row: date and category stick between submits so logging five
  // same-day receipts is type → Enter → type → Enter.
  const [date, setDate] = useState<Date>(new Date());
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState<number | null>(null);
  const [category, setCategory] = useState<string>("Other");
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const [editEntry, setEditEntry] = useState<BudgetExpenseEntry | null>(null);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const isMobile = useIsMobile();

  // Seed "last used" category/source from the most recent entry, once per
  // budget. Derive-during-render — after that the quick-entry state sticks on
  // its own between submits.
  if (budget.id !== seededFor) {
    setSeededFor(budget.id);
    const latest = [...budget.expenseEntries].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )[0];
    if (latest) {
      setCategory(latest.category);
      setSourceId(latest.fundingSourceId ?? null);
    }
  }

  const sourceOptions = [
    { label: "—", value: null as string | null },
    ...budget.fundingSources.map((s) => ({
      label: s.name,
      value: s.id as string | null,
    })),
  ];

  const entries = useMemo(
    () =>
      [...budget.expenseEntries].sort(
        (a, b) =>
          b.date.localeCompare(a.date) ||
          b.createdAt.localeCompare(a.createdAt),
      ),
    [budget.expenseEntries],
  );
  const sourceNames = new Map(budget.fundingSources.map((s) => [s.id, s.name]));

  const submitQuickEntry = async () => {
    if (saving) return;
    setError("");
    const parsed = budgetExpenseEntrySchema.safeParse({
      date: dateToIso(date),
      description,
      amount: amount ?? undefined,
      category,
      fundingSourceId: sourceId ?? undefined,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Please check the entry");
      return;
    }
    // The fields stay editable while saving, so the next receipt can be typed
    // right away — on success only clear the draft that was submitted, never
    // text entered since.
    const submittedDescription = description;
    const submittedAmount = amount;
    setSaving(true);
    try {
      const res = await addBudgetExpenseEntry(budget.id, {
        ...parsed.data,
        fundingSourceId: sourceId ?? undefined,
      });
      if (res.success && res.data) {
        notifyDataChanged();
        onChanged(res.data);
        setDescription((cur) => (cur === submittedDescription ? "" : cur));
        setAmount((cur) => (cur === submittedAmount ? null : cur));
      } else {
        setError(res.error ?? "Something went wrong");
      }
    } catch {
      setError("Something went wrong");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (entry: BudgetExpenseEntry) =>
    confirmDialog({
      message: `Delete “${entry.description || entry.category}” (${formatCurrency(entry.amount, budget.currency)})?`,
      header: "Delete expense",
      acceptLabel: "Delete",
      rejectLabel: "Keep it",
      severity: "danger",
      accept: async () => {
        const res = await deleteBudgetExpenseEntry(budget.id, entry.id);
        if (res.success && res.data) {
          notifyDataChanged();
          onChanged(res.data);
          toast.success("Expense deleted");
        } else {
          toast.error("Could not delete", res.error ?? "Please try again.");
        }
      },
    });

  const entryLabel = (e: BudgetExpenseEntry) => e.description || e.category;
  const bankTransactionLink = (e: BudgetExpenseEntry) =>
    e.bankLink && (
      <Link
        href={`/bank?account=${e.bankLink.linkedAccountId}&tx=${e.bankLink.txId}`}
        aria-label={`Bank transaction of ${entryLabel(e)}`}
        title="Open the bank transaction"
        onClick={(event) => event.stopPropagation()}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted"
      >
        <MdAccountBalance />
      </Link>
    );

  return (
    <Card>
      <h3 className="text-base font-semibold mb-1">Spending log</h3>
      <p className="text-sm text-muted-foreground mb-3">
        Jot down what you actually spend — it takes ten seconds and makes the
        grant report for you.
      </p>

      {/* Quick entry */}
      <ControlGroup aria-label="Quick expense entry" className="mb-4">
      <form
        className="flex w-full flex-wrap gap-2 items-start"
        onSubmit={(e) => {
          e.preventDefault();
          submitQuickEntry();
        }}
      >
        <Calendar
          value={date}
          onChange={(e) => e.value && setDate(e.value as Date)}
          dateFormat="dd.mm.yy"
          className="w-48"
          ariaLabel="Date"
        />
        <InputText
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. Groceries at ICA"
          className="flex-1 min-w-40"
          aria-label="What was it?"
        />
        <InputNumber
          aria-label="Amount"
          value={amount}
          onValueChange={(e) => setAmount(e.value ?? null)}
          mode="currency"
          currency={budget.currency}
          locale="fi-FI"
          placeholder="Amount"
          inputClassName="w-28"
        />
        <Dropdown
          value={category}
          options={BUDGET_CATEGORIES}
          onChange={(e) => {
            if (e.value !== null) setCategory(e.value);
          }}
          className="w-40"
          aria-label="Category"
        />
        {budget.fundingSources.length > 0 && (
          <Dropdown
            aria-label="Paid by"
            value={sourceId}
            options={sourceOptions}
            onChange={(e) =>
              setSourceId(typeof e.value === "string" ? e.value : null)
            }
            placeholder="Paid by"
            className="w-40"
            tooltip="Which money pays this? Not sure? Leave it — it doesn't change the totals."
            tooltipOptions={{ position: "top" }}
          />
        )}
        <Button label="Add" type="submit" loading={saving} />
      </form>
      </ControlGroup>
      {error && (
        <Message severity="error" text={error} className="w-full mb-3" />
      )}

      {/* Budget vs actual */}
      {entries.length > 0 && (
        <div className="mb-4">
          <BudgetVsActualBars rollup={rollup} currency={budget.currency} />
        </div>
      )}

      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing logged yet. When the trip starts, add what you spend here.
        </p>
      ) : (
        <>
          {/* Mobile (< lg): a stacked list — date · what · amount, the row opens
            the editor; delete stays a separate labelled button. */}
          {isMobile && <ul
            className="divide-y surface-border border-y"
            aria-label="Logged expenses"
          >
            {entries.map((e) => (
              <li key={e.id} className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setEditEntry(e)}
                  className="flex-1 min-w-0 flex items-center gap-3 py-2.5 px-1 text-left rounded transition-colors active:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">
                      {e.description || (
                        <span className="opacity-40">{e.category}</span>
                      )}
                    </span>
                    <span className="block text-xs text-muted-foreground truncate">
                      {formatDate(e.date)} · {e.category}
                      {e.fundingSourceId && sourceNames.get(e.fundingSourceId)
                        ? ` · ${sourceNames.get(e.fundingSourceId)}`
                        : ""}
                    </span>
                  </span>
                  <span className="text-sm font-medium whitespace-nowrap">
                    {formatCurrency(e.amount, budget.currency)}
                  </span>
                </button>
                {bankTransactionLink(e)}
                <Button
                  type="button"
                  icon={<MdDelete />}
                  text
                  severity="danger"
                  size="small"
                  aria-label={`Delete ${entryLabel(e)}`}
                  onClick={() => handleDelete(e)}
                />
              </li>
            ))}
            <li className="flex justify-between py-2.5 px-1 text-sm font-semibold">
              <span>Total spent</span>
              <span>{formatCurrency(rollup.totalActual, budget.currency)}</span>
            </li>
          </ul>}
          {!isMobile && <div>
            <DataTable
              // Remount when demo mode flips: DataTable's memoized internals keep
              // stale formatCurrency output across re-renders otherwise.
              key={demoMasked ? "masked" : "plain"}
              value={entries}
              size="small"
              dataKey="id"
              onRowClick={(e) => setEditEntry(e.data as BudgetExpenseEntry)}
              rowClassName={() => "cursor-pointer"}
              footer={
                <div className="flex justify-between text-sm font-semibold">
                  <span>Total spent</span>
                  <span>
                    {formatCurrency(rollup.totalActual, budget.currency)}
                  </span>
                </div>
              }
            >
              <Column
                field="date"
                header="Date"
                style={{ width: "7rem" }}
                body={(e: BudgetExpenseEntry) => formatDate(e.date)}
              />
              <Column
                field="description"
                header="What"
                body={(e: BudgetExpenseEntry) =>
                  e.description || <span className="opacity-40">—</span>
                }
              />
              <Column
                field="category"
                header="Category"
                style={{ width: "10rem" }}
              />
              <Column
                header="Paid by"
                style={{ width: "10rem" }}
                body={(e: BudgetExpenseEntry) =>
                  e.fundingSourceId ? (
                    (sourceNames.get(e.fundingSourceId) ?? "—")
                  ) : (
                    <span className="opacity-40">—</span>
                  )
                }
              />
              <Column
                header="Amount"
                style={{ width: "8rem" }}
                alignHeader="right"
                body={(e: BudgetExpenseEntry) => (
                  <span className="block text-right">
                    {formatCurrency(e.amount, budget.currency)}
                  </span>
                )}
              />
              <Column
                style={{ width: "9rem" }}
                body={(e: BudgetExpenseEntry) => (
                  // Explicit, keyboard-reachable actions (the row click is a
                  // mouse shortcut only; DataTable rows are not focusable).
                  <div className="flex justify-end gap-1">
                    {bankTransactionLink(e)}
                    <Button
                      type="button"
                      icon={<MdEdit />}
                      text
                      severity="secondary"
                      size="small"
                      aria-label={`Edit ${entryLabel(e)}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setEditEntry(e);
                      }}
                    />
                    <Button
                      type="button"
                      icon={<MdDelete />}
                      text
                      severity="danger"
                      size="small"
                      aria-label={`Delete ${entryLabel(e)}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        handleDelete(e);
                      }}
                    />
                  </div>
                )}
              />
            </DataTable>
          </div>}
        </>
      )}

      <ExpenseEditDialog
        budget={budget}
        entry={editEntry}
        onHide={() => setEditEntry(null)}
        onSaved={onChanged}
      />
    </Card>
  );
}

function ExpenseEditDialog({
  budget,
  entry,
  onHide,
  onSaved,
}: {
  budget: Budget;
  entry: BudgetExpenseEntry | null;
  onHide: () => void;
  onSaved: (b: Budget) => void;
}) {
  const uid = useId();
  const [date, setDate] = useState<Date | null>(null);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState<number | null>(null);
  const [category, setCategory] = useState("Other");
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [seededFor, setSeededFor] = useState<string | null>(null);

  // Re-seed when a different entry is opened, derive-during-render.
  if (entry && entry.id !== seededFor) {
    setSeededFor(entry.id);
    setDate(isoToDate(entry.date));
    setDescription(entry.description);
    setAmount(entry.amount);
    setCategory(entry.category);
    setSourceId(entry.fundingSourceId ?? null);
    setNote(entry.note ?? "");
    setError("");
  }
  if (!entry && seededFor) setSeededFor(null);

  const submit = async () => {
    if (!entry) return;
    setError("");
    const parsed = budgetExpenseEntrySchema.safeParse({
      date: date ? dateToIso(date) : "",
      description,
      amount: amount ?? undefined,
      category,
      note,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Please check the form");
      return;
    }
    setSaving(true);
    const res = await updateBudgetExpenseEntry(budget.id, entry.id, {
      ...parsed.data,
      fundingSourceId: sourceId ?? undefined,
    });
    setSaving(false);
    if (res.success && res.data) {
      notifyDataChanged();
      onSaved(res.data);
      onHide();
    } else {
      setError(res.error ?? "Something went wrong");
    }
  };

  const onFormSubmit = useFormSubmit(submit, { disabled: saving });

  return (
    <Dialog
      draft={{ date, description, amount, category, sourceId, note }}
      header="Edit expense"
      visible={!!entry}
      onHide={onHide}
      style={{ width: "26rem" }}
    >
      <form className="space-y-3" onSubmit={onFormSubmit} noValidate>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={`${uid}-date`} className="text-sm font-medium">
              Date
            </label>
            <Calendar
              inputId={`${uid}-date`}
              value={date}
              onChange={(e) => setDate((e.value as Date) ?? null)}
              dateFormat="dd.mm.yy"
              className="w-full"
            />
          </div>
          <div>
            <label htmlFor={`${uid}-amount`} className="text-sm font-medium">
              Amount
            </label>
            <InputNumber
              inputId={`${uid}-amount`}
              value={amount}
              onValueChange={(e) => setAmount(e.value ?? null)}
              mode="currency"
              currency={budget.currency}
              locale="fi-FI"
              className="w-full"
            />
          </div>
        </div>
        <div>
          <label htmlFor={`${uid}-what-was-it`} className="text-sm font-medium">
            What was it?
          </label>
          <InputText
            id={`${uid}-what-was-it`}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={`${uid}-category`} className="text-sm font-medium">
              Category
            </label>
            <Dropdown
              inputId={`${uid}-category`}
              value={category}
              options={BUDGET_CATEGORIES}
              onChange={(e) => {
                if (e.value !== null) setCategory(e.value);
              }}
              className="w-full"
            />
          </div>
          <div>
            <label htmlFor={`${uid}-paid-by`} className="text-sm font-medium">
              Paid by
            </label>
            <Dropdown
              inputId={`${uid}-paid-by`}
              value={sourceId}
              options={[
                { label: "—", value: null as string | null },
                ...budget.fundingSources.map((s) => ({
                  label: s.name,
                  value: s.id as string | null,
                })),
              ]}
              onChange={(e) =>
                setSourceId(typeof e.value === "string" ? e.value : null)
              }
              className="w-full"
            />
          </div>
        </div>
        <div>
          <label
            htmlFor={`${uid}-note-optional`}
            className="text-sm font-medium"
          >
            Note{" "}
            <span className="text-muted-foreground font-normal">
              (optional)
            </span>
          </label>
          <InputText
            id={`${uid}-note-optional`}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full"
          />
        </div>
        {error && <Message severity="error" text={error} className="w-full" />}
        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            label="Cancel"
            text
            severity="secondary"
            onClick={onHide}
            disabled={saving}
          />
          <Button label="Save" loading={saving} type="submit" />
        </div>
      </form>
    </Dialog>
  );
}
