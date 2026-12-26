'use server';

import { updateTag } from '@/lib/cache-tags';
import packageJson from '../../../package.json';
import { auth } from '@/lib/auth';
import { getBankConnections } from '@/lib/db/bank-connections';
import { canBillCard } from '@/lib/bank/card-assignment';
import {
  DebtImportConflict,
  MerchantRuleImportConflict,
  readUserDataForExport,
  ReconciliationImportConflict,
  writeUserDataFromExport,
  type ImportCounts,
} from '@/lib/db/data-transfer';
import { stripOrphanCardLinks } from '@/lib/data-transfer-utils';
import {
  parseBackup,
  importOptionsSchema,
  EXPORT_FORMAT,
  EXPORT_VERSION,
  type DataExport,
  type ImportOptions,
} from '@/lib/schemas/data-transfer.schema';
import type { ApiResponse } from '@/types';

// Bank-derived balances can appear in the check-in history. A new consent
// cannot recover all old transactions or personal category assignments.
const NOT_INCLUDED = [
  'shared mortgages and Split groups',
  'bank connections, bank transactions, individual transaction categories and sync history',
  'sign-in details, avatars, recently deleted records and alert history',
];

export interface ImportSummary {
  counts: ImportCounts;
  warnings: string[];
  reviewBankLinks: boolean;
}

/** Assemble every user-scoped entity into one versioned JSON document. */
export async function exportUserData(): Promise<ApiResponse<DataExport>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }
    const userId = session.user.id;

    // Fresh DB reads, never the 'use cache' wrappers: a backup must match disk.
    const entities = await readUserDataForExport(userId);

    const payload: DataExport = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion: packageJson.version,
      userId,
      entities,
      notIncluded: NOT_INCLUDED,
    };

    return { success: true, data: payload };
  } catch (error) {
    console.error('Export data error:', error);
    return { success: false, error: 'Failed to export data' };
  }
}

/**
 * Restore a backup produced by `exportUserData`. `merge` upserts by id;
 * `replace` wipes the exported entity types first (never bank data). The
 * payload's entities are re-stamped with the importing user's id.
 */
export async function importUserData(
  payload: unknown,
  options: ImportOptions
): Promise<ApiResponse<ImportSummary>> {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return { success: false, error: 'Unauthorized' };
    }
    const userId = session.user.id;

    const parsedOptions = importOptionsSchema.safeParse(options);
    if (!parsedOptions.success) {
      return { success: false, error: 'Invalid import options' };
    }
    const parsed = parseBackup(payload);
    if (!parsed.success) return parsed;
    const data = parsed.data;
    const { mode } = parsedOptions.data;

    const warnings = [...parsed.warnings];
    if (data.entities.trips === undefined) {
      warnings.push('This backup omits trips. Your existing trips were kept.');
    }
    if (data.entities.merchantRules === undefined) {
      warnings.push('This backup omits shop rules. Your existing shop rules were kept.');
    }

    // Card-tagged expenses reference this instance's bank links; strip refs
    // that don't exist here so the items keep hitting cash instead of vanishing.
    const links = (await getBankConnections(userId)).flatMap(c => c.linkedAccounts);
    const linksById = new Map(links.map(link => [link.id, link]));
    const validLinkIds = new Set(linksById.keys());
    const accounts = new Map(data.entities.accounts.map(account => [account.id, account]));
    const missingAccount = links.some(link => {
      if (link.isExcluded || !link.linkedFinancialAccountId) return false;
      const target = accounts.get(link.linkedFinancialAccountId);
      return target ? target.isArchived : mode === 'replace';
    });
    let strippedTotal = 0;
    let needsCardSetup = false;
    for (const account of data.entities.accounts) {
      const recurring = stripOrphanCardLinks(account.recurringItems, validLinkIds);
      const planned = stripOrphanCardLinks(account.plannedItems, validLinkIds);
      account.recurringItems = recurring.items;
      account.plannedItems = planned.items;
      strippedTotal += recurring.strippedCount + planned.strippedCount;
      // Preserve existing tags on a round trip, even when their billing
      // settings need attention. Only a genuinely missing link is stripped.
      const needsSetup = (item: { paidByCardLinkId?: string }) => {
        const link = item.paidByCardLinkId && linksById.get(item.paidByCardLinkId);
        return !!link && !canBillCard(link, account);
      };
      needsCardSetup ||= recurring.items.some(needsSetup) || planned.items.some(needsSetup);
    }
    if (strippedTotal > 0) {
      warnings.push(`Missing card links. ${strippedTotal.toLocaleString('fi-FI')} ${strippedTotal === 1 ? 'expense now uses' : 'expenses now use'} direct cash payments.`);
    }
    if (missingAccount) warnings.push('A bank link points to a missing or archived account. Check balance updates and card payment accounts.');
    if (needsCardSetup) warnings.push('Some card expenses may be missing or in the wrong currency. Check their payment account and billing dates.');

    const counts = await writeUserDataFromExport(userId, data, mode);

    // Every user-scoped cached query carries this tag.
    updateTag(`user:${userId}`);

    return { success: true, data: { counts, warnings, reviewBankLinks: missingAccount || needsCardSetup || strippedTotal > 0 } };
  } catch (error) {
    if (error instanceof ReconciliationImportConflict || error instanceof DebtImportConflict || error instanceof MerchantRuleImportConflict) {
      return { success: false, error: error.message };
    }
    console.error('Import data error:', error);
    return { success: false, error: 'Failed to import data' };
  }
}
