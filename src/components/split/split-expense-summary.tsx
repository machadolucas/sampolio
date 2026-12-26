"use client";

import { useAppContext } from "@/components/layout/app-layout";
import { formatCents } from "@/lib/constants";
import type { Currency, SplitExpenseItem, SplitGroupMember } from "@/types";

function balanceText(cents: number, me: boolean, currency: Currency) {
  if (!cents) return "Settled";
  const direction = cents > 0 ? (me ? "Get back" : "Gets back") : (me ? "Owe" : "Owes");
  return `${direction} ${formatCents(Math.abs(cents), currency)}`;
}

export function needsReplacementConfirmation(expense: SplitExpenseItem): boolean {
  return !expense.paidBy?.length || !expense.owed?.length;
}

export function RecordedExpenseSplit({ expense, members, myId }: {
  expense: SplitExpenseItem;
  members: SplitGroupMember[];
  myId: string;
}) {
  useAppContext();
  const nameOf = (id: string) => id === myId ? "You" : members.find((member) => member.userId === id)?.name ?? "Former member";
  const money = (cents: number) => formatCents(cents, expense.currency);
  const balances = Object.entries(expense.netByUserId).filter(([, cents]) => cents !== 0);

  return (
    <section aria-label="Recorded split" className="space-y-2 rounded-lg border border-border p-3 text-sm">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span>Recorded amount</span>
        <strong className="tabular-nums">{money(expense.amountCents)}</strong>
      </p>
      {!!expense.paidBy?.length && (
        <div>
          <p className="font-medium">Paid by</p>
          <ul>
            {expense.paidBy.map(({ userId, amountCents }) => (
              <li key={userId} className="flex flex-wrap justify-between gap-x-3">
                <span className="min-w-0 wrap-anywhere">{nameOf(userId)}</span>
                <span className="tabular-nums">{money(amountCents)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!needsReplacementConfirmation(expense) ? (
        <div>
          <p className="font-medium">Shares of the expense</p>
          <ul>
            {expense.owed?.map(({ userId, amountCents }) => (
              <li key={userId} className="flex flex-wrap justify-between gap-x-3">
                <span className="min-w-0 wrap-anywhere">{nameOf(userId)}</span>
                <span className="tabular-nums">{money(amountCents)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div>
          <p className="font-medium">Recorded balances</p>
          <p className="text-muted-foreground">Only the balance changes were recorded.</p>
          {balances.length > 0 ? (
            <ul>
              {balances.map(([userId, cents]) => (
                <li key={userId} className="flex flex-wrap justify-between gap-x-3">
                  <span className="min-w-0 wrap-anywhere">{nameOf(userId)}</span>
                  <span className="tabular-nums">{balanceText(cents, userId === myId, expense.currency)}</span>
                </li>
              ))}
            </ul>
          ) : <p>No balance change was recorded.</p>}
        </div>
      )}
    </section>
  );
}

/** Amounts in a retained confirmation must follow Demo mode while it is open. */
export function ReplacementSummary({ expense, members, myId, next }: {
  expense: SplitExpenseItem;
  members: SplitGroupMember[];
  myId: string;
  next: Record<string, number>;
}) {
  useAppContext();
  const previous = expense.netByUserId;
  const ids = [...new Set([...Object.keys(previous), ...Object.keys(next)])];
  const changed = ids.filter((id) => (previous[id] ?? 0) !== (next[id] ?? 0));
  return (
    <div className="space-y-3">
      <p className="wrap-anywhere">Saving a new split for <strong>{expense.title}</strong> will replace the imported balances.</p>
      {changed.length ? (
        <table className="w-full table-fixed text-right text-sm tabular-nums wrap-anywhere">
          <caption className="sr-only">Balance changes for this expense</caption>
          <thead><tr className="text-muted-foreground">
            <th className="w-1/4 text-left" scope="col">Member</th>
            <th scope="col">Recorded</th><th scope="col">New split</th>
          </tr></thead>
          <tbody>{changed.map((id) => (
            <tr key={id} className="border-t border-border">
              <th scope="row" className="py-2 text-left font-medium">
                {id === myId ? "You" : members.find((m) => m.userId === id)?.name ?? "Former member"}
              </th>
              <td className="pl-1">{balanceText(previous[id] ?? 0, id === myId, expense.currency)}</td>
              <td className="pl-1 font-medium">{balanceText(next[id] ?? 0, id === myId, expense.currency)}</td>
            </tr>
          ))}</tbody>
        </table>
      ) : <p>The new shares keep everyone’s balance the same.</p>}
    </div>
  );
}
