'use client';

import type { Debt, YearMonth } from '@/types';
import type { DebtPayoffInfo } from '@/lib/debt-utils';
import { formatCurrency, formatYearMonth, LOCALE } from '@/lib/constants';
import { isYearMonth } from '@/lib/safe-id';
import { useTheme } from '@/components/providers/theme-provider';

interface DebtProgressCardProps {
  debt: Debt;
  payoffInfo: DebtPayoffInfo;
  isSimpleMode?: boolean;
  currentMonth?: YearMonth;
}

function getProgressColor(percentPaid: number, isDark: boolean): string {
  if (percentPaid > 50) {
    return 'bg-green-500';
  }
  if (percentPaid >= 25) {
    return 'bg-yellow-500';
  }
  return isDark ? 'bg-blue-400' : 'bg-blue-500';
}

export function displayPaidPercent(info: DebtPayoffInfo): number {
  if (info.principalBase <= 0) return 0;
  if (info.remaining <= 0) return 100;
  return Math.max(0, Math.min(99.9, Math.round(info.percentPaid * 10) / 10));
}

const percentFormatter = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });

export function DebtProgressCard({ debt, payoffInfo, isSimpleMode, currentMonth }: DebtProgressCardProps) {
  const { theme } = useTheme();
  const displayPercent = displayPaidPercent(payoffInfo);
  const progressColor = getProgressColor(displayPercent, theme === 'dark');
  const paidOff = `${percentFormatter.format(displayPercent)} % paid off`;
  const hasForecastMonth = isYearMonth(currentMonth);
  const startsLater = hasForecastMonth && isYearMonth(debt.startDate) && debt.startDate > currentMonth;
  const forecastLabel = hasForecastMonth ? `Projected at the end of ${formatYearMonth(currentMonth)}` : 'Projected at month end';
  const monthlyPayment = payoffInfo.monthlyPayment > 0 ? formatCurrency(payoffInfo.monthlyPayment, debt.currency) : null;
  const payoffMonth = isYearMonth(payoffInfo.estimatedPayoffDate) ? formatYearMonth(payoffInfo.estimatedPayoffDate) : null;

  return (
    <div className="min-w-0 rounded-xl border border-border bg-card p-4 [overflow-wrap:anywhere]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 text-base font-semibold text-foreground">
          {debt.name}
        </h3>
        {!isSimpleMode && (
          <span
            className="rounded-full px-2 py-0.5 text-xs font-medium bg-muted text-muted-foreground"
          >
            {debt.debtType === 'amortized' ? 'Amortized' : 'Fixed installment'}
            {debt.debtType === 'amortized' && debt.interestModelType === 'variable' && ' · Variable rate'}
            {debt.debtType === 'amortized' && debt.interestModelType === 'fixed' && ' · Fixed rate'}
          </span>
        )}
      </div>

      {startsLater ? (
        <p className="text-sm text-muted-foreground">Starts {formatYearMonth(debt.startDate)}</p>
      ) : (
        <>
          <p className="mb-2 text-sm font-medium text-muted-foreground">{forecastLabel}</p>
          {payoffInfo.principalBase > 0 ? (
            <>
              <div
                role="progressbar"
                aria-label={`${debt.name}. ${forecastLabel}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={displayPercent}
                aria-valuetext={paidOff}
                className="h-3 w-full overflow-hidden rounded-full bg-muted"
              >
                <div className={`h-full rounded-full ${progressColor}`} style={{ width: `${displayPercent}%` }} />
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                <span className="font-medium">{paidOff}</span>
                {' · '}
                {formatCurrency(payoffInfo.remaining, debt.currency)} remaining of{' '}
                {formatCurrency(payoffInfo.principalBase, debt.currency)}
              </p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">No balance remaining</p>
          )}
        </>
      )}

      {(monthlyPayment || payoffMonth) && (
        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
          {monthlyPayment && <span>Scheduled monthly payment {monthlyPayment}</span>}
          {payoffMonth && <span>Estimated payoff {payoffMonth}</span>}
        </div>
      )}
    </div>
  );
}
