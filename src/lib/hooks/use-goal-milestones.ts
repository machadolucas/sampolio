'use client';

import { useEffect, useRef } from 'react';
import { useToast } from '@/components/providers/toast-provider';
import { useCelebration } from '@/components/providers/celebration-provider';
import { recordGoalMilestone } from '@/lib/actions/goals';
import { milestoneToRecord } from '@/lib/goal-utils';
import type { Goal } from '@/types';

/**
 * Celebrates each quarter of a goal once: a check mark at 25, 50 and 75 %,
 * confetti at 100 %. The server records the milestone first and lets only one
 * caller celebrate, so another tab or a reload stays quiet.
 */
export function useGoalMilestones(entries: readonly { goal: Goal; progress: { percentComplete: number } }[]): void {
  const toast = useToast();
  const { celebrate } = useCelebration();
  const asked = useRef(new Set<string>());
  useEffect(() => {
    void (async () => {
      for (const { goal, progress } of entries) {
        const next = milestoneToRecord(goal, progress.percentComplete);
        const key = `${goal.id}:${next?.milestone}`;
        if (!next || asked.current.has(key)) continue;
        asked.current.add(key);
        const res = await recordGoalMilestone(goal.id, next.milestone).catch(() => null);
        if (!next.celebrate || !res?.data?.recorded) continue;
        const done = next.milestone === 100;
        celebrate(done ? 'confetti' : 'checkmark');
        toast.show({
          severity: 'success',
          summary: done ? `You did it: ${goal.name}` : `${goal.name} is ${next.milestone}% there`,
          detail: done ? 'Goal reached.' : next.milestone === 50 ? 'Halfway!' : undefined,
          life: 5000,
        });
      }
    })();
  }, [entries, celebrate, toast]);
}
