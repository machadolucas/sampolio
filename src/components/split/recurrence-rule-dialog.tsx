'use client';

import { useId, useRef, useState } from 'react';
import { format, isValid, parseISO, startOfDay } from 'date-fns';
import { Dialog } from '@/components/ui/dialog';
import { InputText } from '@/components/ui/input-text';
import { InputNumber } from '@/components/ui/input-number';
import { Dropdown } from '@/components/ui/dropdown';
import { Calendar } from '@/components/ui/calendar';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { useToast } from '@/components/providers/toast-provider';
import { useIsMobile } from '@/lib/hooks/use-media-query';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import { createSplitRecurrenceRule, updateSplitRecurrenceRule } from '@/lib/actions/split-groups';
import { ruleAllocation, toCents } from '@/lib/split-utils';
import { formatCents, SPLIT_CATEGORIES, SPLIT_INTERVALS } from '@/lib/constants';
import { SplitEditor, emptyDraft, draftFromSpec, resolveDraftSpec, type SplitDraft } from './split-editor';
import type { Currency, SplitGroupMember, SplitInterval, SplitRecurrenceRule, SplitSpec } from '@/types';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import { SplitMemberReview, useSplitMemberReview } from './split-member-review';
import { saveWithRecurrenceReview } from './recurrence-review';

const categories = SPLIT_CATEGORIES.filter((category) => category !== 'Payment');

const scopeLabels = {
  equal: 'Split equally among current members',
  full: 'Shared by current members other than the payer',
  exact: 'Fixed amounts for selected members',
  percent: 'Percentage shares for selected members',
  shares: 'Weighted shares for selected members',
} satisfies Record<SplitSpec['splitMode'], string>;

export function RecurrenceRuleDialog({
  visible,
  onHide,
  groupId,
  members,
  currency,
  myId,
  rule,
  onSaved,
}: {
  visible: boolean;
  onHide: () => void;
  groupId: string;
  members: SplitGroupMember[];
  currency: Currency;
  myId: string;
  rule?: SplitRecurrenceRule;
  onSaved: () => void;
}) {
  const isMobile = useIsMobile();
  const formId = useId();
  const toast = useToast();
  const memberReview = useSplitMemberReview(visible, members, rule?.id ?? groupId);
  const [openingRule, setOpeningRule] = useState(rule);
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState<number | null>(null);
  const [category, setCategory] = useState('General');
  const [draft, setDraft] = useState<SplitDraft>(() => emptyDraft(myId));
  const [originalDraft, setOriginalDraft] = useState<SplitDraft | null>(null);
  const [changingSplit, setChangingSplit] = useState(false);
  const [interval, setInterval] = useState<SplitInterval>('monthly');
  const [anchorDate, setAnchorDate] = useState<Date | null>(() => startOfDay(new Date()));
  const [endDate, setEndDate] = useState<Date | null>(null);
  const [invalidStart, setInvalidStart] = useState<string>();
  const [invalidEnd, setInvalidEnd] = useState<string>();
  const [saving, setSaving] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');

  useOnOpen(visible, () => {
    setOpeningRule(rule);
    setChangingSplit(false);
    setOriginalDraft(null);
    setDraft(emptyDraft(myId));
    setInvalidStart(undefined);
    setInvalidEnd(undefined);
    if (rule) {
      setTitle(rule.title);
      setAmount(rule.amountCents / 100);
      setCategory(rule.category);
      setInterval(rule.interval);
      // parseISO = local midnight; `new Date('YYYY-MM-DD')` is UTC and would shift the day west of UTC.
      const start = parseISO(rule.anchorDate);
      const end = rule.endDate ? parseISO(rule.endDate) : null;
      setAnchorDate(isValid(start) ? start : null);
      setEndDate(isValid(end) ? end : null);
      if (!isValid(start)) setInvalidStart(rule.anchorDate);
      if (end && !isValid(end)) setInvalidEnd(rule.endDate);
    } else {
      setTitle('');
      setAmount(null);
      setCategory('General');
      setInterval('monthly');
      setAnchorDate(startOfDay(new Date()));
      setEndDate(null);
    }
    setError('');
  }, rule?.id);

  const amountCents = amount == null ? null : toCents(amount);
  const allocation = openingRule && ruleAllocation(
    openingRule.split, members.map((m) => m.userId), amountCents && amountCents > 0 ? amountCents : openingRule.amountCents,
  );
  const splitChanged = changingSplit && JSON.stringify(draft) !== JSON.stringify(originalDraft);
  const nameOf = (userId: string) => userId === myId ? 'You' : members.find((member) => member.userId === userId)?.name ?? 'Former member';

  function startSplitEdit() {
    if (!openingRule) return;
    const seed = draftFromSpec(openingRule.split, myId, members, openingRule.amountCents);
    setOriginalDraft(seed);
    setDraft(seed);
    setChangingSplit(true);
  }

  const save = async () => {
    if (memberReview.changed || busyRef.current || !visible) return;
    const description = title.trim();
    if (!description) return setError('Add a description');
    if (amountCents == null || !Number.isSafeInteger(amountCents) || amountCents <= 0) return setError('Add a positive amount');
    if (invalidStart || invalidEnd || !anchorDate || !isValid(anchorDate) || (endDate && !isValid(endDate))) {
      return setError('Use DD.MM.YYYY and choose an end date on or after the start, or leave the end blank.');
    }
    const starts = format(anchorDate, 'yyyy-MM-dd');
    const ends = endDate ? format(endDate, 'yyyy-MM-dd') : null;
    if (ends && ends < starts) return setError('End date must be on or after the start');

    let split: SplitSpec | undefined;
    if (!openingRule || splitChanged) {
      const { spec, error: splitError } = resolveDraftSpec(draft, members, amountCents, myId);
      if (!spec) return setError(splitError ?? 'Check the split');
      split = spec;
    } else if (amountCents !== openingRule.amountCents && allocation?.error) {
      setError(allocation.error);
      return;
    }

    const patch = openingRule && {
      ...(title !== openingRule.title && description !== openingRule.title && { title: description }),
      ...(category !== openingRule.category && { category }),
      ...(amountCents !== openingRule.amountCents && { amountCents }),
      ...(split && { split }),
      ...(interval !== openingRule.interval && { interval }),
      ...(starts !== openingRule.anchorDate && { anchorDate: starts }),
      ...(ends !== (openingRule.endDate ?? null) && { endDate: ends }),
    };
    if (patch && Object.keys(patch).length === 0) {
      onHide();
      return;
    }

    busyRef.current = true;
    setSaving(true);
    setError('');
    const reviewedMemberIds = memberReview.reviewedMemberIds;
    try {
      const res = await saveWithRecurrenceReview((reviewToken) => {
        if (openingRule) return updateSplitRecurrenceRule(groupId, openingRule.id, {
          ...patch, expectedUpdatedAt: openingRule.updatedAt, reviewedMemberIds, ...(reviewToken && { reviewToken }),
        });
        if (!split) throw new Error('Check the split');
        return createSplitRecurrenceRule(groupId, {
          title: description, category, amountCents, split, interval, anchorDate: starts,
          ...(ends && { endDate: ends }), reviewedMemberIds, ...(reviewToken && { reviewToken }),
        });
      });
      if (!res) return;
      if (!res.success) throw new Error(res.error || 'Please try again.');
      notifyDataChanged();
      onSaved();
      onHide();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Please try again.';
      setError(message);
      toast.error('Could not save recurring expense', message);
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };
  const submitForm = useFormSubmit(save, { disabled: saving || memberReview.changed });

  return (
    <Dialog
      header={openingRule ? 'Edit recurring expense' : 'New recurring expense'}
      visible={visible}
      onHide={() => { if (!busyRef.current) onHide(); }}
      closable={!saving}
      closeOnEscape={!saving}
      maximized={isMobile}
      contentClassName="grow"
      modal
      dismissableMask={!saving}
      draft={{ title, amount, category, ...(!openingRule || splitChanged ? { draft } : {}), interval, anchorDate, endDate, invalidStart, invalidEnd }}
      style={{ width: '28rem' }}
      footer={
        <div className="flex w-full min-w-0 flex-wrap justify-end gap-2">
          <Button label="Cancel" text disabled={saving} onClick={() => { if (!busyRef.current) onHide(); }} />
          <Button label={openingRule ? 'Save' : 'Create'} type="submit" form={formId} severity="success" loading={saving} disabled={memberReview.changed} />
        </div>
      }
    >
      <form id={formId} onSubmit={submitForm}>
        <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3 pt-1">
          <label className="flex flex-col gap-1 text-sm font-medium">
            Description
            <InputText value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Rent, Internet" className="w-full" />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Amount per occurrence
            <InputNumber
              value={amount}
              onValueChange={(e) => {
                setAmount(e.value ?? null);
                setError('');
              }}
              mode="currency"
              currency={currency}
              locale="fi-FI"
              placeholder="0,00"
              className="w-full"
              inputClassName="w-full text-xl font-semibold"
            />
          </label>

          {openingRule && !changingSplit && (
            <div className="space-y-2 rounded-lg border border-border bg-muted p-3 text-sm">
              <p className="font-medium">Saved split</p>
              {allocation?.shares ? (
                <>
                  <p className="text-muted-foreground">
                    {openingRule.split.participantUserIds && (openingRule.split.splitMode === 'equal' || openingRule.split.splitMode === 'full')
                      ? 'Shared by selected members'
                      : scopeLabels[openingRule.split.splitMode]}
                  </p>
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
                    {allocation.shares.paidBy.map((share) => (
                      <div className="contents" key={`paid-${share.userId}`}>
                        <dt className="wrap-anywhere">{nameOf(share.userId)} {share.userId === myId ? 'pay' : 'pays'}</dt>
                        <dd className="text-right tabular-nums">{formatCents(share.amountCents, currency)}</dd>
                      </div>
                    ))}
                    {allocation.shares.owed.map((share) => (
                      <div className="contents" key={`owed-${share.userId}`}>
                        <dt className="wrap-anywhere">{share.userId === myId ? 'Your share' : `${nameOf(share.userId)}’s share`}</dt>
                        <dd className="text-right tabular-nums">{formatCents(share.amountCents, currency)}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              ) : (
                <p className="text-muted-foreground">{allocation?.error}</p>
              )}
            </div>
          )}
          {openingRule && !memberReview.changed && (
            <Button
              label={changingSplit ? 'Keep saved split' : 'Change split'}
              outlined
              className="self-start"
              onClick={() => {
                setError('');
                if (changingSplit) setChangingSplit(false);
                else startSplitEdit();
              }}
            />
          )}
          {memberReview.changed ? (
            <SplitMemberReview members={members} onReview={() => {
              if (openingRule) startSplitEdit();
              else setDraft(emptyDraft(myId));
              setError('');
              memberReview.review();
            }} />
          ) : (!openingRule || changingSplit) && <SplitEditor
            members={members}
            myId={myId}
            currency={currency}
            amountCents={amountCents}
            value={draft}
            onChange={(next) => {
              setError('');
              setDraft(next);
            }}
          />}

          <div className="flex items-center gap-2 border-t pt-3 border-border">
            <span className="text-sm text-muted-foreground w-20 shrink-0">Repeats</span>
            <Dropdown<SplitInterval> aria-label="Repeats" value={interval} onChange={(e) => { if (e.value !== null) setInterval(e.value); }} options={SPLIT_INTERVALS} className="flex-1 min-w-0" />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground w-20 shrink-0">Starting</span>
            <Calendar
              aria-label="Starting"
              value={anchorDate}
              invalidInput={invalidStart}
              onInvalidInput={setInvalidStart}
              onChange={({ value }) => { setInvalidStart(undefined); setAnchorDate(value); setError(''); }}
              dateFormat="dd.mm.yy"
              className="flex-1 min-w-0"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground w-20 shrink-0">Ends</span>
            {/* No `e.value &&` guard — the Clear button sends null to stop the recurrence's end. */}
            <Calendar
              aria-label="Ends"
              value={endDate}
              invalidInput={invalidEnd}
              onInvalidInput={setInvalidEnd}
              onChange={({ value }) => { setInvalidEnd(undefined); setEndDate(value); setError(''); }}
              dateFormat="dd.mm.yy"
              placeholder="Never"
              showButtonBar
              minDate={anchorDate ?? undefined}
              className="flex-1 min-w-0"
            />
          </div>
          {openingRule && <p className="text-xs text-muted-foreground -mt-1 sm:pl-[calc(5rem+0.5rem)]">Moving the end date earlier can remove generated expenses.</p>}
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground w-20 shrink-0">Category</span>
            <Dropdown aria-label="Category" value={category} onChange={(e) => { if (e.value !== null) setCategory(e.value); }} options={categories} filter className="flex-1 min-w-0" />
          </div>
          {error && <Message severity="error" text={error} />}
        </fieldset>
      </form>
    </Dialog>
  );
}
