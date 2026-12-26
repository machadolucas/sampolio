'use client';

import { useEffect, useState } from 'react';
import { getUserProfiles } from '@/lib/actions/user-profiles';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import type { UserProfile } from '@/types';

// An explicit null means a successful read omitted this id. Keep that result
// until refresh so historical entries for former members don't loop on misses.
const cache = new Map<string, UserProfile | null>();
const subscribers = new Set<() => void>();
const pending = new Map<string, symbol>();
const queue = new Set<string>();

export function invalidateUserProfiles(ids?: string[]): void {
  if (!ids) {
    cache.clear();
    pending.clear();
    queue.clear();
  } else {
    for (const id of ids) {
      cache.delete(id);
      pending.delete(id);
      queue.delete(id);
    }
  }
  for (const wake of subscribers) wake();
}

// Combine overlapping member lists from mounted cards into one read per 50
// ids (the getUserProfiles limit). A new refresh supersedes older reads for
// only the ids involved, even when two batches finish in the opposite order.
function requestProfiles(ids: string[], refresh = false): void {
  const queued = queue.size;
  for (const id of ids) {
    if (!refresh && (cache.has(id) || pending.has(id))) continue;
    pending.delete(id);
    queue.add(id);
  }
  if (!queued && queue.size) queueMicrotask(() => {
    const batch = [...queue];
    queue.clear();
    for (let i = 0; i < batch.length; i += 50) void loadProfiles(batch.slice(i, i + 50));
  });
}

async function loadProfiles(ids: string[]): Promise<void> {
  const request = Symbol();
  for (const id of ids) pending.set(id, request);
  try {
    const res = await getUserProfiles(ids);
    if (!res.success || !res.data) return;
    const profiles = new Map(res.data.map((profile) => [profile.id, profile]));
    let changed = false;
    for (const id of ids) {
      if (pending.get(id) !== request) continue;
      const prev = cache.get(id);
      const next = profiles.get(id) ?? null;
      cache.set(id, next);
      if (prev?.name !== next?.name || prev?.avatarUrl !== next?.avatarUrl) changed = true;
    }
    if (changed) for (const wake of subscribers) wake();
  } catch {
    // Leave existing names and photos in place until the next refresh.
    console.error('[user-profiles] could not refresh profiles');
  } finally {
    for (const id of ids) if (pending.get(id) === request) pending.delete(id);
  }
}

/** Resolve display names and avatars for shared records. Former members and
 * ids still loading are absent. Own edits invalidate explicitly. */
export function useUserProfiles(userIds: readonly string[]): Record<string, UserProfile> {
  const key = [...new Set(userIds)].sort().join(',');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const wake = () => setTick((t) => t + 1);
    subscribers.add(wake);
    return () => {
      subscribers.delete(wake);
    };
  }, []);

  useDataRefresh((reason) => {
    if (reason !== 'mutation' && key) requestProfiles(key.split(','), true);
  });

  useEffect(() => {
    if (key) requestProfiles(key.split(','));
  }, [key, tick]);

  const result: Record<string, UserProfile> = {};
  for (const id of key ? key.split(',') : []) {
    const profile = cache.get(id);
    if (profile) result[id] = profile;
  }
  return result;
}
