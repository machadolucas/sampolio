"use client";

import { useEffect, useRef, useState } from "react";
import { parseISO } from "date-fns";
import { Dialog } from "@/components/ui/dialog";
import { InputText } from "@/components/ui/input-text";
import { InputNumber } from "@/components/ui/input-number";
import { Dropdown } from "@/components/ui/dropdown";
import { Calendar } from "@/components/ui/calendar";
import { Button } from "@/components/ui/button";
import { requestConfirmation } from "@/components/ui/confirm-dialog";
import { Message } from "@/components/ui/message";
import { useToast } from "@/components/providers/toast-provider";
import { useIsMobile } from "@/lib/hooks/use-media-query";
import {
  createSplitExpense,
  updateSplitExpense,
} from "@/lib/actions/split-groups";
import { guessCategory, resolveSplit, toCents } from "@/lib/split-utils";
import { SPLIT_CATEGORIES } from "@/lib/constants";
import {
  SplitEditor,
  emptyDraft,
  draftFromExpense,
  resolveDraftSpec,
  type SplitDraft,
} from "./split-editor";
import type {
  ApiResponse,
  Currency,
  SplitExpense,
  SplitExpenseItem,
  SplitGroupMember,
} from "@/types";
import { notifyDataChanged } from "@/lib/hooks/use-data-refresh";
import { useOnOpen } from "@/lib/hooks/use-on-open";
import { needsReplacementConfirmation, RecordedExpenseSplit, ReplacementSummary } from "./split-expense-summary";
import { SplitMemberReview, useSplitMemberReview } from "./split-member-review";

const expenseCategories = SPLIT_CATEGORIES.filter((category) => category !== "Payment");

function isoFromDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function SplitExpenseDialog({
  visible,
  onHide,
  groupId,
  members,
  currency,
  myId,
  expense,
  onSaved,
  onDelete,
}: {
  visible: boolean;
  onHide: () => void;
  groupId: string;
  members: SplitGroupMember[];
  currency: Currency;
  myId: string;
  expense?: SplitExpenseItem;
  onSaved: (saved?: SplitExpense) => void;
  onDelete?: () => Promise<boolean>;
}) {
  const isMobile = useIsMobile();
  const memberReview = useSplitMemberReview(visible, members, expense?.id ?? groupId);
  const toast = useToast();
  const busyRef = useRef(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const restoreDeleteFocusRef = useRef(false);

  const [openingExpense, setOpeningExpense] = useState<SplitExpenseItem>();
  const initialAllocation = useRef<SplitDraft | null>(null);
  const [changingSplit, setChangingSplit] = useState(false);
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState<number | null>(null);
  const [draft, setDraft] = useState<SplitDraft>(() => emptyDraft(myId));
  // Empty = guessed from the description until the user picks one.
  const [category, setCategory] = useState("");
  const [date, setDate] = useState<Date>(new Date());
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const editing = !!expense;
  const editingAllocation = !editing || changingSplit;
  const needsMemberReview = editingAllocation && memberReview.changed;
  const hasFormerParticipant = openingExpense && [
    ...(openingExpense.paidBy ?? []).map(({ userId }) => userId),
    ...(openingExpense.owed ?? []).map(({ userId }) => userId),
    ...Object.keys(openingExpense.netByUserId),
  ].some((userId) => !members.some((member) => member.userId === userId));

  useOnOpen(visible, () => {
    setOpeningExpense(expense);
    setChangingSplit(false);
    setAmount(null);
    setDraft(emptyDraft(myId));
    if (expense) {
      setTitle(expense.title);
      setCategory(expense.category);
      setDate(parseISO(expense.date)); // local midnight — `new Date('YYYY-MM-DD')` is UTC and shifts west of UTC
      setNote(expense.note ?? "");
    } else {
      setTitle("");
      setCategory("");
      setDate(new Date());
      setNote("");
    }
    setError("");
  }, expense?.id ?? groupId);

  useEffect(() => {
    if (!deleting && restoreDeleteFocusRef.current) {
      restoreDeleteFocusRef.current = false;
      if (visible && deleteButtonRef.current?.isConnected) {
        deleteButtonRef.current.focus({ preventScroll: true });
      }
    }
  }, [deleting, visible]);

  const effectiveCategory = editing ? category : category || (title.trim() && guessCategory(title)) || "General";
  const originalCategory = openingExpense?.category;
  const categoryOptions = originalCategory && !expenseCategories.includes(originalCategory)
    ? [...expenseCategories, originalCategory]
    : expenseCategories;

  const toggleSplit = () => {
    if (busyRef.current || !openingExpense) return;
    setChangingSplit(!changingSplit);
    setAmount(changingSplit ? null : openingExpense.amountCents / 100);
    initialAllocation.current = changingSplit ? null : draftFromExpense(openingExpense, myId, members);
    setDraft(initialAllocation.current ?? emptyDraft(myId));
    setError("");
  };

  const save = async (addAnother = false) => {
    if (busyRef.current || needsMemberReview || openingExpense?.id !== expense?.id) return;
    const savedDate = isoFromDate(date);
    const savedTitle = title.trim();
    const savedNote = note.trim() || undefined;
    const confirmReplaceImported = openingExpense && changingSplit && needsReplacementConfirmation(openingExpense);
    let reviewBalances: (() => Record<string, number>) | undefined;
    let submit: () => Promise<ApiResponse<SplitExpense>>;
    // Looking at the controls alone must not rewrite a stored allocation.
    const untouched = draft === initialAllocation.current && amount !== null &&
      toCents(amount) === openingExpense?.amountCents;
    if (openingExpense && (!changingSplit || (untouched && !confirmReplaceImported))) {
      const original = {
        title: openingExpense.title,
        category: openingExpense.category,
        date: openingExpense.date,
        ...(openingExpense.note !== undefined ? { note: openingExpense.note } : {}),
      };
      const changes = {
        ...(title !== original.title && savedTitle !== original.title ? { title: savedTitle } : {}),
        ...(category !== original.category ? { category } : {}),
        ...(savedDate !== original.date ? { date: savedDate } : {}),
        ...(note !== (original.note ?? "") && savedNote !== original.note ? { note: savedNote ?? null } : {}),
      };
      if (changes.title === "") return setError("Add a description");
      submit = () => updateSplitExpense(groupId, openingExpense.id, { preserveSplit: true, original, changes });
    } else {
      if (!savedTitle) return setError("Add a description");
      if (!amount || amount <= 0) return setError("Add an amount");
      const amountCents = toCents(amount);
      const { spec, error: splitError } = resolveDraftSpec(draft, members, amountCents, myId);
      if (!spec) return setError(splitError ?? "Check the split");
      if (confirmReplaceImported) {
        reviewBalances = () => resolveSplit(memberReview.reviewedMemberIds, amountCents, spec).netByUserId;
      }
      const payload = {
        reviewedMemberIds: memberReview.reviewedMemberIds,
        title: savedTitle,
        category: effectiveCategory,
        amountCents,
        date: savedDate,
        note: savedNote,
        split: spec,
      };
      submit = openingExpense
        ? () => updateSplitExpense(groupId, openingExpense.id, {
          ...payload,
          expectedUpdatedAt: openingExpense.updatedAt,
          ...(confirmReplaceImported ? { confirmReplaceImported: true } : {}),
        })
        : () => createSplitExpense(groupId, payload);
    }
    busyRef.current = true;
    setError("");
    try {
      if (openingExpense && reviewBalances) {
        const confirmed = await requestConfirmation({
          header: "Replace the recorded balances?",
          message: <ReplacementSummary expense={openingExpense} members={members} myId={myId} next={reviewBalances()} />,
          acceptLabel: "Replace balances",
          rejectLabel: "Keep editing",
          severity: "warning",
          defaultFocus: "reject",
          acceptClassName: "min-h-11",
          rejectClassName: "min-h-11",
        });
        if (!confirmed) return;
      }
      setSaving(true);
      const res = await submit();
      if (!res.success) {
        const message = res.error ?? "Failed to save";
        setError(message);
        toast.error("Could not save expense", message);
        return;
      }
      onSaved(res.data);
      notifyDataChanged();
      if (!addAnother) {
        onHide();
        return;
      }
      // Same day and split for the next receipt; only what it was and cost change.
      setTitle("");
      setAmount(null);
      setCategory("");
      setNote("");
      requestAnimationFrame(() => amountRef.current?.focus());
    } catch (e) {
      const message = e instanceof Error ? e.message : "Please try again.";
      setError(message);
      toast.error("Could not save expense", message);
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const remove = async () => {
    if (busyRef.current || !onDelete) return;
    busyRef.current = true;
    setDeleting(true);
    setError("");
    let deleted = false;
    try {
      deleted = await onDelete();
      if (deleted) onHide();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Please try again.";
      setError(message);
      toast.error("Could not delete expense", message);
    } finally {
      restoreDeleteFocusRef.current = !deleted;
      busyRef.current = false;
      setDeleting(false);
    }
  };

  const amountInput = (
    <InputNumber
      inputRef={amountRef}
      value={amount}
      onValueChange={(e) => setAmount(e.value ?? null)}
      mode="currency"
      currency={currency}
      locale="fi-FI"
      placeholder="0,00"
      aria-label="Amount"
      className="w-full"
      inputClassName="w-full text-xl font-semibold"
      autoFocus={!editing}
    />
  );

  return (
    <Dialog
      header={editing ? "Edit expense" : "Add expense"}
      visible={visible}
      onHide={() => { if (!busyRef.current) onHide(); }}
      closable={!saving && !deleting}
      maximized={isMobile}
      contentClassName="grow"
      modal
      dismissableMask
      draft={{ title, category, date, note, ...(editingAllocation ? { amount, draft } : {}) }}
      style={{ width: "32rem" }}
      footer={
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
          {editing && onDelete && <Button ref={deleteButtonRef} label="Delete expense" severity="danger" outlined loading={deleting} disabled={saving} onClick={remove} className="mr-auto" />}
          <Button label="Cancel" text onClick={() => { if (!busyRef.current) onHide(); }} disabled={saving || deleting} />
          {!editing && <Button label="Save & add another" outlined disabled={saving || needsMemberReview} onClick={() => void save(true)} />}
          <Button label="Save" severity="success" loading={saving} disabled={deleting || needsMemberReview} onClick={() => void save()} />
        </div>
      }
    >
      <div className="flex flex-col gap-3 pt-1">
        {!editing && amountInput}
        <InputText
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Description"
          aria-label="Description"
          className="w-full"
        />

        {openingExpense && <>
          {!changingSplit && <RecordedExpenseSplit expense={openingExpense} members={members} myId={myId} />}
          <Button
            label={changingSplit ? "Keep recorded split" : "Change amount or split"}
            outlined
            disabled={saving || deleting}
            className="min-h-11 self-start"
            onClick={toggleSplit}
          />
          {changingSplit && hasFormerParticipant && (
            <p className="text-sm text-muted-foreground">
              Only current members can take part in a new split. Former members’ balances must stay the same.
            </p>
          )}
          {changingSplit && amountInput}
        </>}

        {needsMemberReview ? (
          <SplitMemberReview members={members} onReview={() => {
            initialAllocation.current = openingExpense ? draftFromExpense(openingExpense, myId, members) : null;
            setDraft(initialAllocation.current ?? emptyDraft(myId));
            setError("");
            memberReview.review();
          }} />
        ) : editingAllocation && <SplitEditor
          members={members}
          myId={myId}
          currency={currency}
          amountCents={amount != null ? toCents(amount) : null}
          value={draft}
          onChange={setDraft}
        />}

        <div className="flex items-center gap-2 border-t pt-3 border-border">
          <span className="text-sm text-muted-foreground w-20 shrink-0">Category</span>
          <Dropdown
            value={effectiveCategory}
            aria-label="Category"
            onChange={(e) => {
              if (e.value !== null) setCategory(e.value);
            }}
            options={categoryOptions}
            filter
            className="flex-1 min-w-0"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground w-20 shrink-0">Date</span>
          <Calendar
            aria-label="Date"
            value={date}
            onChange={(e) => e.value && setDate(e.value as Date)}
            dateFormat="dd.mm.yy"
            className="flex-1 min-w-0"
          />
        </div>
        <InputText
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note (optional)"
          aria-label="Note (optional)"
          className="w-full"
        />

        {error && <Message severity="error" text={error} />}
      </div>
    </Dialog>
  );
}
