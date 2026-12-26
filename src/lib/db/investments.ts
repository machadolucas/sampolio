import { v4 as uuidv4 } from 'uuid';
import { isYearMonth } from '@/lib/safe-id';
import type {
  InvestmentAccount,
  InvestmentContribution,
  CreateInvestmentAccountRequest,
  UpdateInvestmentAccountRequest,
  CreateInvestmentContributionRequest,
  UpdateInvestmentContributionRequest,
} from '@/types';
import { assertEditableBalanceHistory } from './edit-history';
import { assertSafeId } from './encryption';
import { getDoc, inTx, listDocs, listRows, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { investment as investmentTable, investmentContribution } from './sqlite/schema';

const investmentKey = (userId: string, investmentId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(investmentId),
});
const contributionScope = (userId: string, investmentId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  investmentId: assertSafeId(investmentId, 'investmentId'),
});
const contributionKey = (userId: string, investmentId: string, contributionId: string) => ({
  ...contributionScope(userId, investmentId),
  id: assertSafeId(contributionId),
});
const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

export class InvestmentContributionError extends Error {}

function assertActiveInvestment(userId: string, investmentId: string): void {
  const investment = getDoc<InvestmentAccount>(investmentTable, investmentKey(userId, investmentId));
  if (!investment || investment.isArchived) {
    throw new InvestmentContributionError('This investment is unavailable. Reopen an active investment before making changes.');
  }
}

function validateContributionSchedule(
  contribution: InvestmentContribution,
  previous?: InvestmentContribution,
): void {
  const { kind, scheduledDate, frequency, customIntervalMonths, startDate, endDate } = contribution;
  if (kind === 'one-off') {
    if (!isYearMonth(scheduledDate)) {
      throw new InvestmentContributionError('Choose a month for the one-off contribution or withdrawal.');
    }
    return;
  }

  if (!isYearMonth(startDate) || !frequency) {
    throw new InvestmentContributionError('Choose a start month and frequency for the recurring contribution or withdrawal.');
  }
  if (endDate && (!isYearMonth(endDate) || endDate < startDate)) {
    throw new InvestmentContributionError('Choose an end month on or after the start month.');
  }
  if (frequency !== 'custom') return;

  // Old custom entries with no interval project monthly. Keep that schedule
  // when editing an unrelated field, but require an interval for a new schedule.
  if (customIntervalMonths == null && previous?.kind === 'recurring' && previous.frequency === 'custom' &&
      previous.customIntervalMonths == null && previous.startDate === startDate && previous.endDate === endDate) {
    return;
  }
  if (customIntervalMonths === undefined || !Number.isInteger(customIntervalMonths) ||
      customIntervalMonths < 1 || customIntervalMonths > 1200) {
    throw new InvestmentContributionError('Choose a whole number from 1 to 1200 for the custom interval.');
  }
}

// ============================================================
// INVESTMENT ACCOUNTS CRUD
// ============================================================

function readInvestmentRows(scope: { userId: string }) {
  return listRows<InvestmentAccount>(investmentTable, scope).sort((a, b) => newestFirst(a.doc, b.doc));
}

export async function getInvestmentAccounts(userId: string): Promise<InvestmentAccount[]> {
  return readInvestmentRows({ userId: assertSafeId(userId, 'userId') }).map(({ doc }) => doc);
}

export async function getInvestmentsWithContributions(userId: string) {
  const scope = { userId: assertSafeId(userId, 'userId') };
  const investments = readInvestmentRows(scope);
  if (!investments.length) return [];

  const contributionsByInvestment = Map.groupBy(
    listRows<InvestmentContribution>(investmentContribution, scope), row => row.keys.investmentId,
  );
  return investments.map(({ doc, keys }) => ({
    ...doc,
    contributions: (contributionsByInvestment.get(keys.id) ?? []).map(row => row.doc).sort(newestFirst),
  }));
}

export async function getInvestmentAccountById(
  userId: string,
  investmentId: string
): Promise<InvestmentAccount | null> {
  return getDoc<InvestmentAccount>(investmentTable, investmentKey(userId, investmentId));
}

export async function createInvestmentAccount(
  userId: string,
  data: CreateInvestmentAccountRequest
): Promise<InvestmentAccount> {
  const id = uuidv4();
  const now = new Date().toISOString();

  const investment: InvestmentAccount = {
    id,
    userId,
    name: data.name,
    description: data.description,
    currency: data.currency,
    startingValuation: data.startingValuation,
    valuationDate: data.valuationDate,
    annualGrowthRate: data.annualGrowthRate,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  putDoc(investmentTable, investmentKey(userId, id), investment);

  return investment;
}

export async function updateInvestmentAccount(
  userId: string,
  investmentId: string,
  updates: UpdateInvestmentAccountRequest
): Promise<InvestmentAccount | null> {
  return inTx(() => {
    const key = investmentKey(userId, investmentId);
    const investment = getDoc<InvestmentAccount>(investmentTable, key);
    if (!investment) {
      return null;
    }

    const updatedInvestment: InvestmentAccount = {
      ...investment,
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    assertEditableBalanceHistory(key, 'investment', {
      currencyChanged: updatedInvestment.currency !== investment.currency,
      startMonth: investment.valuationDate,
      nextStartMonth: updatedInvestment.valuationDate,
    });
    putDoc(investmentTable, key, updatedInvestment);
    return updatedInvestment;
  });
}

export async function deleteInvestmentAccount(userId: string, investmentId: string): Promise<string | null> {
  return moveToTrash(userId, null, [
    { table: investmentTable, where: investmentKey(userId, investmentId) },
    { table: investmentContribution, where: contributionScope(userId, investmentId) },
  ]);
}

// ============================================================
// CONTRIBUTIONS CRUD
// ============================================================

export async function getContributions(
  userId: string,
  investmentId: string
): Promise<InvestmentContribution[]> {
  const contributions = listDocs<InvestmentContribution>(
    investmentContribution,
    contributionScope(userId, investmentId)
  );

  return contributions.sort(newestFirst);
}

export async function getContributionById(
  userId: string,
  investmentId: string,
  contributionId: string
): Promise<InvestmentContribution | null> {
  return getDoc<InvestmentContribution>(investmentContribution, contributionKey(userId, investmentId, contributionId));
}

export async function createContribution(
  userId: string,
  investmentId: string,
  data: CreateInvestmentContributionRequest
): Promise<InvestmentContribution> {
  return inTx(() => {
    assertActiveInvestment(userId, investmentId);
    const id = uuidv4();
    const now = new Date().toISOString();
    const contribution: InvestmentContribution = {
      id,
      investmentAccountId: investmentId,
      type: data.type,
      kind: data.kind,
      amount: data.amount,
      description: data.description,
      scheduledDate: data.scheduledDate,
      frequency: data.frequency,
      customIntervalMonths: data.customIntervalMonths,
      startDate: data.startDate,
      endDate: data.endDate,
      isActive: data.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };
    validateContributionSchedule(contribution);
    putDoc(investmentContribution, contributionKey(userId, investmentId, id), contribution);
    return contribution;
  });
}

export async function updateContribution(
  userId: string,
  investmentId: string,
  contributionId: string,
  updates: UpdateInvestmentContributionRequest
): Promise<InvestmentContribution | null> {
  return inTx(() => {
    assertActiveInvestment(userId, investmentId);
    const key = contributionKey(userId, investmentId, contributionId);
    const contribution = getDoc<InvestmentContribution>(investmentContribution, key);
    if (!contribution) {
      return null;
    }

    // When the kind changes, only the patch supplies the new schedule.
    // Older rows can still carry fields from a previously selected kind.
    const scheduleFromFormerKind = updates.kind && updates.kind !== contribution.kind
      ? {
          scheduledDate: undefined,
          frequency: undefined,
          customIntervalMonths: undefined,
          startDate: undefined,
          endDate: undefined,
        }
      : {};
    const updatedContribution: InvestmentContribution = {
      ...contribution,
      ...scheduleFromFormerKind,
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    validateContributionSchedule(updatedContribution, contribution);
    putDoc(investmentContribution, key, updatedContribution);
    return updatedContribution;
  });
}

export async function deleteContribution(
  userId: string,
  investmentId: string,
  contributionId: string
): Promise<string | null> {
  return moveToTrash(userId, 'Contribution', [
    { table: investmentContribution, where: contributionKey(userId, investmentId, contributionId) },
  ]);
}
