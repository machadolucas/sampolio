'use server';

import { auth } from '@/lib/auth';
import { isBankFeatureConfigured } from '@/lib/bank/constants';
import { bankAccountLabel } from '@/lib/bank-utils';
import { getCurrentYearMonth } from '@/lib/projection';
import { createBankDataLoader } from '@/lib/projection-inputs';
import { detectRecurringCandidates, type RecurringSuggestion } from '@/lib/recurring-detection';
import type { ApiResponse, Currency } from '@/types';

export interface OnboardingBankAccount {
  connectionId: string;
  linkId: string;
  bankName: string;
  label: string;
  currency: Currency;
  balance: number | null;
  /** Regular income and bills found in its transactions. */
  suggestions: RecurringSuggestion[];
}

export interface OnboardingBank {
  /** This server can connect to banks. */
  configured: boolean;
  /** Everyday accounts already connected, ready to start from. */
  accounts: OnboardingBankAccount[];
}

/** What a new user's bank connection already tells us. */
export async function getOnboardingBank(): Promise<ApiResponse<OnboardingBank>> {
  try {
    const session = await auth();
    if (!session?.user?.id) return { success: false, error: 'Unauthorized' };
    const bankData = createBankDataLoader(session.user.id);
    const month = getCurrentYearMonth();
    const accounts = await Promise.all(
      (await bankData.connections()).flatMap((connection) =>
        connection.linkedAccounts
          .filter((link) => link.accountRole === 'cash' && !link.isExcluded)
          .map(async (link): Promise<OnboardingBankAccount> => ({
            connectionId: connection.id,
            linkId: link.id,
            bankName: connection.aspspName,
            label: bankAccountLabel(link),
            currency: link.currency,
            balance: link.lastBalance ?? null,
            suggestions: detectRecurringCandidates(await bankData.ledger(link.id), [], month),
          }))
      )
    );
    return { success: true, data: { configured: isBankFeatureConfigured(), accounts } };
  } catch (error) {
    console.error('Get onboarding bank error:', error);
    return { success: false, error: 'Failed to read your bank connection' };
  }
}
