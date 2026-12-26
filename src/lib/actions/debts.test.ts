import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { closeDb } from '@/lib/db/sqlite/client';
import { putDoc } from '@/lib/db/sqlite/docs';
import { debt } from '@/lib/db/sqlite/schema';
import { getDebtById, getDebts } from '@/lib/db/debts';
import { saveMonthlyCheckIn } from '@/lib/db/reconciliation';
import { createMockDebt } from '@/test/mocks';
import { createDebt, updateDebt } from './debts';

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
