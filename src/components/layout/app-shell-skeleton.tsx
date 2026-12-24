/** The shape of the app while the session is checked. Holds no account data. */
export function AppShellSkeleton() {
  return (
    <div role="status" className="min-h-screen">
      <span className="sr-only">Loading Sampolio…</span>
      <div aria-hidden className="motion-safe:animate-pulse">
        <div className="fixed inset-y-3 left-3 hidden w-62 rounded-2xl border border-border bg-card lg:block" />
        <div className="fixed inset-x-3 top-[calc(0.75rem+env(safe-area-inset-top))] h-14 rounded-2xl border border-border bg-card lg:hidden" />
        <div className="fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] h-16 rounded-2xl border border-border bg-card lg:hidden" />
        <div className="space-y-4 px-2 pt-[calc(6rem+env(safe-area-inset-top))] sm:px-4 lg:ml-68 lg:px-6 lg:pt-8">
          <div className="h-10 w-44 rounded-lg bg-muted" />
          <div className="h-40 rounded-2xl bg-muted" />
          <div className="grid gap-4 md:grid-cols-2">
            <div className="h-32 rounded-2xl bg-muted" />
            <div className="h-32 rounded-2xl bg-muted" />
          </div>
        </div>
      </div>
    </div>
  );
}
