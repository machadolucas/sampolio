// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SplitActivityEvent } from '@/types';

vi.mock('@/lib/hooks/use-user-profiles', () => ({ useUserProfiles: () => new Map() }));

import { SplitActivityFeed } from './split-activity-feed';

afterEach(cleanup);

const event = (over: Partial<SplitActivityEvent>): SplitActivityEvent => ({
  id: 'e1', groupId: 'g1', groupName: 'Home', kind: 'expense', title: 'Groceries', currency: 'EUR',
  amountCents: 3200, viewerNetCents: 1600, actorUserId: 'alex', actorName: 'Alex', date: '2026-12-01',
  createdAt: '2026-12-01T10:00:00.000Z', source: 'manual', ...over,
});

it('says a payment was paid or received, not lent or borrowed', () => {
  render(<SplitActivityFeed events={[
    event({ id: 'a' }),
    event({ id: 'b', viewerNetCents: -1600 }),
    event({ id: 'c', kind: 'payment', title: 'Sam paid Alex', viewerNetCents: -1700 }),
    event({ id: 'd', kind: 'payment', title: 'Alex paid Sam', viewerNetCents: 1800 }),
  ]} />);
  expect(screen.getByText(/^you lent .*16,00/)).toBeTruthy();
  expect(screen.getByText(/^you borrowed .*16,00/)).toBeTruthy();
  expect(screen.getByText(/^you got .*17,00/)).toBeTruthy();
  expect(screen.getByText(/^you paid .*18,00/)).toBeTruthy();
});
