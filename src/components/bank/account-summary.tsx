'use client';

import { MdAutorenew } from 'react-icons/md';
import { roleIcon } from '@/components/bank/account-picker';
import { Button } from '@/components/ui/button';
import { Tag } from '@/components/ui/tag';
import { useAppContext } from '@/components/layout/app-layout';
import { describeBankAccountSync, getLatestNonSuccessfulAttempt } from '@/lib/bank-sync-display';
import { effectiveCardNumbers, getConsentExpiryInfo, maskIban } from '@/lib/bank-utils';
import { formatCurrency, formatDateTime } from '@/lib/constants';
import type { BankAccountLink, BankAccountRole, BankConnection, BankConnectionStatus } from '@/types';

const ROLE_NAMES: Record<BankAccountRole, string> = {
  cash: 'Everyday account',
  savings: 'Savings account',
  'credit-card': 'Credit card',
  other: 'Account',
};

const STATUS: Partial<Record<BankConnectionStatus, { label: string; severity: 'info' | 'warning' | 'danger' }>> = {
  pending: { label: 'Not finished connecting', severity: 'info' },
  expired: { label: 'Connection expired', severity: 'warning' },
  revoked: { label: 'Connection ended', severity: 'warning' },
  error: { label: 'Problem connecting', severity: 'danger' },
};

function balanceText(link: BankAccountLink): string | null {
  const money = (n: number) => formatCurrency(n, link.currency);
  if (link.accountRole === 'credit-card') {
    const { outstanding, availableCredit, creditLimit } = effectiveCardNumbers(link);
    const parts = [
      typeof outstanding === 'number' && `owed ${money(outstanding)}`,
      typeof availableCredit === 'number' && `${money(availableCredit)} available`,
      typeof creditLimit === 'number' && creditLimit > 0 && `of ${money(creditLimit)} limit`,
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' · ');
  }
  return typeof link.lastBalance === 'number' ? money(link.lastBalance) : null;
}

/** The selected account: what it is, what's on it, and whether it is up to date. */
export function AccountSummary({
  link,
  connection,
  reconnecting,
  onReconnect,
}: {
  link: BankAccountLink;
  connection: BankConnection;
  reconnecting: boolean;
  onReconnect: () => void;
}) {
  useAppContext(); // re-render when Demo mode masks amounts
  const roleName = ROLE_NAMES[link.accountRole];
  const name = link.customName || link.name || roleName;
  // Cards have no IBAN and the euro goes without saying.
  const details = [maskIban(link.iban), name !== roleName && roleName, link.currency !== 'EUR' && link.currency].filter(Boolean);
  const balance = balanceText(link);
  const status = STATUS[connection.status];
  const consent = getConsentExpiryInfo(connection);
  const attempt = getLatestNonSuccessfulAttempt(connection);

  return (
    <div className="rounded-xl border border-border bg-card p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2">
          {roleIcon(link.accountRole)}
          <div className="min-w-0">
            <h2 className="truncate font-semibold">{name}</h2>
            {details.length > 0 && <p className="text-xs text-muted-foreground">{details.join(' · ')}</p>}
          </div>
        </div>
        {balance && <p className="text-sm font-medium tabular-nums">{balance}</p>}
      </div>
      {(status || consent.expired || consent.expiringSoon) && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {status ? (
            <Tag value={status.label} severity={status.severity} />
          ) : (
            <Tag
              value={consent.expired ? 'Connection expired' : `Expires in ${consent.daysUntilExpiry} ${consent.daysUntilExpiry === 1 ? 'day' : 'days'}`}
              severity="warning"
            />
          )}
          {(consent.expired || consent.expiringSoon) && (
            <Button
              label="Renew connection"
              icon={<MdAutorenew />}
              size="small"
              severity={consent.expired ? 'danger' : 'warning'}
              loading={reconnecting}
              onClick={onReconnect}
            />
          )}
        </div>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        {describeBankAccountSync(link)}
        {attempt && ` · Last connection try ${attempt.status === 'error' ? 'failed' : 'got only part of it'}`}
        {attempt && attempt.at !== link.lastSyncedAt && ` ${formatDateTime(attempt.at)}`}
      </p>
    </div>
  );
}
