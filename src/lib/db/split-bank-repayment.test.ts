import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SplitGroup, SplitPayment, SplitPaymentBankLink } from '@/types';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from './sqlite/client';
import { addExpense, createSplitGroup, getAllExpenses, getBankLinkedSplitRows, getSplitGroupSummary, isBankTransactionLinked, saveBankRepayment, updateSplitGroup } from './split-groups';

describe('atomic bank repayment persistence', () => {
  let temp: ReturnType<typeof useTempDataDir>;
  let group: SplitGroup;
  const link: SplitPaymentBankLink = {
    txId: 'booked-tx', ownerUserId: 'alex', linkedAccountId: 'bank-link', bookingDate: '2026-05-09',
    transactionDate: '2026-05-08', amount: 10, currency: 'EUR', status: 'booked',
  };

  beforeEach(async () => {
    temp = useTempDataDir('sampolio-repayment-db-');
    group = await newGroup();
  });
  afterEach(() => { closeDb(); temp.cleanup(); });

  function newGroup() {
    return createSplitGroup({ userId: 'alex', email: 'alex@example.com', name: 'Alex' }, { name: 'Shared costs', currency: 'EUR' },
      [{ userId: 'sam', email: 'sam@example.com', name: 'Sam', role: 'member' }]);
  }

  function payment(id: string): SplitPayment {
    return {
      kind: 'payment', id, groupId: group.id, date: '2026-05-07', currency: 'EUR',
      netByUserId: { alex: -1000, sam: 1000 }, source: 'import', createdByUserId: 'sam',
      createdAt: '2026-05-07T00:00:00.000Z', updatedAt: '2026-05-07T00:00:00.000Z',
      fromUserId: 'sam', toUserId: 'alex', amountCents: 1000, note: 'Original imported payment',
    };
  }

  it('rolls back a failed decision and allows that bank identity to be used afterwards', async () => {
    const before = await getSplitGroupSummary(group.id);
    await expect(saveBankRepayment(group.id, link, 'sam', () => { throw new Error('Review is stale'); })).rejects.toThrow('Review is stale');
    expect(await getAllExpenses(group.id)).toEqual([]);
    expect(await getSplitGroupSummary(group.id)).toEqual(before);
    const result = await saveBankRepayment(group.id, link, 'sam', (current, rows) => {
      expect(current.id).toBe(group.id);
      expect(rows).toEqual([]);
      return { payment: payment('new-payment') };
    });
    expect(result.created).toBe(true);
    expect((await getSplitGroupSummary(group.id)).paymentCount).toBe(1);
  });

  it('rejects a global bank identity before invoking a decision, including archived groups', async () => {
    await saveBankRepayment(group.id, link, 'sam', () => ({ payment: payment('new-payment') }));
    await updateSplitGroup(group.id, { isArchived: true }, 'alex');
    const target = await newGroup();
    let called = false;
    await expect(saveBankRepayment(target.id, link, 'sam', () => {
      called = true;
      return { payment: { ...payment('duplicate-payment'), groupId: target.id } };
    })).rejects.toThrow('already linked');
    expect(called).toBe(false);
    await addExpense(group.id, payment('typed-by-hand'));
    // Every member sees the entries made from a bank transaction; nobody else does.
    for (const member of ['alex', 'sam']) expect((await getBankLinkedSplitRows(member)).map(row => row.id)).toEqual(['new-payment']);
    expect(await getBankLinkedSplitRows('robin')).toEqual([]);
    expect(await getAllExpenses(target.id)).toEqual([]);
  });

  it('recognises the transfer by the id it has in another copy of the account, and by when it was used', async () => {
    await expect(saveBankRepayment(group.id, { ...link, txId: 'my-copy' }, 'sam', () => ({ payment: payment('mine') }), ['their-copy'])).resolves.toMatchObject({ created: true });
    expect(await isBankTransactionLinked(['my-copy'])).toBe(true);
    expect(await isBankTransactionLinked(['their-copy'])).toBe(false);
    await expect(saveBankRepayment(group.id, { ...link, txId: 'their-copy' }, 'sam', () => ({ payment: payment('again') }), ['my-copy'])).rejects.toThrow('already linked');
    const { updatedAt } = payment('mine');
    expect(await isBankTransactionLinked(['my-copy'], '2026-05-01T00:00:00.000Z')).toBe(true);
    expect(await isBankTransactionLinked(['my-copy'], updatedAt)).toBe(false);
  });

  it('attaches metadata while preserving the complete original row and summary contribution', async () => {
    const original = payment('unlinked-payment');
    await addExpense(group.id, original);
    const before = await getSplitGroupSummary(group.id);
    const replacementLink = { ...link, txId: 'linked-tx', previousTxId: 'pending-tx' };
    const result = await saveBankRepayment(group.id, replacementLink, 'sam', () => ({
      // Even a builder proposing incidental changes cannot rewrite those fields.
      payment: { ...original, note: 'Changed', date: '2026-06-01', source: 'manual', createdByUserId: 'alex', netByUserId: { alex: -1, sam: 1 } },
      existingPaymentId: original.id,
    }));
    expect(result.payment).toEqual({ ...original, bankLink: replacementLink, updatedAt: expect.any(String) });
    const after = await getSplitGroupSummary(group.id);
    expect(after.netByUserId).toEqual(before.netByUserId);
    expect(after.paymentCount).toBe(before.paymentCount);
    const target = await newGroup();
    await expect(saveBankRepayment(target.id, { ...link, txId: 'pending-tx' }, 'sam', () => ({ payment: { ...payment('pending-reuse'), groupId: target.id } }))).rejects.toThrow('already linked');
  });
});
