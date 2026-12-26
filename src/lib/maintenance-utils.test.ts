import { describe, expect, it } from 'vitest';
import { computeCompactionPlan, expiredOverrideCutoff } from './maintenance-utils';
import { calculateProjection } from './projection';
import { createMockAccount, createMockPlannedItem, createMockRecurringItem } from '@/test/mocks';
import type { BalanceSnapshot, PlannedItem } from '@/types';

const account = createMockAccount({ id: 'acc-A', startingDate: '2025-01', startingBalance: 1000 });
const recurring = createMockRecurringItem({
  id: 'rec-1', accountId: account.id, startDate: '2025-01', amount: 100, type: 'expense',
});
const anchor: BalanceSnapshot = {
  id: 's-anchor',
  userId: account.userId,
  entityType: 'cash-account',
  entityId: account.id,
  yearMonth: '2026-04',
  expectedBalance: 1000,
  actualBalance: 900,
  variance: -100,
  createdAt: '2026-04-01T00:00:00Z',
};

function override(id: string, scheduledDate = '2026-01', extra: Partial<PlannedItem> = {}): PlannedItem {
  return createMockPlannedItem({
    id,
    accountId: account.id,
    kind: 'one-off',
    scheduledDate,
    amount: 250,
    isRecurringOverride: true,
    linkedRecurringItemId: recurring.id,
    ...extra,
  });
}

describe('computeCompactionPlan', () => {
  it('only proposes expired occurrences and preserves the cash forecast after removal', () => {
    const plannedItems = [
      override('old'),
      override('old-skip', '2026-01', { skipOccurrence: true }),
      override('cutoff', '2026-02'),
      override('active', '2026-05'),
      override('regular-item', '2026-01', { isRecurringOverride: false }),
    ];
    const plan = computeCompactionPlan([anchor], [{ account, plannedItems }], '2026-09');
    expect(plan).toEqual({ overrides: [
      { accountId: account.id, itemId: 'old' },
      { accountId: account.id, itemId: 'old-skip' },
    ] });

    const removed = new Set(plan.overrides.map((item) => item.itemId));
    const remaining = plannedItems.filter((item) => !removed.has(item.id));
    expect(calculateProjection(account, [recurring], remaining, [], undefined, anchor))
      .toEqual(calculateProjection(account, [recurring], plannedItems, [], undefined, anchor));
    expect(computeCompactionPlan([anchor], [{ account, plannedItems: remaining }], '2026-09'))
      .toEqual({ overrides: [] });
  });

  it('leaves uncertain, reimbursable and card-linked records in place', () => {
    const plannedItems = [
      override('valid'),
      override('invalid-month', '2025-13'),
      override('missing-date', undefined, { scheduledDate: undefined }),
      override('missing-series', '2026-01', { linkedRecurringItemId: undefined }),
      override('unsafe-series', '2026-01', { linkedRecurringItemId: '../series' }),
      override('../unsafe-item'),
      override('other-account', '2026-01', { accountId: 'acc-B' }),
      override('repeating', '2026-01', { kind: 'repeating', firstOccurrence: '2026-05' }),
      override('reimbursable', '2026-01', { isReimbursable: true }),
      override('received', '2026-01', { reimbursementStatus: 'received' }),
      override('reimbursement-month', '2026-01', { expectedReimbursementMonth: '2026-10' }),
      override('card', '2026-01', { paidByCardLinkId: 'card-1' }),
    ];
    expect(computeCompactionPlan([anchor], [{ account, plannedItems }], '2026-09'))
      .toEqual({ overrides: [{ accountId: account.id, itemId: 'valid' }] });
  });

  it('uses the account start when there is no cash snapshot for the account', () => {
    const snapshots: BalanceSnapshot[] = [
      { ...anchor, entityType: 'investment' },
      { ...anchor, entityId: 'acc-B' },
    ];
    const plannedItems = [override('old'), override('before-start', '2024-10')];
    expect(computeCompactionPlan(snapshots, [{ account, plannedItems }], '2026-09'))
      .toEqual({ overrides: [{ accountId: account.id, itemId: 'before-start' }] });
  });

  it('keeps records when a stored cash snapshot month is invalid', () => {
    const snapshots = [anchor, { ...anchor, id: 'invalid-anchor', yearMonth: '2026-99' }];
    expect(computeCompactionPlan(snapshots, [{ account, plannedItems: [override('old')] }], '2026-09'))
      .toEqual({ overrides: [] });
  });

  it('clamps a future anchor to keep the current card cycle and cutoff month eligible for forecasting', () => {
    const futureAnchor = { ...anchor, yearMonth: '2027-01' };
    const plannedItems = [
      override('old', '2026-06'),
      override('cutoff', '2026-07'),
      override('open-card-cycle', '2026-09'),
    ];
    expect(expiredOverrideCutoff(futureAnchor.yearMonth, '2026-09')).toBe('2026-07');
    expect(computeCompactionPlan([futureAnchor], [{ account, plannedItems }], '2026-09'))
      .toEqual({ overrides: [{ accountId: account.id, itemId: 'old' }] });
  });
});
