'use client';

/* eslint-disable react-hooks/set-state-in-effect -- load and review the selected bank repayment on mount and when its source changes */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/auth-client';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { DemoMoney } from '@/components/ui/demo-money';
import { Dropdown } from '@/components/ui/dropdown';
import { Message } from '@/components/ui/message';
import { useToast } from '@/components/providers/toast-provider';
import { getMySplitGroups, recordBankRepayment, reviewBankRepayment } from '@/lib/actions/split-groups';
import { getUserPreferences } from '@/lib/actions/user-preferences';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { txDisplayDate } from '@/lib/bank-utils';
import { formatCents, formatDate } from '@/lib/constants';
import { toCents } from '@/lib/split-utils';
import type { BankRepaymentReview, BankTransaction, SplitGroup, SplitPayment } from '@/types';

interface BankRepaymentDialogProps {
  transaction: BankTransaction;
  onHide: () => void;
  onSaved: (payment: SplitPayment, group: { id: string; name: string }) => void;
  initialGroupId?: string;
  initialFromUserId?: string;
}

/** Mounted on demand. The bank transaction supplies all monetary/date fields. */
export function BankRepaymentDialog({ transaction, onHide, onSaved, initialGroupId, initialFromUserId }: BankRepaymentDialogProps) {
  const { data: session } = useSession();
  const myId = session?.user?.id ?? '';
  const { success: showSuccess, error: showError } = useToast();
  const fieldId = useId();
  const [groups, setGroups] = useState<SplitGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [groupId, setGroupId] = useState('');
  const [fromUserId, setFromUserId] = useState('');
  const [review, setReview] = useState<{ key: string; data: BankRepaymentReview } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [choice, setChoice] = useState<{ key: string; value: string } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(false);
  const requestSequence = useRef(0);
  const group = groups.find(candidate => candidate.id === groupId);
  const others = group?.members.filter(member => member.userId !== myId) ?? [];
  const key = JSON.stringify([groupId, fromUserId, myId, transaction.linkedAccountId, transaction.id,
    transaction.amount, transaction.currency, transaction.status, txDisplayDate(transaction)]);
  const currentKey = useRef(key);
  useEffect(() => { currentKey.current = key; }, [key]);
  const currentReview = review?.key === key ? review.data : null;
  const transfer = currentReview?.bankLink ?? transaction;
  const amountCents = toCents(transfer.amount);
  const statusLabel = { booked: 'Booked', pending: 'Pending', other: 'Other' }[transfer.status];
  const selectedChoice = choice?.key === key ? choice.value : '';
  const validSource = transaction.amount > 0 && transaction.status !== 'other';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; requestSequence.current++; };
  }, []);

  useEffect(() => {
    if (!myId) return;
    let active = true;
    setLoading(true);
    void (async () => {
      try {
        const [result, preferences] = await Promise.all([getMySplitGroups(), getUserPreferences()]);
        if (!active) return;
        if (!result.success) throw new Error(result.error ?? 'Could not load split groups');
        const eligible = (result.data ?? []).filter(candidate =>
          !candidate.isArchived && candidate.currency === transaction.currency &&
          candidate.members.length > 1 && candidate.members.some(member => member.userId === myId)
        );
        setGroups(eligible);
        const preferred = preferences.success ? preferences.data?.defaultSplitGroupId : undefined;
        const first = eligible.find(candidate => candidate.id === initialGroupId) ?? eligible.find(candidate => candidate.id === preferred) ?? eligible[0];
        setGroupId(first?.id ?? '');
        const members = first?.members.filter(member => member.userId !== myId) ?? [];
        setFromUserId(members.find(member => member.userId === initialFromUserId)?.userId ?? (members.length === 1 ? members[0].userId : ''));
        setError('');
      } catch (cause) {
        if (!active) return;
        const message = cause instanceof Error ? cause.message : 'Could not load split groups';
        setError(message);
        showError('Could not load repayments', message);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [myId, transaction.currency, initialGroupId, initialFromUserId, showError]);

  const readReview = useCallback(async () => {
    if (savingRef.current) return;
    const sequence = ++requestSequence.current;
    setReview(null);
    setChoice(null);
    if (!groupId || !fromUserId || !myId || !validSource) {
      setReviewing(false);
      return;
    }
    setReviewing(true);
    setError('');
    try {
      const result = await reviewBankRepayment(groupId, { linkedAccountId: transaction.linkedAccountId, txId: transaction.id, fromUserId });
      if (!mounted.current || sequence !== requestSequence.current || currentKey.current !== key) return;
      if (!result.success || !result.data) throw new Error(result.error ?? 'Could not review repayment');
      setReview({ key, data: result.data });
    } catch (cause) {
      if (!mounted.current || sequence !== requestSequence.current || currentKey.current !== key) return;
      const message = cause instanceof Error ? cause.message : 'Could not review repayment';
      setError(message);
      showError('Could not review repayment', message);
    } finally {
      if (mounted.current && sequence === requestSequence.current && currentKey.current === key) setReviewing(false);
    }
  }, [groupId, fromUserId, myId, validSource, transaction.linkedAccountId, transaction.id, key, showError]);

  useEffect(() => { void readReview(); }, [readReview]);
  useDataRefresh(readReview);

  const candidates = currentReview?.candidates ?? [];
  const alreadyLinked = candidates.some(candidate => candidate.sameTransaction);
  const selectedCandidate = candidates.find(candidate => candidate.id === selectedChoice);
  const canSave = !!currentReview && !alreadyLinked && !reviewing && validSource && (
    candidates.length === 0 || selectedChoice === 'separate' ||
    (selectedCandidate && selectedCandidate.kind !== 'amount-changed')
  );
  const save = async () => {
    if (savingRef.current || !group || !canSave) return;
    const candidate = selectedCandidate;
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const result = await recordBankRepayment(group.id, {
        linkedAccountId: transaction.linkedAccountId,
        txId: transaction.id,
        fromUserId,
        expectedAmountCents: amountCents,
        ...(candidate ? { existingPaymentId: candidate.id } : {}),
        ...(selectedChoice === 'separate' ? { acknowledgedPaymentIds: candidates.map(item => item.id) } : {}),
      });
      if (!result.success || !result.data) throw new Error(result.error ?? 'Could not record repayment');
      showSuccess(
        candidate ? 'Repayment linked' : 'Repayment recorded',
        <><DemoMoney amountCents={amountCents} currency={transfer.currency} /> · {group.name}</>,
      );
      onSaved(result.data, { id: group.id, name: group.name });
      notifyDataChanged();
      onHide();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not record repayment';
      if (mounted.current) { setError(message); setReview(null); setChoice(null); }
      showError('Could not record repayment', message);
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const selectGroup = (id: string | null) => {
    if (!id || savingRef.current) return;
    setGroupId(id);
    const members = groups.find(item => item.id === id)?.members.filter(member => member.userId !== myId) ?? [];
    setFromUserId(members.length === 1 ? members[0].userId : '');
    setError('');
  };
  const close = () => { if (!savingRef.current) onHide(); };

  return (
    <Dialog header="Record bank repayment" visible onHide={close} closable={!saving} dismissableMask modal style={{ width: '32rem' }}
      footer={
        <div className="flex min-w-0 flex-wrap justify-end gap-2">
          <Button label="Cancel" text disabled={saving} onClick={close} />
          {!alreadyLinked && (
            <Button label={selectedCandidate ? 'Link repayment' : 'Record repayment'} loading={saving}
              disabled={!canSave || saving || loading} onClick={() => void save()} />
          )}
        </div>
      }>
      <div className="flex min-w-0 flex-col gap-4">
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-xl border border-border bg-muted p-3 text-sm">
          <dt>Bank sender</dt><dd className="break-words">{transfer.counterpartyName || 'Unknown sender'}</dd>
          <dt>Amount</dt><dd>{formatCents(amountCents, transfer.currency)}</dd>
          <dt>Date</dt><dd>{formatDate(txDisplayDate(transfer))}</dd>
          <dt>Status</dt><dd>{statusLabel}</dd>
          <dt>Recipient</dt><dd>You</dd>
        </dl>
        {!validSource && <Message severity="error" text="Only incoming bank transactions can be recorded as repayments." />}
        {loading && <p role="status">Loading split groups…</p>}
        {!loading && groups.length === 0 && !error && (
          <p>No active {transaction.currency} split groups are available. <Link href="/split" className="underline">Open Split</Link></p>
        )}
        {!loading && groups.length > 0 && <>
          <div className="flex min-w-0 flex-col gap-2">
            <label htmlFor={`${fieldId}-group`}>Split group</label>
            <Dropdown inputId={`${fieldId}-group`} value={groupId} disabled={saving}
              options={groups.map(item => ({ label: item.name, value: item.id }))}
              onChange={event => selectGroup(event.value)} className="w-full min-w-0" />
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            {others.length === 1 ? <p>Paid by <strong>{others[0].name}</strong></p> : <>
              <label htmlFor={`${fieldId}-payer`}>Who paid you?</label>
              <Dropdown inputId={`${fieldId}-payer`} value={fromUserId || null} placeholder="Choose a member" disabled={saving}
                options={others.map(member => ({ label: member.name, value: member.userId }))}
                onChange={event => setFromUserId(event.value ?? '')} className="w-full min-w-0" />
            </>}
          </div>
          {reviewing && <p role="status">Reviewing existing payments…</p>}
          {currentReview && <>
            <p className="text-sm">Outstanding to you from {others.find(member => member.userId === fromUserId)?.name}: {formatCents(currentReview.outstandingCents, transaction.currency)}</p>
            {!alreadyLinked && !selectedCandidate && amountCents > currentReview.outstandingCents && <Message severity="warn" text="This repayment exceeds the outstanding amount. Recording it may create a balance in the other direction." />}
            {candidates.length > 0 && <fieldset className="min-w-0 space-y-3">
              <legend className="mb-2 text-sm font-medium">
                {alreadyLinked ? 'The recorded repayment has a different amount.' : 'This transfer may already be recorded. Choose how to continue.'}
              </legend>
              {candidates.filter(candidate => !alreadyLinked || candidate.sameTransaction).map(candidate => (
                <div key={candidate.id} className="min-w-0 rounded-xl border border-border p-3 text-sm">
                  <p>{formatDate(candidate.date)} · {formatCents(candidate.amountCents, transaction.currency)}</p>
                  {candidate.kind === 'amount-changed' ? (
                    <p className="mt-2">The amounts differ. If this is the same transfer, delete the old payment in Split and record the bank amount here.</p>
                  ) : (
                    <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-2">
                      <input type="radio" name={`${fieldId}-existing`} checked={selectedChoice === candidate.id}
                        disabled={saving} onChange={() => setChoice({ key, value: candidate.id })} />
                      {candidate.kind === 'pending' ? 'Reconnect existing pending payment' : 'Link existing payment'}
                    </label>
                  )}
                  <Link scroll={false} className="mt-1 inline-flex min-h-11 items-center underline"
                    href={`/split/${encodeURIComponent(groupId)}?expense=${encodeURIComponent(candidate.id)}&month=${candidate.date.slice(0, 7)}`}>
                    Open payment in Split
                  </Link>
                </div>
              ))}
              {!alreadyLinked && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-border p-3 text-sm">
                  <input type="radio" name={`${fieldId}-existing`} checked={selectedChoice === 'separate'} disabled={saving}
                    onChange={() => setChoice({ key, value: 'separate' })} />
                  Record a separate payment anyway
                </label>
              )}
            </fieldset>}
          </>}
          {!currentReview && !reviewing && fromUserId && validSource && <Button label="Retry review" outlined disabled={saving} onClick={() => void readReview()} />}
        </>}
        {error && <Message severity="error" text={error} />}
      </div>
    </Dialog>
  );
}
