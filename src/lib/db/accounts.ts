import { v4 as uuidv4 } from 'uuid';
import type { FinancialAccount, CreateAccountRequest, UpdateAccountRequest } from '@/types';
import { getMonthsBetween } from '@/lib/projection';
import { isYearMonth } from '@/lib/safe-id';
import { assertEditableBalanceHistory } from './edit-history';
import { assertSafeId } from './encryption';
import { getDoc, inTx, listDocs, putDoc } from './sqlite/docs';
import { moveToTrash } from './trash';
import { finAccount } from './sqlite/schema';

const key = (userId: string, accountId: string) => ({
  userId: assertSafeId(userId, 'userId'),
  id: assertSafeId(accountId),
});

export const MAX_ACCOUNT_HORIZON_MONTHS = 600;
const DEFAULT_ACCOUNT_HORIZON_MONTHS = 36;

export class AccountHorizonError extends Error {}

function validateHorizon({ startingDate, customEndDate, planningHorizonMonths }: CreateAccountRequest) {
  if (!isYearMonth(startingDate)) throw new AccountHorizonError('Choose a valid starting month.');
  if (planningHorizonMonths === -1) {
    if (customEndDate === undefined) throw new AccountHorizonError('Choose a custom end month.');
  } else if (!Number.isInteger(planningHorizonMonths) || planningHorizonMonths < 1 || planningHorizonMonths > MAX_ACCOUNT_HORIZON_MONTHS) {
    throw new AccountHorizonError(`Choose a planning horizon from 1 to ${MAX_ACCOUNT_HORIZON_MONTHS} months.`);
  }
  if (customEndDate === undefined) return;
  if (!isYearMonth(customEndDate)) throw new AccountHorizonError('Choose a valid custom end month.');

  const months = getMonthsBetween(startingDate, customEndDate) + 1;
  if (months < 1) throw new AccountHorizonError('The custom end month must be on or after the starting month.');
  if (months > MAX_ACCOUNT_HORIZON_MONTHS) {
    throw new AccountHorizonError(`The custom range can include up to ${MAX_ACCOUNT_HORIZON_MONTHS} months.`);
  }
}

export async function getAccounts(userId: string): Promise<FinancialAccount[]> {
  const accounts = listDocs<FinancialAccount>(finAccount, { userId: assertSafeId(userId, 'userId') });

  // Sort by creation date, newest first
  return accounts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getActiveAccounts(userId: string): Promise<FinancialAccount[]> {
  const accounts = await getAccounts(userId);
  return accounts.filter(a => !a.isArchived);
}

export async function getAccountById(userId: string, accountId: string): Promise<FinancialAccount | null> {
  return getDoc<FinancialAccount>(finAccount, key(userId, accountId));
}

export async function createAccount(userId: string, data: CreateAccountRequest): Promise<FinancialAccount> {
  validateHorizon(data);
  const id = uuidv4();
  const now = new Date().toISOString();

  const account: FinancialAccount = {
    id,
    userId,
    name: data.name,
    currency: data.currency,
    startingBalance: data.startingBalance,
    startingDate: data.startingDate,
    planningHorizonMonths: data.planningHorizonMonths,
    customEndDate: data.customEndDate,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };

  putDoc(finAccount, key(userId, id), account);
  return account;
}

export async function updateAccount(
  userId: string,
  accountId: string,
  updates: UpdateAccountRequest
): Promise<FinancialAccount | null> {
  return inTx(() => {
    const accountKey = key(userId, accountId);
    const account = getDoc<FinancialAccount>(finAccount, accountKey);
    if (!account) {
      return null;
    }

    const updatedAccount: FinancialAccount = {
      ...account,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    // The action maps an explicit null to an own property with value undefined.
    // Clearing the date alone must also leave custom horizon mode.
    if (
      account.planningHorizonMonths === -1 &&
      updates.planningHorizonMonths === undefined &&
      Object.hasOwn(updates, 'customEndDate') &&
      updates.customEndDate === undefined
    ) {
      updatedAccount.planningHorizonMonths = DEFAULT_ACCOUNT_HORIZON_MONTHS;
    }
    // Older imports may exceed the current limits. Allow ordinary edits that
    // preserve their horizon, but validate any change against the merged dates.
    if (
      updatedAccount.startingDate !== account.startingDate ||
      updatedAccount.customEndDate !== account.customEndDate ||
      updatedAccount.planningHorizonMonths !== account.planningHorizonMonths
    ) {
      validateHorizon(updatedAccount);
    }

    assertEditableBalanceHistory(accountKey, 'cash-account', {
      currencyChanged: updatedAccount.currency !== account.currency,
      startMonth: account.startingDate,
      nextStartMonth: updatedAccount.startingDate,
      balanceChanged: updatedAccount.startingBalance !== account.startingBalance,
    });
    putDoc(finAccount, accountKey, updatedAccount);
    return updatedAccount;
  });
}

export async function archiveAccount(userId: string, accountId: string): Promise<FinancialAccount | null> {
  return updateAccount(userId, accountId, { isArchived: true });
}

export async function unarchiveAccount(userId: string, accountId: string): Promise<FinancialAccount | null> {
  return updateAccount(userId, accountId, { isArchived: false });
}

// Deletes the account row only; its recurring/planned/salary/taxed-income rows
// stay (as the file layout's subdirectories did).
export async function deleteAccount(userId: string, accountId: string): Promise<string | null> {
  return moveToTrash(userId, null, [
    { table: finAccount, where: key(userId, accountId) },
  ]);
}
