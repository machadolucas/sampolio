'use client';

import { useId, useState } from 'react';
import { parseISO } from 'date-fns';
import { ListFilter, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Calendar, localDateValue } from '@/components/ui/date-picker';
import { IconField } from '@/components/ui/icon-field';
import { InputIcon } from '@/components/ui/input-icon';
import { InputNumber } from '@/components/ui/input-number';
import { InputText } from '@/components/ui/input-text';
import { MaterialToolbar } from '@/components/ui/page-header';
import { SelectButton } from '@/components/ui/select-button';
import { EMPTY_TRANSACTION_FILTERS, hasTransactionFilters, type TransactionFilters } from '@/lib/transaction-search';

const DIRECTIONS = [
  { label: 'All', value: 'all' },
  { label: 'Money out', value: 'out' },
  { label: 'Money in', value: 'in' },
] as const;

/** Search box plus date, amount and in/out filters for bank transactions. */
export function TransactionToolbar({
  filters,
  onChange,
  matches,
  total,
}: {
  filters: TransactionFilters;
  onChange: (filters: TransactionFilters) => void;
  matches: number;
  total: number;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<TransactionFilters>) => onChange({ ...filters, ...patch });
  const extra = [filters.from || filters.to, filters.min !== null || filters.max !== null, filters.direction !== 'all'].filter(Boolean).length;
  const reversed = !!filters.from && !!filters.to && filters.from > filters.to;
  const date = (value: string) => (value ? parseISO(value) : null);

  return (
    <MaterialToolbar aria-label="Transaction search" className="mb-3">
      <div className="flex w-full min-w-0 items-center gap-2">
        <IconField iconPosition="left" className="min-w-0 flex-1">
          <InputIcon>
            <Search size={16} />
          </InputIcon>
          <InputText
            value={filters.query}
            onChange={(e) => set({ query: e.target.value })}
            placeholder="Shop, message or amount"
            // Reserve room for the icon and keep mobile inputs at 16px to avoid iOS zoom.
            className="w-full !pl-10 !text-base lg:!text-sm"
            aria-label="Search transactions"
          />
        </IconField>
        <Button
          type="button"
          icon={<ListFilter size={17} />}
          label={extra > 0 ? `Filters (${extra})` : 'Filters'}
          outlined
          aria-expanded={open}
          aria-controls={`${id}-filters`}
          onClick={() => setOpen((o) => !o)}
        />
      </div>
      <div id={`${id}-filters`} hidden={!open} className="w-full">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="min-w-0">
            <label htmlFor={`${id}-from`} className="mb-1 block text-sm font-medium">From</label>
            <Calendar inputId={`${id}-from`} className="w-full" value={date(filters.from)} onChange={({ value }) => set({ from: value ? localDateValue(value) : '' })} />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-to`} className="mb-1 block text-sm font-medium">To</label>
            <Calendar inputId={`${id}-to`} className="w-full" value={date(filters.to)} onChange={({ value }) => set({ to: value ? localDateValue(value) : '' })} />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-min`} className="mb-1 block text-sm font-medium">At least</label>
            <InputNumber inputId={`${id}-min`} className="w-full" value={filters.min} min={0} maxFractionDigits={2} placeholder="0" onValueChange={({ value }) => set({ min: value ?? null })} />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-max`} className="mb-1 block text-sm font-medium">At most</label>
            <InputNumber inputId={`${id}-max`} className="w-full" value={filters.max} min={0} maxFractionDigits={2} placeholder="Any" onValueChange={({ value }) => set({ max: value ?? null })} />
          </div>
        </div>
        <SelectButton
          aria-label="Money in or out"
          className="mt-3"
          value={filters.direction}
          options={DIRECTIONS}
          allowEmpty={false}
          onChange={({ value }) => { if (value) set({ direction: value as TransactionFilters['direction'] }); }}
        />
        {reversed && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">The first date is after the last one.</p>}
      </div>
      {hasTransactionFilters(filters) && (
        <div className="flex w-full items-center justify-between gap-2">
          <p role="status" className="text-xs text-muted-foreground">
            {matches} of {total} transactions match
          </p>
          <Button type="button" label="Clear" text size="small" onClick={() => onChange(EMPTY_TRANSACTION_FILTERS)} />
        </div>
      )}
    </MaterialToolbar>
  );
}
