import { v4 as uuidv4 } from 'uuid';
import type { BankAccountLink } from '@/types';
import type { MappedBankAccount } from './mappers';
import { linkIdentityHashes, linksShareIdentity } from './link-identity';

/** Hashes that only one of these accounts has; a shared one can't tell them apart. */
function distinctiveHashes(accounts: readonly Parameters<typeof linkIdentityHashes>[0][]): Set<string> {
  const counts = new Map<string, number>();
  for (const account of accounts) {
    for (const hash of linkIdentityHashes(account)) counts.set(hash, (counts.get(hash) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count === 1).map(([hash]) => hash));
}

/**
 * Which stored link each freshly-mapped account continues. Strongest evidence
 * first across ALL accounts, and each link is used once: a weak match can never
 * take a link that another account matches better, and two accounts never end up
 * sharing one link (and so one ledger).
 */
function matchExisting(
  existing: BankAccountLink[],
  mapped: MappedBankAccount[]
): Map<MappedBankAccount, BankAccountLink> {
  const inExisting = distinctiveHashes(existing);
  const inMapped = distinctiveHashes(mapped);
  const rules: ((m: MappedBankAccount, e: BankAccountLink) => boolean)[] = [
    (m, e) => linksShareIdentity({ ...m, id: '' }, e),
    (m, e) => e.accountUid === m.accountUid || (!!m.iban && e.iban === m.iban),
    // E.g. a replaced card: a new number, but the bank's own id for it stays.
    (m, e) =>
      !(m.iban && e.iban) &&
      linkIdentityHashes(m).some((h) => inMapped.has(h) && inExisting.has(h) && linkIdentityHashes(e).includes(h)),
  ];

  const matches = new Map<MappedBankAccount, BankAccountLink>();
  const taken = new Set<BankAccountLink>();
  for (const sameAccount of rules) {
    for (const m of mapped) {
      if (matches.has(m)) continue;
      const prior = existing.find((e) => !taken.has(e) && sameAccount(m, e));
      if (!prior) continue;
      matches.set(m, prior);
      taken.add(prior);
    }
  }
  return matches;
}

/**
 * Merge freshly-mapped accounts with existing links, preserving stable link ids
 * and any user configuration (role, linked financial account, custom name, card
 * cycle config) across re-consent. Accounts are re-matched in priority order,
 * one to one (`matchExisting`):
 *
 *   1. `linksShareIdentity` — Enable Banking hashes every identification basis it
 *      knows for an account (IBAN, BBAN, …) and returns them all in
 *      `identification_hashes`; the hashes are constant across sessions AND users
 *      (per EB's FAQ), but *which* one is the primary `identification_hash` can
 *      change. One side's primary among the other's hashes survives that, and
 *      survives the no-IBAN + rotated-uid case (typically credit cards).
 *   2. `accountUid` (stable only within a session; EB rotates it on every
 *      re-authorisation) or IBAN (absent on cards).
 *   3. Any other hash that belongs to exactly one account on both sides, unless
 *      both have an IBAN (which rule 2 already compared). A hash several accounts
 *      share is no evidence: banks that name accounts after their holder give all
 *      of that person's accounts the same name-based hash.
 *
 * On re-consent (a `prior` link exists) we additionally **clear**
 * `syncCursor.backfilledThrough` so the post-SCA sync re-runs a full ~24-month
 * backfill (`BACKFILL_DAYS`). Re-consent happens inside the bank's ~1h "fresh
 * session" — the only window where ASPSPs serve deep history — so it's exactly
 * when an already-connected account's history can be deepened. The dedup merge
 * folds the re-fetched window over existing transactions, so nothing is lost or
 * duplicated; every other field of the link is preserved. A matched link keeps
 * the **union** of its stored hashes and the freshly-mapped ones, so the set only
 * ever grows and a future re-consent has more to match on.
 */
export function reconcileLinks(
  existing: BankAccountLink[],
  mapped: MappedBankAccount[],
  connectionId: string
): BankAccountLink[] {
  const matches = matchExisting(existing, mapped);
  return mapped.map((m) => {
    const prior = matches.get(m);
    if (prior) {
      const union = [...new Set([...linkIdentityHashes(prior), ...linkIdentityHashes(m)])];
      return {
        ...prior, // keep id, accountRole, linkedFinancialAccountId, custom name, card config
        connectionId,
        accountUid: m.accountUid,
        identificationHash: m.identificationHash ?? prior.identificationHash,
        identificationHashes: union.length ? union : undefined,
        iban: m.iban ?? prior.iban,
        name: m.name ?? prior.name,
        currency: m.currency,
        // Force a fresh deep backfill on the next sync (see doc comment above).
        syncCursor: prior.syncCursor
          ? { ...prior.syncCursor, backfilledThrough: undefined }
          : prior.syncCursor,
      };
    }
    return {
      id: uuidv4(),
      connectionId,
      accountUid: m.accountUid,
      identificationHash: m.identificationHash,
      identificationHashes: m.identificationHashes,
      iban: m.iban,
      name: m.name,
      currency: m.currency,
      accountRole: m.accountRole,
    };
  });
}
