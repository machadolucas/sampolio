"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { endOfMonth, format, parseISO } from "date-fns";
import { useEffect, useId, useTransition } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { MonthPicker } from "@/components/ui/date-picker";
import { InputText } from "@/components/ui/input-text";
import { formatDate, formatYearMonth } from "@/lib/constants";
import { isYearMonth } from "@/lib/safe-id";
import {
  cardStatementCloseOverrideSchema,
  type CardStatementCloseOverrideInput,
} from "@/lib/schemas/bank.schema";

export function CardStatementCloseSettings({
  overrides,
  onSave,
}: {
  overrides: Record<string, string> | undefined;
  onSave: (data: CardStatementCloseOverrideInput) => Promise<boolean>;
}) {
  const id = useId();
  const { control, register, handleSubmit, reset, resetField, formState } =
    useForm<CardStatementCloseOverrideInput>({
      resolver: zodResolver(cardStatementCloseOverrideSchema),
      defaultValues: { month: format(new Date(), "yyyy-MM"), closeDate: null },
    });
  const { errors, dirtyFields, isSubmitting } = formState;
  const [isClearing, startClearing] = useTransition();
  const busy = isSubmitting || isClearing;
  const month = useWatch({ control, name: "month" });
  const closeDate = useWatch({ control, name: "closeDate" });
  const savedDate = overrides?.[month] ?? null;
  const savedEntries = Object.entries(overrides ?? {}).sort(([a], [b]) => b.localeCompare(a));
  const monthStart = isYearMonth(month) ? `${month}-01` : undefined;
  const monthEnd = monthStart ? format(endOfMonth(parseISO(monthStart)), "yyyy-MM-dd") : undefined;

  useEffect(() => {
    if (!dirtyFields.closeDate) resetField("closeDate", { defaultValue: savedDate });
  }, [dirtyFields.closeDate, resetField, savedDate]);

  const chooseMonth = (next: string) => reset({ month: next, closeDate: overrides?.[next] ?? null });

  const save = handleSubmit(async (values) => {
    if (values.closeDate === null) return;
    if (await onSave(values)) reset(values);
  });

  const clear = () => startClearing(async () => {
    const values = { month, closeDate: null };
    if (await onSave(values)) reset(values);
  });

  return (
    <details className="min-w-0 rounded-md border border-border px-3">
      <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">
        Statement closing dates
      </summary>
      <form onSubmit={save} noValidate className="space-y-3 pb-3">
        <p className="text-sm text-muted-foreground">
          Enter the date shown on your statement when it differs from the usual closing day.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-month`} className="block text-sm font-medium">Statement month</label>
            <Controller
              control={control}
              name="month"
              render={({ field }) => (
                <MonthPicker
                  id={`${id}-month`}
                  value={field.value || null}
                  onValueChange={(value) => chooseMonth(value ?? "")}
                  disabled={busy}
                  className="w-full min-w-0"
                />
              )}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-date`} className="block text-sm font-medium">Closing date</label>
            <InputText
              {...register("closeDate", { setValueAs: (value: string) => value || null })}
              id={`${id}-date`}
              type="date"
              className="w-full min-w-0"
              min={monthStart}
              max={monthEnd}
              disabled={!monthStart || busy}
              aria-invalid={!!errors.closeDate}
              aria-describedby={errors.closeDate ? `${id}-error` : undefined}
            />
            {errors.closeDate && <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{errors.closeDate.message}</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" label="Save closing date" loading={isSubmitting} disabled={isClearing || !closeDate || closeDate === savedDate} />
          {savedDate && <Button label="Use usual closing day" outlined loading={isClearing} disabled={isSubmitting} onClick={clear} />}
        </div>
        {savedEntries.length > 0 && (
          <ul aria-label="Saved statement closing dates" className="flex flex-wrap gap-2">
            {savedEntries.map(([savedMonth, savedCloseDate]) => (
              <li key={savedMonth}>
                <Button
                  outlined
                  size="small"
                  label={formatDate(savedCloseDate)}
                  aria-label={`Edit closing date for ${formatYearMonth(savedMonth)}`}
                  aria-pressed={month === savedMonth}
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => chooseMonth(savedMonth)}
                />
              </li>
            ))}
          </ul>
        )}
      </form>
    </details>
  );
}
