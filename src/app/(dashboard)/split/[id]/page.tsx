"use client";

import { PageHeader, ControlGroup } from '@/components/ui/page-header';

import { Search, TriangleAlert } from "lucide-react";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useSession } from "@/lib/auth-client";
import { useAppContext } from "@/components/layout/app-layout";
import { format, parseISO } from "date-fns";
import { Button } from "@/components/ui/button";
import { Menu } from "@/components/ui/menu";
import { confirmDialog, requestConfirmation } from "@/components/ui/confirm-dialog";
import { DemoMoney } from "@/components/ui/demo-money";
import {
  MdArrowBack,
  MdAdd,
  MdMoreVert,
  MdSettings,
  MdRepeat,
  MdUploadFile,
  MdAccountBalance,
} from "react-icons/md";
import { CategoryIcon } from "@/components/split/category-icon";
import { SplitExpenseDialog } from "@/components/split/split-expense-dialog";
import { SettleUpDialog } from "@/components/split/settle-up-dialog";
import { GroupFormDialog } from "@/components/split/group-form-dialog";
import { RecurrenceRuleDialog } from "@/components/split/recurrence-rule-dialog";
import { SplitImportDialog } from "@/components/split/split-import-dialog";
import { BankLinkDetailsDialog } from "@/components/split/bank-link-details-dialog";
import { GroupPeriodCard } from "@/components/split/group-period-card";
import { DelayedSpinner } from "@/components/ui/delayed-loading";
import { LoadError } from "@/components/ui/load-error";
import { SplitDetailSkeleton } from "@/components/ui/skeletons";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useUserProfiles } from "@/lib/hooks/use-user-profiles";
import {
  findMyBankTransaction,
  getSplitExpenses,
  getSplitActivity,
  deleteSplitExpense,
  deleteSplitRecurrenceRule,
  updateSplitRecurrenceRule,
  markSplitGroupSeen,
  updateSplitGroup,
} from "@/lib/actions/split-groups";
import { getSplitGroupPage } from "@/lib/actions/split-page";
import { oneOf, useUrlParam } from "@/lib/hooks/use-url-param";
import { AlertBanner } from "@/components/ui/alert-banner";
import { computeSeenWatermark, paymentsInvolving } from "@/lib/split-utils";
import { SplitActivityFeed } from "@/components/split/split-activity-feed";
import { SplitHistoryToolbar } from "@/components/split/split-history-toolbar";
import { EmptyState } from "@/components/ui/empty-state";
import { EMPTY_SPLIT_HISTORY_FILTERS, filterSplitHistory, hasSplitHistoryFilters } from "@/lib/split-history-search";
import { formatCents, formatYearMonth, formatDayMonth } from "@/lib/constants";
import { useToast } from "@/components/providers/toast-provider";
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import { useCelebration } from "@/components/providers/celebration-provider";
import { useDwellSeen } from "@/lib/hooks/use-dwell-seen";
import {
  applySavedSplitBalances,
  applySavedSplitSummary,
  isCurrentSplitRead,
  mergeSavedSplitActivity,
  mergeSavedSplitExpense,
  reconcileSavedSplitRows,
  splitExpenseToActivityEvent,
  visibleSplitMonthCount,
} from "@/lib/split-ui-state";
import type {
  SplitGroup,
  SplitGroupSummary,
  SplitMemberBalance,
  SplitExpense,
  SplitExpenseItem,
  SplitPayment,
  SplitRecurrenceRule,
  SplitActivityEvent,
  SplitExpenseBankLink,
} from "@/types";
import {
  notifyDataChanged,
  useDataRefresh,
} from "@/lib/hooks/use-data-refresh";

const HISTORY_PAGE_SIZE = 30;
const parseView = oneOf<"expenses" | "activity">("expenses", "activity");

export default function SplitGroupDetailPage() {
  const groupId = String(useParams().id);
  return <SplitGroupDetail key={groupId} groupId={groupId} />;
}

function SplitGroupDetail({ groupId }: { groupId: string }) {
  // Route children retain their identity when AppLayout changes; subscribe so
  // displayed money updates immediately without remounting drafts or details.
  useAppContext();
  const router = useRouter();
  const announceDeleted = useUndoToast();
  const { data: session } = useSession();
  const myId = session?.user?.id ?? "";
  const myIdRef = useRef(myId);
  myIdRef.current = myId;
  const toast = useToast();
  const { celebrate } = useCelebration();

  const [group, setGroup] = useState<SplitGroup | null>(null);
  const [summary, setSummary] = useState<SplitGroupSummary | null>(null);
  const [balances, setBalances] = useState<SplitMemberBalance[]>([]);
  const [expenses, setExpenses] = useState<SplitExpense[]>([]);
  const [visibleCount, setVisibleCount] = useState(3);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const savedRevisionRef = useRef(0);
  const groupReadSeqRef = useRef(0);
  const expenseReadSeqRef = useRef(0);
  const activityReadSeqRef = useRef(0);
  const savedRowsRef = useRef(new Map<string, SplitExpense>());
  const savedActivityRef = useRef(new Map<string, SplitActivityEvent>());

  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState(EMPTY_SPLIT_HISTORY_FILTERS);
  const [history, setHistory] = useState<SplitExpense[] | null>(null);
  const [historyStatus, setHistoryStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const historyFailed = historyStatus === "error";
  const [resultLimit, setResultLimit] = useState(HISTORY_PAGE_SIZE);
  const historyRequested = useRef(false);
  const historyReadSeq = useRef(0);
  const searching = Boolean(query.trim()) || hasSplitHistoryFilters(filters);

  const readHistory = useCallback(async () => {
    const seq = ++historyReadSeq.current;
    const revision = savedRevisionRef.current;
    setHistoryStatus("loading");
    try {
      const response = await getSplitExpenses(groupId);
      if (seq !== historyReadSeq.current || revision !== savedRevisionRef.current) return;
      if (response.success && response.data) {
        setHistory(response.data);
        setHistoryStatus("ready");
      } else {
        setHistoryStatus("error");
      }
    } catch {
      if (seq === historyReadSeq.current && revision === savedRevisionRef.current) setHistoryStatus("error");
    }
  }, [groupId]);

  function requestHistory() {
    if (historyRequested.current) return;
    historyRequested.current = true;
    void readHistory();
  }

  function clearSearch() {
    setQuery("");
    setFilters(EMPTY_SPLIT_HISTORY_FILTERS);
    setResultLimit(HISTORY_PAGE_SIZE);
  }

  // "New since last visit": a watermark fetched once on mount and then FROZEN
  // for the visit (never advanced live, or rows would stop being "new" as you
  // scroll). undefined = still loading, null = no baseline yet (first visit).
  const [lastSeenSnapshot, setLastSeenSnapshot] = useState<
    string | null | undefined
  >(undefined);

  const [showExpense, setShowExpense] = useState(false);
  const [editExpense, setEditExpense] = useState<
    SplitExpenseItem | undefined
  >();
  const [showSettle, setShowSettle] = useState(false);
  const [editPayment, setEditPayment] = useState<SplitPayment | undefined>();
  const [showSettings, setShowSettings] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showRecurring, setShowRecurring] = useState(false);
  const [editRule, setEditRule] = useState<SplitRecurrenceRule | undefined>();

  const rowMenu = useRef<Menu>(null);
  const deletingRef = useRef(false);
  const [menuTarget, setMenuTarget] = useState<SplitExpense | null>(null);

  // Reverse "linked bank transaction" flag on an expense row created via
  // "Split this" (bank/page.tsx): whoever has that account deep-links into their
  // own ledger, also when another member of a shared account added the row;
  // anyone else sees a display-only summary (they have no access to that data).
  const [bankLinkDialog, setBankLinkDialog] = useState<{
    bankLink: SplitExpenseBankLink;
    memberName: string;
  } | null>(null);

  // Deep link from the bank page's SplitFlag: ?expense=&month= locates and
  // flashes a specific row. Read via window.location (not useSearchParams) to
  // avoid a Suspense boundary, matching the settings page's ?tab= pattern.
  const [deepLinkExpenseId, setDeepLinkExpenseId] = useState<
    string | undefined
  >(undefined);
  const [deepLinkMonth, setDeepLinkMonth] = useState<string | undefined>(
    undefined,
  );
  const didReadDeepLinkRef = useRef(false);
  const deepLinkDoneRef = useRef(false);
  useEffect(() => {
    if (didReadDeepLinkRef.current) return;
    didReadDeepLinkRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const expense = params.get("expense");
    const month = params.get("month");
    if (expense) setDeepLinkExpenseId(expense);
    if (month) setDeepLinkMonth(month);
  }, []);

  // Ledger vs recent-activity framing ("added by X yesterday", the Splitwise
  // mental model). Activity loads lazily on first switch.
  const [view, setView] = useUrlParam<"expenses" | "activity">("view", parseView, "expenses");
  const [activity, setActivity] = useState<SplitActivityEvent[] | null>(null);
  const [activityFailed, setActivityFailed] = useState(false);
  const readActivity = useCallback(async () => {
    const revision = savedRevisionRef.current;
    const seq = ++activityReadSeqRef.current;
    const res = await getSplitActivity(30, groupId).catch(() => null);
    if (seq !== activityReadSeqRef.current || revision !== savedRevisionRef.current) return;
    if (!res?.success || !res.data) {
      setActivityFailed(true);
      return;
    }
    let next = res.data;
    for (const event of next) savedActivityRef.current.delete(event.id);
    for (const event of savedActivityRef.current.values()) next = mergeSavedSplitActivity(next, event);
    setActivityFailed(false);
    setActivity(next);
  }, [groupId]);
  useEffect(() => {
    if (view === "activity" && !searching && activity === null && !activityFailed) void readActivity();
  }, [view, searching, activity, activityFailed, readActivity]);

  const monthsDesc = useMemo(
    () => [...(summary?.monthsWithData ?? [])].reverse(),
    [summary],
  );

  const applyExpenses = useCallback((rows: SplitExpense[], months: string[]) => {
    const reconciled = reconcileSavedSplitRows(rows, [...savedRowsRef.current.values()], months);
    savedRowsRef.current = new Map(reconciled.remainingPins.map((row) => [row.id, row]));
    setExpenses(reconciled.rows);
  }, []);

  const loadExpenses = useCallback(
    async (months: string[]) => {
      const revision = savedRevisionRef.current;
      const requestSeq = ++expenseReadSeqRef.current;
      if (months.length === 0) {
        if (isCurrentSplitRead(revision, savedRevisionRef.current) && requestSeq === expenseReadSeqRef.current)
          setExpenses([...savedRowsRef.current.values()]);
        return;
      }
      const res = await getSplitExpenses(groupId, months);
      if (
        !res.success || !res.data ||
        requestSeq !== expenseReadSeqRef.current ||
        !isCurrentSplitRead(revision, savedRevisionRef.current)
      ) return;
      applyExpenses(res.data, months);
    },
    [groupId, applyExpenses],
  );

  // Infinite scroll appends only the newly revealed (older) months instead of
  // refetching the whole window; month chunks are cached per month server-side.
  const appendExpenses = useCallback(
    async (months: string[]) => {
      if (months.length === 0) return;
      const revision = savedRevisionRef.current;
      const res = await getSplitExpenses(groupId, months);
      if (!res.success || !res.data || !isCurrentSplitRead(revision, savedRevisionRef.current)) return;
      const older = res.data;
      setExpenses((cur) => {
        const seen = new Set(cur.map((x) => x.id));
        return [...cur, ...older.filter((x) => !seen.has(x.id))];
      });
    },
    [groupId],
  );

  // A refetch (mutation bus, focus) must never turn a loaded page into "not
  // found": only the first load — or an error that really means the group is
  // gone / no longer accessible — does that; any other failure keeps the data.
  const showRecentActivity = view === "activity" && !searching;
  const recentActivityRef = useRef(showRecentActivity);
  useEffect(() => {
    recentActivityRef.current = showRecentActivity;
  }, [showRecentActivity]);
  // `catchUp` first adds repeating expenses that have become due.
  const load = useCallback(async (catchUp = false) => {
    const revision = savedRevisionRef.current;
    const requestSeq = ++groupReadSeqRef.current;
    const expenseSeq = ++expenseReadSeqRef.current;
    const isCurrent = () => requestSeq === groupReadSeqRef.current && isCurrentSplitRead(revision, savedRevisionRef.current);
    const res = await getSplitGroupPage({
      groupId,
      monthCount: visibleCount,
      alsoMonths: [...new Set([...savedRowsRef.current.values()].map((row) => row.date.slice(0, 7)))],
      catchUp,
    }).catch(() => null);
    // Repeating expenses added just now are news to the other views too.
    if (res?.data?.caughtUp) notifyDataChanged();
    if (!isCurrent()) return;
    if (!res?.success || !res.data) {
      const gone =
        res?.error === "Group not found" ||
        res?.error === "You do not have access to this group";
      if (gone) setNotFound(true);
      setLoadFailed(!gone);
      setLoading(false);
      return;
    }
    const data = res.data;
    setNotFound(false);
    setLoadFailed(false);
    setGroup(data.group);
    setSummary(data.summary);
    setBalances(data.balances);
    setLastSeenSnapshot((frozen) => (frozen === undefined ? data.lastSeenAt : frozen));
    if (expenseSeq === expenseReadSeqRef.current) applyExpenses(data.expenses, data.months);
    if (recentActivityRef.current) {
      await readActivity();
    } else {
      setActivityFailed(false);
      activityReadSeqRef.current += 1;
      setActivity(null); // refetch on next Activity view
    }
    if (isCurrent()) setLoading(false);
  }, [groupId, applyExpenses, readActivity, visibleCount]);

  // Global mutations (e.g. the floating quick-add modal saving an expense into
  // this group), other tabs and returning to the app refresh the page.
  useDataRefresh(async () => {
    await Promise.all([load(), historyRequested.current ? readHistory() : undefined]);
  });

  useEffect(() => {
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per group; later loads come from the data bus
  }, [groupId]);

  // Infinite scroll: a sentinel below the list auto-loads the next window of
  // months when it nears the viewport (mirrors the mobile pattern in
  // bank-ledger-table.tsx). The "Load older months" button stays as an a11y
  // fallback + loading indicator. `loadingMoreRef` guards against a burst of
  // intersection callbacks firing overlapping loads.
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    if (visibleCount >= monthsDesc.length) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const next = visibleCount + 6;
    setVisibleCount(next);
    await appendExpenses(monthsDesc.slice(visibleCount, next));
    setLoadingMore(false);
    loadingMoreRef.current = false;
  }, [visibleCount, monthsDesc, appendExpenses]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      { rootMargin: "300px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
    // Re-observe after each reveal (IO only reports intersection CHANGES) and
    // when the sentinel remounts — it's absent in the Activity view.
  }, [loadMore, visibleCount, monthsDesc.length, view, searching]);

  // Deep link, step 1: once months are known, jump straight to the window
  // that should contain the target month (instead of "Load older months"
  // one page at a time).
  useEffect(() => {
    if (!deepLinkMonth || monthsDesc.length === 0) return;
    const idx = monthsDesc.indexOf(deepLinkMonth);
    if (idx >= 0 && idx >= visibleCount) {
      const next = idx + 1;
      setVisibleCount(next);
      loadExpenses(monthsDesc.slice(0, next));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkMonth, monthsDesc]);

  // Deep link, step 2: once the target expense is among the loaded rows,
  // scroll + flash it and strip the query params. If it isn't there yet
  // (e.g. the hint month was off, or the row moved), keep loading older
  // months until it's found or the group is exhausted — bounded by
  // monthsDesc.length so this can't loop forever. Completion (not entry) marks
  // `deepLinkDoneRef` — same reasoning as the bank ledger's highlight effect:
  // React 18 dev-mode's mount→cleanup→mount double-invoke cancels the first
  // run's pending timeout, so marking done eagerly would leave the second,
  // kept invocation bailing out before the scroll/flash/URL-strip ever ran.
  useEffect(() => {
    if (!deepLinkExpenseId || deepLinkDoneRef.current || loading) return;
    const found = expenses.some((x) => x.id === deepLinkExpenseId);
    if (found) {
      let cancelled = false;
      let attempts = 0;
      const tryScroll = () => {
        if (cancelled) return;
        const el = document.querySelector(
          `[data-expense-id="${deepLinkExpenseId}"]`,
        ) as HTMLElement | null;
        if (el) {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          el.classList.add("flash-highlight");
          setTimeout(() => el.classList.remove("flash-highlight"), 2000);
          deepLinkDoneRef.current = true;
          router.replace(`/split/${groupId}`, { scroll: false });
          return;
        }
        attempts += 1;
        if (attempts < 30) setTimeout(tryScroll, 100);
        else {
          deepLinkDoneRef.current = true; // give up finding the row, but still clean up the URL
          router.replace(`/split/${groupId}`, { scroll: false });
        }
      };
      const t0 = setTimeout(tryScroll, 100);
      return () => {
        cancelled = true;
        clearTimeout(t0);
      };
    }
    if (visibleCount < monthsDesc.length) {
      loadMore();
    } else {
      deepLinkDoneRef.current = true; // exhausted every month — give up quietly
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkExpenseId, expenses, visibleCount, monthsDesc, loading]);

  // Fallback for the reduced-motion path (celebrate() returned false): scroll to
  // the freshly-created row and briefly flash it — same retry approach as the
  // deep-link effect above.
  const flashRow = useCallback((id: string) => {
    let attempts = 0;
    const tryFlash = () => {
      const el = document.querySelector(
        `[data-expense-id="${id}"]`,
      ) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.add("flash-highlight");
        setTimeout(() => el.classList.remove("flash-highlight"), 2000);
        return;
      }
      attempts += 1;
      if (attempts < 10) setTimeout(tryFlash, 100);
    };
    setTimeout(tryFlash, 100);
  }, []);

  // On a first-ever visit (no baseline) stamp one now, so nothing shows as new
  // this time and the next visit has something to compare against.
  const seededBaselineRef = useRef(false);
  useEffect(() => {
    if (lastSeenSnapshot !== null || seededBaselineRef.current) return;
    seededBaselineRef.current = true;
    void markSplitGroupSeen(groupId, new Date().toISOString());
  }, [groupId, lastSeenSnapshot]);

  const matches = useMemo(() => {
    if (!searching || !history || !group) return [];
    const rows = filterSplitHistory(history, group.members, query, filters, undefined, myId);
    return view === "activity"
      ? [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      : rows;
  }, [searching, history, group, query, filters, myId, view]);
  const visibleMatches = useMemo(() => matches.slice(0, resultLimit), [matches, resultLimit]);
  const ledgerRows = searching ? visibleMatches : expenses;
  const activityRows = useMemo(() => searching && group
    ? visibleMatches.map(row => splitExpenseToActivityEvent(row, group, myId))
    : activity, [searching, group, visibleMatches, myId, activity]);
  const categories = useMemo(() => [...new Set((history ?? expenses)
    .flatMap(row => row.kind === "expense" ? [row.category] : []))].sort((a, b) => a.localeCompare(b, "fi")),
  [history, expenses]);

  // Rows created after the frozen watermark, by someone other than me.
  const newIds = useMemo(() => {
    const set = new Set<string>();
    if (!lastSeenSnapshot) return set; // null/undefined ⇒ no baseline, nothing new
    for (const e of ledgerRows) {
      if (e.createdAt > lastSeenSnapshot && e.createdByUserId !== myId)
        set.add(e.id);
    }
    return set;
  }, [ledgerRows, lastSeenSnapshot, myId]);

  // Persist the seen watermark forward (debounced). Refs keep the callbacks
  // stable while always reading the latest rows/snapshot; monotonic via
  // lastSentRef so a late flush can never move it backward.
  const expensesRef = useRef(expenses);
  expensesRef.current = history ?? expenses;
  const snapshotRef = useRef(lastSeenSnapshot);
  snapshotRef.current = lastSeenSnapshot;
  const viewedRef = useRef<Set<string>>(new Set());
  const lastSentRef = useRef<string | null>(null);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushSeen = useCallback(() => {
    const snap = snapshotRef.current ?? null;
    const watermark = computeSeenWatermark(
      expensesRef.current,
      snap,
      myIdRef.current,
      viewedRef.current,
    );
    if (!watermark) return;
    const floor =
      lastSentRef.current && lastSentRef.current > (snap ?? "")
        ? lastSentRef.current
        : (snap ?? "");
    if (watermark <= floor) return;
    lastSentRef.current = watermark;
    void markSplitGroupSeen(groupId, watermark);
  }, [groupId]);

  const schedulePersist = useCallback(() => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      flushSeen();
    }, 2000);
  }, [flushSeen]);

  // A "new" row counts as seen once it's lingered on screen (dwell), then we
  // schedule a persist. Own creations don't need dwell — they auto-pass in
  // computeSeenWatermark and advance via the expenses-change effect below.
  useDwellSeen({
    ids: view === "activity" ? [] : [...newIds].filter((id) => !viewedRef.current.has(id)),
    getElement: (id) => document.querySelector(`[data-expense-id="${id}"]`),
    onDwelled: (id) => {
      viewedRef.current.add(id);
      schedulePersist();
    },
  });

  useEffect(() => {
    if (lastSeenSnapshot === undefined) return; // wait for the snapshot to resolve
    schedulePersist();
  }, [expenses, lastSeenSnapshot, schedulePersist]);

  // Unmount: cancel any pending debounce and flush once (flushSeen is stable).
  useEffect(() => {
    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
      flushSeen();
    };
  }, [flushSeen]);

  const openBankLink = async (item: SplitExpense) => {
    const link = item.bankLink;
    if (!link) return;
    const mine = await findMyBankTransaction(groupId, item.id).catch(() => null);
    if (mine?.success && mine.data) {
      router.push(`/bank?account=${mine.data.linkedAccountId}&tx=${mine.data.txId}`);
      return;
    }
    const memberName =
      group?.members.find((m) => m.userId === link.ownerUserId)?.name ??
      "Someone";
    setBankLinkDialog({ bankLink: link, memberName });
  };

  const myNet = balances.find((b) => b.userId === myId)?.netCents ?? 0;
  const isPair = group?.members.length === 2;
  // Larger groups: who the viewer actually settles with, never a guessed member.
  const myPayments = isPair ? [] : paymentsInvolving(balances, myId);
  const otherName =
    group?.members.find((m) => m.userId !== myId)?.name ?? "Members";
  const otherMembers = group?.members.filter((m) => m.userId !== myId) ?? [];
  const profiles = useUserProfiles(group?.members.map((m) => m.userId) ?? []);
  const nameOf = (id: string) =>
    id === myId
      ? "You"
      : (group?.members.find((m) => m.userId === id)?.name ?? "Someone");
  const firstName = (full: string) => full.trim().split(/\s+/)[0] || full;
  const shortNameOf = (id: string) =>
    id === myId
      ? "You"
      : firstName(
          group?.members.find((m) => m.userId === id)?.name ?? "Someone",
        );

  // Group visible expenses by month for sticky-header rendering.
  const byMonth = useMemo(() => {
    const map = new Map<string, SplitExpense[]>();
    for (const e of ledgerRows) {
      const ym = e.date.slice(0, 7);
      const arr = map.get(ym) ?? [];
      arr.push(e);
      map.set(ym, arr);
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [ledgerRows]);

  const onRowMenu = (e: React.SyntheticEvent, row: SplitExpense) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuTarget(row);
    rowMenu.current?.toggle(e);
  };

  const iAmOwner = group?.members.find((m) => m.userId === myId)?.role === "owner";
  const bringBack = async () => {
    const res = await updateSplitGroup(groupId, { isArchived: false }).catch(() => null);
    if (!res?.success) {
      toast.error("Couldn't bring the group back", res?.error ?? "Check your connection and try again.");
      return;
    }
    notifyDataChanged();
    toast.success(`${group?.name ?? "The group"} is back`);
  };

  const doDelete = async (row: SplitExpense): Promise<boolean> => {
    if (deletingRef.current) return false;
    deletingRef.current = true;
    try {
      const title = row.kind === "expense" ? row.title : "this payment";
      const confirmed = await requestConfirmation({
        header: "Delete entry?",
        message: (
          <>
            <p className="[overflow-wrap:anywhere]">
              Delete {title} (<DemoMoney amountCents={row.amountCents} currency={row.currency ?? group?.currency ?? "EUR"} />)?
            </p>
            {row.bankLink && (
              <p className="mt-2">The original bank transaction will remain.</p>
            )}
          </>
        ),
        acceptLabel: "Delete",
        rejectLabel: "Cancel",
        defaultFocus: "reject",
        severity: "danger",
      });
      if (!confirmed) return false;
      const res = await deleteSplitExpense(groupId, row.id);
      if (!res.success) {
        toast.error("Failed to delete", res.error);
        return false;
      }
      // Invalidate every earlier read before changing the displayed state.
      savedRevisionRef.current += 1;
      savedRowsRef.current.delete(row.id);
      savedActivityRef.current.delete(row.id);
      setHistory((current) => current?.filter((item) => item.id !== row.id) ?? null);
      setExpenses((current) => current.filter((item) => item.id !== row.id));
      // A live refresh may already have applied the deletion while the action
      // response was in flight. Refresh the authoritative balances and summary
      // instead of subtracting a second time.
      setActivity((current) => current?.filter((event) => event.id !== row.id) ?? null);
      announceDeleted(row.kind === "expense" ? row.title : "Payment", res.data?.undoId);
      notifyDataChanged();
      return true;
    } catch (error) {
      toast.error("Failed to delete", error instanceof Error ? error.message : "Please try again.");
      return false;
    } finally {
      deletingRef.current = false;
    }
  };

  // A recently created activity event can reference an older storage month.
  const openExpenseFromActivity = useCallback(
    async (ev: SplitActivityEvent) => {
      if (ev.kind !== "expense") return;
      const found = (history ?? expenses).find((x) => x.id === ev.id);
      if (found && found.kind === "expense") {
        setEditExpense(found);
        setShowExpense(true);
        return;
      }
      const month = ev.date.slice(0, 7);
      const res = await getSplitExpenses(groupId, [month]);
      const row =
        res.success && res.data
          ? res.data.find((x) => x.id === ev.id)
          : undefined;
      if (row && row.kind === "expense") {
        setEditExpense(row);
        setShowExpense(true);
      } else {
        toast.error("Could not load that expense");
      }
    },
    [expenses, history, groupId, toast],
  );

  const commitSavedRow = useCallback((saved: SplitExpense | undefined) => {
    if (!saved || !group) return;
    const previous = expenses.find((row) => row.id === saved.id) ??
      [editExpense, editPayment].find((row) => row?.id === saved.id);
    savedRevisionRef.current += 1;
    savedRowsRef.current.set(saved.id, saved);
    setHistory((current) => current && mergeSavedSplitExpense(current, saved));
    setExpenses((current) => mergeSavedSplitExpense(current, saved));
    setSummary((current) => current ? applySavedSplitSummary(current, previous, saved) : current);
    setBalances((current) => applySavedSplitBalances(current, previous, saved));
    const event = splitExpenseToActivityEvent(saved, group, myId);
    savedActivityRef.current.set(saved.id, event);
    setActivity((current) => current === null ? current : mergeSavedSplitActivity(current, event));
    const savedMonth = saved.date.slice(0, 7);
    setVisibleCount((current) => visibleSplitMonthCount(
      summary?.monthsWithData ?? [],
      savedMonth,
      current,
    ));
  }, [editExpense, editPayment, expenses, group, myId, summary?.monthsWithData]);

  if (loading) {
    return <div className="space-y-4 max-w-3xl mx-auto py-4 lg:py-6"><PageHeader title="Split" /><SplitDetailSkeleton /></div>;
  }
  if (!group && loadFailed) {
    return (
      <div className="max-w-3xl mx-auto space-y-4 py-4">
        <PageHeader title="Split" />
        <LoadError what="this group" onRetry={load} />
      </div>
    );
  }
  if (notFound || !group) {
    return (
      <div className="max-w-3xl mx-auto space-y-4 py-4"><PageHeader title="Split" /><div className="rounded-2xl border border-border bg-card text-center py-16 text-muted-foreground">
        <p>Group not found.</p>
        <Button
          label="Back to Split"
          link
          onClick={() => router.push("/split")}
        />
      </div></div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto py-4 lg:py-6 animate-fade-in">
      <Menu
        ref={rowMenu}
        popup
        model={[
          {
            label: "Edit",
            command: () => {
              if (menuTarget?.kind === "expense") {
                setEditExpense(menuTarget);
                setShowExpense(true);
              } else if (menuTarget) {
                setEditPayment(menuTarget);
                setShowSettle(true);
              }
            },
          },
          {
            label: "View bank transaction",
            visible: !!menuTarget?.bankLink,
            command: () => {
              if (menuTarget) void openBankLink(menuTarget);
            },
          },
          {
            label: "Delete",
            command: () => { if (menuTarget) void doDelete(menuTarget); },
          },
        ]}
      />

      {/* Header */}
      <PageHeader title={group.name} className="mb-4" leading={<div className="flex items-center gap-2">
        <Button
          icon={<MdArrowBack />}
          text
          rounded
          onClick={() => router.push("/split")}
          aria-label="Back"
        />
        <span className="text-2xl">{group.emoji ?? "🧾"}</span></div>} actions={<>
        <Button
          icon={<MdSettings />}
          text
          rounded
          onClick={() => setShowSettings(true)}
          aria-label="Group settings"
        />
            </>} />

      {loadFailed && <LoadError className="mb-4" what="the latest changes" stale onRetry={load} />}

      {group.isArchived && (
        <AlertBanner
          severity="info"
          className="mb-4"
          action={iAmOwner ? { label: "Bring back", onClick: () => void bringBack() } : undefined}
        >
          This group is archived. {iAmOwner ? "Bring it back to add expenses again." : "An owner can bring it back."}
        </AlertBanner>
      )}

      {/* Balance banner */}
      <div className="rounded-xl border border-border bg-card p-4 mb-4">
        <div className="flex items-center gap-3">
          {otherMembers.length === 1 && (
            <UserAvatar
              userId={otherMembers[0].userId}
              name={otherMembers[0].name}
              avatarUrl={profiles[otherMembers[0].userId]?.avatarUrl}
              size={40}
            />
          )}
          {otherMembers.length > 1 && (
            <div className="flex -space-x-2 shrink-0">
              {otherMembers.slice(0, 3).map((m) => (
                <UserAvatar
                  key={m.userId}
                  userId={m.userId}
                  name={m.name}
                  avatarUrl={profiles[m.userId]?.avatarUrl}
                  size={40}
                  className="ring-2 ring-white dark:ring-gray-800"
                />
              ))}
            </div>
          )}
          <div className="text-lg font-semibold">
            {myNet > 0 ? (
              <span className="text-green-600 dark:text-green-400">
                {isPair ? `${otherName} owes you` : "You're owed"} {formatCents(myNet, group.currency)}
              </span>
            ) : myNet < 0 ? (
              <span className="text-orange-600 dark:text-orange-400">
                {isPair ? `You owe ${otherName}` : "You owe"} {formatCents(-myNet, group.currency)}
              </span>
            ) : (
              <span className="text-muted-foreground">You are all settled up</span>
            )}
            {myPayments.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-sm font-normal text-muted-foreground">
                {myPayments.map((p) => (
                  <li key={`${p.fromUserId}-${p.toUserId}`}>
                    {p.toUserId === myId
                      ? `${nameOf(p.fromUserId)} pays you `
                      : `You pay ${nameOf(p.toUserId)} `}
                    {formatCents(p.amountCents, group.currency)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {!group.isArchived && <ControlGroup aria-label="Shared expense actions" className="mt-3">
          <Button
            label="Add expense"
            icon={<MdAdd />}
            severity="success"
            size="small"
            onClick={() => {
              setEditExpense(undefined);
              setShowExpense(true);
            }}
          />
          <Button
            label="Settle up"
            outlined
            size="small"
            onClick={() => {
              setEditPayment(undefined);
              setShowSettle(true);
            }}
          />
          <Button
            label="Recurring"
            icon={<MdRepeat />}
            outlined
            size="small"
            onClick={() => {
              setEditRule(undefined);
              setShowRecurring(true);
            }}
          />
          <Button
            label="Import"
            icon={<MdUploadFile />}
            outlined
            size="small"
            onClick={() => setShowImport(true)}
          />
        </ControlGroup>}
      </div>

      {/* Last-30-days snapshot (hidden until the group has any expense) */}
      {summary && summary.expenseCount > 0 && (
        <GroupPeriodCard
          group={group}
          expenses={expenses}
          myUserId={myId}
          onOpenExpense={(id) => {
            const row = expenses.find((e) => e.id === id);
            if (row?.kind !== "expense") return;
            setEditExpense(row);
            setShowExpense(true);
          }}
        />
      )}

      {/* Recurring rules */}
      {group.recurrenceRules.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-4 mb-4">
          <div className="text-sm font-medium text-muted-foreground mb-2">
            Recurring
          </div>
          <div className="flex flex-col gap-2">
            {group.recurrenceRules.map((r) => (
              <div key={r.id} className="flex items-center gap-2 text-sm">
                <span
                  className={`flex-1 truncate ${r.isActive ? "" : "line-through text-muted-foreground"}`}
                >
                  {r.title} · {formatCents(r.amountCents, group.currency)} ·{" "}
                  {r.interval}
                  {r.endDate &&
                    ` · until ${formatDayMonth(r.endDate, { short: true, year: true })}`}
                </span>
                <Button
                  label={r.isActive ? "Pause" : "Resume"}
                  text
                  size="small"
                  onClick={async () => {
                    const next = !r.isActive;
                    setGroup(
                      (g) =>
                        g && {
                          ...g,
                          recurrenceRules: g.recurrenceRules.map((x) =>
                            x.id === r.id ? { ...x, isActive: next } : x,
                          ),
                        },
                    );
                    const res = await updateSplitRecurrenceRule(groupId, r.id, {
                      isActive: next,
                    });
                    if (!res.success) {
                      await load();
                      toast.error("Failed to update rule", res.error);
                      return;
                    }
                    notifyDataChanged();
                    toast.success(
                      next ? "Recurring resumed" : "Recurring paused",
                    );
                  }}
                />
                <Button
                  label="Edit"
                  text
                  size="small"
                  onClick={() => {
                    setEditRule(r);
                    setShowRecurring(true);
                  }}
                />
                <Button
                  label="Delete"
                  text
                  size="small"
                  severity="danger"
                  aria-label={`Delete recurring ${r.title}`}
                  onClick={() => {
                    confirmDialog({
                      header: "Delete recurring expense?",
                      message: `Stop adding “${r.title}” automatically? Expenses it already created stay in the group.`,
                      icon: <TriangleAlert size={16} />,
                      acceptLabel: "Delete",
                      rejectLabel: "Cancel",
                      severity: "danger",
                      accept: async () => {
                        setGroup(
                          (g) =>
                            g && {
                              ...g,
                              recurrenceRules: g.recurrenceRules.filter(
                                (x) => x.id !== r.id,
                              ),
                            },
                        );
                        const res = await deleteSplitRecurrenceRule(
                          groupId,
                          r.id,
                        );
                        if (!res.success) {
                          await load();
                          toast.error("Failed to delete rule", res.error);
                          return;
                        }
                        notifyDataChanged();
                        toast.success("Recurring rule deleted");
                      },
                    });
                  }}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      <SplitHistoryToolbar
        view={view}
        onViewChange={(next) => { setView(next); setResultLimit(HISTORY_PAGE_SIZE); }}
        query={query}
        onQueryChange={(next) => {
          setQuery(next);
          setResultLimit(HISTORY_PAGE_SIZE);
          if (next.trim()) requestHistory();
        }}
        filters={filters}
        onFiltersChange={(next) => {
          setFilters(next);
          setResultLimit(HISTORY_PAGE_SIZE);
          if (hasSplitHistoryFilters(next)) requestHistory();
        }}
        categories={categories}
        members={group.members}
        onOpenFilters={requestHistory}
        historyStatus={historyStatus}
        onRetryHistory={readHistory}
        matchCount={searching && history && !historyFailed ? matches.length : null}
      />

      {searching && historyFailed ? (
        <EmptyState icon={<TriangleAlert />} title="Couldn’t load group history"
          action={{ label: "Try again", onClick: readHistory }} />
      ) : searching && !history ? (
        <DelayedSpinner />
      ) : searching && matches.length === 0 ? (
        <EmptyState icon={<Search />} title={history?.length ? "No matching entries" : "No entries yet"}
          body={history?.length ? "Try another search or adjust your filters." : "Expenses and payments will appear here."}
          action={{ label: "Reset search", onClick: clearSearch }} />
      ) : !searching && view === "activity" && activityFailed ? (
        <EmptyState icon={<TriangleAlert />} title="Couldn’t load recent activity"
          action={{ label: "Try again", onClick: readActivity }} />
      ) : view === "activity" ? (
        activityRows === null ? (
          <DelayedSpinner />
        ) : (
          <SplitActivityFeed
            events={activityRows}
            showGroup={false}
            emptyText="No activity in this group yet"
            onEventClick={openExpenseFromActivity}
            isEventClickable={(ev) => ev.kind === "expense"}
            myId={myId}
          />
        )
      ) : ledgerRows.length === 0 ? (
        monthsDesc.length > visibleCount ? (
          // The loaded window is empty but older months hold history.
          <div className="rounded-2xl border border-border bg-card text-center py-10">
            <p className="text-muted-foreground mb-2">Nothing this month.</p>
            <Button label="Load older months" text onClick={loadMore} />
          </div>
        ) : (
          <p className="rounded-2xl border border-border bg-card text-center text-muted-foreground py-10">
            No expenses yet. Add one above.
          </p>
        )
      ) : (
        <div className="flex flex-col gap-4">
          {byMonth.map(([ym, rows]) => (
            <div key={ym} className="rounded-2xl border border-border bg-card p-3">
              <h2 data-slot="split-month-heading" className="sticky top-[calc(4.5rem+env(safe-area-inset-top))] lg:top-[calc(0.5rem+env(safe-area-inset-top))] z-10 mb-2 rounded-xl border border-border bg-muted px-3 py-3 text-sm font-semibold tracking-tight text-foreground">
                {formatYearMonth(ym)}
              </h2>
              <ul className="flex flex-col divide-y divide-border">
                {rows.map((e) => {
                  const viewerNet = e.netByUserId[myId] ?? 0;
                  const isPayment = e.kind === "payment";
                  const title = isPayment
                    ? `${nameOf((e as SplitPayment).fromUserId)} paid ${nameOf((e as SplitPayment).toUserId)}`
                    : (e as SplitExpenseItem).title;
                  const sub = isPayment
                    ? formatCents(
                        (e as SplitPayment).amountCents,
                        group.currency,
                      )
                    : (() => {
                        const item = e as SplitExpenseItem;
                        const amt = formatCents(
                          item.amountCents,
                          item.currency ?? group.currency,
                        );
                        const adder = shortNameOf(item.createdByUserId);
                        const payers = item.paidBy;
                        if (!payers || payers.length === 0)
                          return `${amt} · added by ${adder}`;
                        const payerLabel =
                          payers.length === 1
                            ? shortNameOf(payers[0].userId)
                            : `${payers.length} people`;
                        return `${payerLabel} paid ${amt} · added by ${adder}`;
                      })();
                  const bankLink = e.bankLink;
                  const activateRow = (ev: React.SyntheticEvent) => {
                    if (isPayment) onRowMenu(ev, e);
                    else {
                      setEditExpense(e as SplitExpenseItem);
                      setShowExpense(true);
                    }
                  };
                  return (
                    <li
                      key={e.id}
                      data-expense-id={e.id}
                      className="flex items-start lg:items-center gap-2 py-2 -mx-2 px-2 rounded-lg cursor-pointer transition-colors hover:bg-muted active:bg-muted"
                    >
                      <button
                        type="button"
                        onClick={activateRow}
                        className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 text-left min-h-11 lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:items-center"
                      >
                        <div className="col-start-1 row-start-2 flex items-center gap-2 lg:row-start-1">
                          <div className="w-9 shrink-0 text-center">
                            <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                              {format(parseISO(e.date), "MMM")}
                            </div>
                            <div className="text-base font-medium text-muted-foreground leading-tight">
                              {format(parseISO(e.date), "d")}
                            </div>
                          </div>
                          <CategoryIcon
                            category={
                              isPayment
                                ? "Payment"
                                : (e as SplitExpenseItem).category
                            }
                            size={36}
                          />
                        </div>
                        <div className="col-span-2 col-start-1 row-start-1 min-w-0 lg:col-span-1 lg:col-start-2">
                          <div className="break-words [overflow-wrap:anywhere] text-sm font-medium leading-snug text-foreground">
                            {newIds.has(e.id) && (
                              <span
                                className="inline-block w-2 h-2 mr-1.5 rounded-full align-middle shrink-0 bg-[var(--primary-color)]"
                                title="New since your last visit"
                              >
                                <span className="sr-only">New — </span>
                              </span>
                            )}
                            {title}
                            {e.source === "recurring" && (
                              <span
                                title="recurring"
                                className="text-muted-foreground"
                              >
                                {" "}
                                ↻
                              </span>
                            )}
                          </div>
                          <div className="break-words [overflow-wrap:anywhere] text-xs leading-snug text-muted-foreground">
                            {bankLink && (
                              <span title="Linked to a bank transaction">
                                <MdAccountBalance
                                  size={12}
                                  className="inline shrink-0 align-[-1px] mr-1 opacity-60"
                                  aria-hidden
                                />
                              </span>
                            )}
                            {sub}
                          </div>
                        </div>
                        <div className="col-start-2 row-start-2 text-right shrink-0 lg:col-start-3 lg:row-start-1">
                          {viewerNet !== 0 ? (
                            <div
                              className={
                                viewerNet > 0
                                  ? "text-green-800 dark:text-green-400"
                                  : "text-orange-800 dark:text-orange-400"
                              }
                            >
                              <div className="text-xs leading-snug">
                                {isPayment
                                  ? viewerNet > 0 ? "you paid" : "you got"
                                  : viewerNet > 0 ? "you lent" : "you borrowed"}
                              </div>
                              <div className="text-sm font-medium leading-snug tabular-nums">
                                {formatCents(
                                  Math.abs(viewerNet),
                                  group.currency,
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="text-sm text-muted-foreground">
                              —
                            </div>
                          )}
                        </div>
                      </button>
                      <Button
                        icon={<MdMoreVert />}
                        text
                        rounded
                        size="small"
                        onClick={(ev) => onRowMenu(ev, e)}
                        aria-label="Row actions"
                      />
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {!searching && visibleCount < monthsDesc.length && (
            <div ref={sentinelRef} className="self-center py-1">
              <Button
                label="Load older months"
                text
                loading={loadingMore}
                onClick={loadMore}
              />
            </div>
          )}
        </div>
      )}

      {searching && !historyFailed && resultLimit < matches.length && (
        <div className="flex justify-center py-3">
          <Button label="Show more results" outlined onClick={() => setResultLimit(n => n + HISTORY_PAGE_SIZE)} />
        </div>
      )}

      {/* Dialogs */}
      <SplitExpenseDialog
        visible={showExpense}
        onHide={() => setShowExpense(false)}
        groupId={groupId}
        members={group.members}
        currency={group.currency}
        myId={myId}
        expense={editExpense}
        onDelete={editExpense ? () => doDelete(editExpense) : undefined}
        onSaved={(saved) => {
          const wasEdit = !!editExpense;
          commitSavedRow(saved);
          toast.success(wasEdit ? "Expense updated" : "Expense added");
          // Celebrate a new expense; under reduced motion celebrate() is false,
          // so fall back to a row flash. Edits get neither (just the toast).
          if (!wasEdit && !celebrate("checkmark") && saved) flashRow(saved.id);
        }}
      />
      <SettleUpDialog
        visible={showSettle}
        onHide={() => setShowSettle(false)}
        groupId={groupId}
        members={group.members}
        currency={group.currency}
        myId={myId}
        balances={balances}
        payment={editPayment}
        onSaved={(saved) => {
          commitSavedRow(saved);
          if (editPayment) {
            toast.success("Payment updated");
            return;
          }
          toast.success("Payment recorded");
          if (!celebrate("confetti") && saved) flashRow(saved.id);
        }}
      />
      <RecurrenceRuleDialog
        visible={showRecurring}
        onHide={() => setShowRecurring(false)}
        groupId={groupId}
        members={group.members}
        currency={group.currency}
        myId={myId}
        rule={editRule}
        onSaved={() => {
          toast.success(
            editRule ? "Recurring rule updated" : "Recurring rule added",
          );
        }}
      />
      <SplitImportDialog
        visible={showImport}
        onHide={() => setShowImport(false)}
        group={group}
        onImported={() => {
          toast.success("Expenses imported");
        }}
      />
      <GroupFormDialog
        visible={showSettings}
        onHide={() => setShowSettings(false)}
        group={group}
        onSaved={() => {
          toast.success("Group updated");
        }}
        onLeft={() => router.push("/split")}
      />
      {bankLinkDialog && (
        <BankLinkDetailsDialog
          visible={!!bankLinkDialog}
          onHide={() => setBankLinkDialog(null)}
          bankLink={bankLinkDialog.bankLink}
          memberName={bankLinkDialog.memberName}
        />
      )}
    </div>
  );
}
