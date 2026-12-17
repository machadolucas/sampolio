'use client';

import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowRight, Check, ChevronLeft, ChevronRight, TriangleAlert } from 'lucide-react';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { SelectButton } from '@/components/ui/select-button';
import { Tag } from '@/components/ui/tag';
import { useAppContext } from '@/components/layout/app-layout';
import { formatCurrency, formatDayMonth, formatRate, formatYearMonth, formatYearMonthShort } from '@/lib/constants';
import {
  explainLoanMonth,
  findNextRateChange,
  formatDebitDay,
  type DayKind,
  type ExplainStep,
  type LoanMonthExplanation,
} from '@/lib/mortgage-explain';
import type { Currency, MortgageInterestSegment, MortgageProjectionMonth, SharedMortgage } from '@/types';

export interface ExplainTarget {
  yearMonth: string;
  loanId?: string;
}

const STEP_LABELS: Record<ExplainStep, string> = {
  days: 'Days',
  interest: 'Interest',
  'catch-up': 'New rate',
  split: 'Payment',
};

const DAY_CLASS: Record<DayKind, string> = {
  weekday: 'bg-primary',
  weekend: 'bg-primary/45',
  added: 'bg-amber-500',
};

const plural = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

// ── Pictures ─────────────────────────────────────────────────────────────────

function DayCells({ cells, label }: { cells: string[]; label: string }) {
  return (
    <div role="img" aria-label={label} className="flex gap-px sm:gap-0.5">
      {cells.map((className, i) => (
        <span
          key={i}
          className={`h-9 min-w-0 flex-1 rounded-sm transition-colors duration-(--motion-slow) ${className}`}
        />
      ))}
    </div>
  );
}

function Tile({ value, label, tone }: { value: string; label: string; tone?: 'cost' | 'saved' | 'total' }) {
  const toneClass =
    tone === 'cost'
      ? 'bg-red-500/10 text-red-700 dark:text-red-300'
      : tone === 'saved'
        ? 'bg-green-500/10 text-green-700 dark:text-green-300'
        : tone === 'total'
          ? 'bg-primary/10'
          : 'bg-muted';
  return (
    <span className={`rounded-lg px-3 py-2 ${toneClass}`}>
      <span className="block font-semibold tabular-nums whitespace-nowrap">{value}</span>
      <span className="block text-xs text-muted-foreground">{label}</span>
    </span>
  );
}

interface Term {
  /** Joins this tile to the one before it; kept with the tile when the row wraps. */
  operator?: '×' | '+' | '−' | '=';
  tile: ReactNode;
}

/** A row of tiles read aloud as one sentence. */
function Equation({ label, terms }: { label: string; terms: Term[] }) {
  return (
    <div role="img" aria-label={label} className="flex flex-wrap items-center gap-2">
      {terms.map(({ operator, tile }, i) => (
        <span key={i} className="inline-flex items-center gap-2">
          {operator && <span className="text-muted-foreground">{operator}</span>}
          {tile}
        </span>
      ))}
    </div>
  );
}

// ── Steps ────────────────────────────────────────────────────────────────────

function DaysStep({ data }: { data: LoanMonthExplanation }) {
  const { days, from, to, sentence } = data.strip;
  const hasAdded = days.includes('added');
  return (
    <>
      <p>Interest runs every day between two charges, weekends included.</p>
      <div>
        <DayCells
          cells={days.map((d) => DAY_CLASS[d])}
          label={from && to ? `${plural(days.length)}, from ${formatDebitDay(from)} to ${formatDebitDay(to)}` : plural(days.length)}
        />
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <span className="text-xs text-muted-foreground">{from && formatDebitDay(from)}</span>
          <span className="text-2xl font-bold tabular-nums">{plural(days.length)}</span>
          <span className="text-xs text-muted-foreground">{to && formatDebitDay(to)}</span>
        </div>
      </div>
      <p className="flex gap-2">
        {hasAdded && <span aria-hidden="true" className="mt-1.5 size-3 shrink-0 rounded-sm bg-amber-500" />}
        <span>{sentence}</span>
      </p>
    </>
  );
}

function segmentEquation(segment: MortgageInterestSegment, currency: Currency, signed: boolean) {
  const rate = `${signed && segment.rate > 0 ? '+' : ''}${formatRate(segment.rate, 3)}`;
  const amount = `${signed && segment.amount > 0 ? '+' : ''}${formatCurrency(segment.amount, currency)}`;
  return (
    <Equation
      key={`${segment.kind}-${segment.from}`}
      label={`${formatCurrency(segment.balance, currency)} times ${rate} times ${segment.days} of 360 days is ${amount}`}
      terms={[
        { tile: <Tile value={formatCurrency(segment.balance, currency)} label={signed ? 'you owed then' : 'you owed'} /> },
        { operator: '×', tile: <Tile value={rate} label={signed ? 'change in rate' : 'yearly rate'} /> },
        { operator: '×', tile: <Tile value={`${segment.days} / 360`} label="days" /> },
        { operator: '=', tile: <Tile value={amount} label={signed ? 'one time only' : 'interest'} tone={segment.amount < 0 ? 'saved' : 'cost'} /> },
      ]}
    />
  );
}

function InterestStep({ data, margin, currency }: { data: LoanMonthExplanation; margin: number; currency: Currency }) {
  const last = data.periods[data.periods.length - 1];
  return (
    <>
      <p>
        {data.periods.length > 1
          ? `The new rate started on ${formatDayMonth(last.from)}, so each part of the month uses its own.`
          : 'You pay for what you still owed, for exactly that many days.'}
      </p>
      {data.periods.map((segment) => segmentEquation(segment, currency, false))}
      <p className="text-muted-foreground">
        The rate is Euribor {formatRate(last.rate - margin, 3)} + your bank&apos;s {formatRate(margin, 3)}. One day costs about{' '}
        {formatCurrency((last.balance * last.rate) / 36000, currency)}, because banks count a year as 360 days.
      </p>
    </>
  );
}

function CatchUpStep({ data, currency }: { data: LoanMonthExplanation; currency: Currency }) {
  const total = data.catchUps.reduce((sum, c) => sum + c.segment.amount, 0);
  return (
    <>
      <p>
        {data.resetDate ? `The new rate started on ${formatDayMonth(data.resetDate)}` : 'The new rate started earlier'}, but
        the bank had already charged {data.catchUps.length > 1 ? 'those payments' : 'the last payment'} at the old one. Now it{' '}
        {total < 0 ? 'gives back' : 'collects'} the difference.
      </p>
      {data.catchUps.map(({ segment, oldRateDays }) => (
        <div key={segment.from} className="space-y-3">
          <div>
            <DayCells
              cells={[
                ...Array.from({ length: oldRateDays }, () => 'bg-muted-foreground/25'),
                ...Array.from({ length: segment.days }, () => (segment.amount < 0 ? 'bg-green-500' : 'bg-amber-500')),
              ]}
              label={`${plural(segment.days)} to correct, from ${formatDayMonth(segment.from)} to ${formatDayMonth(segment.to)}`}
            />
            <div className="mt-2 flex justify-between gap-2 text-xs text-muted-foreground">
              <span>{oldRateDays > 0 ? `From ${formatDayMonth(segment.periodFrom, { short: true })}: old rate is right` : ''}</span>
              <span className="text-right">
                {formatDayMonth(segment.from, { short: true })} to {formatDayMonth(segment.to, { short: true })}:{' '}
                {plural(segment.days)} to correct
              </span>
            </div>
          </div>
          {segmentEquation(segment, currency, true)}
        </div>
      ))}
      <p>
        <span className="text-muted-foreground">With this month&apos;s own interest: </span>
        <span className="tabular-nums">
          {formatCurrency(data.payment.interest - total, currency)} {total < 0 ? '−' : '+'}{' '}
          {formatCurrency(Math.abs(total), currency)} = <b>{formatCurrency(data.payment.interest, currency)}</b>
        </span>
      </p>
    </>
  );
}

function SplitStep({ data, isActual, lastPayment, currency }: {
  data: LoanMonthExplanation;
  isActual: boolean;
  lastPayment: string | null;
  currency: Currency;
}) {
  const p = data.payment;
  const money = (n: number) => formatCurrency(n, currency);
  const terms: Term[] = [{ tile: <Tile value={money(p.installment)} label="payment" /> }];
  if (p.subsidy > 0.005) {
    terms.push({ operator: '−', tile: <Tile value={money(p.subsidy)} label="state support" tone="saved" /> });
  } else if (p.subsidy < -0.005) {
    terms.push({ operator: '+', tile: <Tile value={money(-p.subsidy)} label="support taken back" tone="cost" /> });
  }
  if (p.extraPayment > 0) {
    terms.push({ operator: '+', tile: <Tile value={money(p.extraPayment)} label="your extra payment" /> });
  }
  const fees = p.insurance + p.invoicingFee;
  if (fees > 0) {
    terms.push({ operator: '+', tile: <Tile value={money(fees)} label={p.insurance > 0 ? 'insurance and fee' : 'fee'} /> });
  }
  terms.push({
    operator: '=',
    tile: <Tile value={money(p.charge)} label={isActual ? 'the bank charged' : 'the bank charges'} tone="total" />,
  });

  return (
    <>
      <p>Interest takes its part of the payment first. The rest makes the loan smaller.</p>
      <div>
        <div
          role="img"
          aria-label={`Of ${money(p.installment)}, ${money(p.interest)} is interest and ${money(p.principal)} pays off the loan`}
          className="h-11 overflow-hidden rounded-lg bg-green-600"
        >
          <div
            className="animate-grow-x h-full origin-left bg-red-500 transition-transform duration-(--motion-slow) ease-fluid"
            style={{ transform: `scaleX(${p.interestFraction})` }}
          />
        </div>
        <div className="mt-2 flex justify-between gap-3 text-sm">
          <span className="text-red-700 dark:text-red-300">Interest <b className="tabular-nums">{money(p.interest)}</b></span>
          <span className="text-right text-green-700 dark:text-green-300">Pays off the loan <b className="tabular-nums">{money(p.principal)}</b></span>
        </div>
      </div>
      <Equation label={`The bank ${isActual ? 'charged' : 'charges'} ${money(p.charge)} in all`} terms={terms} />
      <p className="flex flex-wrap items-center gap-x-2">
        <span className="text-muted-foreground">You still owe</span>
        <span className="tabular-nums">{money(p.owedBefore)}</span>
        <ArrowRight size={16} aria-label="then" />
        <b className="tabular-nums">{money(p.owedAfter)}</b>
      </p>
      {lastPayment && (
        <p className="text-muted-foreground">
          Why {money(p.installment)}? It is the smallest payment that clears the loan by {formatYearMonth(lastPayment)}. It
          only changes when the rate does.
        </p>
      )}
    </>
  );
}

// ── Dialog ───────────────────────────────────────────────────────────────────

/**
 * "How is this calculated?" — builds one loan-month the way the bank does, one
 * idea at a time, from the engine's own figures (docs/mortgage.md §6).
 */
export function MortgageMonthExplainer({
  target,
  months,
  mortgage,
  currency,
  onClose,
  onReconcile,
  onOpenTerms,
}: {
  /** The month (and loan) to open on; null keeps the dialog closed. */
  target: ExplainTarget | null;
  months: MortgageProjectionMonth[];
  mortgage: SharedMortgage;
  currency: Currency;
  onClose: () => void;
  onReconcile: (yearMonth: string) => void;
  onOpenTerms: () => void;
}) {
  useAppContext(); // re-render when demo masking is toggled
  const [loanId, setLoanId] = useState(mortgage.loans[0]?.id ?? '');
  const [yearMonth, setYearMonth] = useState('');
  const [step, setStep] = useState<ExplainStep>('days');

  // Start every opening on its own month and the first step.
  const [openTarget, setOpenTarget] = useState<ExplainTarget | null>(null);
  if (target !== openTarget) {
    setOpenTarget(target);
    if (target) {
      setYearMonth(target.yearMonth);
      setLoanId(target.loanId ?? mortgage.loans[0]?.id ?? '');
      setStep('days');
    }
  }

  const loan = mortgage.loans.find((l) => l.id === loanId) ?? mortgage.loans[0];
  const index = months.findIndex((m) => m.yearMonth === yearMonth);
  const month = months[index];
  const row = month?.loans.find((l) => l.loanId === loan?.id);
  const data = month && loan ? explainLoanMonth(month, row, loan) : null;

  const hasMonth = (i: number) => !!months[i]?.loans.find((l) => l.loanId === loan?.id)?.calc;
  const previousMonth = hasMonth(index - 1) ? months[index - 1].yearMonth : null;
  const nextMonth = hasMonth(index + 1) ? months[index + 1].yearMonth : null;
  const nextRateChange = loan && month ? findNextRateChange(months, loan.id, yearMonth) : null;

  // The catch-up step exists only in a reset month: fall back to interest.
  const steps = data?.steps ?? [];
  const current: ExplainStep = steps.includes(step) ? step : 'interest';
  const position = steps.indexOf(current);

  const go = (offset: number) => {
    const next = steps[position + offset];
    if (next) setStep(next);
  };
  const onStepKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const next = steps[position + (event.key === 'ArrowRight' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    setStep(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-step="${next}"]`)?.focus();
  };

  const maturity =
    loan && loan.paymentMode !== 'fixed-payment'
      ? [...months].reverse().find((m) => m.loans.find((l) => l.loanId === loan.id)?.calc)?.yearMonth ?? null
      : null;

  return (
    <Dialog
      header={yearMonth ? `How ${formatYearMonth(yearMonth)} is calculated` : 'How this is calculated'}
      visible={target !== null}
      onHide={onClose}
      dismissableMask
      style={{ width: '40rem' }}
      footer={
        data && (
          <div className="flex w-full items-center justify-between gap-2">
            <Button label="Back" text onClick={() => go(-1)} disabled={position <= 0} />
            {position < steps.length - 1 ? (
              <Button label="Next" onClick={() => go(1)} />
            ) : nextMonth ? (
              <Button label={`On to ${formatYearMonthShort(nextMonth)}`} onClick={() => { setYearMonth(nextMonth); setStep('days'); }} />
            ) : (
              <Button label="Done" onClick={onClose} />
            )}
          </div>
        )
      }
    >
      <div className="space-y-4">
        {mortgage.loans.length > 1 && (
          <SelectButton
            aria-label="Loan"
            value={loan?.id}
            allowEmpty={false}
            options={mortgage.loans.map((l) => ({ label: l.label, value: l.id }))}
            onChange={(e) => { if (e.value) setLoanId(e.value); }}
          />
        )}

        <div className="flex items-center justify-between gap-2">
          <Button icon={<ChevronLeft size={20} />} text rounded size="icon" aria-label="Previous month" disabled={!previousMonth} onClick={() => previousMonth && setYearMonth(previousMonth)} />
          <div className="flex min-w-0 flex-col items-center gap-1 text-center">
            <span className="font-semibold">{yearMonth && formatYearMonth(yearMonth)}</span>
            <Tag value={row?.isActual ? 'actual' : 'forecast'} severity={row?.isActual ? 'success' : 'info'} className="text-xs" />
          </div>
          <Button icon={<ChevronRight size={20} />} text rounded size="icon" aria-label="Next month" disabled={!nextMonth} onClick={() => nextMonth && setYearMonth(nextMonth)} />
        </div>

        {data && loan ? (
          <>
            <nav aria-label="Steps" onKeyDown={onStepKey}>
              <ol className="grid auto-cols-fr grid-flow-col gap-1">
                {steps.map((id, i) => {
                  const active = id === current;
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        data-step={id}
                        aria-current={active ? 'step' : undefined}
                        onClick={() => setStep(id)}
                        className={`flex min-h-14 w-full flex-col items-center justify-center gap-1 rounded-lg px-1 text-xs transition-colors ${active ? 'bg-primary/10 font-semibold text-foreground' : 'text-muted-foreground active:bg-muted'}`}
                      >
                        <span className={`flex size-6 items-center justify-center rounded-full text-xs transition-colors ${i <= position ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>
                          {i + 1}
                        </span>
                        {STEP_LABELS[id]}
                      </button>
                    </li>
                  );
                })}
              </ol>
            </nav>

            {/* Keyed by step only: changing month keeps the picture and lets it move. */}
            <div className="min-h-72" aria-live="polite">
              <div key={current} className="animate-rise-in space-y-4 text-sm leading-relaxed">
                {current === 'days' && <DaysStep data={data} />}
                {current === 'interest' && <InterestStep data={data} margin={loan.margin} currency={currency} />}
                {current === 'catch-up' && <CatchUpStep data={data} currency={currency} />}
                {current === 'split' && <SplitStep data={data} isActual={!!row?.isActual} lastPayment={maturity} currency={currency} />}
              </div>
            </div>

            {data.check.status === 'match' && (
              <p className="flex items-center gap-2 text-sm text-green-700 dark:text-green-300">
                <Check size={18} aria-hidden="true" /> The figures you recorded match the bank&apos;s rule.
              </p>
            )}
            {data.check.status === 'differs' && (
              <div className="rounded-lg bg-amber-500/15 p-3 text-sm">
                <p className="flex gap-2">
                  <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    The recorded interest is {formatCurrency(data.check.recorded, currency)}, but the bank&apos;s rule gives{' '}
                    {formatCurrency(data.check.rule, currency)}. Compare this month with your bank statement.
                  </span>
                </p>
                <Button label={`Check ${formatYearMonthShort(yearMonth)}`} outlined size="small" className="mt-2" onClick={() => onReconcile(yearMonth)} />
              </div>
            )}
            {row?.calc && !row.calc.usesDebitDates && loan.dayCount === 'actual/360' && (
              <Button label="Set the payment day" outlined size="small" onClick={onOpenTerms} />
            )}
            {nextRateChange && (
              <Button
                label={`See the next rate change, ${formatYearMonthShort(nextRateChange)}`}
                link
                size="small"
                onClick={() => {
                  setYearMonth(nextRateChange);
                  setStep('catch-up');
                }}
              />
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">This loan has no payment in this month.</p>
        )}
      </div>
    </Dialog>
  );
}
