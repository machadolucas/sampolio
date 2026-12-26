import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import { putDoc } from '@/lib/db/sqlite/docs';
import { debt } from '@/lib/db/sqlite/schema';
import { getDebtById, getDebts, getExtraPayments, getReferenceRates } from '@/lib/db/debts';
import { saveMonthlyCheckIn } from '@/lib/db/reconciliation';
import { createMockDebt } from '@/test/mocks';
import { createDebt, createExtraPayment, deleteDebt, deleteExtraPayment, deleteReferenceRate, setReferenceRate, updateDebt } from './debts';

const h = vi.hoisted(() => ({ auth: vi.fn(), tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));
vi.mock('@/lib/db/cached', () => ({}));

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { tmp = useTempDataDir('sampolio-debt-edit-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });
beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
});

const loan = { name: 'Car', currency: 'EUR', initialPrincipal: 1200, startDate: '2026-01', debtType: 'amortized' } as const;
const variableLoan = { ...loan, monthlyPayment: 100, interestModelType: 'variable' } as const;
const payment = { date: '2026-03', amount: 25, currency: 'EUR', description: 'Extra' } as const;

it('replaces only the reviewed monthly rate, including zero and negative values', async () => {
  const { id } = (await createDebt(variableLoan)).data!;
  const month = '2025-12';
  const first = (await setReferenceRate(id, month, 3.706)).data!;
  expect(h.tag).toHaveBeenCalledWith(`user:alex:debt:${id}:rates`);
  const zero = (await setReferenceRate(id, month, 0, first)).data!;
  expect(zero).toEqual({ ...first, rate: 0 });
  h.tag.mockClear();
  expect((await setReferenceRate(id, month, 2)).error).toMatch(/changed/);
  expect((await setReferenceRate(id, month, 2, first)).error).toMatch(/changed/);
  expect((await setReferenceRate(id, month, 2, { ...zero, id: 'old' })).error).toMatch(/changed/);
  expect((await setReferenceRate(id, '2026-13', 3)).success).toBe(false);
  expect((await setReferenceRate(id, '2026-01', Infinity)).success).toBe(false);
  expect(h.tag).not.toHaveBeenCalled();
  expect(await getReferenceRates('alex', id)).toEqual([zero]);
  expect((await setReferenceRate(id, month, -0.125, zero)).data).toEqual({ ...first, rate: -0.125 });
  expect((await deleteReferenceRate(id, first.id)).success).toBe(true);
  h.tag.mockClear();
  expect((await deleteReferenceRate(id, first.id)).success).toBe(false);
  expect((await setReferenceRate(id, month, 1, { ...first, rate: -0.125 })).success).toBe(false);
  expect(h.tag).not.toHaveBeenCalled();
  expect(await getReferenceRates('alex', id)).toEqual([]);
});

it('respects the live loan currency and dates in both directions', async () => {
  const { id } = (await createDebt(variableLoan)).data!;
  h.tag.mockClear();
  for (const patch of [{ date: '2025-12' }, { date: '2026-13' }, { amount: 0 }, { amount: -1 }, { amount: Infinity }]) {
    expect((await createExtraPayment(id, { ...payment, ...patch })).success).toBe(false);
  }
  expect((await createExtraPayment(id, { ...payment, currency: 'USD' })).error).toMatch(/currency/);
  expect(h.tag).not.toHaveBeenCalled();
  const paid = (await createExtraPayment(id, payment)).data!;
  expect(paid).toMatchObject({ amount: 25, note: 'Extra', date: payment.date });
  expect(h.tag).toHaveBeenCalledWith(`user:alex:debt:${id}:payments`);
  expect(h.tag).toHaveBeenCalledWith('user:alex:debts');
  expect((await updateDebt(id, { startDate: payment.date })).success).toBe(true);
  h.tag.mockClear();
  expect((await updateDebt(id, { currency: 'USD' })).error).toMatch(/extra payments/);
  expect((await updateDebt(id, { startDate: '2026-04' })).error).toMatch(/first extra payment/);
  expect((await deleteExtraPayment(id, 'missing')).success).toBe(false);
  expect(h.tag).not.toHaveBeenCalled();
  expect(await getExtraPayments('alex', id)).toEqual([paid]);
});

it('rechecks the signed-in owner, archive state and rate model before writing children', async () => {
  const { id } = (await createDebt(variableLoan)).data!;
  const rejectChildren = async () => {
    h.tag.mockClear();
    expect((await setReferenceRate(id, payment.date, 3)).success).toBe(false);
    expect((await createExtraPayment(id, payment)).success).toBe(false);
    expect(h.tag).not.toHaveBeenCalled();
  };
  h.auth.mockResolvedValue(null);
  await rejectChildren();
  h.auth.mockResolvedValue({ user: { id: 'sam' } });
  await rejectChildren();
  h.auth.mockResolvedValue({ user: { id: 'alex' } });
  expect((await updateDebt(id, { interestModelType: 'fixed', fixedInterestRate: 1 })).success).toBe(true);
  expect((await setReferenceRate(id, payment.date, 2)).success).toBe(false);
  expect((await updateDebt(id, { interestModelType: 'variable', isArchived: true })).success).toBe(true);
  await rejectChildren();
  expect((await deleteDebt(id)).success).toBe(true);
  await rejectChildren();
  for (const owner of ['alex', 'sam']) {
    expect(await getExtraPayments(owner, id)).toEqual([]);
    expect(await getReferenceRates(owner, id)).toEqual([]);
  }
});

it('rejects incomplete schedules and invalid months without announcing a change', async () => {
  const count = (await getDebts('alex')).length;
  expect((await createDebt(loan)).error).toMatch(/monthly payment/i);
  expect((await createDebt({ ...loan, debtType: 'fixed-installment', installmentAmount: 100 })).error).toMatch(/installments/);
  expect((await createDebt({ ...loan, startDate: '2026-13', monthlyPayment: 100 })).success).toBe(false);
  expect(await getDebts('alex')).toHaveLength(count);
  expect(h.tag).not.toHaveBeenCalled();
});

it('keeps the paid-off opening on a rename, allows a description clear and rejects a conflicting principal', async () => {
  const { id } = (await createDebt({ ...loan, monthlyPayment: 100, description: 'Old note' })).data!;
  await saveMonthlyCheckIn('alex', '2026-03', [
    { entityType: 'debt', entityId: id, currency: 'EUR', expectedBalance: 1000, actualBalance: 0 },
  ]);
  h.tag.mockClear();
  expect((await updateDebt(id, { initialPrincipal: 1200 })).error).toMatch(/Monthly check-in/);
  expect((await updateDebt(id, { currency: 'USD' })).error).toMatch(/Currency/);
  expect((await updateDebt(id, { startDate: '2026-04' })).error).toMatch(/start month/);
  expect(h.tag).not.toHaveBeenCalled();
  expect((await updateDebt(id, { name: 'Paid loan', description: null })).success).toBe(true);
  expect(h.tag).toHaveBeenCalledExactlyOnceWith('user:alex:debts');
  const stored = await getDebtById('alex', id);
  expect(stored).toMatchObject({ name: 'Paid loan', originalPrincipal: 1200, initialPrincipal: 0, monthlyPayment: 100 });
  expect(stored?.description).toBeUndefined();
});

it('requires terms for the new schedule and removes inactive terms on a switch', async () => {
  const { id } = (await createDebt({ ...loan, monthlyPayment: 120, interestModelType: 'fixed', fixedInterestRate: 4 })).data!;
  expect((await updateDebt(id, { debtType: 'fixed-installment' })).success).toBe(false);
  expect((await getDebtById('alex', id))?.monthlyPayment).toBe(120);
  const fixed = await updateDebt(id, { debtType: 'fixed-installment', installmentAmount: 100, totalInstallments: 12 });
  expect(fixed.data).toMatchObject({ interestModelType: 'none', remainingInstallments: 12 });
  expect(fixed.data?.monthlyPayment).toBeUndefined();
  expect(fixed.data?.fixedInterestRate).toBeUndefined();
  const changed = await updateDebt(id, { debtType: 'amortized', monthlyPayment: 60 });
  expect(changed.data?.monthlyPayment).toBe(60);
  expect(changed.data?.remainingInstallments).toBeUndefined();
  expect(changed.data?.installmentAmount).toBeUndefined();
});

it('keeps metadata editable on an older incomplete schedule and scopes the edit to the signed-in user', async () => {
  const old = createMockDebt({ userId: 'alex', id: 'legacy', monthlyPayment: undefined });
  putDoc(debt, { userId: 'alex', id: old.id }, old);
  h.auth.mockResolvedValueOnce(null).mockResolvedValueOnce({ user: { id: 'sam' } });
  expect((await updateDebt(old.id, { name: 'New' })).error).toMatch(/Unauthorized/);
  expect((await updateDebt(old.id, { name: 'New' })).success).toBe(false);
  expect((await getDebtById('alex', old.id))?.name).toBe(old.name);
  expect((await updateDebt(old.id, { name: 'Old loan' })).data?.name).toBe('Old loan');
});
