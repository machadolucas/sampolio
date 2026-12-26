import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { createAccount, getAccountById } from '@/lib/db/accounts';
import { createBankConnection, getBankConnections, setConnectionLinkedAccounts } from '@/lib/db/bank-connections';
import { getRecurringItems } from '@/lib/db/recurring-items';
import { getPlannedItems } from '@/lib/db/planned-items';
import { closeDb } from '@/lib/db/sqlite/client';
import { cardItemsToReview } from '@/lib/bank/card-assignment';
import { useTempDataDir } from '@/test/temp-data-dir';
import type { BankAccountLink, FinancialAccount } from '@/types';
import { createRecurringItem, updateRecurringItem } from './recurring';
import { createPlannedItem, updatePlannedItem } from './planned';
import { getCashflowItems } from './cashflow-page';

const h = vi.hoisted(() => ({ tag: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: 'alex' } }) }));
vi.mock('@/lib/cache-tags', () => ({ updateTag: h.tag }));
vi.mock('@/lib/actions/bank', () => ({ getCardStatementBreakdownForAccount: vi.fn() }));
vi.mock('@/lib/db/cached', () => ({
  cachedGetAccountById: (user: string, id: string) => getAccountById(user, id),
  cachedGetAccountProjectionData: async (user: string, id: string) => ({
    recurringItems: await getRecurringItems(user, id), plannedItems: await getPlannedItems(user, id),
    salaryConfigs: [], taxedIncomes: [],
  }),
  cachedGetBankConnections: (user: string) => getBankConnections(user),
  cachedGetUserPreferences: async () => null,
}));

let temp: ReturnType<typeof useTempDataDir>;
let payer: FinancialAccount, other: FinancialAccount;
let card: BankAccountLink;
const monthly = { type: 'expense', name: 'Gym', amount: 25, frequency: 'monthly', startDate: '2026-03' } as const;
const ticket = { type: 'expense', name: 'Ticket', amount: 80, kind: 'one-off', scheduledDate: '2026-05' } as const;
const link = (changes: Partial<BankAccountLink>) =>
  setConnectionLinkedAccounts('alex', card.connectionId, [{ ...card, ...changes }]);

beforeAll(async () => {
  temp = useTempDataDir('sampolio-card-items-');
  const defaults = { currency: 'EUR', startingBalance: 100, startingDate: '2026-03', planningHorizonMonths: 24 } as const;
  payer = await createAccount('alex', { ...defaults, name: 'Main' });
  other = await createAccount('alex', { ...defaults, name: 'Travel' });
  const bank = await createBankConnection('alex', { aspspName: 'Test Bank', aspspCountry: 'FI', status: 'expired' });
  card = {
    id: 'card', connectionId: bank.id, accountUid: 'credit', currency: 'EUR', accountRole: 'credit-card',
    customName: 'Everyday card', linkedFinancialAccountId: payer.id, statementDay: 15, paymentDueDay: 25,
  };
});
afterAll(() => { closeDb(); temp.cleanup(); });
beforeEach(async () => { h.tag.mockClear(); await link({}); });

describe('Choosing the card that actually bills a cash account', () => {
  it('scopes options to the payer while retaining the configured local card after consent expiry', async () => {
    expect((await getCashflowItems(payer.id)).data?.cards).toEqual([{ linkId: card.id, label: card.customName }]);
    expect((await getCashflowItems(other.id)).data?.cards).toEqual([]);
    expect((await getCashflowItems('missing')).success).toBe(false);
    expect((await createPlannedItem(other.id, { ...ticket, paidByCardLinkId: card.id })).success).toBe(false);
    expect((await createRecurringItem(payer.id, { ...monthly, type: 'income', paidByCardLinkId: card.id })).success).toBe(false);
    expect((await createRecurringItem(payer.id, { ...monthly, paidByCardLinkId: 'missing' })).success).toBe(false);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it.each([
    { isExcluded: true }, { accountRole: 'cash' }, { linkedFinancialAccountId: undefined },
    { statementDay: undefined }, { paymentDueDay: undefined }, { currency: 'USD' }, { paymentDueDay: 32 },
  ] satisfies Partial<BankAccountLink>[])('rechecks the mapping after the form opened with %j', async changes => {
    const item = (await createRecurringItem(payer.id, monthly)).data!;
    const planned = (await createPlannedItem(payer.id, ticket)).data!;
    const assignment = { paidByCardLinkId: card.id };
    await link(changes);
    h.tag.mockClear();
    expect((await getCashflowItems(payer.id)).data?.cards).toEqual([]);
    expect((await createRecurringItem(payer.id, { ...monthly, ...assignment })).success).toBe(false);
    expect((await createPlannedItem(payer.id, { ...ticket, ...assignment })).success).toBe(false);
    expect((await updatePlannedItem(payer.id, planned.id, assignment)).success).toBe(false);
    expect(await updateRecurringItem(payer.id, item.id, assignment)).toMatchObject({
      success: false, error: expect.stringContaining('Accounts & Banking'),
    });
    expect((await getRecurringItems('alex', payer.id)).find(row => row.id === item.id)).toEqual(item);
    expect((await getPlannedItems('alex', payer.id)).find(row => row.id === planned.id)).toEqual(planned);
    expect(h.tag).not.toHaveBeenCalled();
  });

  it('keeps existing links on unrelated edits and lets the user explicitly clear a stale choice', async () => {
    const assignment = { paidByCardLinkId: card.id };
    const item = (await createRecurringItem(payer.id, { ...monthly, ...assignment })).data!;
    const plan = (await createPlannedItem(payer.id, { ...ticket, ...assignment })).data!;
    const repeating = (await createPlannedItem(payer.id, {
      ...ticket, kind: 'repeating', firstOccurrence: '2026-05', frequency: 'quarterly', ...assignment,
    })).data!;
    expect(item).toMatchObject(assignment);
    expect(plan).toMatchObject(assignment);
    expect(repeating).toMatchObject(assignment);
    await link({ linkedFinancialAccountId: other.id });
    const changed = (await updateRecurringItem(payer.id, item.id, { ...assignment, amount: 27 })).data!;
    expect(changed).toMatchObject({ ...assignment, amount: 27 });
    expect((await updatePlannedItem(payer.id, plan.id, { amount: 100 })).data).toMatchObject(assignment);
    expect((await updatePlannedItem(payer.id, plan.id, { type: 'income' })).success).toBe(false);
    const links = await getBankConnections('alex');
    expect(cardItemsToReview(payer, links, [changed], [plan, repeating], '2026-05').map(row => row.id))
      .toEqual([item.id, plan.id, repeating.id]);
    expect(cardItemsToReview(payer, links, [{ ...changed, isActive: false }, { ...changed, endDate: '2026-04' }],
      [plan, { ...repeating, isRecurringOverride: true }], '2026-06')).toEqual([]);
    const cleared = await updateRecurringItem(payer.id, item.id, { paidByCardLinkId: null });
    expect(cleared.data?.paidByCardLinkId).toBeUndefined();
    expect(cleared.success).toBe(true);
    expect((await updatePlannedItem(payer.id, plan.id, { type: 'income', paidByCardLinkId: null })).data?.type).toBe('income');
    expect(h.tag).toHaveBeenCalledWith(`user:alex:account:${payer.id}:recurring`);
    expect(h.tag).toHaveBeenCalledWith(`user:alex:account:${payer.id}:planned`);
  });
});
