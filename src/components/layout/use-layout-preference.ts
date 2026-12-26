'use client';

import { useCallback, useRef, useState } from 'react';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { ApiResponse, UserPreferences } from '@/types';

/** Each layout choice has its own pending save. Reads started before or during
 * that save must never revert the confirmed choice after the response. */
export function useLayoutPreference<T>(
  initial: T,
  write: (value: T) => Promise<ApiResponse<UserPreferences>>,
) {
  const [saved, setSaved] = useState(initial);
  const [pending, setPending] = useState<{ value: T } | null>(null);
  const writing = useRef(false);
  const version = useRef(0);

  const beginRead = useCallback(() => {
    const readVersion = version.current;
    return (value: T) => {
      if (!writing.current && readVersion === version.current) setSaved(value);
    };
  }, []);

  const save = useCallback(async (value: T): Promise<ApiResponse<void>> => {
    if (writing.current) return { success: false, error: 'A save is already in progress.' };
    writing.current = true;
    setPending({ value });
    try {
      const result = await write(value);
      if (!result.success) return { success: false, error: result.error };
      setSaved(value);
      notifyDataChanged();
      return { success: true };
    } catch {
      return { success: false, error: 'Check your connection and try again.' };
    } finally {
      version.current++;
      writing.current = false;
      setPending(null);
    }
  }, [write]);

  return { value: pending ? pending.value : saved, saving: pending !== null, save, beginRead };
}
