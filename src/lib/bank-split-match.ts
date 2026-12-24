import { differenceInCalendarDays } from 'date-fns';
import type { BankRepaymentReview, SplitDuplicateCandidate, SplitExpense, SplitLinkCandidate } from '@/types';
import { toCents } from './split-utils';

export interface BankTxForMatch {
  id: string;
  linkedAccountId?: string;
  ownerUserId?: string;
  amount: number;
  currency: string;
  bookingDate: string;
  transactionDate?: string;
  counterpartyName?: string;
  remittanceInfo?: string;
  status?: 'booked' | 'pending' | 'other';
}

export interface BankSplitMatch {
  kind: 'linked' | 'heuristic' | 'recovered' | 'amount-changed';
  paymentFromUserId?: string;
  expenseId: string;
  groupId: string;
  groupName: string;
  title: string;
  date: string;
  amountCents: number;
  currency: string;
  addedBy?: string;
  related?: BankSplitMatch[];
}

const HEURISTIC_DAY_TOLERANCE = 3;

function toDate(value: string): Date {
  return new Date(`${value.slice(0, 10)}T00:00:00`);
}

function normalizeName(value: string | undefined): string {
  return (value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Conservative merchant affinity for duplicate/recovery decisions. */
export function hasStrongMerchantMatch(a: string | undefined, b: string | undefined): boolean {
  const left = normalizeName(a);
  const right = normalizeName(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if ((right.length >= 5 && left.includes(right)) || (left.length >= 5 && right.includes(left))) return true;
  const leftTokens = new Set(left.split(' '));
  const generic = new Set(['berlin', 'payment', 'payments', 'card', 'shop', 'store', 'unknown', 'merchant']);
  const meaningful = right.split(' ').filter((token) => token.length >= 5 && !generic.has(token));
  return meaningful.length > 0 && meaningful.some((token) => leftTokens.has(token));
}

function toMatch(kind: BankSplitMatch['kind'], candidate: SplitLinkCandidate): BankSplitMatch {
  return {
    kind,
    paymentFromUserId: candidate.paymentFromUserId,
    expenseId: candidate.expenseId,
    groupId: candidate.groupId,
    groupName: candidate.groupName,
    title: candidate.title,
    date: candidate.date,
    amountCents: candidate.amountCents,
    currency: candidate.currency,
    addedBy: candidate.addedBy,
  };
}

/** Repayment review is scoped to the selected parties by the caller. A replacement
 * needs the same bank sender. A common surname alone cannot identify a transfer. */
export function getBankRepaymentCandidate(
  tx: BankTxForMatch,
  payment: Pick<SplitLinkCandidate, 'date' | 'currency' | 'amountCents' | 'bankLink'>,
  source?: BankTxForMatch,
): BankRepaymentReview['candidates'][number]['kind'] | null {
  if (tx.amount <= 0 || tx.status === 'other' || tx.currency !== payment.currency) return null;
  const link = payment.bankLink;
  const equalAmount = payment.amountCents === toCents(tx.amount);
  const txDate = toDate(tx.transactionDate ?? tx.bookingDate);
  // A link whose account was disconnected says no more than a payment typed by hand.
  if (!link?.linkedAccountId) {
    const distance = Math.abs(differenceInCalendarDays(txDate, toDate(payment.date)));
    return equalAmount && distance <= HEURISTIC_DAY_TOLERANCE ? 'manual' : null;
  }
  if (link.linkedAccountId !== tx.linkedAccountId || (tx.ownerUserId && link.ownerUserId !== tx.ownerUserId)) return null;
  if (link.txId === tx.id) return equalAmount ? null : 'amount-changed';
  if (link.previousTxId === tx.id || link.status !== 'pending' || tx.status !== 'booked') return null;
  if (source && source.status !== 'pending') return null;
  const sender = (name?: string) => name?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!sender(link.counterpartyName) || sender(link.counterpartyName) !== sender(tx.counterpartyName)) return null;
  const distance = Math.abs(differenceInCalendarDays(txDate, toDate(link.transactionDate ?? payment.date)));
  if (distance > HEURISTIC_DAY_TOLERANCE) return null;
  return equalAmount ? 'pending' : 'amount-changed';
}

function isRecoveredLink(tx: BankTxForMatch, candidate: SplitLinkCandidate, source?: BankTxForMatch): boolean {
  const link = candidate.bankLink;
  if (!link || link.txId === tx.id || !tx.linkedAccountId) return false;
  if (tx.status && tx.status !== 'booked') return false;
  if (source?.status && source.status !== 'pending') return false;
  if (tx.ownerUserId && link.ownerUserId !== tx.ownerUserId) return false;
  // Without an account (it was disconnected since) only the content below can tell.
  if (link.linkedAccountId && link.linkedAccountId !== tx.linkedAccountId) return false;
  if (link.ownerUserId.length === 0) return false;
  if (candidate.currency !== tx.currency) return false;
  if (link.amount == null || Math.round(link.amount * 100) !== Math.round(tx.amount * 100)) return false;
  if (!hasStrongMerchantMatch(tx.counterpartyName, link.counterpartyName)) return false;
  return Math.abs(differenceInCalendarDays(
    toDate(tx.transactionDate ?? tx.bookingDate),
    toDate(candidate.date),
  )) <= HEURISTIC_DAY_TOLERANCE;
}

function setMatches(
  result: Map<string, BankSplitMatch>,
  txId: string,
  candidates: SplitLinkCandidate[],
  kind: BankSplitMatch['kind'],
): void {
  const matches = candidates.map((candidate) => toMatch(kind, candidate));
  const primary = matches[0];
  if (!primary) return;
  if (matches.length > 1) primary.related = matches.slice(1);
  result.set(txId, primary);
}

/** Shared by the initial server read and the Bank ledger's immediate save feedback. */
export function splitCandidateFromExpense(
  expense: SplitExpense,
  group: { id: string; name: string; isArchived?: boolean },
): SplitLinkCandidate | null {
  if (expense.kind === 'payment' && !expense.bankLink) return null;
  return {
    expenseId: expense.id,
    groupId: group.id,
    groupName: group.name,
    title: expense.kind === 'expense' ? expense.title : 'Repayment',
    ...(expense.kind === 'payment' && { paymentFromUserId: expense.fromUserId }),
    ...(group.isArchived && { archived: true }),
    date: expense.date,
    amountCents: expense.amountCents,
    currency: expense.currency,
    bankLink: expense.bankLink
      ? {
          txId: expense.bankLink.txId,
          linkedAccountId: expense.bankLink.linkedAccountId,
          ownerUserId: expense.bankLink.ownerUserId,
          bookingDate: expense.bankLink.bookingDate,
          amount: expense.bankLink.amount,
          counterpartyName: expense.bankLink.counterpartyName,
          ...(expense.kind === 'payment' && {
            status: expense.bankLink?.status,
            transactionDate: expense.bankLink?.transactionDate,
            previousTxId: expense.bankLink?.previousTxId,
          }),
        }
      : undefined,
  };
}

/** Replace the candidate with the same `expenseId`, else append. Never mutates `list`. */
export function upsertSplitCandidate(
  list: readonly SplitLinkCandidate[],
  candidate: SplitLinkCandidate,
): SplitLinkCandidate[] {
  const index = list.findIndex((c) => c.expenseId === candidate.expenseId);
  if (index < 0) return [...list, candidate];
  const next = [...list];
  next[index] = candidate;
  return next;
}

/** Explicit links are resolved first, then stale-link recovery, then heuristics. */
export function matchTransactionsToSplits(
  transactions: BankTxForMatch[],
  candidates: SplitLinkCandidate[],
): Map<string, BankSplitMatch> {
  const result = new Map<string, BankSplitMatch>();
  if (transactions.length === 0 || candidates.length === 0) return result;

  const candidatesByTxId = new Map<string, SplitLinkCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.bankLink) continue;
    for (const id of [candidate.bankLink.txId, candidate.bankLink.previousTxId]) {
      if (!id) continue;
      const rows = candidatesByTxId.get(id) ?? [];
      rows.push(candidate);
      candidatesByTxId.set(id, rows);
    }
  }

  const matchedTransactions = new Set<string>();
  const matchedExpenses = new Set<string>();

  // Pass 1: every exact link wins, regardless of candidate order.
  for (const transaction of transactions) {
    const exact = (candidatesByTxId.get(transaction.id) ?? []).filter(candidate =>
      !transaction.linkedAccountId || candidate.bankLink?.linkedAccountId === transaction.linkedAccountId);
    if (exact.length === 0) continue;
    const changed = exact.some(candidate => candidate.paymentFromUserId && !candidate.receivedByOther
      && candidate.bankLink?.txId === transaction.id && candidate.amountCents !== toCents(transaction.amount));
    setMatches(result, transaction.id, exact, changed ? 'amount-changed' : 'linked');
    matchedTransactions.add(transaction.id);
    exact.forEach((candidate) => matchedExpenses.add(candidate.expenseId));
  }

  // Pass 2: recover links whose pending id was replaced by a booked id.
  const transactionsById = new Map(transactions.map(transaction => [transaction.id, transaction]));
  const linkedExpenses = candidates.filter((candidate) => candidate.bankLink?.linkedAccountId && !candidate.paymentFromUserId);
  const reviewablePayments = candidates.filter((candidate) =>
    candidate.bankLink && candidate.paymentFromUserId && !candidate.archived && !candidate.receivedByOther);
  for (const transaction of transactions) {
    if (matchedTransactions.has(transaction.id)) continue;
    if (transaction.amount > 0) {
      const suggestions: BankSplitMatch[] = [];
      for (const candidate of reviewablePayments) {
        const reason = getBankRepaymentCandidate(transaction, candidate, transactionsById.get(candidate.bankLink!.txId));
        if (reason) suggestions.push(toMatch(reason === 'amount-changed' ? reason : 'recovered', candidate));
      }
      const [first, ...related] = suggestions;
      if (first) result.set(transaction.id, related.length ? { ...first, related } : first);
      continue;
    }
    const recovered = linkedExpenses.filter((candidate) =>
      isRecoveredLink(transaction, candidate, transactionsById.get(candidate.bankLink!.txId)));
    if (recovered.length === 0) continue;
    setMatches(result, transaction.id, recovered, 'recovered');
    matchedTransactions.add(transaction.id);
    recovered.forEach((candidate) => matchedExpenses.add(candidate.expenseId));
  }

  // Pass 3, one to one: unlinked manual rows (exact cents, ±3 purchase-date days)
  // and links whose account was disconnected, e.g. to add the bank again.
  const byAmount = new Map<string, SplitLinkCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.bankLink || matchedExpenses.has(candidate.expenseId)) continue;
    const key = `${candidate.currency}:${candidate.amountCents}`;
    byAmount.set(key, [...(byAmount.get(key) ?? []), candidate]);
  }
  const orphanedExpenses = candidates.filter((candidate) =>
    candidate.bankLink && !candidate.bankLink.linkedAccountId && !candidate.paymentFromUserId);
  const pairs: { transactionId: string; candidate: SplitLinkCandidate; kind: 'heuristic' | 'recovered'; distance: number; name: boolean }[] = [];
  for (const transaction of transactions) {
    if (matchedTransactions.has(transaction.id) || transaction.amount >= 0) continue;
    const key = `${transaction.currency}:${Math.round(Math.abs(transaction.amount) * 100)}`;
    const txDate = toDate(transaction.transactionDate ?? transaction.bookingDate);
    for (const candidate of byAmount.get(key) ?? []) {
      const distance = Math.abs(differenceInCalendarDays(txDate, toDate(candidate.date)));
      if (distance <= HEURISTIC_DAY_TOLERANCE) {
        pairs.push({ transactionId: transaction.id, candidate, kind: 'heuristic', distance, name: hasStrongMerchantMatch(transaction.counterpartyName, candidate.title) });
      }
    }
    for (const candidate of orphanedExpenses) {
      if (!isRecoveredLink(transaction, candidate)) continue;
      // The booking date the link kept tells repeated purchases apart.
      const distance = Math.abs(differenceInCalendarDays(toDate(transaction.bookingDate), toDate(candidate.bankLink!.bookingDate ?? candidate.date)));
      pairs.push({ transactionId: transaction.id, candidate, kind: 'recovered', distance, name: true });
    }
  }
  pairs.sort((a, b) => (a.name === b.name ? 0 : a.name ? -1 : 1) || a.distance - b.distance || b.candidate.date.localeCompare(a.candidate.date));
  for (const pair of pairs) {
    if (matchedTransactions.has(pair.transactionId) || matchedExpenses.has(pair.candidate.expenseId)) continue;
    setMatches(result, pair.transactionId, [pair.candidate], pair.kind);
    matchedTransactions.add(pair.transactionId);
    matchedExpenses.add(pair.candidate.expenseId);
  }
  return result;
}

/** Non-consuming duplicate search used by the save warning and server guard. */
export function findSplitDuplicateCandidates(
  transaction: BankTxForMatch,
  candidates: SplitLinkCandidate[],
  groupId?: string,
): SplitDuplicateCandidate[] {
  if (transaction.amount >= 0) return [];
  const transactionCents = Math.round(Math.abs(transaction.amount) * 100);
  const transactionDate = toDate(transaction.transactionDate ?? transaction.bookingDate);
  return candidates
    .filter((candidate) => !candidate.paymentFromUserId && (!groupId || candidate.groupId === groupId))
    .flatMap((candidate): SplitDuplicateCandidate[] => {
      const exactLink = candidate.bankLink?.txId === transaction.id;
      if (exactLink) {
        return [{
          expenseId: candidate.expenseId,
          groupId: candidate.groupId,
          groupName: candidate.groupName,
          title: candidate.title,
          date: candidate.date,
          amountCents: candidate.amountCents,
          currency: candidate.currency,
          addedBy: candidate.addedBy,
          kind: 'linked',
        }];
      }
      if (candidate.currency !== transaction.currency) return [];
      if (Math.abs(differenceInCalendarDays(transactionDate, toDate(candidate.date))) > HEURISTIC_DAY_TOLERANCE) return [];
      const amountDifference = Math.abs(candidate.amountCents - transactionCents);
      const exactAmount = amountDifference === 0;
      const recovered = isRecoveredLink(transaction, candidate);
      const strongName = hasStrongMerchantMatch(transaction.counterpartyName, candidate.bankLink?.counterpartyName ?? candidate.title);
      const nearAmount = amountDifference <= Math.max(100, Math.round(transactionCents * 0.02));
      if (!exactLink && !recovered && !exactAmount && !(nearAmount && strongName)) return [];
      return [{
        expenseId: candidate.expenseId,
        groupId: candidate.groupId,
        groupName: candidate.groupName,
        title: candidate.title,
        date: candidate.date,
        amountCents: candidate.amountCents,
        currency: candidate.currency,
        addedBy: candidate.addedBy,
        kind: exactLink ? 'linked' : recovered ? 'recovered' : 'heuristic',
      }];
    })
    .sort((a, b) => (a.kind === 'linked' ? -1 : b.kind === 'linked' ? 1 : 0) || Math.abs(a.amountCents - transactionCents) - Math.abs(b.amountCents - transactionCents));
}
