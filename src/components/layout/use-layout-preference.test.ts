// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ApiResponse, UserPreferences } from '@/types';
import { useLayoutPreference } from './use-layout-preference';

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: notify }));
beforeEach(() => vi.clearAllMocks());

it('keeps the selected tabs over refreshes started before and during a save', async () => {
  const request = Promise.withResolvers<ApiResponse<UserPreferences>>();
  const write = vi.fn(() => request.promise);
  const { result } = renderHook(() => useLayoutPreference<string[] | null>(['home', 'split'], write));
  const before = result.current.beginRead();
  let save!: Promise<ApiResponse<void>>;
  act(() => { save = result.current.save(['split']); });
  const during = result.current.beginRead();
  act(() => before(['home']));
  expect(result.current.value).toEqual(['split']);
  expect(result.current.saving).toBe(true);
  await act(async () => {
    expect((await result.current.save(null)).success).toBe(false);
    request.resolve({ success: true });
    expect((await save).success).toBe(true);
  });
  expect(write).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  expect(result.current.saving).toBe(false);
  act(() => {
    before(['home', 'split']);
    during(['home', 'split']);
  });
  expect(result.current.value).toEqual(['split']);
  act(() => result.current.beginRead()(['overview']));
  expect(result.current.value).toEqual(['overview']);
});

it('treats a pending reset as a real value and recovers after a transport error', async () => {
  const request = Promise.withResolvers<ApiResponse<UserPreferences>>();
  const write = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValueOnce({ success: true });
  const { result } = renderHook(() => useLayoutPreference<string[] | null>(['home'], write));
  let save!: Promise<ApiResponse<void>>;
  act(() => { save = result.current.save(null); });
  expect(result.current.value).toBeNull();
  await act(async () => {
    request.reject(new Error('offline'));
    expect((await save).success).toBe(false);
  });
  expect(result.current.value).toEqual(['home']);
  expect(notify).not.toHaveBeenCalled();
  await act(async () => { await result.current.save(null); });
  expect(result.current.value).toBeNull();
  expect(notify).toHaveBeenCalledOnce();
});

it('restores the latest confirmed display mode when a save is rejected', async () => {
  const write = vi.fn().mockResolvedValue({ success: false, error: 'Try again' });
  const { result } = renderHook(() => useLayoutPreference<string>('advanced', write));
  act(() => result.current.beginRead()('simple'));
  await act(async () => {
    expect(await result.current.save('advanced')).toEqual({ success: false, error: 'Try again' });
  });
  expect(result.current.value).toBe('simple');
  expect(result.current.saving).toBe(false);
  expect(notify).not.toHaveBeenCalled();
});
