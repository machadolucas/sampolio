'use client';

import { useId, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { MdCheck } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { useDialogDraft } from '@/components/ui/dialog';
import { Dropdown } from '@/components/ui/dropdown';
import { InputNumber } from '@/components/ui/input-number';
import { InputSwitch } from '@/components/ui/input-switch';
import { InputText } from '@/components/ui/input-text';
import { deleteRecurringItemOccurrenceOverride, upsertRecurringItemOccurrenceOverride } from '@/lib/actions/planned';
import { resolveItemCategories, type CategoryPreferences } from '@/lib/category-utils';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import {
  occurrenceOverrideSchema,
  toOccurrenceOverridePayload,
  type OccurrenceOverrideFormData,
} from '@/lib/schemas/occurrence-override.schema';
import type { ApiResponse, Currency, PlannedItem, RecurringItem, YearMonth } from '@/types';

/** One month of a repeating item: a different amount, or skipped altogether. */
export function OccurrenceForm({
  item,
  yearMonth,
  override,
  categoryPrefs,
  currency,
  onDone,
  onCancel,
}: {
  item: RecurringItem;
  yearMonth: YearMonth;
  /** What this month already has instead of the usual, if anything. */
  override?: PlannedItem;
  categoryPrefs?: CategoryPreferences;
  currency: Currency;
  onDone: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const month = formatYearMonth(yearMonth);
  const { control, handleSubmit, watch, formState: { errors, isDirty } } = useForm<OccurrenceOverrideFormData>({
    resolver: zodResolver(occurrenceOverrideSchema),
    defaultValues: {
      name: override?.name ?? item.name,
      amount: override?.amount ?? item.amount,
      category: override?.category ?? item.category ?? '',
      skipOccurrence: override?.skipOccurrence ?? false,
    },
  });
  useDialogDraft(isDirty);
  const skip = watch('skipOccurrence');

  const run = async (request: () => Promise<ApiResponse<unknown>>, done: string) => {
    setSaving(true);
    const res = await request().catch(() => null);
    setSaving(false);
    if (!res?.success) {
      toast.error("Couldn't save", res?.error ?? 'Check your connection and try again.');
      return;
    }
    toast.success(done);
    onDone();
  };
  const save = handleSubmit((data) => {
    const payload = toOccurrenceOverridePayload(data);
    return run(
      () => upsertRecurringItemOccurrenceOverride(item.accountId, item.id, yearMonth, payload),
      payload.skipOccurrence ? `${item.name} is skipped in ${month}` : `${month} is changed`,
    );
  });
  const onSubmit = useFormSubmit(() => save(), { disabled: saving });

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <div className="flex min-h-11 items-center justify-between gap-3 rounded-lg bg-muted p-3">
        <label htmlFor={`${id}-skip`} className="text-sm font-medium">Skip it in {month}</label>
        <Controller
          name="skipOccurrence"
          control={control}
          render={({ field }) => <InputSwitch inputId={`${id}-skip`} checked={field.value} onChange={(e) => field.onChange(e.value)} />}
        />
      </div>
      {!skip && (
        <>
          <div>
            <label htmlFor={`${id}-amount`} className="text-sm font-medium">Amount in {month}</label>
            <Controller
              name="amount"
              control={control}
              render={({ field }) => (
                <InputNumber
                  inputId={`${id}-amount`}
                  aria-invalid={!!errors.amount}
                  value={field.value}
                  onValueChange={(e) => field.onChange(e.value ?? 0)}
                  mode="currency"
                  currency={currency}
                  locale="fi-FI"
                  className="w-full"
                />
              )}
            />
            {errors.amount && <small role="alert" className="text-red-500">{errors.amount.message}</small>}
            <small className="mt-1 block text-muted-foreground">Usually {formatCurrency(item.amount, currency)}.</small>
          </div>
          <div>
            <label htmlFor={`${id}-name`} className="text-sm font-medium">Name</label>
            <Controller
              name="name"
              control={control}
              render={({ field }) => (
                <InputText id={`${id}-name`} aria-invalid={!!errors.name} value={field.value} onChange={(e) => field.onChange(e.target.value)} className="w-full" />
              )}
            />
            {errors.name && <small role="alert" className="text-red-500">{errors.name.message}</small>}
          </div>
          <div>
            <label htmlFor={`${id}-category`} className="text-sm font-medium">Category</label>
            <Controller
              name="category"
              control={control}
              render={({ field }) => (
                <Dropdown
                  inputId={`${id}-category`}
                  value={field.value}
                  onChange={(e) => field.onChange(e.value ?? '')}
                  options={[
                    { value: '', label: item.category ? `As usual (${item.category})` : 'None' },
                    ...resolveItemCategories(categoryPrefs, field.value).map((c) => ({ value: c, label: c })),
                  ]}
                  className="w-full"
                />
              )}
            />
          </div>
        </>
      )}
      <div className="flex flex-wrap justify-between gap-2 pt-2">
        <div>
          {override && (
            <Button
              label="Back to usual"
              text
              severity="secondary"
              disabled={saving}
              onClick={() => void run(
                () => deleteRecurringItemOccurrenceOverride(item.accountId, item.id, yearMonth),
                `${month} is back to usual`,
              )}
            />
          )}
        </div>
        <div className="flex gap-2">
          <Button label="Cancel" severity="secondary" outlined onClick={onCancel} disabled={saving} />
          <Button type="submit" label="Save" icon={<MdCheck />} loading={saving} />
        </div>
      </div>
    </form>
  );
}
