'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { useMemo, useState } from 'react';
import { parseISO } from 'date-fns';
import { Dialog } from '@/components/ui/dialog';
import { InputNumber } from '@/components/ui/input-number';
import { Dropdown } from '@/components/ui/dropdown';
import { Calendar } from '@/components/ui/calendar';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { recordSettleUp, updateSplitPayment } from '@/lib/actions/split-groups';
import { formatCents } from '@/lib/constants';
import { paymentsInvolving, suggestSettleUp, toCents, type SettleUpSuggestion } from '@/lib/split-utils';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useUserProfiles } from '@/lib/hooks/use-user-profiles';
import type { Currency, SplitExpense, SplitGroupMember, SplitMemberBalance, SplitPayment } from '@/types';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useOnOpen } from '@/lib/hooks/use-on-open';

export function SettleUpDialog({
  visible,
  onHide,
  groupId,
  members,
  currency,
  myId,
  balances,
  payment,
  onSaved,
}: {
  visible: boolean;
  onHide: () => void;
  groupId: string;
  members: SplitGroupMember[];
  currency: Currency;
  myId: string;
  balances: SplitMemberBalance[];
  /** Correct this payment instead of recording a new one. */
  payment?: SplitPayment;
  onSaved: (saved?: SplitExpense) => void;
}) {
  const [fromUserId, setFromUserId] = useState('');
  const [toUserId, setToUserId] = useState('');
  const [amount, setAmount] = useState<number | null>(null);
  const [date, setDate] = useState<Date>(new Date());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const applyPayment = (payment: SettleUpSuggestion) => {
    setFromUserId(payment.fromUserId);
    setToUserId(payment.toUserId);
    setAmount(payment.amountCents / 100);
  };

  // Prefill a payment that really settles something: the viewer's own first,
  // else any other open one in the group.
  useOnOpen(visible, () => {
    setError('');
    if (payment) {
      applyPayment(payment);
      setDate(parseISO(payment.date));
      return;
    }
    const suggested = paymentsInvolving(balances, myId)[0] ?? suggestSettleUp(balances)[0];
    if (suggested) {
      applyPayment(suggested);
    } else {
      setFromUserId(myId);
      setToUserId(members.find((m) => m.userId !== myId)?.userId ?? '');
      setAmount(null);
    }
    setDate(new Date());
  }, payment?.id);

  // With several people there can be several payments left; offer them all.
  const suggestions = useMemo(() => (!payment && members.length > 2 ? suggestSettleUp(balances) : []), [payment, members.length, balances]);
  const fromBank = !!payment?.bankLink;
  const nameOf = (id: string) => (id === myId ? 'You' : (members.find((m) => m.userId === id)?.name ?? 'Someone'));

  const profiles = useUserProfiles(members.map((m) => m.userId));
  const opts = members.map((m) => ({ label: m.userId === myId ? 'You' : m.name, value: m.userId }));
  const memberOption = (opt: { label: string; value: string }) => {
    const member = members.find((m) => m.userId === opt.value);
    return (
      <span className="flex items-center gap-2 min-w-0">
        <UserAvatar userId={opt.value} name={member?.name ?? opt.label} avatarUrl={profiles[opt.value]?.avatarUrl} size={20} />
        <span className="truncate">{opt.label}</span>
      </span>
    );
  };

  const save = async () => {
    if (!amount || amount <= 0) return setError('Enter an amount');
    if (fromUserId === toUserId) return setError('Payer and payee must differ');
    setSaving(true);
    setError('');
    const input = {
      fromUserId,
      toUserId,
      amountCents: toCents(amount),
      date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    };
    const res = await (payment ? updateSplitPayment(groupId, payment.id, input) : recordSettleUp(groupId, input)).catch(() => null);
    setSaving(false);
    if (!res?.success) return setError(res?.error ?? "Couldn't save. Check your connection and try again.");
    onSaved(res.data);
    notifyDataChanged();
    onHide();
  };

  return (
    <Dialog
      header={payment ? 'Edit payment' : 'Record a payment'}
      visible={visible}
      onHide={onHide}
      modal
      dismissableMask
      draft={{ fromUserId, toUserId, amount, date }}
      style={{ width: '26rem' }}
    >
      <div className="flex flex-col gap-3 pt-1">
        {suggestions.length > 1 && (
          <div role="group" aria-label="Suggested payments" className="flex flex-col gap-1.5">
            <span className="text-sm text-muted-foreground">To settle everyone:</span>
            {suggestions.map((s) => {
              const active = s.fromUserId === fromUserId && s.toUserId === toUserId && amount !== null && toCents(amount) === s.amountCents;
              return (
                <button
                  key={`${s.fromUserId}-${s.toUserId}`}
                  type="button"
                  aria-pressed={active}
                  onClick={() => applyPayment(s)}
                  className={`flex min-h-11 items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${active ? 'border-primary bg-accent' : 'border-border hover:bg-muted'}`}
                >
                  <span className="min-w-0 break-words">
                    {nameOf(s.fromUserId)} {s.fromUserId === myId ? 'pay' : 'pays'} {s.toUserId === myId ? 'you' : nameOf(s.toUserId)}
                  </span>
                  <span className="shrink-0 font-semibold tabular-nums">{formatCents(s.amountCents, currency)}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <Dropdown
            aria-label="Who paid"
            value={fromUserId}
            onChange={(e) => { if (e.value !== null) setFromUserId(e.value); }}
            options={opts}
            itemTemplate={memberOption}
            valueTemplate={(opt) => (opt ? memberOption(opt) : <span>Select</span>)}
            className="w-full sm:flex-1 sm:min-w-0"
          />
          <span className="text-xs text-muted-foreground text-center shrink-0 sm:px-1">paid</span>
          <Dropdown
            aria-label="Who received it"
            disabled={fromBank}
            value={toUserId}
            onChange={(e) => { if (e.value !== null) setToUserId(e.value); }}
            options={opts}
            itemTemplate={memberOption}
            valueTemplate={(opt) => (opt ? memberOption(opt) : <span>Select</span>)}
            className="w-full sm:flex-1 sm:min-w-0"
          />
        </div>
        <InputNumber
          aria-label="Amount"
          disabled={fromBank}
          value={amount}
          onValueChange={(e) => setAmount(e.value ?? null)}
          mode="currency"
          currency={currency}
          locale="fi-FI"
          className="w-full"
          inputClassName="w-full text-xl font-semibold"
        />
        {fromBank && <p className="-mt-1 text-xs text-muted-foreground">The amount and who received it come from the bank.</p>}
        <div className="flex items-center gap-2">
          <span className="text-sm text-foreground w-12 shrink-0">Date</span>
          <Calendar aria-label="Date" value={date} onChange={(e) => e.value && setDate(e.value as Date)} dateFormat="dd.mm.yy" className="flex-1" />
        </div>
        {error && <Message severity="error" text={error} />}
        <ControlGroup aria-label="Settlement actions" className="justify-end mt-1">
          <Button label="Cancel" text onClick={onHide} disabled={saving} />
          <Button label={payment ? 'Save' : 'Record payment'} severity="success" loading={saving} onClick={save} />
        </ControlGroup>
      </div>
    </Dialog>
  );
}
