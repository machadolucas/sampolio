import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Currency, SplitExpenseItem, SplitGroup, SplitPayment } from '@/types';
import { useTempDataDir } from '@/test/temp-data-dir';
import { addExpense, createSplitGroup, getSplitBalanceTimeline, updateSplitGroup } from './split-groups';
import { closeDb } from './sqlite/client';
import { putDoc } from './sqlite/docs';
import { splitGroup } from './sqlite/schema';

const alex = { userId: 'alex', email: 'alex@example.com', name: 'Alex' };
const sam = { userId: 'sam', email: 'sam@example.com', name: 'Sam' };
const through = '2026-03-15';

function create(currency: Currency) {
  return createSplitGroup(alex, { name: currency, currency }, [{ ...sam, role: 'member' }]);
}

function entry(group: SplitGroup, date: string, netCents: number) {
  const timestamp = `${date}T12:00:00.000Z`;
  return {
    id: `entry-${date}`,
    groupId: group.id,
    date,
    currency: group.currency,
    netByUserId: { alex: netCents, sam: -netCents },
    source: 'manual' as const,
    createdByUserId: alex.userId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function expense(group: SplitGroup, date: string, netCents: number) {
  const row: SplitExpenseItem = {
    ...entry(group, date, netCents),
    kind: 'expense',
    title: 'Market',
    category: 'Groceries',
    amountCents: Math.abs(netCents) * 2,
  };
  return addExpense(group.id, row);
}

function payment(group: SplitGroup, date: string, cents: number) {
  const row: SplitPayment = {
    ...entry(group, date, -cents),
    kind: 'payment',
    fromUserId: sam.userId,
    toUserId: alex.userId,
    amountCents: cents,
    createdByUserId: sam.userId,
  };
  return addExpense(group.id, row);
}

describe('Split balance timeline', () => {
  let temp: ReturnType<typeof useTempDataDir>;

  beforeAll(async () => {
    closeDb();
    temp = useTempDataDir('sampolio-split-timeline-');

    const eur = await create('EUR');
    await expense(eur, '2024-02-29', 500);
    await expense(eur, '2024-03-31', 100);
    await expense(eur, '2026-01-31', 300);
    await expense(eur, '2026-02-28', 400);
    await payment(eur, '2026-03-14', 100);
    await expense(eur, through, 100);
    await payment(eur, '2026-03-16', 900);
    await expense(eur, '2026-04-01', 700);
    await expense(eur, '2027-01-01', -1100);
    await expense(await create('EUR'), '2026-03-01', 100);

    const usd = await create('USD');
    await expense(usd, '2026-02-28', -1400);
    await updateSplitGroup(usd.id, { isArchived: true }, alex.userId);

    const chf = await create('CHF');
    await expense(chf, '2026-02-13', 500);
    await payment(chf, through, 500);

    await create('JPY');
    await expense(await create('GBP'), through, 900);
    await expense(await create('GBP'), through, -900);

    const stale = await create('DKK');
    await expense(stale, '2026-02-01', 1000);
    putDoc(splitGroup, { id: stale.id }, { ...stale, members: [stale.members[1]] });
  });

  afterAll(() => {
    closeDb();
    temp.cleanup();
  });

  it('includes today and rewinds later payments and expenses without mixing currencies', () => {
    expect(getSplitBalanceTimeline(alex.userId, through)).toEqual({
      currentCents: { EUR: 1400, USD: -1400 },
      closingCents: {},
    });
    expect(getSplitBalanceTimeline(alex.userId, '2026-03-16').currentCents).toEqual({ EUR: 500, USD: -1400 });
  });

  it('reconstructs the last 24 closed months, including archived and settled positions', () => {
    const timeline = getSplitBalanceTimeline(alex.userId, through, '2024-03');
    expect(timeline.currentCents).toEqual({ EUR: 1400, USD: -1400, CHF: 0 });
    expect(Object.keys(timeline.closingCents.EUR ?? {})).toHaveLength(24);
    expect(timeline.closingCents.EUR).toMatchObject({
      '2024-03': 600,
      '2024-04': 600,
      '2026-01': 900,
      '2026-02': 1300,
    });
    expect(timeline.closingCents.EUR).not.toHaveProperty('2026-03');
    expect(timeline.closingCents.USD).toMatchObject({ '2026-01': 0, '2026-02': -1400 });
    expect(timeline.closingCents.CHF).toMatchObject({ '2026-01': 0, '2026-02': 500 });
  });

  it('requires live membership and rejects invalid identifiers and report windows', () => {
    expect(getSplitBalanceTimeline('outsider', through, '2026-02')).toEqual({ currentCents: {}, closingCents: {} });
    expect(getSplitBalanceTimeline(alex.userId, through, '2026-02').currentCents).not.toHaveProperty('DKK');
    expect(() => getSplitBalanceTimeline('../alex', through)).toThrow('Invalid userId');
    expect(() => getSplitBalanceTimeline(alex.userId, '2026-02-30')).toThrow('Invalid Split reporting date');
    for (const month of ['2024-02', '2026-03', '2026-00']) {
      expect(() => getSplitBalanceTimeline(alex.userId, through, month)).toThrow('Invalid Split history range');
    }
  });
});
