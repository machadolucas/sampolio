import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('@/lib/auth', () => ({ auth: async () => (h.userId ? { user: { id: h.userId } } : null) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', async (original) => ({ ...(await original<object>()), notifySplitActivity: vi.fn() }));

import { closeDb } from '@/lib/db/sqlite/client';
import {
  createBankConnection, deleteBankConnection, getBankConnectionById, setConnectionLinkedAccounts, updateBankConnection,
} from '@/lib/db/bank-connections';
import { deleteBankTransactionsForAccount, getBankTransactions, writeBankTransactions } from '@/lib/db/bank-transactions';
import { addExpense, createSplitGroup, getAllExpenses, updateSplitGroup } from '@/lib/db/split-groups';
import { createUser } from '@/lib/db/users';
import { matchTransactionsToSplits, type BankSplitMatch } from '@/lib/bank-split-match';
import { ALL_ACCOUNTS_ID } from '@/lib/bank-utils';
import { gatherSpending } from '@/lib/spending-inputs';
import { getBankLedger } from './bank-page';
import {
  confirmSplitBankLink, createSplitExpense, deleteSplitExpense, findMyBankTransaction, getMySplitLinkCandidates,
  recordBankRepayment,
} from './split-groups';
import { undoDelete } from './undo';
import type { BankAccountLink, BankTransaction, SplitExpenseItem, SplitGroup } from '@/types';

/** Sam's joint account, also linked by Alex. The bank names accounts after Sam,
 * so her private one carries the same name-based hash. */
const JOINT = { identificationHash: 'iban-joint', identificationHashes: ['iban-joint', 'name-sam'] };
const SAM_PRIVATE = { identificationHash: 'iban-private', identificationHashes: ['iban-private', 'name-sam'] };

let tmp: ReturnType<typeof useTempDataDir>;
let alex: string;
let sam: string;
let group: SplitGroup;
let samConnection: string;

const tx = (id: string, linkedAccountId: string, over: Partial<BankTransaction> = {}): BankTransaction => ({
  id, linkedAccountId, dedupKey: `ref-${id}`, bookingDate: '2026-12-14', amount: -20, currency: 'EUR', status: 'booked',
  counterpartyName: 'Corner Shop', firstSeenAt: '', lastSeenAt: '', ...over,
});

async function connect(userId: string, links: (Partial<BankAccountLink> & { id: string })[], bank = 'Joint Bank'): Promise<string> {
  const { id } = await createBankConnection(userId, { aspspName: bank, aspspCountry: 'FI', status: 'active' });
  await setConnectionLinkedAccounts(userId, id, links.map((link) => ({
    connectionId: id, accountUid: `uid-${link.id}`, currency: 'EUR', accountRole: 'cash', ...link,
  })));
  return id;
}

/** Split a row of one's own ledger, as "Split this" does. */
async function split(userId: string, linkedAccountId: string, txId: string, over: { acknowledged?: string[]; groupId?: string } = {}) {
  h.userId = userId;
  const row = (await getBankTransactions(userId, linkedAccountId)).find((t) => t.id === txId)!;
  return createSplitExpense(over.groupId ?? group.id, {
    title: row.counterpartyName ?? 'Purchase', category: 'Groceries', amountCents: Math.round(-row.amount * 100), date: row.bookingDate,
    split: { paidByUserId: sam, splitMode: 'equal' },
    bankLink: { txId, linkedAccountId, bookingDate: row.bookingDate, amount: row.amount, currency: 'EUR' },
    acknowledgedDuplicateExpenseIds: over.acknowledged,
  });
}

/** The labels a person sees on one of their accounts, as the Bank page works them out. */
async function labels(userId: string, linkedAccountId: string): Promise<Record<string, BankSplitMatch['kind']>> {
  h.userId = userId;
  const ledger = (await getBankLedger(linkedAccountId)).data!;
  const matches = matchTransactionsToSplits(ledger.transactions, ledger.splitCandidates!);
  return Object.fromEntries([...matches].map(([id, match]) => [id, match.kind]));
}

beforeEach(async () => {
  closeDb();
  tmp = useTempDataDir('sampolio-shared-account-');
  alex = (await createUser('alex@example.com', 'Synthetic-Only-2026!', 'Alex')).id;
  sam = (await createUser('sam@example.com', 'Synthetic-Only-2026!', 'Sam')).id;
  group = await createSplitGroup(
    { userId: alex, email: 'alex@example.com', name: 'Alex' }, { name: 'Home', currency: 'EUR' },
    [{ userId: sam, email: 'sam@example.com', name: 'Sam', role: 'member' }],
  );
  await connect(alex, [{ id: 'alex-joint', ...JOINT }]);
  await connect(alex, [{ id: 'alex-card', identificationHash: 'card' }], 'Card Bank');
  samConnection = await connect(sam, [{ id: 'sam-joint', ...JOINT }, { id: 'sam-private', ...SAM_PRIVATE }]);

  // "shared" came through one sync, so both copies have it under one id. "old" was
  // fetched by each person alone: other ids, the bank's reference in common.
  await writeBankTransactions(alex, 'alex-joint', [
    tx('shared', 'alex-joint'),
    tx('old-alex', 'alex-joint', { dedupKey: 'ref-old', bookingDate: '2026-11-03', amount: -31.5, counterpartyName: 'Bakery' }),
    tx('unsplit', 'alex-joint', { bookingDate: '2026-12-19', amount: -9.4, counterpartyName: 'Market' }),
  ]);
  await writeBankTransactions(sam, 'sam-joint', [
    tx('shared', 'sam-joint'),
    tx('old-sam', 'sam-joint', { dedupKey: 'ref-old', bookingDate: '2026-11-03', amount: -31.5, counterpartyName: 'Bakery' }),
    tx('unsplit', 'sam-joint', { bookingDate: '2026-12-19', amount: -9.4, counterpartyName: 'Market' }),
  ]);
  // The bank uses one reference for both ends of a transfer between Sam's accounts.
  await writeBankTransactions(sam, 'sam-private', [tx('private', 'sam-private', { dedupKey: 'ref-old', bookingDate: '2026-11-03', amount: -31.5, counterpartyName: 'Bakery' })]);
  await writeBankTransactions(alex, 'alex-card', [tx('card', 'alex-card', { counterpartyName: 'Bookshop', amount: -12 })]);
});
afterEach(() => { closeDb(); tmp.cleanup(); });

describe('labels on a shared account', () => {
  it('shows a purchase as split to both, whoever added it', async () => {
    expect((await split(sam, 'sam-joint', 'shared')).success).toBe(true);
    expect((await split(sam, 'sam-joint', 'old-sam')).success).toBe(true);
    expect(await labels(alex, 'alex-joint')).toEqual({ shared: 'linked', 'old-alex': 'linked' });
    expect(await labels(sam, 'sam-joint')).toEqual({ shared: 'linked', 'old-sam': 'linked' });

    expect((await split(alex, 'alex-joint', 'unsplit')).success).toBe(true);
    expect((await labels(sam, 'sam-joint')).unsplit).toBe('linked');
  });

  it('shows them in the view of all accounts too', async () => {
    await split(sam, 'sam-joint', 'old-sam');
    await split(alex, 'alex-card', 'card');
    expect(await labels(alex, ALL_ACCOUNTS_ID)).toEqual({ 'old-alex': 'linked', card: 'linked' });
  });

  it('leaves out purchases from an account the viewer does not have', async () => {
    expect((await split(sam, 'sam-private', 'private')).success).toBe(true);
    // Same name on the account, same reference, amount and shop — still not this purchase.
    expect(await labels(alex, 'alex-joint')).toEqual({});
    expect(await labels(sam, 'sam-joint')).toEqual({});
    expect(await labels(sam, 'sam-private')).toEqual({ private: 'linked' });
  });

  it('keeps them when the group is archived, whatever the month', async () => {
    const months = Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7));
    const history = months.map((month, i) => tx(`h${i}`, 'sam-joint', { bookingDate: `${month}-05`, amount: -(50 + i) }));
    await writeBankTransactions(sam, 'sam-joint', history);
    await writeBankTransactions(alex, 'alex-joint', history.map((t) => ({ ...t, linkedAccountId: 'alex-joint' })));
    await split(sam, 'sam-joint', 'h39');
    expect(await labels(alex, 'alex-joint')).toEqual({ h39: 'linked' });
    await updateSplitGroup(group.id, { isArchived: true }, alex);
    expect(await labels(alex, 'alex-joint')).toEqual({ h39: 'linked' });
  });

  it('stay when the latest consent of whoever added them left the account out', async () => {
    await split(sam, 'sam-joint', 'old-sam');
    await split(sam, 'sam-private', 'private', { acknowledged: (await getAllExpenses(group.id)).map((row) => row.id) });
    const [joint, own] = (await getBankConnectionById(sam, samConnection))!.linkedAccounts;
    await updateBankConnection(sam, samConnection, { linkedAccounts: [joint], formerAccounts: [own] });
    expect(await labels(sam, 'sam-joint')).toEqual({ 'old-sam': 'linked' }); // no guess for the private purchase
    await updateBankConnection(sam, samConnection, { linkedAccounts: [own], formerAccounts: [joint] });
    expect(await labels(alex, 'alex-joint')).toEqual({ 'old-alex': 'linked' });
    expect((await split(alex, 'alex-joint', 'old-alex')).duplicate).toHaveLength(2);
  });

  it('only covers groups the viewer belongs to', async () => {
    const other = await createSplitGroup({ userId: sam, email: 'sam@example.com', name: 'Sam' }, { name: 'Club', currency: 'EUR' }, []);
    expect((await split(sam, 'sam-joint', 'shared', { groupId: other.id })).success).toBe(true);
    expect(await labels(alex, 'alex-joint')).toEqual({});
    h.userId = null;
    expect((await getMySplitLinkCandidates(['2026-12'], 'alex-joint')).error).toBe('Unauthorized');
  });

  it('suggests, one to one, when the bank was disconnected and added again', async () => {
    const twice = [tx('mon', 'sam-joint', { bookingDate: '2026-12-08' }), tx('tue', 'sam-joint', { bookingDate: '2026-12-09' })];
    await writeBankTransactions(sam, 'sam-joint', twice);
    const { data } = await split(sam, 'sam-joint', 'tue');
    await deleteBankTransactionsForAccount(sam, 'sam-joint');
    await deleteBankConnection(sam, samConnection);
    await connect(sam, [{ id: 'sam-again', ...JOINT }]);
    await writeBankTransactions(sam, 'sam-again', twice.map((t) => ({ ...t, id: `new-${t.id}`, linkedAccountId: 'sam-again' })));

    // Two equal purchases, one of them split: the one with the same booking day.
    expect(await labels(sam, 'sam-again')).toEqual({ 'new-tue': 'recovered' });
    const confirmed = await confirmSplitBankLink(group.id, {
      expenseId: data!.id, txId: 'new-tue', linkedAccountId: 'sam-again', bookingDate: '2026-12-09', amount: -20, currency: 'EUR',
    });
    expect(confirmed.data?.bankLink).toMatchObject({ txId: 'new-tue', linkedAccountId: 'sam-again', ownerUserId: sam });
    expect(await labels(sam, 'sam-again')).toEqual({ 'new-tue': 'linked' });
  });
});

describe('splitting a purchase the other person already split', () => {
  it.each([
    ['one id in both copies', 'shared', 'shared'],
    ['an id of its own in each copy', 'old-sam', 'old-alex'],
  ])('warns, and lets it through only when acknowledged: %s', async (_case, samsTx, alexsTx) => {
    const first = await split(sam, 'sam-joint', samsTx);
    const blocked = await split(alex, 'alex-joint', alexsTx);
    expect(blocked.success).toBe(false);
    expect(blocked.duplicate).toMatchObject([{ expenseId: first.data!.id, kind: 'linked', addedBy: 'Sam' }]);
    const second = await split(alex, 'alex-joint', alexsTx, { acknowledged: [first.data!.id] });
    expect(second.success).toBe(true);

    // Both entries are behind the one label, so the double shows.
    h.userId = alex;
    const ledger = (await getBankLedger('alex-joint')).data!;
    const match = matchTransactionsToSplits(ledger.transactions, ledger.splitCandidates!).get(alexsTx)!;
    const entries = [match, ...match.related!].map((m) => [m.expenseId, m.addedBy]);
    expect(Object.fromEntries(entries)).toEqual({ [first.data!.id]: 'Sam', [second.data!.id]: 'you' });
  });

  it('has nothing to confirm when the entry is linked through the other copy', async () => {
    const { data } = await split(sam, 'sam-joint', 'old-sam');
    h.userId = alex;
    const link = { expenseId: data!.id, linkedAccountId: 'alex-joint', bookingDate: '2026-11-03', amount: -31.5, currency: 'EUR' as const };
    const same = await confirmSplitBankLink(group.id, { ...link, txId: 'old-alex' });
    expect(same).toMatchObject({ success: true, data: { bankLink: { ownerUserId: sam, txId: 'old-sam' } } });
    expect((await confirmSplitBankLink(group.id, { ...link, txId: 'shared' })).error).toMatch(/already linked/);
  });

  it('reconnects an entry whose pending row was replaced, from either copy', async () => {
    await writeBankTransactions(sam, 'sam-joint', [tx('hold', 'sam-joint', { status: 'pending' })]);
    const { data } = await split(sam, 'sam-joint', 'hold');
    await writeBankTransactions(alex, 'alex-joint', [tx('booked', 'alex-joint')]);
    expect(await labels(alex, 'alex-joint')).toEqual({ booked: 'recovered' });
    const confirm = () => confirmSplitBankLink(group.id, {
      expenseId: data!.id, txId: 'booked', linkedAccountId: 'alex-joint', bookingDate: '2026-12-14', amount: -20, currency: 'EUR',
    });
    // Sam's copy says it booked under the old id, so this is another purchase.
    await writeBankTransactions(sam, 'sam-joint', [tx('hold', 'sam-joint')]);
    expect((await confirm()).error).toMatch(/not a pending transaction/);
    await writeBankTransactions(sam, 'sam-joint', [tx('booked-sam', 'sam-joint', { dedupKey: 'ref-booked' })]);
    expect((await confirm()).data?.bankLink).toMatchObject({ txId: 'booked', ownerUserId: alex });
    expect(await labels(sam, 'sam-joint')).toEqual({ 'booked-sam': 'linked' });
  });
});

describe('undoing the deletion of one half of a double entry', () => {
  async function double() {
    const first = (await split(sam, 'sam-joint', 'old-sam')).data!;
    const second = (await split(alex, 'alex-joint', 'old-alex', { acknowledged: [first.id] })).data!;
    return { first, second };
  }

  it('works while nobody split the purchase again', async () => {
    const { first, second } = await double();
    const { data } = await deleteSplitExpense(group.id, second.id);
    expect((await undoDelete(data!.undoId!)).success).toBe(true);
    expect((await getAllExpenses(group.id)).map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
  });

  it('is refused once the other person split it from their copy meanwhile', async () => {
    const { data: only } = await split(alex, 'alex-joint', 'old-alex');
    const { data } = await deleteSplitExpense(group.id, only!.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await split(sam, 'sam-joint', 'old-sam')).success).toBe(true);
    h.userId = alex;
    expect((await undoDelete(data!.undoId!)).error).toMatch(/already in another/);
  });
});

describe('a repayment received on a shared account', () => {
  const transfer = (id: string, linkedAccountId: string, over = {}) =>
    tx(id, linkedAccountId, { dedupKey: 'ref-transfer', amount: 60, counterpartyName: 'Alex', ...over });

  it('is marked for both and cannot be recorded a second time', async () => {
    await writeBankTransactions(sam, 'sam-joint', [transfer('in-sam', 'sam-joint')]);
    await writeBankTransactions(alex, 'alex-joint', [transfer('in-alex', 'alex-joint')]);
    h.userId = sam;
    const recorded = await recordBankRepayment(group.id, { linkedAccountId: 'sam-joint', txId: 'in-sam', fromUserId: alex, expectedAmountCents: 6000 });
    expect(recorded.success).toBe(true);
    expect(await labels(sam, 'sam-joint')).toEqual({ 'in-sam': 'linked' });
    expect(await labels(alex, 'alex-joint')).toEqual({ 'in-alex': 'linked' });

    const again = await recordBankRepayment(group.id, { linkedAccountId: 'alex-joint', txId: 'in-alex', fromUserId: sam, expectedAmountCents: 6000 });
    expect(again.error).toMatch(/already linked/);

    // A changed amount is for the person who received it to sort out.
    await writeBankTransactions(sam, 'sam-joint', [transfer('in-sam', 'sam-joint', { amount: 61 })]);
    await writeBankTransactions(alex, 'alex-joint', [transfer('in-alex', 'alex-joint', { amount: 61 })]);
    expect(await labels(sam, 'sam-joint')).toEqual({ 'in-sam': 'amount-changed' });
    expect(await labels(alex, 'alex-joint')).toEqual({ 'in-alex': 'linked' });
  });

  it('asks before recording it again after the bank was disconnected and added again', async () => {
    await writeBankTransactions(sam, 'sam-joint', [transfer('in-sam', 'sam-joint')]);
    h.userId = sam;
    const request = { linkedAccountId: 'sam-joint', txId: 'in-sam', fromUserId: alex, expectedAmountCents: 6000 };
    const { data } = await recordBankRepayment(group.id, request);
    await deleteBankConnection(sam, samConnection);
    await connect(sam, [{ id: 'sam-again', ...JOINT }]);
    await writeBankTransactions(sam, 'sam-again', [transfer('in-again', 'sam-again')]);
    expect(await labels(sam, 'sam-again')).toEqual({ 'in-again': 'recovered' });
    const again = { ...request, linkedAccountId: 'sam-again', txId: 'in-again' };
    expect((await recordBankRepayment(group.id, again)).error).toMatch(/Matching payments changed/);
    expect((await recordBankRepayment(group.id, { ...again, existingPaymentId: data!.id })).data?.id).toBe(data!.id);
    expect(await labels(sam, 'sam-again')).toEqual({ 'in-again': 'linked' });
  });
});

describe('opening the bank transaction behind an entry', () => {
  it('leads to the viewer\'s own copy, and nowhere for an account they do not have', async () => {
    const joint = (await split(sam, 'sam-joint', 'old-sam')).data!;
    const priv = (await split(sam, 'sam-private', 'private', { acknowledged: [joint.id] })).data!;
    h.userId = alex;
    expect((await findMyBankTransaction(group.id, joint.id)).data).toEqual({ linkedAccountId: 'alex-joint', txId: 'old-alex' });
    expect(await findMyBankTransaction(group.id, priv.id)).toEqual({ success: true, data: null });
    expect((await findMyBankTransaction(group.id, 'no-such-entry')).data).toBeNull();
    h.userId = sam;
    expect((await findMyBankTransaction(group.id, priv.id)).data).toEqual({ linkedAccountId: 'sam-private', txId: 'private' });
    h.userId = 'robin';
    expect((await findMyBankTransaction(group.id, joint.id)).success).toBe(false);
  });
});

describe('spending', () => {
  const mine = async (userId: string) =>
    Object.fromEntries((await gatherSpending(userId, '2026-01')).entries.map((e) => [e.txId, e.myShare]));

  it('counts only one\'s own part of a joint purchase, whoever split it', async () => {
    await split(sam, 'sam-joint', 'old-sam');
    await split(alex, 'alex-joint', 'shared');
    expect(await mine(alex)).toMatchObject({ 'old-alex': 15.75, shared: 10, unsplit: undefined });
    expect(await mine(sam)).toMatchObject({ 'old-sam': 15.75, shared: 10, unsplit: undefined });
  });

  it('reads an imported entry from the side of the one who owes', async () => {
    await addExpense(group.id, {
      kind: 'expense', id: 'imported', groupId: group.id, title: 'Corner Shop', category: 'Groceries', date: '2026-12-14', currency: 'EUR',
      amountCents: 2000, netByUserId: { [sam]: 1200, [alex]: -1200 }, source: 'import', createdByUserId: sam, createdAt: '', updatedAt: '',
      bankLink: { txId: 'shared', linkedAccountId: 'sam-joint', ownerUserId: sam, bookingDate: '2026-12-14', amount: -20, currency: 'EUR' },
    } satisfies SplitExpenseItem);
    expect(await mine(alex)).toMatchObject({ shared: 12 });
    expect(await mine(sam)).toMatchObject({ shared: 8 });
  });
});
