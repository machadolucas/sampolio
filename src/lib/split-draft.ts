// Pure logic behind the shared <SplitEditor> UI: turning the editable "draft"
// (preset choice, or custom amounts/percentages) into a validated SplitSpec the
// engine understands, and rebuilding a draft from a stored expense / spec.
//
// Kept free of React and UI components so it is unit-testable in isolation
// (split-draft.test.ts) and reusable. Money is euros in the draft (what the
// user types) and integer cents in the resolved spec.

import { toCents, fromCents, resolveSplit } from '@/lib/split-utils';
import type { SplitExpenseItem, SplitGroupMember, SplitSpec } from '@/types';

export type SplitPreset = 'me-equal' | 'me-full' | 'other-equal' | 'other-full' | 'custom';
export type CustomSplitMode = 'equal' | 'exact' | 'percent';

export interface SplitDraft {
  preset: SplitPreset;
  payerId: string; // used when preset === 'custom'
  customMode: CustomSplitMode;
  amounts: Record<string, number | null>; // euros per member (exact); null = auto
  percents: Record<string, number | null>; // percent per member; null = auto
}

export function emptyDraft(myId: string): SplitDraft {
  return { preset: 'me-equal', payerId: myId, customMode: 'equal', amounts: {}, percents: {} };
}

/** Used only after the user chooses to change the allocation. A preset must
 * reproduce the recorded cents even when the roster or its order has changed.
 * Native expenses store shares, not the original weights or participant list. */
export function draftFromExpense(e: SplitExpenseItem, myId: string, members: SplitGroupMember[]): SplitDraft {
  const ids = members.map(({ userId }) => userId);
  const payer = e.paidBy?.length === 1 ? e.paidBy[0].userId : '';
  const payerId = ids.includes(payer) ? payer : '';
  const draft: SplitDraft = { ...emptyDraft(myId), preset: 'custom', payerId };
  if (!e.owed?.length || e.amountCents <= 0) return draft;

  const owed = new Map(e.owed.map(({ userId, amountCents }) => [userId, amountCents]));
  const mode = e.splitMode;
  if (payerId && (mode === 'equal' || mode === 'full')) {
    const candidate = resolveSplit(ids, e.amountCents, { paidByUserId: payerId, splitMode: mode });
    if (candidate.owed.length === owed.size &&
        candidate.owed.every((share) => owed.get(share.userId) === share.amountCents)) {
      if (payerId === myId) return { ...draft, preset: mode === 'equal' ? 'me-equal' : 'me-full' };
      if (ids.length === 2) return { ...draft, preset: mode === 'equal' ? 'other-equal' : 'other-full' };
      if (mode === 'equal') return draft;
    }
  }

  // Show percentages only when the stored cents have exact one-decimal
  // percentages. Rounding three thirds to 33.3% each would block the save.
  if (mode === 'percent' && e.owed.every(({ userId, amountCents }) =>
    ids.includes(userId) && Number.isInteger(amountCents * 1000 / e.amountCents))) {
    draft.customMode = 'percent';
    draft.percents = Object.fromEntries(ids.map((id) => [id, (owed.get(id) ?? 0) * 100 / e.amountCents]));
  } else {
    draft.customMode = 'exact';
    draft.amounts = Object.fromEntries(ids.map((id) => [id, fromCents(owed.get(id) ?? 0)]));
  }
  return draft;
}

/** Start an explicit rule allocation change. Unchanged rules always retain
 * their original spec, including ordered participants and share weights. */
export function draftFromSpec(
  spec: SplitSpec, myId: string, members: SplitGroupMember[], amountCents?: number,
): SplitDraft {
  const ids = members.map(({ userId }) => userId);
  const payerId = ids.includes(spec.paidByUserId) ? spec.paidByUserId : '';
  const draft: SplitDraft = { ...emptyDraft(myId), preset: 'custom', payerId };
  const mode = spec.splitMode;
  const cfg = spec.splitConfig ?? {};
  if (!payerId || spec.participantUserIds?.some((id) => !ids.includes(id)) ||
      Object.entries(cfg).some(([id, weight]) => weight > 0 && !ids.includes(id))) {
    // Invalid assignments require an explicit choice before they can be used.
    return { ...draft, payerId: '' };
  }
  if (!spec.participantUserIds && (mode === 'equal' || mode === 'full')) {
    if (payerId === myId) return { ...draft, preset: mode === 'equal' ? 'me-equal' : 'me-full' };
    if (ids.length === 2) return { ...draft, preset: mode === 'equal' ? 'other-equal' : 'other-full' };
    if (mode === 'equal') return draft;
  }
  if (mode === 'exact') {
    draft.customMode = 'exact';
    draft.amounts = Object.fromEntries(ids.map((id) => [id, fromCents(cfg[id] ?? 0)]));
    return draft;
  }
  if (mode === 'percent' && Object.values(cfg).reduce((sum, n) => sum + n, 0) === 100 &&
      Object.keys(cfg).every((id, i) => ids[i] === id)) {
    draft.customMode = 'percent';
    draft.percents = Object.fromEntries(ids.map((id) => [id, cfg[id] ?? 0]));
    return draft;
  }
  // Weighted shares and explicit subsets do not have a dedicated input.
  // Show their exact current cents so an edit starts at the booked amounts.
  if (amountCents && spec.participantUserIds?.length !== 0) {
    try {
      const { owed } = resolveSplit(ids, amountCents, spec);
      const cents = new Map(owed.map((share) => [share.userId, share.amountCents]));
      draft.customMode = 'exact';
      draft.amounts = Object.fromEntries(ids.map((id) => [id, fromCents(cents.get(id) ?? 0)]));
      return draft;
    } catch { /* The editor requires a new allocation below. */ }
  }
  return { ...draft, payerId: '' };
}

/** Equal cents split with the remainder handed to the first ids (deterministic). */
export function splitEqually(cents: number, ids: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const n = ids.length;
  if (n === 0) return out;
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  ids.forEach((id, i) => (out[id] = base + (i < rem ? 1 : 0)));
  return out;
}

export interface DraftResolution {
  spec: SplitSpec | null;
  error?: string;
}

/**
 * Turn a draft into a validated {@link SplitSpec} (or an error to show).
 * For custom amount/percent splits, members with no explicit value absorb the
 * remainder equally — so with two people, one entered value fills the other.
 */
export function resolveDraftSpec(
  draft: SplitDraft,
  members: SplitGroupMember[],
  amountCents: number | null,
  myId: string,
): DraftResolution {
  const memberIds = members.map((m) => m.userId);
  const otherId = members.find((m) => m.userId !== myId)?.userId ?? myId;
  switch (draft.preset) {
    case 'me-equal':
      return { spec: { paidByUserId: myId, splitMode: 'equal' } };
    case 'me-full':
      return { spec: { paidByUserId: myId, splitMode: 'full' } };
    case 'other-equal':
      return { spec: { paidByUserId: otherId, splitMode: 'equal' } };
    case 'other-full':
      return { spec: { paidByUserId: otherId, splitMode: 'full' } };
    case 'custom': {
      const payer = draft.payerId;
      if (!memberIds.includes(payer)) return { spec: null, error: 'Choose who paid' };
      if (draft.customMode === 'equal') return { spec: { paidByUserId: payer, splitMode: 'equal' } };
      if (!amountCents || amountCents <= 0) return { spec: null, error: 'Enter an amount first' };

      if (draft.customMode === 'exact') {
        const touched = memberIds.filter((id) => draft.amounts[id] != null);
        const auto = memberIds.filter((id) => draft.amounts[id] == null);
        const cfg: Record<string, number> = {};
        let touchedSum = 0;
        for (const id of touched) {
          const c = toCents(draft.amounts[id] as number);
          cfg[id] = c;
          touchedSum += c;
        }
        const remaining = amountCents - touchedSum;
        if (remaining < 0) return { spec: null, error: 'Assigned amounts exceed the total' };
        if (auto.length === 0 && remaining !== 0) return { spec: null, error: 'Amounts must add up to the total' };
        Object.assign(cfg, splitEqually(remaining, auto));
        for (const id of memberIds) if (!(id in cfg)) cfg[id] = 0;
        return { spec: { paidByUserId: payer, splitMode: 'exact', splitConfig: cfg } };
      }

      // percent
      const touched = memberIds.filter((id) => draft.percents[id] != null);
      const auto = memberIds.filter((id) => draft.percents[id] == null);
      const touchedSum = touched.reduce((a, id) => a + (draft.percents[id] as number), 0);
      const remaining = 100 - touchedSum;
      if (remaining < -0.01) return { spec: null, error: 'Percentages exceed 100%' };
      if (auto.length === 0 && Math.abs(remaining) > 0.01) return { spec: null, error: 'Percentages must add up to 100%' };
      // Clamp: the 0.01 tolerance above can leave a hair-negative remainder,
      // and the server rejects negative split weights.
      const perAuto = auto.length ? Math.max(0, remaining / auto.length) : 0;
      const cfg: Record<string, number> = {};
      for (const id of memberIds) cfg[id] = draft.percents[id] != null ? (draft.percents[id] as number) : perAuto;
      return { spec: { paidByUserId: payer, splitMode: 'percent', splitConfig: cfg } };
    }
  }
}
