'use client';

import { useId, useRef, useState } from 'react';
import { parseISO } from 'date-fns';
import { CalendarDays, Layers2, ListFilter, Search, Tag, UserRound, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Calendar, localDateValue } from '@/components/ui/date-picker';
import { Dialog } from '@/components/ui/dialog';
import { Dropdown } from '@/components/ui/dropdown';
import { IconField } from '@/components/ui/icon-field';
import { InputIcon } from '@/components/ui/input-icon';
import { InputText } from '@/components/ui/input-text';
import { MaterialToolbar } from '@/components/ui/page-header';
import { SelectButton } from '@/components/ui/select-button';
import { formatDate } from '@/lib/constants';
import { EMPTY_SPLIT_HISTORY_FILTERS, type SplitHistoryFilters } from '@/lib/split-history-search';
import type { SplitGroupMember } from '@/types';

const dateOptions = [
  { label: 'Any time', value: 'all' },
  { label: 'This month', value: 'this-month' },
  { label: 'Last month', value: 'last-month' },
  { label: 'Custom range', value: 'custom' },
] as const;

const kindOptions = [
  { label: 'All', value: 'all' },
  { label: 'Expenses', value: 'expense' },
  { label: 'Payments', value: 'payment' },
] as const;

function describeDate(filters: SplitHistoryFilters) {
  if (filters.date !== 'custom')
    return dateOptions.find((option) => option.value === filters.date)?.label;
  if (!filters.from) return `Through ${formatDate(filters.to)}`;
  if (!filters.to) return `From ${formatDate(filters.from)}`;
  if (filters.from === filters.to) return formatDate(filters.from);
  return `${formatDate(filters.from)} – ${formatDate(filters.to)}`;
}

type View = 'expenses' | 'activity';

interface Props {
  view: View;
  onViewChange: (view: View) => void;
  query: string;
  onQueryChange: (query: string) => void;
  filters: SplitHistoryFilters;
  onFiltersChange: (filters: SplitHistoryFilters) => void;
  onOpenFilters: () => void;
  historyStatus: 'idle' | 'loading' | 'ready' | 'error';
  onRetryHistory: () => void;
  categories: string[];
  members: SplitGroupMember[];
  matchCount: number | null;
}

export function SplitHistoryToolbar({
  view,
  onViewChange,
  query,
  onQueryChange,
  filters,
  onFiltersChange,
  onOpenFilters,
  historyStatus,
  onRetryHistory,
  categories,
  members,
  matchCount,
}: Props) {
  const prefix = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const filtersRef = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<SplitHistoryFilters | null>(null);
  const availableCategories =
    draft?.category && !categories.includes(draft.category)
      ? [...categories, draft.category]
      : categories;
  const customRange = draft?.date === 'custom';
  const reversed = Boolean(customRange && draft.from && draft.to && draft.from > draft.to);
  const missingDates = customRange && !draft.from && !draft.to;
  const chips = [
    {
      key: 'date',
      icon: CalendarDays,
      label: 'Date',
      value: filters.date !== 'all' && describeDate(filters),
      reset: { date: 'all', from: '', to: '' },
    },
    {
      key: 'category',
      icon: Tag,
      label: 'Category',
      value: filters.category,
      reset: { category: '' },
    },
    {
      key: 'person',
      icon: UserRound,
      label: 'Person',
      value:
        filters.person &&
        (members.find((m) => m.userId === filters.person)?.name ?? 'Group member'),
      reset: { person: '' },
    },
    {
      key: 'kind',
      icon: Layers2,
      label: 'Type',
      value:
        filters.kind !== 'all' &&
        kindOptions.find((option) => option.value === filters.kind)?.label,
      reset: { kind: 'all' },
    },
  ] as const;
  const activeChips = chips.filter((chip) => chip.value);
  const active = Boolean(query.trim() || activeChips.length);

  return (
    <>
      <MaterialToolbar
        aria-label="Split group view"
        className="mb-4 flex-col items-stretch gap-2.5 p-3 lg:px-4"
      >
        <div className="flex min-w-0 flex-col items-stretch gap-2.5 lg:flex-row lg:items-center lg:gap-4">
          <SelectButton<View>
            value={view}
            options={[
              { label: 'Expenses', value: 'expenses' },
              { label: 'Activity', value: 'activity' },
            ]}
            onChange={({ value }) => {
              if (value) onViewChange(value);
            }}
            allowEmpty={false}
            aria-label="Group history view"
            className="shrink-0 [&_button]:flex-1"
          />
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <IconField className="min-w-0 flex-1">
              <InputIcon className="text-muted-foreground">
                <Search size={17} />
              </InputIcon>
              <InputText
                ref={searchRef}
                type="text"
                aria-label="Search group history"
                aria-describedby={`${prefix}-search-help`}
                placeholder="Search history…"
                title="Search titles, notes, categories, people or amounts"
                className="w-full !pl-10 !pr-11 !text-base lg:!text-sm"
                value={query}
                onChange={(event) => onQueryChange(event.target.value)}
              />
              <span id={`${prefix}-search-help`} className="sr-only">
                Search titles, notes, categories, people or amounts.
              </span>
              {query && (
                <Button
                  text
                  size="icon"
                  className="absolute inset-y-0 right-0"
                  aria-label="Clear search"
                  icon={<X />}
                  onClick={() => {
                    onQueryChange('');
                    searchRef.current?.focus();
                  }}
                />
              )}
            </IconField>
            <Button
              ref={filtersRef}
              outlined
              icon={<ListFilter />}
              aria-haspopup="dialog"
              aria-expanded={draft !== null}
              aria-controls={draft ? `${prefix}-dialog` : undefined}
              onClick={(event) => {
                // Give the controlled Dialog a stable focus-return target on touch browsers too.
                event.currentTarget.focus({ preventScroll: true });
                setDraft(filters);
                onOpenFilters();
              }}
            >
              Filters
              {activeChips.length > 0 && (
                <span className="rounded-full bg-primary px-1.5 text-xs tabular-nums text-primary-foreground">
                  {activeChips.length}
                </span>
              )}
            </Button>
          </div>
        </div>
        {active && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-1.5">
            {activeChips.map(({ key, icon: Icon, label, value, reset }) => (
              <Button
                key={key}
                size="small"
                variant="secondary"
                className="max-w-full"
                aria-label={`Remove ${label.toLowerCase()} filter`}
                aria-description={String(value)}
                onClick={() => {
                  onFiltersChange({ ...filters, ...reset });
                  filtersRef.current?.focus();
                }}
              >
                <Icon size={14} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{value}</span>
                <X size={14} className="shrink-0" aria-hidden="true" />
              </Button>
            ))}
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="mr-auto text-sm text-muted-foreground"
            >
              {matchCount !== null && `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`}
            </span>
            <Button
              text
              size="small"
              label="Clear all"
              onClick={() => {
                onFiltersChange(EMPTY_SPLIT_HISTORY_FILTERS);
                onQueryChange('');
                searchRef.current?.focus();
              }}
            />
          </div>
        )}
      </MaterialToolbar>
      <Dialog
        id={`${prefix}-dialog`}
        header="Filter group history"
        visible={draft !== null}
        onHide={() => setDraft(null)}
        dismissableMask
        footer={
          <>
            <Button text label="Cancel" onClick={() => setDraft(null)} />
            <Button
              type="submit"
              form={`${prefix}-form`}
              label="Apply"
              disabled={!!(missingDates || reversed)}
            />
          </>
        }
      >
        {draft && (
          <form
            id={`${prefix}-form`}
            className="flex flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (missingDates || reversed) return;
              onFiltersChange(customRange ? draft : { ...draft, from: '', to: '' });
              setDraft(null);
            }}
          >
            <div className="grid gap-1.5">
              <label htmlFor={`${prefix}-date`} className="text-sm font-semibold">
                Date
              </label>
              <Dropdown<SplitHistoryFilters['date']>
                inputId={`${prefix}-date`}
                options={dateOptions}
                value={draft.date}
                onChange={({ value }) => {
                  if (value) setDraft({ ...draft, date: value });
                }}
              />
              {customRange && (
                <div className="grid gap-3 pt-1 sm:grid-cols-2">
                  <p className="text-sm text-muted-foreground sm:col-span-2">
                    Enter a start date, an end date, or both.
                  </p>
                  {(['from', 'to'] as const).map((bound) => (
                    <div key={bound} className="grid min-w-0 gap-1.5">
                      <label htmlFor={`${prefix}-${bound}`} className="text-sm font-medium">
                        {bound === 'from' ? 'From' : 'Through'}
                      </label>
                      <Calendar
                        inputId={`${prefix}-${bound}`}
                        value={draft[bound] ? parseISO(draft[bound]) : null}
                        onChange={({ value }) =>
                          setDraft({ ...draft, [bound]: value ? localDateValue(value) : '' })
                        }
                        aria-invalid={reversed || undefined}
                        aria-describedby={reversed ? `${prefix}-range-error` : undefined}
                      />
                    </div>
                  ))}
                  {reversed && (
                    <p
                      id={`${prefix}-range-error`}
                      role="alert"
                      className="text-sm text-destructive sm:col-span-2"
                    >
                      The end date must be on or after the start date.
                    </p>
                  )}
                </div>
              )}
            </div>
            <div className="grid items-start gap-4 sm:grid-cols-2">
              <div className="grid min-w-0 gap-1.5">
                <label htmlFor={`${prefix}-category`} className="text-sm font-semibold">
                  Category
                </label>
                <Dropdown<string>
                  inputId={`${prefix}-category`}
                  options={[
                    { label: 'All categories', value: '' },
                    ...availableCategories.map((category) => ({
                      label: category,
                      value: category,
                    })),
                  ]}
                  value={draft.category}
                  disabled={historyStatus !== 'ready' && !categories.length && !draft.category}
                  aria-describedby={
                    historyStatus === 'loading' || historyStatus === 'error'
                      ? `${prefix}-category-status`
                      : undefined
                  }
                  filter={availableCategories.length > 8}
                  filterPlaceholder="Find a category…"
                  onChange={({ value }) => setDraft({ ...draft, category: value ?? '' })}
                />
                {historyStatus === 'loading' && (
                  <p
                    id={`${prefix}-category-status`}
                    role="status"
                    className="text-sm text-muted-foreground"
                  >
                    Loading categories…
                  </p>
                )}
                {historyStatus === 'error' && (
                  <div className="flex flex-wrap items-center gap-x-1">
                    <p
                      id={`${prefix}-category-status`}
                      role="status"
                      className="text-sm text-muted-foreground"
                    >
                      Couldn’t load all categories.
                    </p>
                    <Button
                      text
                      size="small"
                      label="Retry"
                      aria-label="Retry loading categories"
                      onClick={onRetryHistory}
                    />
                  </div>
                )}
              </div>
              <div className="grid min-w-0 gap-1.5">
                <label htmlFor={`${prefix}-person`} className="text-sm font-semibold">
                  Person involved
                </label>
                <Dropdown<string>
                  inputId={`${prefix}-person`}
                  options={[
                    { label: 'Anyone', value: '' },
                    ...members.map((m) => ({ label: m.name, value: m.userId })),
                  ]}
                  value={draft.person}
                  filter={members.length > 8}
                  filterPlaceholder="Find a person…"
                  onChange={({ value }) => setDraft({ ...draft, person: value ?? '' })}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <span id={`${prefix}-kind`} className="text-sm font-semibold">
                Type
              </span>
              <SelectButton<SplitHistoryFilters['kind']>
                aria-labelledby={`${prefix}-kind`}
                options={kindOptions}
                value={draft.kind}
                allowEmpty={false}
                className="[&_button]:flex-1"
                onChange={({ value }) => {
                  if (value) setDraft({ ...draft, kind: value });
                }}
              />
            </div>
          </form>
        )}
      </Dialog>
    </>
  );
}
