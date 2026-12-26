"use client";

/* eslint-disable react-hooks/set-state-in-effect -- the form intentionally resets its fields when the dialog opens */

import { useEffect, useRef, useState } from "react";
import { parseISO } from "date-fns";
import { Dialog } from "@/components/ui/dialog";
import { InputText } from "@/components/ui/input-text";
import { InputNumber } from "@/components/ui/input-number";
import { Dropdown } from "@/components/ui/dropdown";
import { Calendar } from "@/components/ui/calendar";
import { Button } from "@/components/ui/button";
import { Message } from "@/components/ui/message";
import { useToast } from "@/components/providers/toast-provider";
import { useIsMobile } from "@/lib/hooks/use-media-query";
import {
  createSplitExpense,
  updateSplitExpense,
} from "@/lib/actions/split-groups";
import { guessCategory, toCents } from "@/lib/split-utils";
import { SPLIT_CATEGORIES } from "@/lib/constants";
import {
  SplitEditor,
  emptyDraft,
  draftFromExpense,
  resolveDraftSpec,
  type SplitDraft,
} from "./split-editor";
import type {
  Currency,
  SplitExpense,
  SplitExpenseItem,
  SplitGroupMember,
} from "@/types";
import { notifyDataChanged } from "@/lib/hooks/use-data-refresh";
import { SplitMemberReview, useSplitMemberReview } from "./split-member-review";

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
  const editing = !!expense;
  const memberReview = useSplitMemberReview(visible, members, expense?.id ?? groupId);
  const toast = useToast();
  const busyRef = useRef(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const restoreDeleteFocusRef = useRef(false);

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
  const wasVisibleRef = useRef(false);
  const expenseIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const expenseId = expense?.id;
    const shouldInitialize = visible &&
      (!wasVisibleRef.current || expenseIdRef.current !== expenseId);
    wasVisibleRef.current = visible;
    expenseIdRef.current = expenseId;
    if (!shouldInitialize) return;
    if (expense) {
      setTitle(expense.title);
      setAmount(expense.amountCents / 100);
      setDraft(draftFromExpense(expense, myId, members));
      setCategory(expense.category);
      setDate(parseISO(expense.date)); // local midnight — `new Date('YYYY-MM-DD')` is UTC and shifts west of UTC
      setNote(expense.note ?? "");
    } else {
      setTitle("");
      setAmount(null);
      setDraft(emptyDraft(myId));
      setCategory("");
      setDate(new Date());
      setNote("");
    }
    setError("");
  }, [visible, expense, myId, members]);

  useEffect(() => {
    if (!deleting && restoreDeleteFocusRef.current) {
      restoreDeleteFocusRef.current = false;
      if (visible && deleteButtonRef.current?.isConnected) {
        deleteButtonRef.current.focus({ preventScroll: true });
      }
    }
  }, [deleting, visible]);

  const effectiveCategory = category || (title.trim() && guessCategory(title)) || "General";

  const save = async (addAnother = false) => {
    if (busyRef.current || memberReview.changed) return;
    if (!title.trim()) return setError("Add a description");
    if (!amount || amount <= 0) return setError("Add an amount");
    const { spec, error: splitError } = resolveDraftSpec(
      draft,
      members,
      toCents(amount),
      myId,
    );
    if (!spec) return setError(splitError ?? "Check the split");
    busyRef.current = true;
    setSaving(true);
    setError("");
    const payload = {
      reviewedMemberIds: memberReview.reviewedMemberIds,
      title: title.trim(),
      category: effectiveCategory,
      amountCents: toCents(amount),
      date: isoFromDate(date),
      note: note.trim() || undefined,
      split: spec,
    };
    try {
      const res = editing
        ? await updateSplitExpense(groupId, expense!.id, payload)
        : await createSplitExpense(groupId, payload);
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

  return (
    <Dialog
      header={editing ? "Edit expense" : "Add expense"}
      visible={visible}
      onHide={() => { if (!busyRef.current) onHide(); }}
      closable={!saving && !deleting}
      maximized={isMobile}
      modal
      dismissableMask
      draft={{ title, amount, draft, category, date, note }}
      style={{ width: "32rem" }}
      footer={
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
          {editing && onDelete && <Button ref={deleteButtonRef} label="Delete expense" severity="danger" outlined loading={deleting} disabled={saving} onClick={remove} className="mr-auto" />}
          <Button label="Cancel" text onClick={() => { if (!busyRef.current) onHide(); }} disabled={saving || deleting} />
          {!editing && <Button label="Save & add another" outlined disabled={saving || memberReview.changed} onClick={() => void save(true)} />}
          <Button label="Save" severity="success" loading={saving} disabled={deleting || memberReview.changed} onClick={() => void save()} />
        </div>
      }
    >
      <div className="flex flex-col gap-3 pt-1">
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
        <InputText
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Description"
          aria-label="Description"
          className="w-full"
        />

        {memberReview.changed ? (
          <SplitMemberReview members={members} onReview={() => {
            setDraft(emptyDraft(myId));
            setError("");
            memberReview.review();
          }} />
        ) : <SplitEditor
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
            options={SPLIT_CATEGORIES.filter((c) => c !== "Payment")}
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
