'use client';

import { useRef, useState } from 'react';
import { format } from 'date-fns';
import { Button } from '@/components/ui/button';
import { requestConfirmation } from '@/components/ui/confirm-dialog';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { updateSplitRecurrenceRule, deleteSplitRecurrenceRule } from '@/lib/actions/split-groups';
import { formatCents, formatDate } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { nextSplitOccurrence, splitRuleProblem, splitScheduleProblem } from '@/lib/split-utils';
import type { SplitGroup, SplitRecurrenceRule } from '@/types';
import { saveWithRecurrenceReview } from './recurrence-review';

export function RecurrenceList({ group, onEdit, onChanged }: {
  group: SplitGroup;
  onEdit: (rule: SplitRecurrenceRule) => void;
  onChanged: (group: SplitGroup) => void;
}) {
  useAppContext();
  const toast = useToast();
  const busy = useRef(false);
  const [pending, setPending] = useState<string>();
  const memberIds = group.members.map((member) => member.userId);
  const today = format(new Date(), 'yyyy-MM-dd');

  async function change(rule: SplitRecurrenceRule, remove = false) {
    if (busy.current) return;
    busy.current = true;
    try {
      if (remove && !await requestConfirmation({
        header: 'Delete recurring expense?',
        message: `Stop adding “${rule.title}” automatically? Expenses it already created stay in the group.`,
        acceptLabel: 'Delete',
        rejectLabel: 'Cancel',
        severity: 'danger',
        defaultFocus: 'reject',
      })) return;
      setPending(rule.id);
      const result = remove
        ? await deleteSplitRecurrenceRule(group.id, rule.id, rule.updatedAt)
        : await saveWithRecurrenceReview((reviewToken) => updateSplitRecurrenceRule(group.id, rule.id, {
          isActive: !rule.isActive, reviewedMemberIds: memberIds, expectedUpdatedAt: rule.updatedAt, reviewToken,
        }));
      if (!result) return;
      if (!result.success || !result.data) {
        toast.error('Could not update recurring expense', result.error ?? 'Refresh the group and try again.');
        return;
      }
      onChanged(result.data);
      notifyDataChanged();
      toast.success(remove ? 'Recurring rule deleted' : rule.isActive ? 'Recurring paused' : 'Recurring resumed');
    } catch {
      toast.error('Could not update recurring expense', 'Refresh the group to check the latest changes.');
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }

  return (
    <section aria-label="Recurring expenses" className="mb-4 rounded-xl border border-border bg-card px-4 pt-3">
      <h2 className="text-sm font-semibold">Recurring expenses</h2>
      <ul className="divide-y divide-border">
        {group.recurrenceRules.map((rule) => {
          const issue = splitRuleProblem(rule, memberIds);
          const next = nextSplitOccurrence(rule);
          const validDates = !splitScheduleProblem(rule);
          const finished = !next && !!rule.endDate && validDates;
          const ended = finished && rule.endDate! <= today;
          const schedule = group.isArchived ? 'Group archived'
            : ended ? `Ended ${formatDate(rule.endDate!)}`
            : finished ? 'No more dates'
            : !rule.isActive ? 'Paused'
            : issue ? 'Needs review'
            : next && next <= today ? `Due ${formatDate(next)}`
            : next ? `Next ${formatDate(next)}` : 'No more dates';
          const needsReview = !finished && !group.isArchived && !!issue;
          return (
            <li key={rule.id} className="flex flex-col gap-1 py-3 text-sm sm:flex-row sm:items-center sm:gap-3">
              <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                <p className="font-medium">{rule.title}</p>
                <p className="tabular-nums">{formatCents(rule.amountCents, rule.currency)} · {rule.interval}</p>
                <p className="text-muted-foreground">
                  {schedule}
                  {validDates && !ended && rule.endDate && ` · Until ${formatDate(rule.endDate)}`}
                </p>
                {needsReview && <p className="font-medium">{rule.isActive ? issue : `Needs review. ${issue}`}</p>}
                {!rule.isActive && !issue && !group.isArchived && next && next <= today &&
                  <p className="text-muted-foreground">Resuming includes missed dates from {formatDate(next)}.</p>}
              </div>
              <div role="group" aria-label={`Actions for ${rule.title}`} className="flex flex-wrap items-center gap-1">
                {!group.isArchived && !finished && (rule.isActive || !issue) && (
                  <Button text label={rule.isActive ? 'Pause' : 'Resume'} disabled={!!pending}
                    className="min-h-11" onClick={() => void change(rule)} />
                )}
                <Button text label="Edit" disabled={!!pending} className="min-h-11" onClick={() => onEdit(rule)} />
                <Button text severity="danger" label="Delete" disabled={!!pending} className="min-h-11"
                  aria-label={`Delete recurring ${rule.title}`} onClick={() => void change(rule, true)} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
