'use client';

import { useState } from 'react';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import { Button } from '@/components/ui/button';
import type { SplitGroupMember } from '@/types';

/** Snapshot membership when the user starts a draft. A refreshed array with
 * the same ids is harmless. A different order can change cent allocation. */
export function useSplitMemberReview(visible: boolean, members: SplitGroupMember[], recordId: string) {
  const ids = members.map((member) => member.userId);
  const [reviewedMemberIds, setReviewed] = useState(ids);
  useOnOpen(visible, () => setReviewed(ids), recordId);
  const changed = ids.length !== reviewedMemberIds.length || ids.some((id, i) => id !== reviewedMemberIds[i]);
  return { changed, reviewedMemberIds, review: () => setReviewed(ids) };
}

export function SplitMemberReview({ members, onReview }: { members: SplitGroupMember[]; onReview: () => void }) {
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted p-3 text-sm">
      <p role="alert" className="wrap-anywhere">
        Group members changed. The group now includes {members.map((m) => m.name).join(', ')}.
        Choose the payer and shares again. Your other edits will stay.
      </p>
      <Button label="Review new split" outlined onClick={onReview} className="min-h-11" />
    </div>
  );
}
