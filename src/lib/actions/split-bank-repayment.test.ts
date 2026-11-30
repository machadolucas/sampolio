import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankTransaction, SplitGroup, SplitPayment } from '@/types';
import { useTempDataDir } from '@/test/temp-data-dir';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('@/lib/split-notify', () => ({ notifySplitActivity: vi.fn() }));
vi.mock('@/lib/db/cached', async () => {
  const db = await vi.importActual<typeof import('@/lib/db/split-groups')>('@/lib/db/split-groups');
  return { cachedGetSplitGroupById: vi.fn(db.getSplitGroupById) };
});

import { auth } from '@/lib/auth';
import { updateTag } from '@/lib/cache-tags';
import { notifySplitActivity } from '@/lib/split-notify';
import { cachedGetSplitGroupById } from '@/lib/db/cached';
import { createBankConnection, updateBankConnection } from '@/lib/db/bank-connections';
import { getBankTransactions, writeBankTransactions } from '@/lib/db/bank-transactions';
import {
  addExpense, createSplitGroup, getAllExpenses, getSplitGroupById,
  getSplitGroupSummary, rebuildSummary, updateSplitGroup,
} from '@/lib/db/split-groups';
import { closeDb } from '@/lib/db/sqlite/client';
import { recordBankRepayment, reviewBankRepayment } from './split-groups';

describe('bank repayments through the action and encrypted DB', () => {
  let temp: ReturnType<typeof useTempDataDir>;
  let group: SplitGroup;
  let tx: BankTransaction;
  let sequence = 0;
  const actor = 'alex';
  const payer = 'sam';

  beforeAll(async () => {
    temp = useTempDataDir('sampolio-bank-repayment-');
    const connection = await createBankConnection(actor, { aspspName: 'Test Bank', aspspCountry: 'FI' });
    await updateBankConnection(actor, connection.id, { linkedAccounts: [{
      id: 'link-1', connectionId: connection.id, accountUid: 'synthetic-account', currency: 'EUR', accountRole: 'cash',
    }] });
  });

  afterAll(() => { closeDb(); temp.cleanup(); });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: actor } } as never);
    vi.mocked(cachedGetSplitGroupById).mockImplementation(getSplitGroupById);
    group = await newGroup();
    sequence += 1;
    tx = {
      id: `repayment-${sequence}`, linkedAccountId: 'link-1', dedupKey: `test-${sequence}`,
      bookingDate: '2026-05-09', transactionDate: '2026-05-08', amount: 10, currency: 'EUR', status: 'booked',
      counterpartyName: 'Sam', remittanceInfo: 'PRIVATE TRANSFER MEMO',
      firstSeenAt: '2026-05-09T00:00:00.000Z', lastSeenAt: '2026-05-09T00:00:00.000Z',
    };
    await writeBankTransactions(actor, 'link-1', [tx]);
  });

  async function newGroup() {
    return createSplitGroup({ userId: actor, email: 'alex@example.com', name: 'Alex' }, { name: 'Shared costs', currency: 'EUR' },
      [{ userId: payer, email: 'sam@example.com', name: 'Sam', role: 'member' }]);
  }

  function input() { return { linkedAccountId: 'link-1', txId: tx.id, fromUserId: payer, expectedAmountCents: 1000 }; }

  function manual(overrides: Partial<SplitPayment> = {}): SplitPayment {
    return {
      kind: 'payment', id: `manual-${sequence}`, groupId: group.id, date: '2026-05-07', currency: 'EUR',
      netByUserId: { [actor]: -1000, [payer]: 1000 }, source: 'import', createdByUserId: payer,
      createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z',
      fromUserId: payer, toUserId: actor, amountCents: 1000, note: 'Imported receipt', ...overrides,
    };
  }

  async function replaceLedger(overrides: Partial<BankTransaction>) {
    tx = { ...tx, ...overrides };
    await writeBankTransactions(actor, 'link-1', [tx]);
  }

  it('uses the owned bank amount and display date, with the recipient as actor and no transfer memo', async () => {
    const result = await recordBankRepayment(group.id, { ...input(), amountCents: 2, date: '2000-01-01', note: 'forged' } as never);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ kind: 'payment', fromUserId: payer, toUserId: actor, amountCents: 1000,
      date: '2026-05-08', netByUserId: { [actor]: -1000, [payer]: 1000 },
      bankLink: { txId: tx.id, ownerUserId: actor, amount: 10, status: 'booked', transactionDate: '2026-05-08' } });
    expect(JSON.stringify(result.data)).not.toContain('PRIVATE TRANSFER MEMO');
    expect(result.data?.note).toBeUndefined();
    expect(await getAllExpenses(group.id)).toHaveLength(1);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toEqual({ [actor]: -1000, [payer]: 1000 });
    expect((await rebuildSummary(group.id)).paymentCount).toBe(1);
    expect(updateTag).toHaveBeenCalledWith(`split-group:${group.id}:expenses:2026-05`);
    expect(notifySplitActivity).toHaveBeenCalledWith(expect.objectContaining({ event: 'payment.recorded' }));
  });

  it('requires authentication, ownership, an active group and a different current member as payer', async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await recordBankRepayment(group.id, input())).error).toBe('Unauthorized');
    vi.mocked(auth).mockResolvedValue({ user: { id: 'outsider' } } as never);
    expect((await recordBankRepayment(group.id, input())).success).toBe(false);
    vi.mocked(auth).mockResolvedValue({ user: { id: actor } } as never);
    expect((await recordBankRepayment(group.id, { ...input(), linkedAccountId: 'other-account' })).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), fromUserId: actor })).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), fromUserId: 'outsider' })).success).toBe(false);
    await updateSplitGroup(group.id, { isArchived: true }, actor);
    // Even if the initial access cache is stale, transactional group state wins.
    vi.mocked(cachedGetSplitGroupById).mockResolvedValue(group);
    expect((await recordBankRepayment(group.id, input())).success).toBe(false);
    expect(await getAllExpenses(group.id)).toEqual([]);
  });

  it('rejects debit, zero, other status, unknown transaction, currency mismatch and a stale amount', async () => {
    for (const overrides of [{ amount: -10 }, { amount: 0 }, { status: 'other' as const }, { currency: 'USD' as const }, { amount: 10.01 }]) {
      const original = { ...tx };
      await replaceLedger(overrides);
      expect((await recordBankRepayment(group.id, input())).success).toBe(false);
      tx = original;
    }
    await writeBankTransactions(actor, 'link-1', []);
    expect((await recordBankRepayment(group.id, input())).success).toBe(false);
    expect(await getAllExpenses(group.id)).toEqual([]);
  });

  it('reviews pairwise outstanding and matching manual payments without writing', async () => {
    await addExpense(group.id, { kind: 'expense', id: `expense-${sequence}`, groupId: group.id, date: '2026-05-01', currency: 'EUR',
      title: 'Shared meal', category: 'Food', amountCents: 4000, netByUserId: { [actor]: 2000, [payer]: -2000 },
      source: 'manual', createdByUserId: actor, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z' });
    const payment = manual();
    await addExpense(group.id, payment);
    const review = await reviewBankRepayment(group.id, input());
    expect(review.data).toMatchObject({ bankLink: { amount: 10, txId: tx.id }, outstandingCents: 1000, candidates: [{ id: payment.id, date: payment.date, amountCents: 1000, kind: 'manual' }] });
    expect(await getAllExpenses(group.id)).toHaveLength(2);
    expect(notifySplitActivity).not.toHaveBeenCalled();
  });

  it('links an existing manual or imported settlement without changing dates, provenance or balances', async () => {
    const payment = manual();
    await addExpense(group.id, payment);
    const before = await getSplitGroupSummary(group.id);
    const result = await recordBankRepayment(group.id, { ...input(), existingPaymentId: payment.id });
    expect(result.success).toBe(true);
    const { bankLink, updatedAt, ...unchanged } = result.data!;
    expect(unchanged).toEqual(Object.fromEntries(Object.entries(payment).filter(([key]) => key !== 'updatedAt')));
    expect(bankLink?.ownerUserId).toBe(actor);
    expect(updatedAt).not.toBe(payment.updatedAt);
    const after = await getSplitGroupSummary(group.id);
    expect(after.netByUserId).toEqual(before.netByUserId);
    expect(after.paymentCount).toBe(before.paymentCount);
    expect(notifySplitActivity).not.toHaveBeenCalled();
  });

  it('requires acknowledgement of all fresh matches and refuses stale or mismatched manual links', async () => {
    const payment = manual();
    await addExpense(group.id, payment);
    expect((await recordBankRepayment(group.id, input())).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), acknowledgedPaymentIds: ['stale-payment'] })).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), existingPaymentId: 'stale-payment' })).success).toBe(false);
    await addExpense(group.id, manual({ id: `other-${sequence}`, amountCents: 1200 }));
    expect((await recordBankRepayment(group.id, { ...input(), existingPaymentId: `other-${sequence}` })).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), acknowledgedPaymentIds: [payment.id] })).success).toBe(true);
  });

  it('records two separate equal transfers from the same sender on the same day', async () => {
    const second = { ...tx, id: `${tx.id}-second`, dedupKey: `${tx.dedupKey}-second` };
    await writeBankTransactions(actor, 'link-1', [tx, second]);
    expect((await recordBankRepayment(group.id, input())).success).toBe(true);
    expect((await recordBankRepayment(group.id, { ...input(), txId: second.id })).success).toBe(true);
    expect((await getSplitGroupSummary(group.id)).paymentCount).toBe(2);
  });

  it('records pending money and reconnects a booked id explicitly, preserving its original pending identity', async () => {
    await replaceLedger({ status: 'pending' });
    const pending = await recordBankRepayment(group.id, input());
    const pendingTx = { ...tx };
    tx = { ...tx, id: `booked-${sequence}`, status: 'booked', bookingDate: '2026-05-10' };
    await writeBankTransactions(actor, 'link-1', [pendingTx, tx]);
    const review = await reviewBankRepayment(group.id, input());
    expect(review.data?.candidates).toEqual([{ id: pending.data!.id, date: '2026-05-08', amountCents: 1000, kind: 'pending' }]);
    expect((await recordBankRepayment(group.id, input())).success).toBe(false);
    const linked = await recordBankRepayment(group.id, { ...input(), existingPaymentId: pending.data!.id });
    expect(linked.data?.bankLink).toMatchObject({ txId: tx.id, previousTxId: pendingTx.id, status: 'booked' });
    expect(await getAllExpenses(group.id)).toHaveLength(1);
    const otherGroup = await newGroup();
    expect((await recordBankRepayment(otherGroup.id, { ...input(), txId: pendingTx.id })).success).toBe(false);
    expect((await getSplitGroupSummary(group.id)).paymentCount).toBe(1);
  });

  it('surfaces amount changes without silently changing or relinking the original payment', async () => {
    await replaceLedger({ status: 'pending' });
    const pending = await recordBankRepayment(group.id, input());
    await replaceLedger({ status: 'booked', amount: 12 });
    expect((await reviewBankRepayment(group.id, input())).data?.candidates[0]).toMatchObject({ id: pending.data!.id, kind: 'amount-changed' });
    expect((await recordBankRepayment(group.id, { ...input(), expectedAmountCents: 1200, existingPaymentId: pending.data!.id })).success).toBe(false);
    expect((await recordBankRepayment(group.id, { ...input(), expectedAmountCents: 1200, acknowledgedPaymentIds: [pending.data!.id] })).success).toBe(false);
    expect((await getAllExpenses(group.id))[0].amountCents).toBe(1000);
    expect((await getSplitGroupSummary(group.id)).netByUserId).toEqual({ [actor]: -1000, [payer]: 1000 });
  });

  it('blocks global duplicates even in archived groups and races across different group locks', async () => {
    const other = await newGroup();
    const results = await Promise.all([recordBankRepayment(group.id, input()), recordBankRepayment(other.id, input())]);
    expect(results.filter((result) => result.success)).toHaveLength(1);
    const successfulGroup = results[0].success ? group : other;
    const unsuccessfulGroup = results[0].success ? other : group;
    await updateSplitGroup(successfulGroup.id, { isArchived: true }, actor);
    const again = await recordBankRepayment(unsuccessfulGroup.id, { ...input(), acknowledgedPaymentIds: [results.find((result) => result.success)!.data!.id] });
    expect(again.success).toBe(false);
    expect(again.error).toContain('already linked');
    expect(await getAllExpenses(unsuccessfulGroup.id)).toEqual([]);
  });

  it('does not consume or remove bank ledger rows when a linked repayment is deleted', async () => {
    const result = await recordBankRepayment(group.id, input());
    const { deleteExpense } = await import('@/lib/db/split-groups');
    expect(await deleteExpense(group.id, result.data!.id)).toBe(true);
    expect((await getSplitGroupSummary(group.id)).paymentCount).toBe(0);
    expect((await getBankTransactions(actor, 'link-1'))[0].id).toBe(tx.id);
  });
});
