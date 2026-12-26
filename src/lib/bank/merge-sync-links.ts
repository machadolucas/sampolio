import type { BankAccountLink } from '@/types';
import { linkIdentityHashes } from './link-identity';
import { pickCardBalances } from './mappers';

function sameValues(left: string[] | undefined, right: string[] | undefined): boolean {
  return left === right || (
    !!left && !!right && left.length === right.length && left.every((value, index) => value === right[index])
  );
}

function mergeBalance(
  stored: BankAccountLink,
  before: BankAccountLink,
  after: BankAccountLink,
): Partial<BankAccountLink> {
  if (!after.lastBalanceAt || after.lastBalanceAt === before.lastBalanceAt ||
      Date.parse(after.lastBalanceAt) < Date.parse(stored.lastBalanceAt ?? '')) return {};

  // Keep the balance, its basis, and its fetch time from the same observation.
  const patch: Partial<BankAccountLink> = {
    lastBalance: after.lastBalance,
    lastBalanceType: after.lastBalanceType,
    lastBalanceAt: after.lastBalanceAt,
    outstanding: after.outstanding,
    availableCredit: after.availableCredit,
  };
  let creditLimit = after.creditLimit;
  if (stored.accountRole === 'credit-card' && after.lastBalanceType &&
      after.lastBalance !== undefined && after.availableCredit !== undefined) {
    const balance = { currency: after.currency, amount: after.lastBalance, type: after.lastBalanceType };
    if (!pickCardBalances([balance]).booked) {
      // The response contained available credit only. Use the latest booked amount.
      patch.outstanding = stored.outstanding;
      creditLimit = stored.outstanding === undefined ? stored.creditLimit : after.availableCredit + stored.outstanding;
    }
  }
  // Older editors could also write this field. Keep a concurrent user edit.
  if (stored.creditLimit === before.creditLimit) patch.creditLimit = creditLimit;
  return patch;
}

/** Apply only changes made by this refresh, keeping the live link list and settings. */
export function mergeSyncLinks(
  stored: BankAccountLink[],
  before: BankAccountLink[],
  after: BankAccountLink[],
): BankAccountLink[] {
  const beforeById = new Map(before.map((link) => [link.id, link]));
  const afterById = new Map(after.map((link) => [link.id, link]));
  let changed = false;
  const merged = stored.map((link) => {
    const prior = beforeById.get(link.id);
    const result = afterById.get(link.id);
    if (!prior || !result || prior === result || link.isExcluded || prior.isExcluded || result.isExcluded ||
        prior.accountUid !== link.accountUid || result.accountUid !== link.accountUid ||
        prior.currency !== link.currency || result.currency !== link.currency) return link;

    const patch: Partial<BankAccountLink> = {};
    if (!link.identificationHash && result.identificationHash && result.identificationHash !== prior.identificationHash) {
      patch.identificationHash = result.identificationHash;
    }
    if (result.identificationHashes?.length && !sameValues(prior.identificationHashes, result.identificationHashes)) {
      const hashes = [...new Set([...linkIdentityHashes(link), ...linkIdentityHashes(result)])];
      if (!sameValues(link.identificationHashes, hashes)) patch.identificationHashes = hashes;
    }

    const storedTime = Date.parse(link.lastSyncedAt ?? '');
    const resultTime = Date.parse(result.lastSyncedAt ?? '');
    const newerRefresh = storedTime > resultTime || (
      storedTime === resultTime && link.lastSyncedAt !== prior.lastSyncedAt
    );
    if (!newerRefresh && link.accountRole === prior.accountRole && link.accountRole === result.accountRole) {
      Object.assign(patch, mergeBalance(link, prior, result));
      if (result.lastSyncedAt && result.lastSyncedAt !== prior.lastSyncedAt) patch.lastSyncedAt = result.lastSyncedAt;

      if (result.syncCursor) {
        const cursor: NonNullable<BankAccountLink['syncCursor']> = {};
        if (result.syncCursor.lastBookingDate !== prior.syncCursor?.lastBookingDate) {
          cursor.lastBookingDate = result.syncCursor.lastBookingDate;
        }
        if (!sameValues(result.syncCursor.lastSeenEntryRefs, prior.syncCursor?.lastSeenEntryRefs)) {
          cursor.lastSeenEntryRefs = result.syncCursor.lastSeenEntryRefs;
        }
        if (result.syncCursor.backfilledThrough !== prior.syncCursor?.backfilledThrough) {
          cursor.backfilledThrough = result.syncCursor.backfilledThrough;
        }
        if (Object.keys(cursor).length) patch.syncCursor = { ...link.syncCursor, ...cursor };
      }
    }

    if (!Object.keys(patch).length) return link;
    changed = true;
    return { ...link, ...patch };
  });
  return changed ? merged : stored;
}
