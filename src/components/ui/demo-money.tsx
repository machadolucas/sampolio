'use client';

import { useAppContext } from '@/components/layout/app-layout';
import { formatCents, formatCurrency } from '@/lib/constants';
import type { Currency } from '@/types';

type DemoMoneyProps = { currency: Currency } & (
  | { amount: number; amountCents?: never }
  | { amount?: never; amountCents: number }
);

/** Use in retained messages so their amounts follow Demo mode after opening. */
export function DemoMoney({ amount, amountCents, currency }: DemoMoneyProps) {
  useAppContext(); // AppLayout updates the shared formatter flag before rendering.
  return amount === undefined ? formatCents(amountCents, currency) : formatCurrency(amount, currency);
}
