'use client';

import { TriangleAlert } from 'lucide-react';

import { Card } from '@/components/ui/card';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { DemoMoney } from '@/components/ui/demo-money';
import { SubEntityList } from '@/components/ui/form-primitives';
import { useToast } from '@/components/providers/toast-provider';
import { deleteMortgageExtraPayment, type MortgageProjectionInputsResult } from '@/lib/actions/shared-mortgages';
import { formatCurrency, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { calculateMortgageProjection, getLoanPayoffMonth } from '@/lib/mortgage-projection';
import { getExtraPaymentStanding } from '@/lib/mortgage-utils';
import type { MortgageExtraPayment, MortgageProjectionMonth } from '@/types';

/** Saved extra payments: what each one does to its loan, and the way to take one back. */
export function MortgageExtraPayments({
  inputs,
  months,
  onAdd,
  onChanged,
}: {
  inputs: MortgageProjectionInputsResult;
  months: MortgageProjectionMonth[];
  onAdd: () => void;
  onChanged: (msg: string) => void;
}) {
  const toast = useToast();
  const { mortgage, extraPayments } = inputs;
  const loanOf = (payment: MortgageExtraPayment) => mortgage.loans.find((l) => l.id === payment.loanId);
  const amountOf = (payment: MortgageExtraPayment) => formatCurrency(payment.amount, mortgage.currency);

  const describe = (payment: MortgageExtraPayment): string => {
    const { countsIn, isLoanRunning } = getExtraPaymentStanding(months, payment);
    const paid = formatYearMonthShort(payment.date);
    if (!countsIn) {
      return `${paid} · not counted: ${isLoanRunning ? "the recorded months don't show it" : "the loan isn't running then"}`;
    }
    const effect =
      payment.mode === 'shorten-term' || loanOf(payment)?.paymentMode === 'fixed-payment'
        ? 'ends the loan sooner'
        : 'lowers the monthly payment';
    return `${paid} · ${effect}${countsIn === payment.date ? '' : ` · counts from ${formatYearMonthShort(countsIn)}`}`;
  };

  const confirmDelete = (id: string) => {
    const payment = extraPayments.find((p) => p.id === id);
    if (!payment) return;
    const end = getLoanPayoffMonth(months, payment.loanId);
    const without = calculateMortgageProjection(
      { ...inputs, extraPayments: extraPayments.filter((p) => p.id !== id) },
      months[months.length - 1].yearMonth
    );
    const endWithout = getLoanPayoffMonth(without, payment.loanId);
    const result =
      end && endWithout && end !== endWithout
        ? `The loan then ends in ${formatYearMonth(endWithout)} instead of ${formatYearMonth(end)}, for every member.`
        : "Every member's mortgage projection is recalculated without it.";
    confirmDialog({
      header: 'Delete extra payment?',
      message: (
        <>
          Delete the <DemoMoney amount={payment.amount} currency={mortgage.currency} /> extra payment{' '}
          ({loanOf(payment)?.label ?? 'loan'}) from {formatYearMonthShort(payment.date)}? {result}
        </>
      ),
      icon: <TriangleAlert size={16} />,
      acceptLabel: 'Delete',
      rejectLabel: 'Cancel',
      severity: 'danger',
      accept: async () => {
        const res = await deleteMortgageExtraPayment(mortgage.id, id);
        if (res.success) {
          notifyDataChanged();
          onChanged('Extra payment removed.');
        } else toast.error('Could not delete the extra payment', res.error);
      },
    });
  };

  return (
    <Card>
      <SubEntityList
        title="Extra payments"
        addLabel="Make an extra payment"
        items={extraPayments.map((p) => ({ id: p.id, label: `${amountOf(p)} (${loanOf(p)?.label ?? 'loan'})`, detail: describe(p) }))}
        onAdd={onAdd}
        onDeleteItem={confirmDelete}
      />
    </Card>
  );
}
