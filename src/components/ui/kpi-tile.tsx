'use client';

import React from 'react';
import { Card } from '@/components/ui/card';
import { Tag } from '@/components/ui/tag';
import type { Currency } from '@/types';
import { formatCurrency } from '@/lib/constants';
import { useTheme } from '@/components/providers/theme-provider';
import { HelpHint } from '@/components/ui/help-hint';

interface KpiTileProps {
  title: string;
  /** Plain-language explanation of the metric, rendered as a tap-friendly
   *  "?" hint next to the title (see src/lib/plain-language.ts). */
  help?: string;
  value: number;
  currency?: Currency;
  /** Month-over-month delta. Badge renders only when |change| >= 1; a true
   *  zero delta shows muted "unchanged" instead of a broken-looking "+€0,00". */
  change?: number;
  changeLabel?: string;
  /** Optional secondary line under the value (e.g. "€3 500 available of €5 000 limit"). */
  subline?: React.ReactNode;
  /** Optional 0–1 ratio rendered as a thin progress bar (e.g. credit utilization). */
  progress?: number;
  icon: React.ReactNode;
  onClick?: () => void;
  severity?: 'info' | 'success' | 'warning' | 'danger';
  /** Overrides the progress bar's color independently of `severity` (e.g. a
   *  liability tile whose bar should read green→red by utilization). */
  progressSeverity?: 'info' | 'success' | 'warning' | 'danger';
}

function AmountGroups({ amount }: { amount: string }) {
  // Keep the sign and symbol with the first digits. Only offer line breaks
  // at the formatter's thousands separators, preserving the original text.
  return amount.split(/(?<=[\u00a0\u202f])/u).map((group, index) => (
    <React.Fragment key={index}>
      {index > 0 && <wbr />}
      <span className="whitespace-nowrap">{group}</span>
    </React.Fragment>
  ));
}

export function KpiTile({
  title,
  help,
  value,
  currency = 'EUR',
  change,
  changeLabel,
  subline,
  progress,
  icon,
  onClick,
  severity = 'info',
  progressSeverity,
}: KpiTileProps) {
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  const severityColors = {
    info: isDark ? 'text-blue-400' : 'text-blue-600',
    success: isDark ? 'text-green-400' : 'text-green-600',
    warning: isDark ? 'text-yellow-400' : 'text-yellow-600',
    danger: isDark ? 'text-red-400' : 'text-red-600',
  };
  const barColors = {
    info: 'bg-blue-500',
    success: 'bg-green-500',
    warning: 'bg-yellow-500',
    danger: 'bg-red-500',
  };

  const showChange = change !== undefined && Math.abs(change) >= 1;
  const showUnchanged = change !== undefined && !showChange;
  const amount = formatCurrency(value, currency);
  // Estimate width from the visible characters, including the sign and any
  // multi-letter currency symbol. Keep long amounts readable by wrapping at
  // digit groups if the minimum font size still needs more room.
  const amountSize = `clamp(1rem, ${100 / (amount.length * 0.72)}cqi, 1.5rem)`;

  return (
    <Card
      className={
        onClick
          ? 'pressable cursor-pointer hover:scale-[1.01] hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500'
          : ''
      }
      onClick={onClick}
    >
      {/* Give the amount below the header the full card width. */}
      <div className="flex items-start justify-between gap-2">
        <p
          className="flex min-h-11 min-w-0 items-center text-sm font-medium text-muted-foreground"
        >
          {onClick ? (
            <button
              type="button"
              className="min-h-11 text-left"
              aria-label={`${title}: view details`}
              onClick={(event) => {
                event.stopPropagation();
                onClick();
              }}
            >
              {title}
            </button>
          ) : (
            title
          )}
          {help && <HelpHint text={help} />}
        </p>
        <div
          className={`p-2.5 rounded-full shrink-0 ${isDark ? 'bg-card' : 'bg-muted'} text-lg ${severityColors[severity]}`}
        >
          {icon}
        </div>
      </div>
      <div className="@container -mt-1">
        <p
          data-slot="kpi-value"
          className="text-2xl leading-[1.333] font-bold tabular-nums text-foreground"
          style={{ fontSize: amountSize }}
        >
          <AmountGroups amount={amount} />
        </p>
        {subline && (
          <p
            className="text-xs mt-1 wrap-anywhere text-muted-foreground"
          >
            {subline}
          </p>
        )}
        {typeof progress === 'number' && (
          <div
            className="mt-2 h-1.5 w-full max-w-40 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full rounded-full ${barColors[progressSeverity ?? severity]}`}
              style={{
                width: `${Math.min(100, Math.max(0, progress * 100))}%`,
              }}
            />
          </div>
        )}
        {showChange && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2">
            <Tag
              value={
                <span>
                  <AmountGroups amount={`${change >= 0 ? '+' : ''}${formatCurrency(change, currency)}`} />
                </span>
              }
              severity={change >= 0 ? 'success' : 'danger'}
            />
            {changeLabel && (
              <span
                className="text-xs text-muted-foreground"
              >
                {changeLabel}
              </span>
            )}
          </div>
        )}
        {showUnchanged && changeLabel && (
          <p
            className="text-xs mt-2 text-muted-foreground"
          >
            unchanged {changeLabel}
          </p>
        )}
      </div>
    </Card>
  );
}
