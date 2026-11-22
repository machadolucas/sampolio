// The charts can only draw positive areas and widths. Keep refunds in the
// remaining net amount, grouping purchases with them when necessary.
export function cardChartBreakdown<T extends { amount: number }>(
  transactions: T[], // sorted largest purchase first
  billAmount: number,
  limit: number,
) {
  let remainingCents = Math.round(billAmount * 100);
  const shown: T[] = [];
  for (const row of transactions) {
    const cents = Math.round(row.amount * 100);
    if (shown.length === limit || cents <= 0 || cents > remainingCents) break;
    shown.push(row);
    remainingCents -= cents;
  }
  return { shown, rest: remainingCents / 100, restCount: transactions.length - shown.length };
}
