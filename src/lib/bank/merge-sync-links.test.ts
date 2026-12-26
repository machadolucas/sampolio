import { describe, expect, it } from 'vitest';
import type { BankAccountLink } from '@/types';
import { mergeSyncLinks } from './merge-sync-links';

const firstSync = '2026-09-10T10:00:00.000Z';
const nextSync = '2026-09-10T16:00:00.000Z';

function makeLink(patch: Partial<BankAccountLink> = {}): BankAccountLink {
  return {
    id: 'card', connectionId: 'connection', accountUid: 'uid-card', currency: 'EUR',
    accountRole: 'credit-card', customName: 'Card', linkedFinancialAccountId: 'old-payer',
    statementDay: 15, paymentDueDay: 23, manualCreditLimit: 1600,
    lastBalance: -80, creditLimit: 1000, availableCredit: 920, lastSyncedAt: firstSync,
    syncCursor: { lastBookingDate: '2026-09-09', lastSeenEntryRefs: ['prior'] },
    ...patch,
  };
}

describe('mergeSyncLinks', () => {
  it('updates bank fields and preserves live link edits and deliberate balance clears', () => {
    const before = makeLink();
    const stored = makeLink({
      customName: 'New name', linkedFinancialAccountId: 'new-payer', statementDay: 12,
      statementCloseOverrides: { '2026-09': '2026-09-11' }, paymentDueDay: 25,
      manualCreditLimit: 2000, expectedMonthlySpend: 70,
    });
    const after = {
      ...before, lastBalance: -100, lastBalanceType: 'ITBD', lastBalanceAt: nextSync,
      creditLimit: undefined, availableCredit: undefined, outstanding: 100, lastSyncedAt: nextSync,
      syncCursor: { lastBookingDate: '2026-09-10', lastSeenEntryRefs: ['new'], backfilledThrough: '2026-09-10' },
    };

    expect(mergeSyncLinks([stored], [before], [after])).toEqual([{
      ...stored, lastBalance: -100, lastBalanceType: 'ITBD', lastBalanceAt: nextSync,
      creditLimit: undefined, availableCredit: undefined, outstanding: 100, lastSyncedAt: nextSync,
      syncCursor: after.syncCursor,
    }]);
    expect(stored.lastBalance).toBe(-80);
    expect(stored.syncCursor?.lastSeenEntryRefs).toEqual(['prior']);
  });

  it('keeps a legacy credit limit edited during refresh and a completed sibling backfill', () => {
    const before = makeLink();
    const stored = makeLink({
      creditLimit: 2300,
      syncCursor: { ...before.syncCursor, backfilledThrough: '2026-09-10' },
    });
    const after = {
      ...before, creditLimit: 1200, lastBalanceAt: nextSync, lastSyncedAt: nextSync,
      syncCursor: { lastBookingDate: '2026-09-10', lastSeenEntryRefs: ['new'] },
    };

    expect(mergeSyncLinks([stored], [before], [after])[0]).toMatchObject({
      ...stored, lastBalanceAt: nextSync, lastSyncedAt: nextSync,
      syncCursor: { ...after.syncCursor, backfilledThrough: '2026-09-10' },
    });
  });

  it('applies a fresh balance equal to the prior amount and keeps a concurrent balance on a miss', () => {
    const before = makeLink({ lastBalanceAt: firstSync, lastBalanceType: 'CLBD', accountRole: 'cash' });
    const stored = [{ ...before, lastBalance: -90, lastBalanceType: 'ITAV' }];
    const result = { ...before, lastSyncedAt: nextSync };

    expect(mergeSyncLinks(stored, [before], [result])[0]).toMatchObject({
      lastBalance: -90, lastBalanceAt: firstSync, lastBalanceType: 'ITAV', lastSyncedAt: nextSync,
    });
    expect(mergeSyncLinks(stored, [before], [{ ...result, lastBalanceAt: nextSync }])[0]).toMatchObject({
      lastBalance: -80, lastBalanceAt: nextSync, lastBalanceType: 'CLBD', lastSyncedAt: nextSync,
    });
  });

  it('retains the live outstanding amount when the bank only reports available credit', () => {
    const before = makeLink({ outstanding: 80 });
    const stored = [{ ...before, outstanding: 90 }];
    const result = {
      ...before, availableCredit: 930, creditLimit: 1010,
      lastBalance: 930, lastBalanceType: 'ITAV', lastBalanceAt: nextSync, lastSyncedAt: nextSync,
    };

    expect(mergeSyncLinks(stored, [before], [result])[0]).toMatchObject({
      outstanding: 90, availableCredit: 930, creditLimit: 1020, lastBalance: 930, lastBalanceAt: nextSync,
    });
  });

  it('keeps the stored order and membership when links disappeared, appeared, changed identity, or were excluded', () => {
    const before = [
      makeLink({ id: 'removed' }), makeLink({ id: 'changed-uid' }),
      makeLink({ id: 'changed-currency' }), makeLink({ id: 'excluded' }),
    ];
    const after = before.map((link) => ({ ...link, lastBalance: -100, lastSyncedAt: nextSync }));
    const stored = [
      makeLink({ id: 'added' }), makeLink({ id: 'excluded', isExcluded: true }),
      makeLink({ id: 'changed-currency', currency: 'USD' }), makeLink({ id: 'changed-uid', accountUid: 'other-uid' }),
    ];

    expect(mergeSyncLinks(stored, before, after)).toBe(stored);
  });

  it('does not apply role-dependent fields if the user changed roles, but can still backfill identity', () => {
    const before = makeLink();
    const after = {
      ...before, lastBalance: -100, lastBalanceAt: nextSync, lastSyncedAt: nextSync,
      syncCursor: { lastBookingDate: '2026-09-10' },
      identificationHash: 'first-hash', identificationHashes: ['first-hash', 'second-hash'],
    };
    const stored = [{ ...before, accountRole: 'cash' as const }];

    expect(mergeSyncLinks(stored, [before], [after])).toEqual([{
      ...stored[0], identificationHash: 'first-hash', identificationHashes: ['first-hash', 'second-hash'],
    }]);
  });

  it('combines observed identification hashes without replacing the stored primary', () => {
    const before = makeLink();
    const stored = [makeLink({ identificationHash: 'stored-hash', identificationHashes: ['stored-hash'] })];
    const after = [makeLink({ identificationHash: 'new-hash', identificationHashes: ['new-hash'] })];

    expect(mergeSyncLinks(stored, [before], after)).toEqual([{
      ...stored[0], identificationHashes: ['stored-hash', 'new-hash'],
    }]);
  });

  it.each([nextSync, '2026-09-10T18:00:00.000Z'])('keeps a newer independent refresh at %s', (lastSyncedAt) => {
    const before = makeLink();
    const after = { ...before, lastBalance: -100, lastSyncedAt: nextSync };
    const stored = [makeLink({ lastBalance: -120, lastSyncedAt })];

    expect(mergeSyncLinks(stored, [before], [after])).toBe(stored);
  });

  it('leaves a skipped link alone even if it was cloned when building the result', () => {
    const before = makeLink();
    const after = { ...before, syncCursor: { ...before.syncCursor, lastSeenEntryRefs: ['prior'] } };
    const stored = [makeLink({ creditLimit: 1500, lastBalance: -140 })];

    expect(mergeSyncLinks(stored, [before], [after])).toBe(stored);
  });
});
