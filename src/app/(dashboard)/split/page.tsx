'use client';

import { PageHeader } from '@/components/ui/page-header';
/* eslint-disable react-hooks/set-state-in-effect -- loads groups on mount and stores them in state */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useSession } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';
import { SelectButton } from '@/components/ui/select-button';
import { LoadError } from '@/components/ui/load-error';
import { ListPageSkeleton } from '@/components/ui/skeletons';
import { DelayedSkeleton } from '@/components/ui/delayed-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { JiggleModeBar, useJiggleReorder } from '@/components/ui/jiggle-reorder';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useUserProfiles } from '@/lib/hooks/use-user-profiles';
import { MdAdd, MdGroups, MdChevronRight, MdInsights } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { GroupFormDialog } from '@/components/split/group-form-dialog';
import { getSplitListData } from '@/lib/actions/split-page';
import { updateSplitGroupOrder } from '@/lib/actions/user-preferences';
import { sortByPreferredOrder } from '@/lib/reorder-utils';
import { aggregatePairwiseNets, type PersonNet } from '@/lib/split-insights';
import { ChartExplain, type ReadCue } from '@/components/ui/chart-explain';
import { describeSplitSpend, describeSplitNet } from '@/lib/chart-descriptions';
import { formatCents } from '@/lib/constants';
import type { SplitGroup, SplitMemberBalance, Currency } from '@/types';
import type { SplitInsights } from '@/lib/split-insights';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';

// The ECharts insights charts are code-split into their own chunk (ssr:false —
// client-only), matching the cashflow page. A short-delayed placeholder holds
// their layout height so nothing jumps in when they arrive.
const ChartLoading = () => <div className="h-72 lg:h-96 rounded-lg bg-muted animate-pulse" />;
const SplitSpendChart = dynamic(
  () => import('@/components/charts/split-spend-chart').then((m) => m.SplitSpendChart),
  { ssr: false, loading: ChartLoading },
);
const SplitNetChart = dynamic(
  () => import('@/components/charts/split-net-chart').then((m) => m.SplitNetChart),
  { ssr: false, loading: ChartLoading },
);

interface GroupCard {
  group: SplitGroup;
  balances: SplitMemberBalance[];
  myNetCents: number;
  otherName: string;
  hasNew: boolean;
}

type SpendMode = 'group' | 'member' | 'category';

const spendModeOptions = [
  { label: 'By member', value: 'member' as const },
  { label: 'By category', value: 'category' as const },
  { label: 'By group', value: 'group' as const },
];

const spendHowToRead: ReadCue[] = [
  { shape: 'square', color: '#3b82f6', text: 'Each bar is one month; taller bars mean more shared spending.' },
  { shape: 'updown', color: '#22c55e', color2: '#f59e0b', text: 'Colours stack up the bar — one per group, person, or category.' },
];
const netHowToRead: ReadCue[] = [
  { shape: 'line', color: '#3b82f6', text: 'The line is your running balance across all groups.' },
  { shape: 'updown', color: '#22c55e', color2: '#f97316', text: 'Bars are that month’s change: green up, orange down.' },
  { shape: 'updown', color: '#22c55e', color2: '#f59e0b', text: 'Above the dashed line people owe you; below it, you owe them.' },
  { shape: 'line', color: '#9ca3af', dashed: true, text: 'The dashed line is zero — being all settled up.' },
];

/**
 * The two insights charts plus their spend-mode toggle and plain-words panels.
 * Kept in its own component (owning `spendMode` + the describe memos) so the
 * describe useMemos — with `demoMasked` in their deps for demo-mask correctness —
 * don't alter the page component's own hook profile.
 */
function SplitInsightsCharts({
  insights,
  currency,
  mixed,
}: {
  insights: SplitInsights;
  currency: Currency;
  mixed: boolean;
}) {
  const { demoMasked } = useAppContext() ?? {};
  const [spendMode, setSpendMode] = useState<SpendMode>('member');

  const spendDescription = useMemo(
    () => describeSplitSpend(insights, spendMode, (n) => formatCents(n, currency)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCents output depends on demo mode
    [insights, spendMode, currency, demoMasked],
  );
  const netDescription = useMemo(
    () => describeSplitNet(insights, (n) => formatCents(n, currency)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- formatCents output depends on demo mode
    [insights, currency, demoMasked],
  );

  return (
    <div className="flex flex-col gap-6">
      <div>
        <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
          <h3 className="text-sm font-medium text-muted-foreground">Monthly spending</h3>
          <div className="flex items-center gap-2">
            {mixed && <span className="text-xs text-muted-foreground">(mixed currencies)</span>}
            <SelectButton
              aria-label="Compare spending"
              value={spendMode}
              onChange={(e) => e.value && setSpendMode(e.value)}
              options={spendModeOptions}
              allowEmpty={false}
            />
          </div>
        </div>
        <ChartExplain
          chartLabel="Monthly shared spending"
          howToRead={spendHowToRead}
          description={spendDescription}
          plainWordsLabel="In plain words"
        >
          <div className="h-72 lg:h-96 w-full">
            <SplitSpendChart insights={insights} mode={spendMode} currency={currency} />
          </div>
        </ChartExplain>
      </div>
      <div>
        <h3 className="text-sm font-medium text-muted-foreground mb-2">Your running balance</h3>
        <ChartExplain
          chartLabel="Your running balance"
          howToRead={netHowToRead}
          description={netDescription}
          plainWordsLabel="In plain words"
        >
          <div className="h-72 lg:h-96 w-full">
            <SplitNetChart insights={insights} currency={currency} />
          </div>
        </ChartExplain>
      </div>
    </div>
  );
}

export default function SplitPage() {
  const appContext = useAppContext();
  const toast = useToast();
  const { data: session } = useSession();
  const myId = session?.user?.id ?? '';
  const [cards, setCards] = useState<GroupCard[]>([]);
  const [order, setOrder] = useState<string[] | undefined>(undefined);
  const [insights, setInsights] = useState<SplitInsights | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [jiggling, setJiggling] = useState(false);
  const [showAllPeople, setShowAllPeople] = useState(false);
  const movedRef = useRef(false);
  const jigglingRef = useRef(false);
  useEffect(() => { jigglingRef.current = jiggling; }, [jiggling]);
  const [loadFailed, setLoadFailed] = useState(false);
  const pendingOrderSaves = useRef(0);

  const fetchData = useCallback(async () => {
    if (!myId) return;
    const res = await getSplitListData().catch(() => null);
    setLoaded(true);
    // Keep the cards already on screen when a refetch fails.
    setLoadFailed(!res?.success);
    if (!res?.success || !res.data) return;
    const { views, lastSeenAt, insights: nextInsights, order: savedOrder } = res.data;
    // Never let a refetch overwrite an order the user is rearranging / saving.
    if (!jigglingRef.current && pendingOrderSaves.current === 0) setOrder(savedOrder);
    setInsights(nextInsights);
    setCards(views.map(({ group, balances, summary }) => {
      // Show a dot only against a baseline (a first-ever visit stamps one),
      // consistent with the detail page's first-visit rule.
      const seen = lastSeenAt[group.id];
      return {
        group,
        balances,
        myNetCents: balances.find((b) => b.userId === myId)?.netCents ?? 0,
        otherName: group.members.find((m) => m.userId !== myId)?.name ?? 'Members',
        hasNew: !!(seen && summary.lastActivityAt && summary.lastActivityAt > seen),
      };
    }));
  }, [myId]);

  // "Create a group" elsewhere leads here with ?new=1.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return;
    setShowCreate(true);
    window.history.replaceState(null, '', '/split');
  }, []);

  // Split into two effects (see goals/page.tsx): the fetch effect only depends
  // on fetchData's own identity; registering the refresh callback depends on
  // appContext too — combining them re-ran the fetch (and re-showed the
  // skeleton) on every AppLayout re-render.
  useEffect(() => { fetchData(); }, [fetchData]);
  useDataRefresh(fetchData);

  // Curated display order (identity when no order is set).
  const displayCards = useMemo(() => sortByPreferredOrder(cards.filter((c) => !c.group.isArchived), (c) => c.group.id, order), [cards, order]);
  const archivedCards = useMemo(() => cards.filter((c) => c.group.isArchived), [cards]);
  const ids = useMemo(() => displayCards.map((c) => c.group.id), [displayCards]);

  const handleJiggleChange = useCallback(
    (next: boolean) => {
      setJiggling(next);
      if (next) movedRef.current = false;
      else if (movedRef.current) {
        toast.success('Order saved');
        movedRef.current = false;
      }
    },
    [toast],
  );

  const handleReorder = useCallback(
    (nextIds: string[]) => {
      movedRef.current = true;
      setOrder(nextIds); // optimistic — display re-sorts immediately
      pendingOrderSaves.current += 1;
      void updateSplitGroupOrder(nextIds)
        .then((res) => {
          if (res.success) notifyDataChanged();
          else toast.error('Could not save order', res.error);
        })
        .finally(() => {
          pendingOrderSaves.current -= 1;
        });
    },
    [toast],
  );

  const { containerProps, getItemProps } = useJiggleReorder({
    ids,
    axis: 'y',
    jiggling,
    onJiggleChange: handleJiggleChange,
    onReorder: handleReorder,
    disabled: displayCards.length < 2,
  });
  const { ref: listRef, ...containerRest } = containerProps;

  // "Across all groups" summary — the viewer's pairwise position, aggregated
  // from each group's settle-up (so it matches every group's own screen).
  const pairwise = useMemo(
    () => aggregatePairwiseNets(myId, cards.map((c) => ({ group: c.group, balances: c.balances }))),
    [myId, cards],
  );
  // Avatars for the summary's person rows + every group card's member stack —
  // one shared resolve so overlapping ids (someone in two groups) aren't refetched.
  const avatarIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of pairwise.people) ids.add(p.userId);
    for (const c of cards) for (const m of c.group.members) ids.add(m.userId);
    return [...ids];
  }, [pairwise, cards]);
  const profiles = useUserProfiles(avatarIds);
  const currencyKeys = Object.keys(pairwise.totalByCurrency);
  const summaryMixed = currencyKeys.length > 1;

  // Insights readiness: charts are only meaningful with ≥2 months of spending.
  const activeMonthCount = insights
    ? insights.months.filter((m) => Object.values(insights.spendByGroup[m] ?? {}).some((v) => v > 0)).length
    : 0;
  const insightsCurrency: Currency = insights?.currencies[0] ?? displayCards[0]?.group.currency ?? 'EUR';
  const insightsMixed = (insights?.currencies.length ?? 0) > 1;

  // Only a two-person group has one obvious counterparty; in a larger one the
  // net is against the whole group (the group page lists who pays whom).
  const balanceLine = (c: GroupCard) => {
    const pair = c.group.members.length === 2;
    if (c.myNetCents > 0)
      return <span className="text-green-600 dark:text-green-400">{pair ? `${c.otherName} owes you` : "You're owed"} {formatCents(c.myNetCents, c.group.currency)}</span>;
    if (c.myNetCents < 0)
      return <span className="text-orange-600 dark:text-orange-400">{pair ? `You owe ${c.otherName}` : 'You owe'} {formatCents(-c.myNetCents, c.group.currency)}</span>;
    return <span className="text-muted-foreground">Settled up</span>;
  };

  const personLine = (p: PersonNet) => (
    <div key={`${p.userId}|${p.currency}`} className="flex items-center justify-between gap-3 py-1.5 text-sm">
      <div className="flex items-center gap-2 min-w-0">
        <UserAvatar userId={p.userId} name={p.name} avatarUrl={profiles[p.userId]?.avatarUrl} size={24} />
        <span className="truncate">{p.name}</span>
      </div>
      {p.netCents > 0 ? (
        <span className="text-green-600 dark:text-green-400 shrink-0">owes you {formatCents(p.netCents, p.currency)}</span>
      ) : (
        <span className="text-orange-600 dark:text-orange-400 shrink-0">you owe {formatCents(-p.netCents, p.currency)}</span>
      )}
    </div>
  );

  const summaryTotalLine = () => {
    if (summaryMixed) {
      return <span className="text-muted-foreground">Balances across multiple currencies</span>;
    }
    const cur = (currencyKeys[0] as Currency) ?? 'EUR';
    const total = pairwise.totalByCurrency[cur] ?? 0;
    if (total > 0) return <span className="text-green-600 dark:text-green-400 font-semibold">Overall, you&apos;re owed {formatCents(total, cur)}</span>;
    if (total < 0) return <span className="text-orange-600 dark:text-orange-400 font-semibold">Overall, you owe {formatCents(-total, cur)}</span>;
    return <span className="text-muted-foreground font-semibold">All settled up</span>;
  };

  return (
    <div className="max-w-3xl mx-auto py-4 lg:py-6">
      <PageHeader title="Split" className="mb-5" actions={<>
          <Button
            label="Add expense"
            icon={<MdAdd />}
            severity="success"
            className="flex-1 sm:flex-none"
            onClick={() => appContext?.openDrawer({ mode: 'create', entityType: 'split-expense' })}
          />
          <Button label="New group" outlined className="flex-1 sm:flex-none" onClick={() => setShowCreate(true)} />
      </>} />

      {loadFailed && <LoadError className="mb-4" what="your groups" stale={cards.length > 0} onRetry={fetchData} />}

      {!loaded ? (
        <ListPageSkeleton rows={3} showTitle={false} />
      ) : cards.length === 0 ? (
        !loadFailed && <div className="rounded-2xl border border-border bg-card text-center py-16 px-4 text-muted-foreground animate-fade-in">
          <MdGroups size={48} className="mx-auto mb-3 opacity-40" />
          <p className="mb-4">No split groups yet. Create one to start tracking shared expenses.</p>
          <Button label="Create your first group" icon={<MdAdd />} severity="success" onClick={() => setShowCreate(true)} />
        </div>
      ) : (
        <div className="flex flex-col gap-6 animate-fade-in">
          {/* Across-all-groups summary (only worth showing with ≥2 groups) */}
          {cards.length >= 2 && (
            <div className="rounded-xl border border-border bg-muted p-4">
              <div className="flex items-center justify-between gap-3 mb-2">
                <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Across all groups</h2>
                {summaryMixed && <span className="text-xs text-muted-foreground">(mixed currencies)</span>}
              </div>
              <div className="mb-1">{summaryTotalLine()}</div>
              {pairwise.people.length > 0 && (
                <div className="mt-2 divide-y divide-gray-100 dark:divide-gray-700/60">
                  {pairwise.people.slice(0, 4).map(personLine)}
                  {showAllPeople && (
                    <div className="animate-fade-in divide-y divide-gray-100 dark:divide-gray-700/60">
                      {pairwise.people.slice(4).map(personLine)}
                    </div>
                  )}
                </div>
              )}
              {pairwise.people.length > 4 && !showAllPeople && (
                <button
                  type="button"
                  onClick={() => setShowAllPeople(true)}
                  className="mt-2 text-sm text-[var(--primary-color)] hover:underline"
                >
                  Show all ({pairwise.people.length})
                </button>
              )}
            </div>
          )}

          {/* Group list — long-press a card to reorder */}
          <div>
            {displayCards.length >= 2 && (
              <button
                type="button"
                onClick={() => handleJiggleChange(true)}
                className="sr-only focus:not-sr-only focus:mb-2 focus:inline-flex focus:items-center focus:min-h-[44px] focus:px-3 focus:rounded-lg focus:border focus:surface-border"
              >
                Reorder groups
              </button>
            )}
            {/* Jiggle-reorder math is strictly 1-D (item centers from offsetTop),
                so the grid must collapse to a single column while jiggling —
                otherwise a 2-column layout scrambles the drag math. */}
            <div
              ref={listRef as React.Ref<HTMLDivElement>}
              {...containerRest}
              className={jiggling ? 'flex flex-col gap-3' : 'grid grid-cols-1 md:grid-cols-2 gap-3 items-stretch'}
            >
              {displayCards.map((c) => {
                const { ref: itemRef, ...itemRest } = getItemProps(c.group.id);
                return (
                  <Link
                    key={c.group.id}
                    ref={itemRef as React.Ref<HTMLAnchorElement>}
                    href={`/split/${c.group.id}`}
                    {...itemRest}
                    className="no-underline block h-full"
                  >
                    <div
                      data-jiggle-inner=""
                      className="flex items-center gap-3 p-4 rounded-xl border border-border bg-card pressable h-full hover:bg-muted hover:border-accent-300 dark:hover:border-accent-600"
                    >
                      <span className="text-3xl shrink-0">{c.group.emoji ?? '🧾'}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-semibold text-foreground truncate">{c.group.name}</span>
                          {c.hasNew && (
                            <span className="w-2 h-2 rounded-full shrink-0 bg-[var(--primary-color)]" aria-label="New activity" />
                          )}
                        </div>
                        <div className="flex -space-x-1.5 mt-1">
                          {c.group.members.filter((m) => m.userId !== myId).slice(0, 4).map((m) => (
                            <UserAvatar
                              key={m.userId}
                              userId={m.userId}
                              name={m.name}
                              avatarUrl={profiles[m.userId]?.avatarUrl}
                              size={20}
                              className="ring-1 ring-white dark:ring-gray-800"
                            />
                          ))}
                        </div>
                        <div className="text-sm">{balanceLine(c)}</div>
                      </div>
                      <MdChevronRight className="text-muted-foreground shrink-0" size={22} />
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>

          {archivedCards.length > 0 && (
            <details className="rounded-xl border border-border bg-card px-4 py-1">
              <summary className="flex min-h-11 cursor-pointer items-center font-medium">Archived groups ({archivedCards.length})</summary>
              <ul className="divide-y divide-border pb-2">
                {archivedCards.map((c) => (
                  <li key={c.group.id}>
                    <Link href={`/split/${c.group.id}`} className="flex min-h-12 items-center gap-3 py-2 no-underline hover:bg-muted">
                      <span className="shrink-0 text-xl" aria-hidden>{c.group.emoji ?? '🧾'}</span>
                      <span className="min-w-0 flex-1 truncate text-foreground">{c.group.name}</span>
                      <span className="shrink-0 text-sm">{balanceLine(c)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {/* Insights (spend + running net) */}
          <div>
            <h2 className="text-lg font-semibold mb-3">Insights</h2>
            {!insights ? (
              <DelayedSkeleton>
                <div className="h-72 lg:h-96 rounded-lg bg-muted animate-pulse" />
              </DelayedSkeleton>
            ) : activeMonthCount < 2 ? (
              <EmptyState
                icon={<MdInsights />}
                title="Not enough history yet"
                body="Once you've logged shared expenses across a couple of months, spending trends and your running balance show up here."
              />
            ) : (
              <SplitInsightsCharts insights={insights} currency={insightsCurrency} mixed={insightsMixed} />
            )}
          </div>
        </div>
      )}

      <GroupFormDialog visible={showCreate} onHide={() => setShowCreate(false)} onSaved={() => { /* GroupFormDialog announces the change; fetchData reruns via useDataRefresh */ }} />
      <JiggleModeBar jiggling={jiggling} onDone={() => handleJiggleChange(false)} hint="Drag to reorder your groups" />
    </div>
  );
}
