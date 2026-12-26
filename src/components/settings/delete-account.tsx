'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { MdDeleteForever } from 'react-icons/md';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { cancelConfirmations, requestConfirmation } from '@/components/ui/confirmation';
import { Dialog } from '@/components/ui/dialog';
import { InputText } from '@/components/ui/input-text';
import { Message } from '@/components/ui/message';
import { ProgressSpinner } from '@/components/ui/progress-spinner';
import { AccountDeletionNotice } from './account-deletion-notice';
import { deleteMyAccount, getAccountDeletionPreflight } from '@/lib/actions/account';
import { goToSignIn, saveAccountDeletionReceipt, type AccountDeletionReceipt } from '@/lib/account-deletion-receipt';
import { dismissCheckInNotifications } from '@/lib/checkin-notifications';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { AccountDeletionPreflight } from '@/types';

type ReviewedUser = { id: string; email: string };
type Review =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: AccountDeletionPreflight }
  | { status: 'unknown' }
  | { status: 'deleted'; receipt: AccountDeletionReceipt };

function matches(a?: ReviewedUser, b?: ReviewedUser): boolean {
  return !!a && !!b && a.id === b.id && a.email === b.email;
}

function quantity(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function DeleteAccount({ user }: { user?: ReviewedUser }) {
  const inputId = useId();
  const toast = useToast();
  const [account, setAccount] = useState<ReviewedUser>();
  const [review, setReview] = useState<Review>({ status: 'loading' });
  const [confirmationText, setConfirmationText] = useState('');
  const [phase, setPhase] = useState<'confirming' | 'deleting' | null>(null);
  const pendingPhase = useRef<typeof phase>(null);
  const requestId = useRef(0);
  const liveUser = useRef(user);
  const userId = user?.id;
  const email = user?.email;

  useLayoutEffect(() => {
    liveUser.current = userId && email ? { id: userId, email } : undefined;
    return () => {
      liveUser.current = undefined;
      requestId.current += 1;
      if (pendingPhase.current === 'confirming') cancelConfirmations();
    };
  }, [email, userId]);

  const sameAccount = matches(account, user);
  const canConfirm = sameAccount && review.status === 'ready' && review.data.blockers.length === 0
    && confirmationText.trim().toLowerCase() === account?.email.trim().toLowerCase();

  const loadReview = async (selected: ReviewedUser) => {
    if (pendingPhase.current || !matches(selected, liveUser.current)) return;
    const request = ++requestId.current;
    setAccount(selected);
    setConfirmationText('');
    setReview({ status: 'loading' });
    const isCurrent = () => request === requestId.current && matches(selected, liveUser.current);
    try {
      const result = await getAccountDeletionPreflight();
      if (!isCurrent()) return;
      if (result.success && result.data?.reviewedUserId === selected.id) {
        setReview({ status: 'ready', data: result.data });
      } else {
        setReview({ status: 'error', message: result.error ?? 'Could not check the signed-in account. Check again to review deletion.' });
      }
    } catch {
      if (isCurrent()) setReview({ status: 'error', message: 'Could not check your account. Check your connection and try again.' });
    }
  };

  const close = () => {
    if (pendingPhase.current || review.status === 'deleted') return;
    requestId.current += 1;
    setAccount(undefined);
    setConfirmationText('');
  };

  const confirmDeletion = async () => {
    if (!account || !canConfirm || review.status !== 'ready' || pendingPhase.current) return;
    const reviewedRequest = requestId.current;
    pendingPhase.current = 'confirming';
    setPhase('confirming');
    try {
      const confirmed = await requestConfirmation({
        header: 'Permanently delete your account?',
        severity: 'danger',
        defaultFocus: 'reject',
        acceptLabel: 'Delete my account',
        message: (
          <p className="wrap-anywhere">
            This permanently deletes the Sampolio account for <strong>{account.email}</strong>.
            You will be signed out on every device. This cannot be undone.
          </p>
        ),
      });
      if (!confirmed || reviewedRequest !== requestId.current || !matches(account, liveUser.current)) return;
      pendingPhase.current = 'deleting';
      setPhase('deleting');

      let result: Awaited<ReturnType<typeof deleteMyAccount>> | undefined;
      try {
        result = await deleteMyAccount({
          confirmationText,
          reviewedUserId: account.id,
          reviewId: review.data.reviewId,
        });
      } catch {
        // A dropped response says nothing about whether deletion committed.
      }
      setConfirmationText('');

      if (liveUser.current && !matches(account, liveUser.current)) {
        if (result?.success) notifyDataChanged();
        setAccount(undefined);
        return;
      }

      if (!result || (result.success && !result.data)) {
        setReview({ status: 'unknown' });
        toast.error('Could not confirm account deletion', 'Reload the page to check your sign-in and check access at your bank.');
        return;
      }
      if (!result.success || !result.data) {
        const message = result.error ?? 'Could not delete the account. Check again to review the current requirements.';
        setReview({ status: 'error', message });
        if (matches(account, liveUser.current)) toast.error('Could not delete your account', message);
        return;
      }

      // The database has revoked all sessions. The full sign-in load checks
      // and clears the stale cookie, even if a separate sign-out call would fail.
      notifyDataChanged();
      cancelConfirmations();
      dismissCheckInNotifications('signout');
      const receipt = result.data;
      setReview({ status: 'deleted', receipt });
      toast.success('Account deleted');
      // If storage is unavailable or navigation stalls, the dialog remains as
      // the receipt and lets the user continue after reading any warnings.
      if (saveAccountDeletionReceipt(receipt)) goToSignIn();
    } finally {
      pendingPhase.current = null;
      setPhase(null);
    }
  };

  return (
    <>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-foreground">Delete account</p>
          <p className="text-sm text-muted-foreground">
            Permanently remove your Sampolio login, profile and personal financial data.
          </p>
        </div>
        <Button
          label="Delete account…"
          icon={<MdDeleteForever />}
          severity="danger"
          className="w-full sm:w-auto shrink-0"
          disabled={!userId || !email || phase !== null}
          onClick={() => { if (userId && email) void loadReview({ id: userId, email }); }}
        />
      </div>
      <Dialog
        header="Delete account"
        visible={!!account}
        onHide={close}
        style={{ width: '32rem' }}
        closable={phase === null && review.status !== 'deleted'}
        closeOnEscape={phase === null && review.status !== 'deleted'}
        footer={review.status === 'deleted' ? (
          <Button label="Continue to sign in" onClick={goToSignIn} />
        ) : (
          <>
            <Button label="Cancel" severity="secondary" text onClick={close} disabled={phase !== null} />
            {sameAccount && review.status === 'error' && account ? (
              <Button label="Check again" disabled={phase !== null} onClick={() => void loadReview(account)} />
            ) : sameAccount && review.status === 'unknown' ? (
              <Button label="Reload page" onClick={() => window.location.reload()} />
            ) : (
              <Button
                label="Review deletion"
                severity="danger"
                disabled={!canConfirm || phase !== null}
                loading={phase === 'deleting'}
                onClick={confirmDeletion}
              />
            )}
          </>
        )}
      >
        {review.status === 'deleted' ? <AccountDeletionNotice receipt={review.receipt} /> : !sameAccount ? (
          <Message severity="error">Your sign-in changed or is unavailable. Close this dialog and review the signed-in account.</Message>
        ) : review.status === 'loading' ? (
          <div className="flex items-center gap-2 text-sm text-foreground">
            <ProgressSpinner aria-label="Checking your account" className="size-5 motion-reduce:animate-none" /> Checking your account…
          </div>
        ) : review.status === 'error' ? (
          <Message severity="error" className="wrap-anywhere">{review.message}</Message>
        ) : review.status === 'unknown' ? (
          <Message severity="error">
            <p className="font-semibold">Could not confirm account deletion</p>
            <p>Reload the page to check your sign-in and check access at your bank before trying again.</p>
          </Message>
        ) : review.data.blockers.length > 0 ? (
          <div role="status" className="space-y-3 text-sm text-foreground">
            <p className="font-medium">Resolve the following before you can delete your account:</p>
            <ul className="space-y-2">
              {review.data.blockers.map(({ message }, index) => (
                <li key={index} className="flex items-start gap-2">
                  <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" />
                  <span className="min-w-0 wrap-anywhere">{message}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="space-y-4 text-sm text-foreground">
            <p className="wrap-anywhere">Account <strong>{account?.email}</strong></p>
            <DeletionSummary summary={review.data.summary} />
            <p>Existing backups may still contain copies of your data.</p>
            <p className="font-semibold">This cannot be undone.</p>
            <div className="flex flex-col gap-2">
              <label htmlFor={inputId}>Type your email to confirm</label>
              <InputText
                id={inputId}
                value={confirmationText}
                onChange={(event) => setConfirmationText(event.target.value)}
                className="w-full"
                disabled={phase !== null}
                inputMode="email"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </div>
            {phase === 'deleting' && <p role="status">Deleting your account…</p>}
          </div>
        )}
      </Dialog>
    </>
  );
}

function DeletionSummary({ summary }: { summary: AccountDeletionPreflight['summary'] }) {
  return (
    <>
      <div>
        <p className="mb-1 font-medium">Permanently deletes</p>
        <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
          <li>Your login, passkeys, profile picture and preferences</li>
          <li>Your financial data and history, including {quantity(summary.accounts, 'cash account')}, {quantity(summary.goals, 'goal')}, {quantity(summary.budgets, 'budget')} and {quantity(summary.trips, 'trip')}</li>
          {summary.bankConnections > 0 && <li>{quantity(summary.bankConnections, 'bank connection')} and locally saved bank data</li>}
          {summary.splitGroupsToDelete > 0 && <li>{quantity(summary.splitGroupsToDelete, 'Split group')} where you are the only member</li>}
          {summary.mortgagesToDelete > 0 && <li>{quantity(summary.mortgagesToDelete, 'mortgage')} where you are the only member</li>}
        </ul>
      </div>
      {summary.bankConnections > 0 && <p>Sampolio asks your bank to revoke access.</p>}
      {summary.splitGroupsToLeave > 0 && (
        <p>You leave {quantity(summary.splitGroupsToLeave, 'shared Split group')}. The other members keep the group history.</p>
      )}
      {summary.mortgagesToLeave > 0 && (
        <p>You leave {quantity(summary.mortgagesToLeave, 'shared mortgage')}. The other members keep the mortgage history and their existing shares. An owner can review the shares afterward.</p>
      )}
    </>
  );
}
