import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';

const h = vi.hoisted(() => ({ userId: 'alex' }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: h.userId } }) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: vi.fn() }));
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn(), updateTag: vi.fn() }));

import { closeDb } from '@/lib/db/sqlite/client';
import { createBankConnection, setConnectionLinkedAccounts } from '@/lib/db/bank-connections';
import { writeBankTransactions } from '@/lib/db/bank-transactions';
import { createBudget, getBudgets } from '@/lib/db/budgets';
import { addTransactionToBudget } from './budgets';
import type { BankTransaction, Currency } from '@/types';

let tmp: ReturnType<typeof useTempDataDir>;
const tx = (id: string, amount: number, over: Partial<BankTransaction> = {}): BankTransaction => ({
  id, linkedAccountId: 'link', dedupKey: id, bookingDate: '2026-12-03', transactionDate: '2026-12-01', amount, currency: 'EUR', status: 'booked', counterpartyName: 'Alepa', firstSeenAt: '', lastSeenAt: '', ...over,
});
const budget = (name: string, currency: Currency = 'EUR') => createBudget('alex', { name, currency, startMonth: '2026-12', endMonth: '2027-01' });
const add = (budgetId: string, txId: string) => addTransactionToBudget({ budgetId, txId, linkedAccountId: 'link', category: 'Food' });

beforeAll(async () => {
  closeDb();
  tmp = useTempDataDir('sampolio-budget-bank-');
  const conn = await createBankConnection('alex', { aspspName: 'Synthetic Bank', aspspCountry: 'FI', status: 'active' });
  await setConnectionLinkedAccounts('alex', conn.id, [{ id: 'link', connectionId: conn.id, accountUid: 'x', currency: 'EUR', accountRole: 'cash' }]);
  await writeBankTransactions('alex', 'link', [tx('buy', -12.5), tx('pay', 100), tx('wait', -5, { status: 'pending' })]);
});
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => { h.userId = 'alex'; });

it('logs a payment once, across all budgets, with the bank\'s own figures', async () => {
  const [first, second] = [await budget('Cabin'), await budget('Trip')];
  const results = await Promise.all([add(first.id, 'buy'), add(first.id, 'buy')]);
  expect(results.filter((r) => r.success)).toHaveLength(1);
  expect((await add(second.id, 'buy')).error).toBe('Already in Cabin');
  const entries = (await getBudgets('alex')).flatMap((b) => b.expenseEntries);
  expect(entries).toMatchObject([{ date: '2026-12-01', description: 'Alepa', amount: 12.5, category: 'Food', bankLink: { linkedAccountId: 'link', txId: 'buy' } }]);
});

it('refuses income, unsettled payments, other currencies and other people', async () => {
  const { id } = await budget('More');
  expect((await add(id, 'pay')).error).toBe('Transaction not found');
  expect((await add(id, 'wait')).error).toMatch(/not settled/);
  expect((await add((await budget('Dollars', 'USD')).id, 'buy')).error).toMatch(/is in USD/);
  h.userId = 'sam';
  expect((await add(id, 'buy')).success).toBe(false);
});
