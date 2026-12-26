'use client';

import { useState, Suspense, useEffect, useRef, useId } from 'react';
import { authClient } from '@/lib/auth-client';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { InputText } from '@/components/ui/input-text';
import { Password } from '@/components/ui/password';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Message } from '@/components/ui/message';
import { BrandLogo } from '@/components/layout/brand-logo';
import { MdLogin, MdSync, MdFingerprint } from 'react-icons/md';
import { signInSchema, type SignInFormData } from '@/lib/schemas/auth.schema';
import { safeCallbackPath } from '@/lib/safe-redirect';
import { AccountDeletionNotice } from '@/components/settings/account-deletion-notice';
import { takeAccountDeletionReceipt, type AccountDeletionReceipt } from '@/lib/account-deletion-receipt';

// Constants for rate limiting feedback.
// Keep MAX_FAILED_ATTEMPTS in sync with the server-side value in src/lib/db/users.ts.
const MAX_FAILED_ATTEMPTS = 10;
const MAX_ATTEMPTS_BEFORE_WARNING = 7;
const LOCKOUT_WARNING_THRESHOLD = 9;

type AuthError =
  | { status?: number; code?: string; message?: string; retryAfter?: number }
  | null
  | undefined;

function SignInForm() {
  const uid = useId();
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawCallbackUrl = searchParams.get('callbackUrl');
  // Resolved against the page's own origin at navigation time (open-redirect guard).
  const resolveCallbackUrl = () =>
    safeCallbackPath(rawCallbackUrl, window.location.origin);

  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<SignInFormData>({
    resolver: zodResolver(signInSchema),
    defaultValues: {
      email: '',
      password: '',
    },
  });

  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [attemptCount, setAttemptCount] = useState(0);
  const [isLocked, setIsLocked] = useState(false);
  const [lockoutTimeRemaining, setLockoutTimeRemaining] = useState(0);
  const [deletionReceipt, setDeletionReceipt] = useState<AccountDeletionReceipt | null>(null);

  useEffect(() => {
    // Read after hydration. The authenticated page can hand off only an
    // outcome, without putting account details into the sign-in URL.
    const frame = requestAnimationFrame(() => {
      const receipt = takeAccountDeletionReceipt();
      if (receipt) setDeletionReceipt(receipt);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const lockoutTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (lockoutTimerRef.current) {
        clearInterval(lockoutTimerRef.current);
      }
    };
  }, []);

  // Handle lockout countdown
  useEffect(() => {
    if (lockoutTimeRemaining > 0) {
      lockoutTimerRef.current = setInterval(() => {
        setLockoutTimeRemaining((prev) => {
          if (prev <= 1) {
            setIsLocked(false);
            if (lockoutTimerRef.current) {
              clearInterval(lockoutTimerRef.current);
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }

    return () => {
      if (lockoutTimerRef.current) {
        clearInterval(lockoutTimerRef.current);
      }
    };
  }, [lockoutTimeRemaining]);

  const [isPasskeyLoading, setIsPasskeyLoading] = useState(false);

  // Navigate straight to the callback. (A reload of /auth/signin with the
  // fresh cookie would also land there: the proxy sends valid sessions on.)
  const onSignedIn = () => {
    setAttemptCount(0);
    router.replace(resolveCallbackUrl());
  };

  const applyLockout = (err: NonNullable<AuthError>) => {
    setIsLocked(true);
    setLockoutTimeRemaining(
      err.retryAfter && err.retryAfter > 0 ? Math.ceil(err.retryAfter) : 60,
    );
    setError('Too many login attempts. Please wait before trying again.');
  };

  // Conditional UI: offer saved passkeys in the email field's autofill.
  // Runs once; the pending request is aborted automatically when the user
  // clicks "Sign in with passkey" (a new WebAuthn ceremony supersedes it).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (
        typeof window === 'undefined' ||
        !window.PublicKeyCredential?.isConditionalMediationAvailable
      )
        return;
      if (!(await window.PublicKeyCredential.isConditionalMediationAvailable()))
        return;
      const result = await authClient.signIn.passkey({ autoFill: true });
      if (cancelled) return;
      if (result?.data) {
        onSignedIn();
      } else if ((result?.error as AuthError)?.code === 'ACCOUNT_INACTIVE') {
        setError(result.error?.message ?? 'This account is deactivated.');
      }
    })().catch(() => {
      /* autofill aborted or unsupported */
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPasskeySignIn = async () => {
    setError('');
    setIsPasskeyLoading(true);
    try {
      const result = await authClient.signIn.passkey();
      const err = result?.error as AuthError;
      if (!err && result?.data) {
        onSignedIn();
        return;
      }
      if (err?.status === 429) {
        applyLockout(err);
      } else if (
        err?.code === 'ACCOUNT_INACTIVE' ||
        err?.code === 'SETUP_INCOMPLETE'
      ) {
        setError(err.message ?? 'This account is deactivated.');
      } else if (
        err?.code === 'AUTH_CANCELLED' ||
        err?.code === 'ERROR_CEREMONY_ABORTED'
      ) {
        // User dismissed the browser prompt — no error banner.
      } else {
        setError('Passkey sign-in failed. Try again or use your password.');
      }
    } catch {
      setError('Passkey sign-in failed. Try again or use your password.');
    } finally {
      setIsPasskeyLoading(false);
    }
  };

  const onSubmit = async (data: SignInFormData) => {
    if (isLocked) {
      return;
    }

    setError('');
    setIsLoading(true);

    try {
      const { error: signInError } = await authClient.signIn.email({
        email: data.email.trim().toLowerCase(),
        password: data.password,
      });
      const err = signInError as AuthError;

      if (!err) {
        onSignedIn();
        return;
      }

      if (err.status === 429) {
        applyLockout(err);
      } else if (
        err.code === 'ACCOUNT_INACTIVE' ||
        err.code === 'SETUP_INCOMPLETE'
      ) {
        setError(err.message ?? 'This account is deactivated.');
      } else if (err.status === 401) {
        const newAttemptCount = attemptCount + 1;
        setAttemptCount(newAttemptCount);

        if (newAttemptCount >= LOCKOUT_WARNING_THRESHOLD) {
          setError(
            'Invalid credentials. Your account may be temporarily locked after too many failed attempts.',
          );
        } else if (newAttemptCount >= MAX_ATTEMPTS_BEFORE_WARNING) {
          setError(
            `Invalid email or password. ${MAX_FAILED_ATTEMPTS - newAttemptCount} attempts remaining before temporary lockout.`,
          );
        } else {
          setError('Invalid email or password');
        }
      } else {
        setError('An error occurred. Please try again.');
      }
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const formatTime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  const header = (
    <div data-slot="auth-header" className="auth-brand-header glass-chrome text-center">
      <BrandLogo size={56} className="mx-auto mb-3" />
      <h1 className="text-2xl font-bold  text-foreground">
        Sign in to Sampolio
      </h1>
    </div>
  );

  return (
    <div className="auth-shell min-h-dvh flex items-center justify-center px-4 py-8">
      <Card header={header} className="auth-card w-full max-w-md">
        <div data-slot="auth-body" className="auth-form-body">
        {deletionReceipt && (
          <div className="mb-4">
            <AccountDeletionNotice receipt={deletionReceipt} />
          </div>
        )}
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
          {error && (
            <Message severity="error" text={error} className="w-full" />
          )}

          {isLocked && lockoutTimeRemaining > 0 && (
            <Message
              severity="warn"
              text={`Please wait ${formatTime(lockoutTimeRemaining)} before trying again.`}
              className="w-full"
            />
          )}

          <div className="flex flex-col gap-2">
            <label
              htmlFor={`${uid}-email`}
              className="font-medium text-foreground"
            >
              Email
            </label>
            <InputText
              aria-invalid={!!errors.email}
              aria-describedby={errors.email ? `${uid}-email-error` : undefined}
              id={`${uid}-email`}
              type="email"
              {...register('email')}
              placeholder="you@example.com"
              disabled={isLocked}
              className="w-full"
              autoComplete="username webauthn"
            />
            {errors.email && (
              <small
                id={`${uid}-email-error`}
                role="alert"
                className="text-destructive"
              >
                {errors.email.message}
              </small>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <label
              htmlFor={`${uid}-password`}
              className="font-medium text-foreground"
            >
              Password
            </label>
            <Controller
              name="password"
              control={control}
              render={({ field }) => (
                <Password
                  aria-invalid={!!errors.password}
                  aria-describedby={
                    errors.password ? `${uid}-password-error` : undefined
                  }
                  inputId={`${uid}-password`}
                  value={field.value}
                  onChange={(e) => field.onChange(e.target.value)}
                  placeholder="••••••••"
                  disabled={isLocked}
                  feedback={false}
                  toggleMask
                  className="w-full"
                  inputClassName="w-full"
                  autoComplete="current-password"
                />
              )}
            />
            {errors.password && (
              <small
                id={`${uid}-password-error`}
                role="alert"
                className="text-destructive"
              >
                {errors.password.message}
              </small>
            )}
          </div>

          <Button
            type="submit"
            label={
              isLocked
                ? `Locked (${formatTime(lockoutTimeRemaining)})`
                : 'Sign In'
            }
            icon={<MdLogin />}
            loading={isLoading}
            disabled={isLocked}
            className="w-full mt-2"
          />
        </form>

        <div className="flex items-center gap-3 my-4" aria-hidden="true">
          <span className="h-px flex-1 bg-muted" />
          <span className="text-xs text-muted-foreground">or</span>
          <span className="h-px flex-1 bg-muted" />
        </div>

        <Button
          type="button"
          label="Sign in with passkey"
          icon={<MdFingerprint />}
          outlined
          loading={isPasskeyLoading}
          disabled={isLocked}
          onClick={onPasskeySignIn}
          className="w-full"
        />

        <p className="mt-6 text-center text-sm text-muted-foreground">
          Don&apos;t have an account?{' '}
          <Link
            href="/auth/signup"
            className="text-primary hover:underline font-medium"
          >
            Sign up
          </Link>
        </p>
        </div>
      </Card>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense
      fallback={
        <div className="auth-shell min-h-dvh flex items-center justify-center px-4 py-8">
          <div className="auth-card w-full max-w-md border text-center">
            <div data-slot="auth-header" className="auth-brand-header glass-chrome">
              <BrandLogo size={56} className="mx-auto mb-3" />
              <h1 className="text-2xl font-semibold">Sign in to Sampolio</h1>
            </div>
            <div data-slot="auth-body" className="auth-form-body flex items-center justify-center gap-3" role="status">
              <MdSync size={28} className="text-primary animate-spin" /> Loading sign-in…
            </div>
          </div>
        </div>
      }
    >
      <SignInForm />
    </Suspense>
  );
}
