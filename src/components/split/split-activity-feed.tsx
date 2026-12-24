'use client';

import { useMemo } from 'react';
import { CategoryIcon } from './category-icon';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useUserProfiles } from '@/lib/hooks/use-user-profiles';
import { formatCents, formatDayMonth } from '@/lib/constants';
import type { SplitActivityEvent } from '@/types';

function netLabel({ kind, viewerNetCents: cents, currency }: SplitActivityEvent): { text: string; cls: string } {
  // A payment settles a debt; nobody lent or borrowed anything.
  if (kind === 'payment' && cents !== 0) {
    return { text: `you ${cents < 0 ? 'got' : 'paid'} ${formatCents(Math.abs(cents), currency)}`, cls: 'text-muted-foreground' };
  }
  if (cents > 0) return { text: `you lent ${formatCents(cents, currency)}`, cls: 'text-green-800 dark:text-green-400' };
  if (cents < 0) return { text: `you borrowed ${formatCents(-cents, currency)}`, cls: 'text-orange-800 dark:text-orange-400' };
  return { text: 'not involved', cls: 'text-muted-foreground' };
}

function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] || full;
}

/**
 * Cross-group recent-activity list (Home) and per-group feeds. Each row shows
 * the category icon, what it was, the group (optional), and the viewer's net.
 *
 * Rows are non-interactive by default. Pass `onEventClick` to make them
 * clickable (e.g. Home deep-links into the group; a group's own Activity tab
 * opens the edit dialog for expense rows) — `isEventClickable` narrows which
 * rows actually respond (defaults to all of them).
 */
export function SplitActivityFeed({
  events,
  showGroup = true,
  emptyText = 'No activity yet',
  onEventClick,
  isEventClickable = () => true,
  myId,
}: {
  events: SplitActivityEvent[];
  showGroup?: boolean;
  emptyText?: string;
  onEventClick?: (e: SplitActivityEvent) => void;
  isEventClickable?: (e: SplitActivityEvent) => boolean;
  /** Viewer's user id — their own rows read "added by You". */
  myId?: string;
}) {
  // Actor avatars — resolved once for the distinct actors in this page of events.
  const actorIds = useMemo(() => [...new Set(events.map((e) => e.actorUserId))], [events]);
  const profiles = useUserProfiles(actorIds);

  if (events.length === 0) {
    return <p className="text-sm text-muted-foreground py-6 text-center">{emptyText}</p>;
  }
  return (
    <ul className="flex flex-col divide-y divide-border">
      {events.map((e) => {
        const lbl = netLabel(e);
        const clickable = !!onEventClick && isEventClickable(e);
        return (
          <li key={`${e.groupId}-${e.id}`}>
          <div
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            onClick={clickable ? () => onEventClick!(e) : undefined}
            onKeyDown={
              clickable
                ? (ev) => {
                    if (ev.key !== 'Enter' && ev.key !== ' ') return;
                    ev.preventDefault();
                    onEventClick!(e);
                  }
                : undefined
            }
            className={`flex items-center gap-3 py-2.5 ${
              clickable
                ? '-mx-2 px-2 rounded-lg cursor-pointer transition-colors hover:bg-muted active:bg-muted'
                : ''
            }`}
          >
            <CategoryIcon category={e.category ?? 'General'} size={36} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-foreground">{e.title}</div>
              <div className="truncate text-xs text-muted-foreground">
                {e.kind === 'expense' && (
                  <UserAvatar
                    userId={e.actorUserId}
                    name={e.actorName}
                    avatarUrl={profiles[e.actorUserId]?.avatarUrl}
                    size={16}
                    className="inline-flex align-middle mr-1"
                  />
                )}
                {e.kind === 'expense'
                  ? `added by ${e.actorUserId === myId ? 'You' : firstName(e.actorName)} · `
                  : ''}
                {formatDayMonth(e.date, { short: true })}
                {showGroup ? ` · ${e.groupEmoji ? e.groupEmoji + ' ' : ''}${e.groupName}` : ''}
                {e.source === 'recurring' ? ' · ↻' : ''}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-sm text-muted-foreground">{formatCents(e.amountCents, e.currency)}</div>
              <div className={`text-xs ${lbl.cls}`}>{lbl.text}</div>
            </div>
          </div>
          </li>
        );
      })}
    </ul>
  );
}
