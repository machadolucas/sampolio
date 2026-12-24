"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAppContext } from "@/components/layout/app-layout";
import { useSession } from "@/lib/auth-client";
import { PageHeader } from '@/components/ui/page-header';
import { Dialog } from "@/components/ui/dialog";
import {
  MdAccountBalance,
  MdChevronRight,
  MdCreditCard,
  MdSavings,
} from "react-icons/md";
import { navItems } from "@/components/layout/nav-config";
import { HomeSkeleton } from "@/components/ui/skeletons";
import { LoadError } from "@/components/ui/load-error";
import { PageEntrance } from "@/components/ui/page-entrance";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useUserProfiles } from "@/lib/hooks/use-user-profiles";
import { SplitActivityFeed } from "@/components/split/split-activity-feed";
import { BankAttentionBanner } from "@/components/bank/bank-attention-banner";
import { catchUpGroupRecurrences } from "@/lib/actions/split-groups";
import {
  getHomeData,
  type HomeData,
  type HomeGlance,
} from "@/lib/actions/dashboard-data";
import type {
  ConnectionAttention,
  HomeBankAccountGlance,
} from "@/lib/actions/bank";
import { aggregatePairwiseNets } from "@/lib/split-insights";
import { formatCents, formatCurrency, formatYearMonth } from "@/lib/constants";
import { isReferenceReviewRequired } from "@/lib/bank-sync-display";
import type {
  BankAccountRole,
  Currency,
  SplitActivityEvent,
  SplitGroup,
  SplitMemberBalance,
} from "@/types";
import {
  notifyDataChanged,
  useDataRefresh,
} from "@/lib/hooks/use-data-refresh";

/** Groups with an active recurrence rule — the only ones catch-up can touch. */
function hasActiveRecurrence(group: SplitGroup): boolean {
  return (group.recurrenceRules ?? []).some((r) => r.isActive);
}

interface GroupLine {
  group: SplitGroup;
  myNetCents: number;
  otherName: string;
  otherUserId?: string;
  /** The group's full per-member balances — feeds aggregatePairwiseNets. */
  balances: SplitMemberBalance[];
}

/** Role → icon at text-row scale. Deliberately NOT the exported `roleIcon` from
 * account-picker.tsx: that one renders at the surrounding font size, which is
 * too large for these text-xs labels. */
function roleIconSmall(role: BankAccountRole) {
  if (role === "credit-card")
    return <MdCreditCard size={14} className="opacity-70" />;
  if (role === "savings") return <MdSavings size={14} className="opacity-70" />;
  return <MdAccountBalance size={14} className="opacity-70" />;
}

export function HomeDashboard() {
  const { demoMasked = false } = useAppContext() ?? {};
  const router = useRouter();
  const { data: session } = useSession();
  const myId = session?.user?.id ?? "";
  const firstName = (session?.user?.name ?? "").split(" ")[0];

  const [lines, setLines] = useState<GroupLine[]>([]);
  const [events, setEvents] = useState<SplitActivityEvent[]>([]);
  // Bank connections needing attention (expired/expiring consent, failing sync).
  const [bankAttention, setBankAttention] = useState<ConnectionAttention[]>([]);
  // Live balances of the accounts/cards used in the last 30 days — the strip at
  // the top of the page.
  const [bankRows, setBankRows] = useState<HomeBankAccountGlance[]>([]);
  // "This month" glance: the primary account's projected end-of-month position.
  const [glance, setGlance] = useState<HomeGlance | null>(null);
  // Settles to true once the first getHomeData call resolves (found data or
  // not) — the region's geometry depends on bank rows and the glance, so the
  // skeleton must wait for it or the layout jumps right after paint.
  const [regionLoaded, setRegionLoaded] = useState(false);
  // Plain-words "how we get this number" breakdown, opened by tapping the glance tile.
  const [explainOpen, setExplainOpen] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const hasData = useRef(false);

  const applyHomeData = useCallback(
    (data: HomeData) => {
      setGlance(data.glance);
      setBankRows(data.bankGlance);
      setBankAttention(data.bankAttention);
      setLines(
        data.splitGroups.map(({ group, balances }) => {
          const other = group.members.find((m) => m.userId !== myId);
          return {
            group,
            myNetCents: balances.find((b) => b.userId === myId)?.netCents ?? 0,
            otherName: other?.name ?? "Members",
            otherUserId: other?.userId,
            balances,
          };
        }),
      );
      setEvents(data.splitActivity);
    },
    [myId],
  );

  const announcedCatchUp = useRef(false);

  const fetchData = useCallback(async () => {
    if (!myId) return;
    try {
      // One aggregate read (glance + bank strip + attention + split) — one
      // round trip instead of 6 + 2×groups serial server actions.
      const res = await getHomeData();
      if (!res.success || !res.data) {
        setLoadFailed(true);
        return;
      }
      setLoadFailed(false);
      hasData.current = true;
      applyHomeData(res.data);
      setRegionLoaded(true);

      // Materialize any due split recurrences (a MUTATION, so it stays a
      // separate call and runs after the first paint). The aggregate is
      // re-read whenever catch-up wrote any occurrence (new rows, or an
      // overwrite that repaired a stale summary).
      const due = res.data.splitGroups
        .map((l) => l.group)
        .filter(hasActiveRecurrence);
      if (due.length === 0) {
        announcedCatchUp.current = false;
        return;
      }
      const results = await Promise.all(
        due.map((g) => catchUpGroupRecurrences(g.id)),
      );
      if (results.some((r) => r.success && r.data?.changed)) {
        const fresh = await getHomeData();
        if (fresh.success && fresh.data) applyHomeData(fresh.data);
        // The new rows are visible to other mounted views too. Announce once per
        // streak: this view re-runs on the bus, and a catch-up that keeps
        // reporting changes must not turn that into a refetch loop.
        if (!announcedCatchUp.current) {
          announcedCatchUp.current = true;
          notifyDataChanged();
        }
      } else {
        announcedCatchUp.current = false;
      }
    } catch (err) {
      console.error("Failed to load home:", err);
      if (!hasData.current) setLoadFailed(true);
    } finally {
      // `finally` so a failed fetch still releases the region's skeleton.
      setRegionLoaded(true);
    }
  }, [myId, applyHomeData]);

  // Split into two effects (see goals/page.tsx): combining them re-ran the
  // fetch (and re-showed the loading skeleton) on every AppLayout re-render,
  // since `appContext` used to be a fresh object each time.
  useEffect(() => {
    fetchData();
  }, [fetchData]);
  useDataRefresh(fetchData);

  const otherMemberIds = useMemo(
    () => lines.map((l) => l.otherUserId).filter((id): id is string => !!id),
    [lines],
  );
  const profiles = useUserProfiles(otherMemberIds);

  // The viewer's aggregate position, computed exactly like /split's summary card
  // (per-group `suggestSettleUp`, kept per currency) — never a naive sum of
  // per-group nets, which mixes currencies silently.
  const pairwise = useMemo(
    () =>
      aggregatePairwiseNets(
        myId,
        lines.map((l) => ({ group: l.group, balances: l.balances })),
      ),
    [myId, lines],
  );
  const featureItems = navItems.filter((n) => n.id !== "home");

  // The overall split position, mirroring /split's summaryTotalLine: entries
  // under a cent are noise; more than one currency can't be summed (app-wide).
  const overallLine = () => {
    const currencies = Object.keys(pairwise.totalByCurrency).filter(
      (c) => Math.abs(pairwise.totalByCurrency[c]) >= 1,
    );
    if (currencies.length === 0)
      return <span className="text-muted-foreground">All settled up</span>;
    if (currencies.length > 1) {
      return (
        <span className="text-muted-foreground">
          Balances across multiple currencies
        </span>
      );
    }
    const cur = currencies[0] as Currency;
    const total = pairwise.totalByCurrency[cur];
    return total > 0 ? (
      <span className="text-muted-foreground">
        Overall, you&apos;re owed{" "}
        <span className="text-green-600 dark:text-green-400 font-semibold">
          {formatCents(total, cur)}
        </span>
      </span>
    ) : (
      <span className="text-muted-foreground">
        Overall, you owe{" "}
        <span className="text-orange-600 dark:text-orange-400 font-semibold">
          {formatCents(-total, cur)}
        </span>
      </span>
    );
  };

  return (
    // PageEntrance: `/` sits outside the (dashboard) group, so the group's
    // template.tsx route-entrance doesn't cover it — apply the same entrance here.
    <PageEntrance>
      <div
        data-slot="home-dashboard"
        data-demo-masked={demoMasked}
        className="max-w-3xl mx-auto py-4 lg:py-6"
      >
        <PageHeader
          title={firstName ? `Hi, ${firstName}` : 'Sampolio'}
          description="Your accounts, shared expenses, and plans at a glance."
          className="mb-5"
        />

        {/* Bank consent/sync attention — same banner as Overview (see
          BankAttentionBanner). Fetched independently of the glance/split data so
          it never delays them, and rendered outside the regionLoaded/animate-fade-in
          wrapper below so a refetch never remounts that wrapper. */}
        {bankAttention.length > 0 && (
          <div className="mb-4">
            <BankAttentionBanner
              attention={bankAttention}
              // The Bank page explains data that needs review; reconnecting
              // (also for a connection that just keeps failing) lives in Settings.
              onAction={() =>
                router.push(
                  bankAttention.some((c) => isReferenceReviewRequired(c.lastError))
                    ? "/bank"
                    : "/settings?tab=banking",
                )
              }
            />
          </div>
        )}

        {loadFailed && (
          <LoadError
            className="mb-4"
            what="your balances and shared expenses"
            stale={bankRows.length > 0 || lines.length > 0 || glance !== null}
            onRetry={fetchData}
          />
        )}

        {!regionLoaded && <HomeSkeleton />}

        {regionLoaded && (
          <div className="animate-fade-in">
            {/* Top glance row: bank balances (primary) + projected end-of-month (secondary) */}
            {(bankRows.length > 0 || glance) && (
              <div className="flex flex-col sm:flex-row gap-3 mb-5">
                {bankRows.length > 0 && (
                  <div data-slot="home-account-card" className="flex-1 min-w-0 rounded-xl border border-border bg-card p-3">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        Accounts &amp; cards
                      </span>
                      <Link
                        href="/bank"
                        className="text-xs text-accent-600 dark:text-accent-400 no-underline"
                      >
                        Bank
                      </Link>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {bankRows.map((a) => (
                        <Link
                          key={a.linkId}
                          href="/bank"
                          className="pressable no-underline rounded-lg border border-border bg-card px-2.5 py-2 min-w-0"
                        >
                          <div className="flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
                            <span className="shrink-0">
                              {roleIconSmall(a.role)}
                            </span>
                            <span className="truncate">{a.label}</span>
                          </div>
                          {a.role === "credit-card" ? (
                            <>
                              <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground truncate">
                                {a.used != null
                                  ? formatCurrency(a.used, a.currency)
                                  : "—"}
                                {a.creditLimit != null && (
                                  <span className="text-xs font-normal text-muted-foreground">
                                    {" "}
                                    /{" "}
                                    {formatCurrency(a.creditLimit, a.currency)}
                                  </span>
                                )}
                              </div>
                              {a.creditLimit != null &&
                                a.used != null &&
                                a.creditLimit > 0 && (
                                  <div className="mt-1 h-1 rounded-full bg-muted overflow-hidden">
                                    <div
                                      className={`h-full rounded-full ${a.used / a.creditLimit >= 0.8 ? "bg-amber-500" : "bg-accent-500"}`}
                                      style={{
                                        width: `${Math.min(100, (a.used / a.creditLimit) * 100)}%`,
                                      }}
                                    />
                                  </div>
                                )}
                            </>
                          ) : (
                            <div
                              className={`mt-0.5 text-sm font-semibold tabular-nums truncate ${(a.balance ?? 0) < 0 ? "text-red-600 dark:text-red-400" : "text-foreground"}`}
                            >
                              {formatCurrency(a.balance ?? 0, a.currency)}
                            </div>
                          )}
                        </Link>
                      ))}
                    </div>
                  </div>
                )}

                {/* "This month" glance — the one number Overview's hero answers, without a tap */}
                {glance && (
                  <button
                    type="button"
                    data-slot="home-projected-card" onClick={() => setExplainOpen(true)}
                    aria-haspopup="dialog"
                    title="Explain the projected month-end balance"
                    className={`pressable text-left cursor-pointer rounded-xl border p-3 ${bankRows.length > 0 ? "sm:w-64 sm:shrink-0" : "w-full"} ${
                      glance.endingBalance < 0
                        ? "bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800"
                        : "bg-accent border-primary/25"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="text-xs text-muted-foreground truncate">
                          Projected end of {formatYearMonth(glance.yearMonth)}
                        </div>
                        <div
                          className={`text-lg font-bold ${glance.endingBalance < 0 ? "text-red-700 dark:text-red-300" : "text-foreground"}`}
                        >
                          {formatCurrency(
                            glance.endingBalance,
                            glance.currency,
                          )}
                        </div>
                        <div className="mt-0.5 text-xs text-muted-foreground line-clamp-2">
                          {glance.endingBalance < 0
                            ? "Heads up — this month ends in the red."
                            : glance.netChange >= 0
                              ? "You're on track this month."
                              : `Spending ${formatCurrency(-glance.netChange, glance.currency)} more than you earn this month.`}
                        </div>
                      </div>
                      {bankRows.length === 0 && (
                        <MdChevronRight
                          className="text-muted-foreground shrink-0 self-center"
                          size={22}
                        />
                      )}
                    </div>
                  </button>
                )}
              </div>
            )}

            {/* Plain-words breakdown of the glance number */}
            {glance && (
              <Dialog
                header="What does this number mean?"
                visible={explainOpen}
                onHide={() => setExplainOpen(false)}
                dismissableMask
                className="w-full max-w-lg"
              >
                <div className="space-y-3 text-muted-foreground text-foreground">
                  <p>
                    {glance.isActualized ? (
                      <>
                        You have about{" "}
                        <b className="text-foreground">
                          {formatCurrency(
                            glance.startingBalance,
                            glance.currency,
                          )}
                        </b>{" "}
                        in your account right now.
                      </>
                    ) : (
                      <>
                        You start {formatYearMonth(glance.yearMonth)} with about{" "}
                        <b className="text-foreground">
                          {formatCurrency(
                            glance.startingBalance,
                            glance.currency,
                          )}
                        </b>
                        .
                      </>
                    )}
                  </p>
                  <p>
                    {glance.isActualized ? (
                      <>
                        What&apos;s still left to come in this month adds about{" "}
                        <b className="text-green-600 dark:text-green-400">
                          +{formatCurrency(glance.totalIncome, glance.currency)}
                        </b>
                        , and what&apos;s still left to go out takes about{" "}
                        <b className="text-red-600 dark:text-red-400">
                          −
                          {formatCurrency(
                            glance.totalExpenses,
                            glance.currency,
                          )}
                        </b>
                        .
                      </>
                    ) : (
                      <>
                        Your income adds about{" "}
                        <b className="text-green-600 dark:text-green-400">
                          +{formatCurrency(glance.totalIncome, glance.currency)}
                        </b>
                        , and your bills and spending take about{" "}
                        <b className="text-red-600 dark:text-red-400">
                          −
                          {formatCurrency(
                            glance.totalExpenses,
                            glance.currency,
                          )}
                        </b>
                        .
                      </>
                    )}
                  </p>
                  <p>
                    So we expect about{" "}
                    <b className="text-foreground">
                      {formatCurrency(glance.endingBalance, glance.currency)}
                    </b>{" "}
                    in your account at the end of the month.
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {glance.isActualized
                      ? "This accounts for what's already happened this month — it updates as things change."
                      : "This is a forecast based on your regular income, bills and plans — it updates as things change."}
                  </p>
                  <Link
                    href="/overview"
                    className="inline-block text-sm text-accent-600 dark:text-accent-400 no-underline"
                    onClick={() => setExplainOpen(false)}
                  >
                    See the full picture on Overview →
                  </Link>
                </div>
              </Dialog>
            )}

            {/* Split: per-group balances + recent activity in one card */}
            {(lines.length > 0 || events.length > 0) && (
              <div className="rounded-xl border border-border bg-card p-4 mb-5">
                {lines.length > 0 && (
                  <>
                    <div className="flex items-center justify-between gap-3 mb-3">
                      <span className="text-sm min-w-0">{overallLine()}</span>
                      <Link
                        href="/split"
                        className="text-sm text-accent-600 dark:text-accent-400 no-underline shrink-0"
                      >
                        All groups
                      </Link>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {lines.map((l) => (
                        <Link
                          key={l.group.id}
                          href={`/split/${l.group.id}`}
                          className="pressable no-underline rounded-lg border border-border bg-card p-2.5 min-w-0"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-lg shrink-0 leading-none">
                              {l.group.emoji ?? "🧾"}
                            </span>
                            <span className="truncate text-sm font-medium text-foreground">
                              {l.group.name}
                            </span>
                          </div>
                          <div className="mt-1 flex items-start gap-1.5 min-w-0">
                            {l.otherUserId && (
                              <UserAvatar
                                userId={l.otherUserId}
                                name={l.otherName}
                                avatarUrl={profiles[l.otherUserId]?.avatarUrl}
                                size={18}
                              />
                            )}
                            {/* Wraps rather than truncates — the amount is the payload and must
                              stay whole on a 375px 2-col grid (fi-FI groups digits with
                              no-break spaces, so a wrap never splits the number itself). */}
                            <span
                              className={`min-w-0 break-words text-xs leading-snug ${l.myNetCents > 0 ? "text-green-600 dark:text-green-400" : l.myNetCents < 0 ? "text-orange-600 dark:text-orange-400" : "text-muted-foreground"}`}
                            >
                              {/* No name in the phrase — the avatar carries identity, and for 3+
                                member groups the net is against the whole group anyway. */}
                              {l.myNetCents > 0
                                ? `you're owed ${formatCents(l.myNetCents, l.group.currency)}`
                                : l.myNetCents < 0
                                  ? `you owe ${formatCents(-l.myNetCents, l.group.currency)}`
                                  : "settled"}
                            </span>
                          </div>
                        </Link>
                      ))}
                    </div>
                  </>
                )}

                <div
                  className={`text-sm font-medium text-muted-foreground mb-1 ${lines.length > 0 ? "mt-4 pt-3 border-t border-border" : ""}`}
                >
                  Recent activity
                </div>
                <SplitActivityFeed
                  events={events}
                  myId={myId}
                  emptyText="No recent activity"
                  onEventClick={(e) => router.push("/split/" + e.groupId)}
                />
              </div>
            )}
          </div>
        )}

        {/* Everything else */}
        <div className="text-sm font-medium text-muted-foreground mb-2">
          Explore
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {featureItems.map((n) => (
            <Link
              key={n.id}
              href={n.href}
              className="pressable no-underline flex items-center gap-2 p-3 rounded-xl border border-border bg-card hover:shadow-md text-foreground"
            >
              <span className="text-muted-foreground">{n.icon}</span>
              <span className="font-medium truncate">{n.label}</span>
            </Link>
          ))}
        </div>
      </div>
    </PageEntrance>
  );
}
