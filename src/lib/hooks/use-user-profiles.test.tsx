// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getUserProfiles } from '@/lib/actions/user-profiles';
import type { ApiResponse, UserProfile } from '@/types';
import { __resetDataRefreshForTests, notifyRemoteDataChanged } from './use-data-refresh';
import { invalidateUserProfiles, useUserProfiles } from './use-user-profiles';

vi.mock('@/lib/actions/user-profiles', () => ({ getUserProfiles: vi.fn() }));
const read = vi.mocked(getUserProfiles);
const alex = { id: 'alex', name: 'Alex', avatarUrl: '/api/avatars/alex?v=1' };
const sam = { id: 'sam', name: 'Sam' };
const flush = () => act(async () => {});
const refresh = () => act(async () => { notifyRemoteDataChanged(); });

afterEach(() => {
  cleanup();
  invalidateUserProfiles();
  __resetDataRefreshForTests();
  vi.restoreAllMocks();
  read.mockReset();
});

it('keeps visible profiles through failures but drops deleted users on a complete read', async () => {
  read.mockResolvedValueOnce({ success: true, data: [alex, sam] })
    .mockResolvedValueOnce({ success: false, error: 'Unavailable' })
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValue({ success: true, data: [sam] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { result } = renderHook(() => useUserProfiles(['alex', 'sam']));
  await flush();
  expect(result.current).toEqual({ alex, sam });
  await refresh();
  await refresh();
  expect(result.current).toEqual({ alex, sam });
  await refresh();
  expect(result.current).toEqual({ sam });
  expect(read).toHaveBeenCalledTimes(4);
});

it('does not bring back a deleted profile from an earlier response', async () => {
  const old = Promise.withResolvers<ApiResponse<UserProfile[]>>();
  read.mockReturnValueOnce(old.promise).mockResolvedValue({ success: true, data: [] });
  const { result } = renderHook(() => useUserProfiles(['alex']));
  await flush();
  await refresh();
  await act(async () => { old.resolve({ success: true, data: [alex] }); });
  expect(result.current).toEqual({});
  expect(read).toHaveBeenCalledTimes(2);
});

it('refetches only the invalidated member and keeps concurrent results for other ids', async () => {
  const old = Promise.withResolvers<ApiResponse<UserProfile[]>>();
  const updated = { ...alex, avatarUrl: '/api/avatars/alex?v=2' };
  read.mockReturnValueOnce(old.promise).mockResolvedValue({ success: true, data: [updated] });
  const { result } = renderHook(() => useUserProfiles(['alex', 'sam']));
  await flush();
  await act(async () => { invalidateUserProfiles(['alex']); });
  expect(read).toHaveBeenLastCalledWith(['alex']);
  await act(async () => { old.resolve({ success: true, data: [alex, sam] }); });
  expect(result.current).toEqual({ alex: updated, sam });
  expect(read).toHaveBeenCalledTimes(2);
});

it('batches overlapping card requests under the server limit including on remote refresh', async () => {
  const ids = Array.from({ length: 60 }, (_, i) => 'sam-' + i);
  read.mockImplementation(async (requested) => ({ success: true, data: requested.map(id => ({ ...sam, id })) }));
  const first = renderHook(() => useUserProfiles(ids.slice(0, 40)));
  const second = renderHook(() => useUserProfiles(ids.slice(10)));
  await flush();
  expect(Object.keys(first.result.current)).toHaveLength(40);
  expect(Object.keys(second.result.current)).toHaveLength(50);
  expect(read.mock.calls.map(([batch]) => batch.length)).toEqual([50, 10]);
  read.mockClear();
  await refresh();
  expect(read.mock.calls.map(([batch]) => batch.length)).toEqual([50, 10]);
});
