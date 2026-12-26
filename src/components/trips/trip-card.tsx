"use client";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import {
  MdFlightTakeoff,
  MdEdit,
  MdDelete,
  MdCheckCircle,
  MdPaid,
} from "react-icons/md";
import { formatCurrency, formatYearMonth } from "@/lib/constants";
import { perDiemCountryName, rateNotice } from "@/lib/per-diem-rates";
import { calculatePerDiem, computeTripHours } from "@/lib/per-diem-utils";
import type { Trip, TripStatus } from "@/types";

const STATUS_TAG: Record<
  TripStatus,
  { value: string; severity: "info" | "warning" | "success" }
> = {
  planned: { value: "Planned", severity: "info" },
  completed: { value: "Completed", severity: "warning" },
  reimbursed: { value: "Reimbursed", severity: "success" },
};

function formatDateTime(value: string): string {
  const [datePart, timePart] = value.split("T");
  const [y, m, d] = datePart.split("-");
  return `${d}.${m}.${y} ${timePart}`;
}

function formatDuration(startDateTime: string, endDateTime: string): string {
  const { fullDays, remainderHours } = computeTripHours(startDateTime, endDateTime);
  const remaining = Math.round(remainderHours * 60);
  const hours = Math.floor(remaining / 60);
  const minutes = remaining % 60;
  const parts: string[] = [];
  if (fullDays) parts.push(`${fullDays} day${fullDays > 1 ? "s" : ""}`);
  if (hours) parts.push(`${hours} h`);
  if (minutes) parts.push(`${minutes} min`);
  return parts.join(" ") || "–";
}

export function TripCard({
  trip,
  linkedAccountName,
  fundedByBudgetName,
  onEdit,
  onDelete,
  onAdvanceStatus,
}: {
  trip: Trip;
  linkedAccountName?: string;
  /** Set when this trip's per diem funds a budget — shown as a "Funds: …" tag. */
  fundedByBudgetName?: string;
  onEdit: () => void;
  onDelete: () => void;
  onAdvanceStatus: (nextStatus: TripStatus) => void;
}) {
  const tag = STATUS_TAG[trip.status];
  const total = calculatePerDiem(trip).total;
  // A reimbursed trip was paid with the rates it was claimed with.
  const notice =
    trip.status === "reimbursed"
      ? null
      : rateNotice(trip.startDateTime, trip.endDateTime, trip.rates, trip.ratesNextYear);

  return (
    <div
      data-highlight-id={trip.id}
      role="group"
      aria-label={trip.name}
      tabIndex={-1}
      className={`min-w-0 rounded-xl border p-4 transition-colors [overflow-wrap:anywhere] ${
        "border-border bg-card"
      } ${trip.status === "reimbursed" ? "text-muted-foreground" : ""}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <MdFlightTakeoff
            size={20}
            className="text-muted-foreground shrink-0"
          />
          <h3 className="text-base font-semibold">{trip.name}</h3>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <Tag value={tag.value} severity={tag.severity} />
          {fundedByBudgetName && (
            <Tag
              severity="info"
              value={`Funds: ${fundedByBudgetName}`}
              className="!max-w-[10rem] truncate"
            />
          )}
        </div>
      </div>

      <p className="text-sm text-muted-foreground mt-1.5">
        {perDiemCountryName(trip.destinationCountry)}
      </p>
      <p className="text-sm text-muted-foreground mt-1">
        {formatDateTime(trip.startDateTime)} &rarr;{" "}
        {formatDateTime(trip.endDateTime)}
      </p>
      <p className="text-xs text-muted-foreground mt-0.5">
        {formatDuration(trip.startDateTime, trip.endDateTime)}
      </p>

      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-sm text-muted-foreground">Per diem total</span>
        <span className="text-xl font-bold">
          {formatCurrency(total, "EUR")}
        </span>
      </div>
      {notice && (
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
          {notice.kind === "other-year"
            ? `Uses ${notice.usedYear} rates. Edit the trip to use the ${notice.year} ones.`
            : `Estimated with ${notice.usedYear} rates; the ${notice.year} ones aren't in the app yet.`}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 mt-2 text-xs text-muted-foreground">
        {linkedAccountName && <span>To {linkedAccountName}</span>}
        <span>
          {trip.status === "reimbursed" ? "Originally expected" : "Expected reimbursement"}{" "}
          {formatYearMonth(trip.expectedReimbursementMonth)}
        </span>
      </div>

      {trip.notes && (
        <p className="text-sm text-muted-foreground mt-2 line-clamp-2">
          {trip.notes}
        </p>
      )}

      <div className="flex items-center justify-between gap-2 mt-3">
        <div>
          {trip.status === "planned" && (
            <Button
              label="Mark completed"
              icon={<MdCheckCircle />}
              text
              size="small"
              onClick={() => onAdvanceStatus("completed")}
            />
          )}
          {trip.status === "completed" && (
            <Button
              label="Mark reimbursed"
              icon={<MdPaid />}
              text
              size="small"
              severity="success"
              onClick={() => onAdvanceStatus("reimbursed")}
            />
          )}
        </div>
        <div className="flex gap-1">
          <Button
            icon={<MdEdit />}
            text
            rounded
            size="small"
            severity="secondary"
            aria-label="Edit trip"
            onClick={onEdit}
          />
          <Button
            icon={<MdDelete />}
            text
            rounded
            size="small"
            severity="danger"
            aria-label="Delete trip"
            onClick={onDelete}
          />
        </div>
      </div>

      {trip.status === "completed" && (
        <p className="text-xs text-muted-foreground mt-2">
          Marking this reimbursed stops it from showing up as expected income on
          Cashflow.
        </p>
      )}
    </div>
  );
}
