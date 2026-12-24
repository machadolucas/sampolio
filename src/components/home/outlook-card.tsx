'use client';

import { useState } from 'react';
import Link from 'next/link';
import { MdChevronRight } from 'react-icons/md';
import { Dialog } from '@/components/ui/dialog';
import { formatCurrency, formatDayMonth, formatYearMonth } from '@/lib/constants';
import { dateInMonth } from '@/lib/projection';
import type { HomeGlance } from '@/lib/actions/dashboard-data';

/** One row of the plain-words sum: label left, signed amount right. */
function SumRow({ label, value, strong, hint }: { label: string; value: string; strong?: boolean; hint?: string }) {
  return (
    <div className={`flex items-start justify-between gap-4 py-2 ${strong ? 'border-t border-border font-semibold text-foreground' : 'text-muted-foreground'}`}>
      <span className="min-w-0">
        {label}
        {hint && <span className="block text-xs font-normal text-muted-foreground">{hint}</span>}
      </span>
      <span className="shrink-0 tabular-nums">{value}</span>
    </div>
  );
}

/**
 * Home's headline number. With a live bank balance it answers "what can I
 * spend?"; without one it falls back to the projected end of the month. Tapping
 * it shows the sum behind the number.
 */
export function OutlookCard({ glance, fullWidth }: { glance: HomeGlance; fullWidth: boolean }) {
  const [open, setOpen] = useState(false);
  const { safeToSpend: safe, currency } = glance;
  const money = (n: number) => formatCurrency(n, currency);
  const monthEnd = formatDayMonth(dateInMonth(glance.yearMonth, 31), { short: true });
  const headline = safe ? safe.amount : glance.endingBalance;
  const negative = headline < 0;

  return (
    <>
      <button
        type="button"
        data-slot="home-projected-card"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className={`pressable cursor-pointer rounded-xl border p-3 text-left ${fullWidth ? 'w-full' : 'sm:w-64 sm:shrink-0'} ${
          negative ? 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20' : 'border-primary/25 bg-accent'
        }`}
      >
        <span className="flex items-start justify-between gap-2">
          <span className="min-w-0">
            <span className="block text-xs text-muted-foreground">
              {safe ? 'Safe to spend' : `Projected end of ${formatYearMonth(glance.yearMonth)}`}
            </span>
            <span className={`block text-lg font-bold tabular-nums ${negative ? 'text-red-700 dark:text-red-300' : 'text-foreground'}`}>
              {money(headline)}
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {safe
                ? safe.amount > 0
                  ? `About ${money(safe.perDay)} a day until ${monthEnd}, after your bills.`
                  : 'Your bills and plans use everything left this month.'
                : negative
                  ? 'Heads up — this month ends in the red.'
                  : glance.netChange >= 0
                    ? "You're on track this month."
                    : `Spending ${money(-glance.netChange)} more than you earn this month.`}
            </span>
          </span>
          {fullWidth && <MdChevronRight className="shrink-0 self-center text-muted-foreground" size={22} aria-hidden />}
        </span>
      </button>

      <Dialog
        header="What does this number mean?"
        visible={open}
        onHide={() => setOpen(false)}
        dismissableMask
        className="w-full max-w-lg"
      >
        <div className="space-y-3">
          {safe ? (
            <>
              <div>
                <SumRow label="In your account now" value={money(safe.available)} />
                {safe.pending > 0 && (
                  <SumRow label="Not booked yet" hint="Payments the bank is still processing" value={money(-safe.pending)} />
                )}
                <SumRow label="Bills and plans left this month" value={money(-safe.stillToPay)} />
                <SumRow label="Safe to spend" value={money(safe.amount)} strong />
              </div>
              <p className="text-sm text-muted-foreground">
                Income that hasn&apos;t arrived yet isn&apos;t counted.
                {safe.forGoals > 0 && ` Up to ${money(safe.forGoals)} of the money in this account is meant for your goals.`}
              </p>
              <p className="text-sm text-muted-foreground">
                With everything still expected in and out, you should end {formatYearMonth(glance.yearMonth)} with about{' '}
                <b className="text-foreground">{money(glance.endingBalance)}</b>.
              </p>
            </>
          ) : (
            <>
              <div>
                <SumRow
                  label={glance.isActualized ? 'In your account now' : `Start of ${formatYearMonth(glance.yearMonth)}`}
                  value={money(glance.startingBalance)}
                />
                <SumRow label={glance.isActualized ? 'Income still to come' : 'Income'} value={`+${money(glance.totalIncome)}`} />
                <SumRow label={glance.isActualized ? 'Bills and plans left' : 'Bills and spending'} value={money(-glance.totalExpenses)} />
                <SumRow label="Expected at the end of the month" value={money(glance.endingBalance)} strong />
              </div>
              <p className="text-sm text-muted-foreground">
                This is a forecast from your regular income, bills and plans. Connect a bank to see what is safe to spend today.
              </p>
            </>
          )}
          <Link
            href="/overview"
            className="inline-flex min-h-11 items-center text-sm text-accent-600 no-underline dark:text-accent-400"
            onClick={() => setOpen(false)}
          >
            See the full picture on Overview →
          </Link>
        </div>
      </Dialog>
    </>
  );
}
