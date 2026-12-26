'use client';

import { requestConfirmation } from '@/components/ui/confirm-dialog';
import { DemoMoney } from '@/components/ui/demo-money';
import { formatDate } from '@/lib/constants';
import type { SplitRecurrenceResponse, SplitRecurrenceReview } from '@/types';

function dates(first: string, last: string) {
  return first === last ? formatDate(first) : `${formatDate(first)} – ${formatDate(last)}`;
}

function RecurrenceChanges({ review }: { review: SplitRecurrenceReview }) {
  const { currency, addCount, removeCount, viewerNetChangeCents: change } = review;
  return (
    <div className="space-y-3 text-sm wrap-anywhere">
      <strong>{review.title}</strong>
      {addCount > 0 && (
        <div>
          <p className="font-medium">Add {addCount} {addCount === 1 ? 'expense' : 'expenses'} now · <DemoMoney currency={currency} amountCents={review.addCents} /></p>
          <p>{dates(review.addFirst!, review.addLast!)}</p>
          <p className="mt-1 text-muted-foreground">These dates use the proposed split with the current group members. Members may receive a notification for each expense.</p>
        </div>
      )}
      {removeCount > 0 && (
        <div>
          <p className="font-medium">Remove {removeCount} {removeCount === 1 ? 'expense' : 'expenses'} · <DemoMoney currency={currency} amountCents={review.removeCents} /></p>
          <p>Scheduled for {dates(review.removeFirst!, review.removeLast!)}</p>
          <p className="mt-1 text-muted-foreground">This permanently removes the entries from Split. Extending the rule later cannot restore your edits or bank links.</p>
          {review.editedCount > 0 && <p>Edited or moved entries · {review.editedCount}</p>}
          {review.linkedCount > 0 && <p>Linked bank transactions · {review.linkedCount}. The transactions stay in Bank.</p>}
        </div>
      )}
      <p className="border-t border-border pt-3 font-medium">
        {change === 0 ? 'Your group balance stays the same.' : <>
          Your group balance {change > 0 ? 'increases' : 'decreases'} by <DemoMoney currency={currency} amountCents={Math.abs(change)} />.
        </>}
      </p>
    </div>
  );
}

/** Only a matching second submission can touch the reviewed history. */
export async function saveWithRecurrenceReview(
  save: (reviewToken?: string) => Promise<SplitRecurrenceResponse>,
): Promise<SplitRecurrenceResponse | null> {
  const result = await save();
  const review = result.review;
  if (!review || result.success) return result;
  const removing = review.removeCount > 0;
  const confirmed = await requestConfirmation({
    header: removing ? 'Remove generated expenses?' : 'Add missed expenses?',
    message: <RecurrenceChanges review={review} />,
    severity: removing ? 'danger' : 'warning',
    acceptLabel: removing ? 'Apply changes' : 'Add expenses',
    rejectLabel: 'Cancel',
    defaultFocus: 'reject',
  });
  return confirmed ? save(review.token) : null;
}
