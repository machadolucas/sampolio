"use client";

import { ControlGroup } from '@/components/ui/page-header';

import { useEffect, useMemo, useState, useId } from "react";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { InputText } from "@/components/ui/input-text";
import { InputNumber } from "@/components/ui/input-number";
import { InputTextarea } from "@/components/ui/input-textarea";
import { Dropdown } from "@/components/ui/dropdown";
import { Calendar } from "@/components/ui/calendar";
import { Panel } from "@/components/ui/panel";
import { AlertBanner } from "@/components/ui/alert-banner";
import { MdSave, MdClose } from "react-icons/md";
import { useToast } from "@/components/providers/toast-provider";
import { createTrip, updateTrip } from "@/lib/actions/trips";
import { tripSchema, type TripFormData } from "@/lib/schemas/trip.schema";
import { generateTripDays, calculatePerDiem } from "@/lib/per-diem-utils";
import {
  buildTripRates,
  perDiemCountryName,
  rateNotice,
  PER_DIEM_COUNTRIES,
  DOMESTIC_COUNTRY_CODE,
} from "@/lib/per-diem-rates";
import { PerDiemBreakdown } from "./per-diem-breakdown";
import { formatCurrency } from "@/lib/constants";
import type { FinancialAccount, Trip, TripRateSnapshot } from "@/types";
import { notifyDataChanged } from "@/lib/hooks/use-data-refresh";
import { useOnOpen } from "@/lib/hooks/use-on-open";

const DESTINATION_OPTIONS = [
  { label: "Finland (domestic)", value: DOMESTIC_COUNTRY_CODE },
  ...PER_DIEM_COUNTRIES.map((c) => ({ label: c.name, value: c.code })),
];

const STATUS_OPTIONS = [
  { label: "Planned", value: "planned" },
  { label: "Completed", value: "completed" },
  { label: "Reimbursed", value: "reimbursed" },
];

/** The editable amounts of one calendar year's rate snapshot. */
function RateFields({
  idPrefix,
  title,
  rates,
  countries,
  onChange,
}: {
  idPrefix: string;
  title?: string;
  rates: TripRateSnapshot;
  /** Foreign countries the trip visits — only these get an editor. */
  countries: string[];
  onChange: (rates: TripRateSnapshot) => void;
}) {
  const field = (key: string, label: string, value: number, apply: (value: number) => TripRateSnapshot) => (
    <div key={key}>
      <label htmlFor={`${idPrefix}-${key}`} className="block text-xs font-medium mb-1">
        {label}
      </label>
      <InputNumber
        inputId={`${idPrefix}-${key}`}
        value={value}
        onValueChange={(e) => onChange(apply(e.value ?? 0))}
        mode="currency"
        currency="EUR"
        locale="fi-FI"
        className="w-full"
      />
    </div>
  );
  return (
    <div>
      {title && <h4 className="mb-2 text-sm font-semibold">{title}</h4>}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {field("domestic-full", "Domestic full", rates.domesticFull, (v) => ({ ...rates, domesticFull: v }))}
        {field("domestic-partial", "Domestic partial", rates.domesticPartial, (v) => ({ ...rates, domesticPartial: v }))}
        {field("default-foreign", "Default foreign", rates.defaultForeign, (v) => ({ ...rates, defaultForeign: v }))}
        {countries.map((code) =>
          field(code, perDiemCountryName(code), rates.countryRates[code] ?? rates.defaultForeign, (v) => ({
            ...rates,
            countryRates: { ...rates.countryRates, [code]: v },
          })),
        )}
      </div>
    </div>
  );
}

// 'YYYY-MM-DDTHH:mm' (local, no timezone) <-> Date, for the shared date picker.
function localDateTimeToDate(value: string | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const [datePart, timePart] = value.split("T");
  const [y, m, d] = datePart.split("-").map(Number);
  const [hh, mi] = timePart.split(":").map(Number);
  return new Date(y, m - 1, d, hh, mi);
}
function dateToLocalDateTime(d: Date | null | undefined): string {
  if (!d) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day}T${hh}:${mi}`;
}

const yearMonthToDate = (ym: string | undefined): Date | null =>
  ym && /^\d{4}-\d{2}$/.test(ym)
    ? new Date(parseInt(ym.slice(0, 4)), parseInt(ym.slice(5, 7)) - 1, 1)
    : null;
const dateToYearMonth = (d: Date | null | undefined): string =>
  d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";

export function TripDialog({
  visible,
  trip,
  accounts,
  initial,
  onHide,
  onSaved,
}: {
  visible: boolean;
  // null → create; set → edit.
  trip: Trip | null;
  accounts: FinancialAccount[];
  // Optional prefill applied on CREATE only (ignored when editing an existing
  // trip). Read once, when the dialog opens.
  initial?: Partial<TripFormData>;
  onHide: () => void;
  // Receives the created/updated trip so callers can act on it (e.g. the budget
  // funding dialog auto-selects a freshly created trip). Callers that don't need
  // it can pass a zero-arg callback.
  onSaved: (trip: Trip) => void;
}) {
  const uid = useId();
  const toast = useToast();
  const [isSaving, setIsSaving] = useState(false);
  const [ratesCollapsed, setRatesCollapsed] = useState(true);
  // A saved trip keeps its rates, and so do amounts typed by hand; only an
  // untouched new trip follows its dates automatically.
  const [ratesLocked, setRatesLocked] = useState(false);
  const [reimbursementMonthTouched, setReimbursementMonthTouched] =
    useState(false);

  const {
    control,
    handleSubmit,
    reset,
    watch,
    getValues,
    setValue,
    formState: { errors, isDirty },
  } = useForm<TripFormData>({
    resolver: zodResolver(tripSchema),
    defaultValues: {
      name: "",
      destinationCountry: DOMESTIC_COUNTRY_CODE,
      startDateTime: "",
      endDateTime: "",
      days: [],
      ...buildTripRates("", ""),
      expectedReimbursementMonth: "",
      linkedAccountId: "",
      status: "planned",
      notes: "",
    },
  });

  useOnOpen(visible, () => {
    reset({
      name: trip?.name ?? initial?.name ?? "",
      destinationCountry:
        trip?.destinationCountry ??
        initial?.destinationCountry ??
        DOMESTIC_COUNTRY_CODE,
      startDateTime: trip?.startDateTime ?? initial?.startDateTime ?? "",
      endDateTime: trip?.endDateTime ?? initial?.endDateTime ?? "",
      days: trip?.days ?? initial?.days ?? [],
      ...(trip
        ? { rates: trip.rates, ratesNextYear: trip.ratesNextYear }
        : initial?.rates
          ? { rates: initial.rates, ratesNextYear: initial.ratesNextYear }
          : buildTripRates(initial?.startDateTime ?? "", initial?.endDateTime ?? "")),
      expectedReimbursementMonth:
        trip?.expectedReimbursementMonth ??
        initial?.expectedReimbursementMonth ??
        "",
      linkedAccountId:
        trip?.linkedAccountId ??
        initial?.linkedAccountId ??
        accounts.find((a) => !a.isArchived)?.id ??
        "",
      status: trip?.status ?? initial?.status ?? "planned",
      notes: trip?.notes ?? initial?.notes ?? "",
    });
    setRatesCollapsed(true);
    setRatesLocked(!!trip || !!initial?.rates);
    // An existing trip's reimbursement month is an explicit user choice — never
    // auto-overwrite it. A prefilled month (e.g. from a budget) is likewise
    // intentional. Only a bare new trip defaults it from the end date.
    setReimbursementMonthTouched(
      !!trip || !!initial?.expectedReimbursementMonth,
    );
  }, trip?.id);

  const startDateTime = watch("startDateTime");
  const endDateTime = watch("endDateTime");
  const destinationCountry = watch("destinationCountry");
  const days = watch("days");
  const rates = watch("rates");
  const ratesNextYear = watch("ratesNextYear");
  const status = watch("status");
  const startYear = (startDateTime || "").slice(0, 4);
  const endYear = (endDateTime || "").slice(0, 4);
  const linkedAccountId = watch("linkedAccountId");

  // Any start/end/destination change regenerates the day list, preserving
  // per-day edits (country/meals/override) that still apply — see
  // `generateTripDays`. Idempotent when nothing relevant actually changed.
  useEffect(() => {
    if (!visible || !startDateTime || !endDateTime) return;
    const regenerated = generateTripDays(
      startDateTime,
      endDateTime,
      destinationCountry,
      getValues("days"),
    );
    setValue("days", regenerated, { shouldValidate: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, startDateTime, endDateTime, destinationCountry]);

  const applyOfficialRates = () => {
    const next = buildTripRates(startDateTime, endDateTime);
    setValue("rates", next.rates);
    setValue("ratesNextYear", next.ratesNextYear);
  };
  const editRates = (key: "rates" | "ratesNextYear", next: TripRateSnapshot) => {
    setRatesLocked(true);
    setValue(key, next);
  };

  // An untouched new trip uses the official amounts of the year(s) it covers.
  useEffect(() => {
    if (!visible || ratesLocked || !startYear) return;
    const next = buildTripRates(startDateTime, endDateTime);
    setValue("rates", next.rates);
    setValue("ratesNextYear", next.ratesNextYear);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, ratesLocked, startYear, endYear]);

  const notice = status === "reimbursed" ? null : rateNotice(startDateTime, endDateTime, rates, ratesNextYear);

  // Default the reimbursement month to the trip's end month until the user
  // picks one explicitly.
  useEffect(() => {
    if (!visible || reimbursementMonthTouched || !endDateTime) return;
    setValue("expectedReimbursementMonth", endDateTime.slice(0, 7));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, endDateTime, reimbursementMonthTouched]);

  const perDiemResult = useMemo(() => {
    if (!startDateTime || !endDateTime || !days || days.length === 0)
      return { days: [], total: 0 };
    return calculatePerDiem({ startDateTime, endDateTime, days, rates, ratesNextYear });
  }, [startDateTime, endDateTime, days, rates, ratesNextYear]);

  // Foreign countries actually used by the current day list — the rate
  // override section only exposes editors for rates the trip could apply.
  const usedForeignCountries = useMemo(() => {
    const codes = new Set(
      (days ?? [])
        .map((d) => d.countryCode)
        .filter((c) => c !== DOMESTIC_COUNTRY_CODE),
    );
    return Array.from(codes).sort();
  }, [days]);

  const updateDay = (
    index: number,
    patch: {
      countryCode?: string;
      freeMeals?: number;
      overrideAmount?: number | null;
    },
  ) => {
    const current = getValues("days");
    const next = current.map((d, i) => {
      if (i !== index) return d;
      const updated = { ...d };
      if (patch.countryCode !== undefined)
        updated.countryCode = patch.countryCode;
      if (patch.freeMeals !== undefined) updated.freeMeals = patch.freeMeals;
      if (patch.overrideAmount !== undefined) {
        if (patch.overrideAmount === null) delete updated.overrideAmount;
        else updated.overrideAmount = patch.overrideAmount;
      }
      return updated;
    });
    setValue("days", next, { shouldValidate: true });
  };

  const accountOptions = accounts
    .filter((a) => !a.isArchived || a.id === trip?.linkedAccountId)
    .map((a) => ({
      label: a.isArchived ? `${a.name} (archived)` : a.name,
      value: a.id,
    }));

  const handleSave = async (data: TripFormData) => {
    setIsSaving(true);
    try {
      const payload = {
        name: data.name,
        destinationCountry: data.destinationCountry,
        startDateTime: data.startDateTime,
        endDateTime: data.endDateTime,
        days: data.days,
        rates: data.rates,
        // Only a trip that crosses New Year keeps a second set of amounts.
        ratesNextYear: data.endDateTime.slice(0, 4) > data.startDateTime.slice(0, 4) ? data.ratesNextYear : undefined,
        linkedAccountId: data.linkedAccountId,
        expectedReimbursementMonth: data.expectedReimbursementMonth,
        status: data.status,
        notes: data.notes || undefined,
      };
      const result = trip
        ? await updateTrip(trip.id, { ...payload, ratesNextYear: payload.ratesNextYear ?? null })
        : await createTrip(payload);
      if (result.success && result.data) {
        toast.success(trip ? "Trip updated" : "Trip created", data.name);
        notifyDataChanged();
        onSaved(result.data);
        onHide();
      } else {
        toast.error("Error", result.error || "Failed to save trip");
      }
    } finally {
      setIsSaving(false);
    }
  };

  const footer = (
    <ControlGroup aria-label="Trip actions" className="justify-end mt-1">
      <Button
        label="Cancel"
        icon={<MdClose />}
        severity="secondary"
        text
        onClick={onHide}
        disabled={isSaving}
      />
      <Button
        label={trip ? "Save" : "Create trip"}
        icon={<MdSave />}
        onClick={handleSubmit(handleSave)}
        loading={isSaving}
      />
    </ControlGroup>
  );

  return (
    <Dialog
      draft={isDirty}
      header={trip ? "Edit trip" : "New trip"}
      visible={visible}
      onHide={onHide}
      footer={footer}
      style={{ width: "44rem" }}
      modal
      closable
      draggable={false}
    >
      <div className="space-y-4 max-h-[70vh] overflow-y-auto pr-1">
        <div>
          <label htmlFor="trip-name" className="block text-sm font-medium mb-1">
            Name
          </label>
          <Controller
            name="name"
            control={control}
            render={({ field }) => (
              <InputText
                id="trip-name"
                aria-invalid={!!errors.name}
                aria-describedby={errors.name ? "trip-name-error" : undefined}
                value={field.value}
                onChange={(e) => field.onChange(e.target.value)}
                className="w-full"
                placeholder="e.g. Berlin conference"
              />
            )}
          />
          {errors.name && (
            <small id="trip-name-error" className="text-[var(--destructive)]">
              {errors.name.message}
            </small>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="trip-destination"
              className="block text-sm font-medium mb-1"
            >
              Destination
            </label>
            <Controller
              name="destinationCountry"
              control={control}
              render={({ field }) => (
                <Dropdown
                  inputId="trip-destination"
                  value={field.value}
                  onChange={(e) => field.onChange(e.value)}
                  options={DESTINATION_OPTIONS}
                  filter
                  className="w-full"
                />
              )}
            />
          </div>
          <div>
            <label
              htmlFor="trip-account"
              className="block text-sm font-medium mb-1"
            >
              Reimburse to account
            </label>
            <Controller
              name="linkedAccountId"
              control={control}
              render={({ field }) => (
                <Dropdown
                  inputId="trip-account"
                  aria-invalid={!!errors.linkedAccountId}
                  aria-describedby={
                    errors.linkedAccountId ? "trip-account-error" : undefined
                  }
                  value={field.value || null}
                  onChange={(e) => field.onChange(e.value ?? "")}
                  options={accountOptions}
                  placeholder="Select an account"
                  className="w-full"
                />
              )}
            />
            {errors.linkedAccountId && (
              <small
                id="trip-account-error"
                className="text-[var(--destructive)]"
              >
                {errors.linkedAccountId.message}
              </small>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="trip-start"
              className="block text-sm font-medium mb-1"
            >
              Departure
            </label>
            <Controller
              name="startDateTime"
              control={control}
              render={({ field }) => (
                <Calendar
                  inputId="trip-start"
                  aria-invalid={!!errors.startDateTime}
                  aria-describedby={
                    errors.startDateTime ? "trip-start-error" : undefined
                  }
                  value={localDateTimeToDate(field.value)}
                  onChange={(e) =>
                    field.onChange(dateToLocalDateTime(e.value as Date | null))
                  }
                  showTime
                  hourFormat="24"
                  dateFormat="dd/mm/yy"
                  className="w-full"
                  showButtonBar
                />
              )}
            />
            {errors.startDateTime && (
              <small
                id="trip-start-error"
                className="text-[var(--destructive)]"
              >
                {errors.startDateTime.message}
              </small>
            )}
          </div>
          <div>
            <label
              htmlFor="trip-end"
              className="block text-sm font-medium mb-1"
            >
              Return
            </label>
            <Controller
              name="endDateTime"
              control={control}
              render={({ field }) => (
                <Calendar
                  inputId="trip-end"
                  aria-invalid={!!errors.endDateTime}
                  aria-describedby={
                    errors.endDateTime ? "trip-end-error" : undefined
                  }
                  value={localDateTimeToDate(field.value)}
                  onChange={(e) =>
                    field.onChange(dateToLocalDateTime(e.value as Date | null))
                  }
                  showTime
                  hourFormat="24"
                  dateFormat="dd/mm/yy"
                  className="w-full"
                  showButtonBar
                />
              )}
            />
            {errors.endDateTime && (
              <small id="trip-end-error" className="text-[var(--destructive)]">
                {errors.endDateTime.message}
              </small>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="trip-reimbursement-month"
              className="block text-sm font-medium mb-1"
            >
              Expected reimbursement
            </label>
            <Controller
              name="expectedReimbursementMonth"
              control={control}
              render={({ field }) => (
                <Calendar
                  inputId="trip-reimbursement-month"
                  aria-invalid={!!errors.expectedReimbursementMonth}
                  aria-describedby={
                    errors.expectedReimbursementMonth
                      ? "trip-reimbursement-month-error"
                      : undefined
                  }
                  value={yearMonthToDate(field.value)}
                  onChange={(e) => {
                    setReimbursementMonthTouched(true);
                    field.onChange(dateToYearMonth(e.value as Date | null));
                  }}
                  view="month"
                  dateFormat="mm/yy"
                  className="w-full"
                  showButtonBar
                />
              )}
            />
            {errors.expectedReimbursementMonth && (
              <small
                id="trip-reimbursement-month-error"
                className="text-[var(--destructive)]"
              >
                {errors.expectedReimbursementMonth.message}
              </small>
            )}
          </div>
          <div>
            <label
              htmlFor="trip-status"
              className="block text-sm font-medium mb-1"
            >
              Status
            </label>
            <Controller
              name="status"
              control={control}
              render={({ field }) => (
                <Dropdown
                  inputId="trip-status"
                  value={field.value}
                  onChange={(e) => field.onChange(e.value)}
                  options={STATUS_OPTIONS}
                  className="w-full"
                />
              )}
            />
          </div>
        </div>

        <div>
          <label
            htmlFor="trip-notes"
            className="block text-sm font-medium mb-1"
          >
            Notes <span className="text-muted-foreground">(optional)</span>
          </label>
          <Controller
            name="notes"
            control={control}
            render={({ field }) => (
              <InputTextarea
                id="trip-notes"
                value={field.value ?? ""}
                onChange={(e) => field.onChange(e.target.value)}
                className="w-full"
                rows={2}
                autoResize
              />
            )}
          />
        </div>

        {notice && (
          <AlertBanner
            severity="warn"
            action={
              notice.kind === "other-year"
                ? { label: `Use ${notice.year} rates`, onClick: applyOfficialRates }
                : undefined
            }
          >
            {notice.kind === "other-year"
              ? `This trip has days in ${notice.year} but uses ${notice.usedYear} amounts.`
              : `Vero's ${notice.year} amounts aren't in the app yet, so this uses ${notice.usedYear}. Check them before you claim.`}
          </AlertBanner>
        )}

        <Panel
          header="Per-diem rates"
          toggleable
          collapsed={ratesCollapsed}
          onToggle={(e) => setRatesCollapsed(e.value)}
        >
          <p className="text-xs text-muted-foreground mb-3">
            Prefilled from Vero&apos;s official amounts for the year of the
            trip. Edit only if this trip should use a different amount.
          </p>
          <RateFields
            idPrefix={`${uid}-rates`}
            title={ratesNextYear ? `Days in ${startYear}` : undefined}
            rates={rates}
            countries={usedForeignCountries}
            onChange={(next) => editRates("rates", next)}
          />
          {ratesNextYear && (
            <div className="mt-4">
              <RateFields
                idPrefix={`${uid}-rates-next`}
                title={`Days in ${Number(startYear) + 1}`}
                rates={ratesNextYear}
                countries={usedForeignCountries}
                onChange={(next) => editRates("ratesNextYear", next)}
              />
            </div>
          )}
        </Panel>

        <div>
          <h4 className="text-sm font-semibold mb-2">Days</h4>
          {!days || days.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Set departure and return date/time to build the day list.
            </p>
          ) : (
            <div className="space-y-2">
              {days.map((d, index) => (
                <div
                  key={d.date + index}
                  className="rounded-xl border border-black/10 dark:border-white/10 p-3"
                >
                  {/* Row 1: date + country + computed amount. Row 2: meals + override.
                      Grid (not a single flex row) so nothing overflows at any dialog width. */}
                  <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2">
                    <span className="text-sm font-medium tabular-nums">
                      {d.date}
                    </span>
                    <Dropdown
                      value={d.countryCode}
                      onChange={(e) => {
                        if (e.value !== null)
                          updateDay(index, { countryCode: e.value });
                      }}
                      options={DESTINATION_OPTIONS}
                      filter
                      className="w-full min-w-0"
                      aria-label="Country"
                    />
                    <span className="text-sm font-semibold tabular-nums text-right">
                      {perDiemResult.days[index]
                        ? formatCurrency(
                            perDiemResult.days[index].amount,
                            "EUR",
                          )
                        : "–"}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    <div className="min-w-0">
                      <label
                        htmlFor={`${uid}-free-meals-${index}`}
                        className="block text-xs text-muted-foreground mb-1"
                      >
                        Free meals
                      </label>
                      <InputNumber
                        inputId={`${uid}-free-meals-${index}`}
                        value={d.freeMeals}
                        onValueChange={(e) =>
                          updateDay(index, { freeMeals: e.value ?? 0 })
                        }
                        min={0}
                        max={10}
                        showButtons
                        className="w-full"
                        inputClassName="w-full"
                      />
                    </div>
                    <div className="min-w-0">
                      <label
                        htmlFor={`${uid}-override-amount-${index}`}
                        className="block text-xs text-muted-foreground mb-1"
                      >
                        Override amount
                      </label>
                      <InputNumber
                        inputId={`${uid}-override-amount-${index}`}
                        value={d.overrideAmount ?? null}
                        onValueChange={(e) =>
                          updateDay(index, { overrideAmount: e.value ?? null })
                        }
                        mode="currency"
                        currency="EUR"
                        locale="fi-FI"
                        placeholder="auto"
                        className="w-full"
                        inputClassName="w-full"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <h4 className="text-sm font-semibold mb-2">Per-diem breakdown</h4>
          <PerDiemBreakdown result={perDiemResult} />
        </div>

        {!linkedAccountId && (
          <p className="text-xs text-muted-foreground">
            Once an account is selected, the per-diem total is added to that
            account&apos;s cashflow as expected income in the reimbursement
            month — until the trip is marked reimbursed.
          </p>
        )}
      </div>
    </Dialog>
  );
}
