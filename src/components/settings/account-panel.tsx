'use client';
import { TriangleAlert as UiWarningIcon } from 'lucide-react';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { dismissCheckInNotifications } from '@/lib/checkin-notifications';
import { cancelConfirmations, requestConfirmation } from '@/components/ui/confirmation';
import { authClient, useSession } from '@/lib/auth-client';
import { useRouter } from 'next/navigation';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Password } from '@/components/ui/password';
import { InputText } from '@/components/ui/input-text';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { ProgressSpinner } from '@/components/ui/progress-spinner';
import {
  MdLock,
  MdWarning,
  MdDeleteSweep,
  MdDeleteForever,
  MdPhotoCamera,
} from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import {
  changeMyPassword,
  getAccountDeletionPreflight,
  deleteMyAccount,
  resetMyData,
  updateMyAvatar,
} from '@/lib/actions/account';
import {
  changePasswordSchema,
  type ChangePasswordFormData,
} from '@/lib/schemas/auth.schema';
import { UserAvatar } from '@/components/ui/user-avatar';
import { AvatarEditorDialog } from '@/components/ui/avatar-editor-dialog';
import { PasskeysPanel } from '@/components/settings/passkeys-panel';
import {
  useUserProfiles,
  invalidateUserProfiles,
} from '@/lib/hooks/use-user-profiles';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { AccountDeletionPreflight } from '@/types';

interface AccountPanelProps {
  isDark: boolean;
}

export function AccountPanel({ isDark }: AccountPanelProps) {
  const uid = useId();
  const { data: session } = useSession();
  const router = useRouter();
  const appContext = useAppContext();
  const toast = useToast();

  const heading = `text-lg font-semibold mb-4 text-foreground`;
  const subtext = `text-sm text-muted-foreground`;

  // ---- Profile picture ----
  const myId = session?.user?.id;
  const myName = session?.user?.name || session?.user?.email || 'You';
  const profiles = useUserProfiles(myId ? [myId] : []);
  const myAvatarUrl = myId ? profiles[myId]?.avatarUrl : undefined;
  const [avatarDialogVisible, setAvatarDialogVisible] = useState(false);

  const handleSaveAvatar = async (dataUri: string | null) => {
    const result = await updateMyAvatar(dataUri);
    if (result.success) {
      if (myId) invalidateUserProfiles([myId]);
      // Other tabs / views showing this avatar (the shared profile cache) re-read it.
      notifyDataChanged();
      toast.success(
        dataUri ? 'Photo updated' : 'Photo removed',
        dataUri
          ? 'Your new profile picture is set.'
          : 'Your profile picture was removed.',
      );
    }
    return result;
  };

  // ---- Change password ----
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<ChangePasswordFormData>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
    },
  });
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  const onChangePassword = async (data: ChangePasswordFormData) => {
    setIsChangingPassword(true);
    try {
      const result = await changeMyPassword(data);
      if (result.success) {
        toast.success(
          'Password updated',
          'Use your new password next time you sign in.',
        );
        reset();
      } else {
        toast.error('Could not update password', result.error);
      }
    } finally {
      setIsChangingPassword(false);
    }
  };

  // ---- Start fresh ----
  const [reviewedAccount, setReviewedAccount] = useState<{ id: string; label: string } | null>(null);
  const [resetUnderstood, setResetUnderstood] = useState(false);
  const [resetPhase, setResetPhase] = useState<'confirming' | 'resetting' | null>(null);
  const resetInProgress = useRef(false);
  const currentUserId = useRef(myId);
  useLayoutEffect(() => {
    currentUserId.current = myId;
    return () => { currentUserId.current = undefined; };
  }, [myId]);
  const canResetReviewedAccount = !!reviewedAccount && reviewedAccount.id === myId;

  const closeResetDialog = () => {
    if (resetInProgress.current) return;
    setReviewedAccount(null);
    setResetUnderstood(false);
  };

  const refreshAfterReset = () => {
    if (appContext) appContext.refreshData();
    else notifyDataChanged();
    router.refresh();
  };

  const handleStartFresh = async () => {
    if (!reviewedAccount || !canResetReviewedAccount || !resetUnderstood || resetInProgress.current) return;
    resetInProgress.current = true;
    setResetPhase('confirming');
    try {
      const confirmed = await requestConfirmation({
        header: 'Permanently delete your financial data?',
        severity: 'danger',
        defaultFocus: 'reject',
        acceptLabel: 'Delete my data',
        message: (
          <span className="wrap-anywhere">
            This permanently deletes the personal financial data for <strong>{reviewedAccount.label}</strong>.
          </span>
        ),
      });
      if (!confirmed) return;
      if (currentUserId.current !== reviewedAccount.id) return;

      setResetPhase('resetting');
      let result: Awaited<ReturnType<typeof resetMyData>>;
      try {
        result = await resetMyData({ reviewedUserId: reviewedAccount.id });
      } catch {
        setReviewedAccount(null);
        setResetUnderstood(false);
        toast.show({
          severity: 'error',
          summary: 'Could not confirm the reset',
          detail: 'Check your financial data and bank access before trying again.',
          sticky: true,
        });
        refreshAfterReset();
        return;
      }

      if (!result.success) {
        setResetUnderstood(false);
        toast.error('Could not reset your data', result.error);
        return;
      }

      setReviewedAccount(null);
      setResetUnderstood(false);
      if (result.data?.revokeUnconfirmed) {
        toast.show({
          severity: 'warn',
          summary: 'Personal financial data cleared',
          detail: 'Sampolio could not confirm that all bank consents were revoked. Check access at your bank.',
          sticky: true,
        });
      } else {
        toast.success('Personal financial data cleared');
      }
      refreshAfterReset();
    } finally {
      resetInProgress.current = false;
      setResetPhase(null);
    }
  };

  // ---- Delete account ----
  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const [isLoadingPreflight, setIsLoadingPreflight] = useState(false);
  const [preflight, setPreflight] = useState<AccountDeletionPreflight | null>(
    null,
  );
  const [confirmationText, setConfirmationText] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

  const openDeleteDialog = async () => {
    setDeleteDialogVisible(true);
    setConfirmationText('');
    setPreflight(null);
    setIsLoadingPreflight(true);
    try {
      const result = await getAccountDeletionPreflight();
      if (result.success && result.data) {
        setPreflight(result.data);
      } else {
        toast.error('Could not check your account', result.error);
        setDeleteDialogVisible(false);
      }
    } finally {
      setIsLoadingPreflight(false);
    }
  };

  const emailMatches =
    !!session?.user?.email &&
    confirmationText.trim().toLowerCase() ===
      session.user.email.trim().toLowerCase();

  const handleDeleteAccount = () => {
    confirmDialog({
      header: 'Permanently delete your account?',
      icon: <UiWarningIcon size={16} />,
      severity: 'danger',
      acceptLabel: 'Delete everything',
      message: 'This cannot be undone.',
      accept: async () => {
        setIsDeleting(true);
        try {
          const result = await deleteMyAccount({ confirmationText });
          if (result.success) {
            toast.success('Account deleted', 'Signing you out…');
            cancelConfirmations();
            dismissCheckInNotifications('signout');
            await authClient.signOut();
            router.push('/auth/signin');
            router.refresh();
          } else {
            toast.error('Could not delete your account', result.error);
            setIsDeleting(false);
          }
        } catch {
          setIsDeleting(false);
        }
      },
    });
  };

  return (
    <div className="space-y-6">
      <Card>
        <h2 className={heading}>Profile picture</h2>
        <div className="flex items-center gap-4">
          {myId && (
            <UserAvatar
              userId={myId}
              name={myName}
              avatarUrl={myAvatarUrl}
              size={64}
            />
          )}
          <div className="flex flex-col gap-2 min-w-0">
            <p className={subtext}>
              Shows next to your name in shared split groups and mortgages.
            </p>
            <div>
              <Button
                label="Change photo"
                icon={<MdPhotoCamera />}
                outlined
                onClick={() => setAvatarDialogVisible(true)}
              />
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <h2 className={heading}>Change password</h2>
        <form onSubmit={handleSubmit(onChangePassword)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-2xl">
            <div className="flex flex-col gap-2">
              <label
                htmlFor={`${uid}-currentPassword`}
                className="text-foreground"
              >
                Current password
              </label>
              <Controller
                name="currentPassword"
                control={control}
                render={({ field }) => (
                  <Password
                    aria-invalid={!!errors.currentPassword}
                    aria-describedby={
                      errors.currentPassword
                        ? `${uid}-currentPassword-error`
                        : undefined
                    }
                    inputId={`${uid}-currentPassword`}
                    value={field.value}
                    onChange={(e) => field.onChange(e.target.value)}
                    feedback={false}
                    toggleMask
                    className="w-full"
                    inputClassName="w-full"
                    autoComplete="current-password"
                  />
                )}
              />
              {errors.currentPassword && (
                <small
                  id={`${uid}-currentPassword-error`}
                  role="alert"
                  className="text-red-500"
                >
                  {errors.currentPassword.message}
                </small>
              )}
            </div>

            <div />

            <div className="flex flex-col gap-2">
              <label
                htmlFor={`${uid}-newPassword`}
                className="text-foreground"
              >
                New password
              </label>
              <Controller
                name="newPassword"
                control={control}
                render={({ field }) => (
                  <Password
                    aria-invalid={!!errors.newPassword}
                    aria-describedby={
                      errors.newPassword
                        ? `${uid}-newPassword-error`
                        : undefined
                    }
                    inputId={`${uid}-newPassword`}
                    value={field.value}
                    onChange={(e) => field.onChange(e.target.value)}
                    feedback
                    toggleMask
                    className="w-full"
                    inputClassName="w-full"
                    autoComplete="new-password"
                  />
                )}
              />
              {errors.newPassword && (
                <small
                  id={`${uid}-newPassword-error`}
                  role="alert"
                  className="text-red-500"
                >
                  {errors.newPassword.message}
                </small>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <label
                htmlFor={`${uid}-confirmPassword`}
                className="text-foreground"
              >
                Confirm new password
              </label>
              <Controller
                name="confirmPassword"
                control={control}
                render={({ field }) => (
                  <Password
                    aria-invalid={!!errors.confirmPassword}
                    aria-describedby={
                      errors.confirmPassword
                        ? `${uid}-confirmPassword-error`
                        : undefined
                    }
                    inputId={`${uid}-confirmPassword`}
                    value={field.value}
                    onChange={(e) => field.onChange(e.target.value)}
                    feedback={false}
                    toggleMask
                    className="w-full"
                    inputClassName="w-full"
                    autoComplete="new-password"
                  />
                )}
              />
              {errors.confirmPassword && (
                <small
                  id={`${uid}-confirmPassword-error`}
                  role="alert"
                  className="text-red-500"
                >
                  {errors.confirmPassword.message}
                </small>
              )}
            </div>
          </div>

          <div className="flex justify-end max-w-2xl">
            <Button
              type="submit"
              label="Update password"
              icon={<MdLock />}
              loading={isChangingPassword}
            />
          </div>
        </form>
      </Card>

      <PasskeysPanel isDark={isDark} />

      <Card className="border-2 border-red-300 dark:border-red-800">
        <h2 className={`${heading} text-red-600 dark:text-red-400`}>
          Danger zone
        </h2>

        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-foreground">
                Start fresh
              </p>
              <p className={subtext}>
                Delete your personal financial data and disconnect your banks.
                Keep your login, preferences and shared records.
              </p>
            </div>
            <Button
              label="Start fresh…"
              icon={<MdDeleteSweep />}
              outlined
              severity="danger"
              className="w-full sm:w-auto shrink-0"
              disabled={!myId || resetPhase !== null}
              onClick={() => {
                if (!myId || resetInProgress.current) return;
                setReviewedAccount({ id: myId, label: session?.user?.email || myName });
              }}
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-foreground">
                Delete account
              </p>
              <p className={subtext}>
                Permanently delete your account and every bit of data tied to
                it. This cannot be undone.
              </p>
            </div>
            <Button
              label="Delete account…"
              icon={<MdDeleteForever />}
              severity="danger"
              className="w-full sm:w-auto shrink-0"
              onClick={openDeleteDialog}
            />
          </div>
        </div>
      </Card>

      {/* Start fresh dialog */}
      <Dialog
        header="Start fresh?"
        visible={reviewedAccount !== null}
        onHide={closeResetDialog}
        style={{ width: '30rem' }}
        modal
        draggable={false}
        closable={resetPhase === null}
        closeOnEscape={resetPhase === null}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              label="Cancel"
              severity="secondary"
              text
              onClick={closeResetDialog}
              disabled={resetPhase !== null}
            />
            <Button
              label="Start fresh"
              icon={<MdDeleteSweep />}
              severity="danger"
              disabled={!resetUnderstood || !canResetReviewedAccount || resetPhase !== null}
              loading={resetPhase === 'resetting'}
              onClick={handleStartFresh}
            />
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-sm wrap-anywhere">
            Account <strong>{reviewedAccount?.label}</strong>
          </p>
          {!canResetReviewedAccount && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              Your sign-in changed or is unavailable. Close this dialog and reopen it for the account you want to reset.
            </p>
          )}
          <div>
            <p
              className="text-sm font-medium mb-1 text-foreground"
            >
              Permanently deletes
            </p>
            <ul
              className="list-disc pl-5 text-sm space-y-0.5 text-muted-foreground"
            >
              <li>Accounts, balances, income and expenses</li>
              <li>Investments, debts, receivables</li>
              <li>Goals, budgets, trips</li>
              <li>Check-in, alert and Undo history</li>
              <li>Bank connections, transactions, category assignments, sync history and shop rules</li>
            </ul>
          </div>
          <p className="text-sm text-muted-foreground">
            Sampolio removes bank connections here and asks your bank to revoke access.
          </p>
          <p className="text-sm text-muted-foreground">
            You keep your login, preferences, Split groups and shared mortgages.
            To show mortgage payments in a new cash account, link that account to the mortgage.
          </p>
          <div className="flex items-start gap-2">
            <Checkbox
              inputId={`${uid}-reset-understood`}
              checked={resetUnderstood}
              onChange={(e) => setResetUnderstood(e.checked ?? false)}
              disabled={!canResetReviewedAccount || resetPhase !== null}
            />
            <label
              htmlFor={`${uid}-reset-understood`}
              className="text-sm text-muted-foreground"
            >
              I understand this permanently deletes my personal financial data
            </label>
          </div>
        </div>
      </Dialog>

      {/* Delete account dialog */}
      <Dialog
        header="Delete account"
        visible={deleteDialogVisible}
        onHide={() => setDeleteDialogVisible(false)}
        style={{ width: '32rem' }}
        modal
        draggable={false}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              label="Cancel"
              severity="secondary"
              text
              onClick={() => setDeleteDialogVisible(false)}
              disabled={isDeleting}
            />
            <Button
              label="Delete everything"
              icon={<MdDeleteForever />}
              severity="danger"
              disabled={
                !preflight || preflight.blockers.length > 0 || !emailMatches
              }
              loading={isDeleting}
              onClick={handleDeleteAccount}
            />
          </div>
        }
      >
        {isLoadingPreflight ? (
          <div className="flex justify-center py-8">
            <ProgressSpinner style={{ width: '2.5rem', height: '2.5rem' }} />
          </div>
        ) : preflight && preflight.blockers.length > 0 ? (
          <div className="space-y-3">
            <p
              className="text-sm text-muted-foreground"
            >
              Resolve the following before you can delete your account:
            </p>
            <ul className="space-y-2">
              {preflight.blockers.map((b, i) => (
                <li
                  key={i}
                  className="flex items-start gap-2 text-sm text-amber-600 dark:text-amber-400"
                >
                  <MdWarning className="mt-0.5 shrink-0" />
                  <span>{b.message}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : preflight ? (
          <div className="space-y-4">
            <div>
              <p
                className="text-sm font-medium mb-1 text-foreground"
              >
                This will permanently delete:
              </p>
              <ul
                className="list-disc pl-5 text-sm space-y-0.5 text-muted-foreground"
              >
                <li>
                  {preflight.summary.accounts} account(s), all items,
                  investments, debts, receivables
                </li>
                <li>
                  {preflight.summary.goals} goal(s), {preflight.summary.budgets}{' '}
                  budget(s), {preflight.summary.trips} trip(s)
                </li>
                <li>
                  {preflight.summary.bankConnections} bank connection(s) —
                  consents revoked
                </li>
                {preflight.summary.splitGroupsToDelete > 0 && (
                  <li>
                    {preflight.summary.splitGroupsToDelete} split group(s) you
                    are the only member of
                  </li>
                )}
                {preflight.summary.mortgagesToDelete > 0 && (
                  <li>
                    {preflight.summary.mortgagesToDelete} shared mortgage(s) you
                    are the only member of
                  </li>
                )}
                <li>Your login and preferences</li>
              </ul>
            </div>
            {(preflight.summary.splitGroupsToLeave > 0 ||
              preflight.summary.mortgagesToLeave > 0) && (
              <p
                className="text-sm text-muted-foreground"
              >
                You will leave {preflight.summary.splitGroupsToLeave} shared
                split group(s) and {preflight.summary.mortgagesToLeave} shared
                mortgage(s) — those stay intact for the other members.
              </p>
            )}
            <p className="text-sm font-medium text-red-600 dark:text-red-400">
              This cannot be undone.
            </p>
            <div className="flex flex-col gap-2">
              <label
                htmlFor="delete-confirm-email"
                className="text-sm text-muted-foreground"
              >
                Type your email ({session?.user?.email}) to confirm
              </label>
              <InputText
                id="delete-confirm-email"
                value={confirmationText}
                onChange={(e) => setConfirmationText(e.target.value)}
                className="w-full"
                autoComplete="off"
              />
            </div>
          </div>
        ) : null}
      </Dialog>

      {/* Profile picture editor */}
      {myId && (
        <AvatarEditorDialog
          visible={avatarDialogVisible}
          onHide={() => setAvatarDialogVisible(false)}
          currentAvatarUrl={myAvatarUrl}
          userName={myName}
          userId={myId}
          onSave={handleSaveAvatar}
        />
      )}
    </div>
  );
}
