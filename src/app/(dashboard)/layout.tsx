import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { AppLayout } from '@/components/layout';
import { AppShellSkeleton } from '@/components/layout/app-shell-skeleton';
import { cachedGetAccounts, cachedGetUserPreferences } from '@/lib/db/cached';
import { Suspense } from 'react';

// Server-side auth gate for every (dashboard) page. The proxy (src/proxy.ts) only
// checks cookie presence; this validates the actual session so page shells
// never render unauthenticated. Data stays guarded per-action regardless.
async function AuthenticatedLayout({ children }: { children: React.ReactNode }) {
    const session = await auth();

    if (!session?.user) {
        redirect('/auth/signin');
    }

    // Known before the first paint: the shell starts in the right display mode and
    // pages can ask for their own data at once. A failed read is retried there.
    const [accounts, preferences] = await Promise.all([
        cachedGetAccounts(session.user.id).catch(() => undefined),
        cachedGetUserPreferences(session.user.id).catch(() => undefined),
    ]);
    return <AppLayout initialAccounts={accounts} initialPreferences={preferences}>{children}</AppLayout>;
}

export default function Layout({ children }: { children: React.ReactNode }) {
    // Request-time session validation must remain outside cached output. The
    // public fallback contains no account data or authenticated navigation.
    return (
        <Suspense fallback={<AppShellSkeleton />}>
            <AuthenticatedLayout>{children}</AuthenticatedLayout>
        </Suspense>
    );
}
