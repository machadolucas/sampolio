'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { MdAccountBalance, MdRefresh, MdSettings } from 'react-icons/md';
import { AccountPicker } from '@/components/bank/account-picker';
import { AccountSummary } from '@/components/bank/account-summary';
import { BankLedgerTable } from '@/components/bank/bank-ledger-table';
import { RecurringSuggestions } from '@/components/bank/recurring-suggestions';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { AlertBanner } from '@/components/ui/alert-banner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DelayedSkeleton } from '@/components/ui/delayed-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { JiggleModeBar } from '@/components/ui/jiggle-reorder';
import { LoadError } from '@/components/ui/load-error';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { ListPageSkeleton } from '@/components/ui/skeletons';
import { TabPanel, TabView } from '@/components/ui/tab-view';
import { reconnectBankConnection, refreshBankConnection } from '@/lib/actions/bank';
import { getBankLedger, getBankPageData, type BankLedger, type BankPageData } from '@/lib/actions/bank-page';
import { confirmSplitBankLink } from '@/lib/actions/split-groups';
import { updateBankAccountOrder } from '@/lib/actions/user-preferences';
import { matchTransactionsToSplits, splitCandidateFromExpense, type BankSplitMatch } from '@/lib/bank-split-match';
import { isReferenceReviewRequired, missedBalance, MISSING_BALANCE_MESSAGE, REFERENCE_REVIEW_MESSAGE } from '@/lib/bank-sync-display';
import { ALL_ACCOUNTS_ID, bankAccountLabel, sortConnectionsByAccountOrder } from '@/lib/bank-utils';
import { useBankSplitCandidates } from '@/lib/hooks/use-bank-split-candidates';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { getCurrentYearMonth, isYearMonth } from '@/lib/projection';
import type { BankAccountLink, BankConnection, BankTransaction, SplitExpense } from '@/types';

// Only the open tab is downloaded.
const viewLoading = () => <div className="h-96 animate-pulse rounded-xl bg-muted" />;
const ShopRules = dynamic(() => import('@/components/bank/shop-rules').then((m) => m.ShopRules), { ssr: false });
const SpendingView = dynamic(() => import('@/components/bank/spending-view').then((m) => m.SpendingView), { ssr: false, loading: viewLoading });
const SubscriptionsView = dynamic(() => import('@/components/bank/subscriptions-view').then((m) => m.SubscriptionsView), { ssr: false, loading: viewLoading });

const VIEWS = ['transactions', 'spending', 'subscriptions'] as const;
type View = (typeof VIEWS)[number];
const VIEW_TITLES: Record<View, string> = { transactions: 'Transactions', spending: 'Spending', subscriptions: 'Subscriptions' };

function LedgerSkeleton() {
  return (
    <DelayedSkeleton>
      <div className="space-y-2">
        <Skeleton height="2.5rem" borderRadius="0.5rem" />
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} height="3.25rem" borderRadius="0.5rem" />
        ))}
      </div>
    </DelayedSkeleton>
  );
}

/** useSearchParams requires a Suspense boundary during prerendering, so the
 * page shell just wraps the real component. */
export default function BankPage() {
  return (
    <Suspense fallback={null}>
      <BankPageInner />
    </Suspense>
  );
}

function BankPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const toast = useToast();
  // Re-render when the global demo mask toggles (formatCurrency depends on it).
  useAppContext();

  // The address holds the tab, account and month, so Back, reload and links
  // work. Never a search text or an amount.
  const view = VIEWS.find((v) => v === searchParams.get('view')) ?? 'transactions';
  const accountParam = searchParams.get('account');
  const highlightTxId = searchParams.get('tx') ?? undefined;
  const monthParam = searchParams.get('month');
  const currentMonth = getCurrentYearMonth();
  const month = monthParam && isYearMonth(monthParam) && monthParam < currentMonth ? monthParam : currentMonth;

  const [data, setData] = useState<Omit<BankPageData, 'ledger'> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // iOS-style jiggle reorder: long-press a picker chip to enter, drag to
  // rearrange, "Done" (or Escape) to exit. Order persists on every move.
  const [jiggling, setJiggling] = useState(false);
  const movedWhileReorderingRef = useRef(false);
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(accountParam);
  const [ledgers, setLedgers] = useState<Record<string, BankTransaction[]>>({});
  const [ledgerFailed, setLedgerFailed] = useState<Record<string, boolean>>({});
  // Without the split check a missing label would read as "not split yet".
  const [splitCheckFailed, setSplitCheckFailed] = useState<Record<string, boolean>>({});
  const { candidatesByLink, begin, settle, loadCandidatesFor, addConfirmedCandidate } = useBankSplitCandidates();
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  // Accounts whose transactions are up to date (or on their way); everything
  // else is fetched when it is selected, with older rows staying on screen.
  const freshLedgersRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);
  const selectedLinkIdRef = useRef(selectedLinkId);
  useEffect(() => { selectedLinkIdRef.current = selectedLinkId; });

  // A link to another account while the page is open (search box, reminders).
  useEffect(() => { if (accountParam) setSelectedLinkId(accountParam); }, [accountParam]);

  const applyLedger = useCallback((ledger: BankLedger, sequence: number) => {
    freshLedgersRef.current.add(ledger.linkId);
    setLedgerFailed((prev) => (prev[ledger.linkId] ? { ...prev, [ledger.linkId]: false } : prev));
    setLedgers((prev) => ({ ...prev, [ledger.linkId]: ledger.transactions }));
    setSplitCheckFailed((prev) => ({ ...prev, [ledger.linkId]: ledger.splitCandidates === null }));
    void settle(ledger.linkId, sequence, ledger.transactions, ledger.splitCandidates);
  }, [settle]);

  // One request for the whole page, the selected account's rows included.
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const wanted = selectedLinkIdRef.current;
    const sequence = wanted ? begin(wanted) : 0;
    const res = await getBankPageData(wanted).catch(() => null);
    if (seq !== loadSeqRef.current) return;
    if (!res?.success || !res.data) {
      setLoadFailed(true);
      return;
    }
    const { ledger, ...page } = res.data;
    setLoadFailed(false);
    setData(page);
    if (!ledger) return;
    applyLedger(ledger, ledger.linkId === wanted ? sequence : begin(ledger.linkId));
    // Nothing chosen yet, or a link to an account that is gone.
    if (selectedLinkIdRef.current === wanted && ledger.linkId !== wanted) setSelectedLinkId(ledger.linkId);
  }, [applyLedger, begin]);
  useEffect(() => { void load(); }, [load]);
  // Any change can alter the rows or the split labels of the other accounts too
  // ("All accounts" shows the same purchases), so they load again when selected.
  useDataRefresh(async () => {
    freshLedgersRef.current.clear();
    await load();
  });

  const fetchLedger = useCallback(async (linkId: string) => {
    freshLedgersRef.current.add(linkId);
    setLedgerFailed((prev) => ({ ...prev, [linkId]: false }));
    const sequence = begin(linkId);
    const res = await getBankLedger(linkId).catch(() => null);
    if (res?.success && res.data) {
      applyLedger(res.data, sequence);
    } else {
      freshLedgersRef.current.delete(linkId);
      setLedgerFailed((prev) => ({ ...prev, [linkId]: true }));
    }
  }, [applyLedger, begin]);
  useEffect(() => {
    if (data && selectedLinkId && !freshLedgersRef.current.has(selectedLinkId)) void fetchLedger(selectedLinkId);
  }, [data, selectedLinkId, fetchLedger]);

  const connections = useMemo(() => data?.connections ?? [], [data]);

  // Syncs every connected bank in turn. "Too recent" is common right after a
  // scheduled sync and nothing to act on, so it isn't shown as an error.
  const handleRefreshAll = useCallback(async () => {
    if (connections.length === 0) return;
    setRefreshingAll(true);
    const failures: string[] = [];
    let tooSoon = false;
    let balanceUnavailable = false;
    let referenceReviewRequired = false;
    try {
      for (const conn of connections) {
        const res = await refreshBankConnection(conn.id).catch(() => ({ success: false as const, error: 'offline', data: undefined }));
        if (isReferenceReviewRequired(res.data?.error) || res.data?.perAccount.some((account) => isReferenceReviewRequired(account.error))) {
          referenceReviewRequired = true;
        } else if (res.data && res.data.status !== 'ok') {
          failures.push(conn.aspspName);
        } else if (res.data && missedBalance(res.data)) {
          balanceUnavailable = true;
        }
        if (!res.success) {
          if (res.error?.toLowerCase().includes('wait')) tooSoon = true;
          else failures.push(conn.aspspName);
        }
      }
      freshLedgersRef.current.clear();
      notifyDataChanged(); // reloads this page too
    } finally {
      setRefreshingAll(false);
    }
    if (referenceReviewRequired) {
      toast.error('Bank data needs review', REFERENCE_REVIEW_MESSAGE);
    } else if (failures.length > 0) {
      toast.error('Refresh failed', `Could not refresh: ${[...new Set(failures)].join(', ')}`);
    } else if (balanceUnavailable) {
      toast.info('Transactions refreshed', MISSING_BALANCE_MESSAGE);
    } else if (tooSoon) {
      toast.info('Recently requested', 'Your bank was asked a few minutes ago. Try again in a little while.');
    } else {
      toast.success('Up to date', 'Balances and transactions are refreshed.');
    }
  }, [connections, toast]);

  // Same flow as Settings: sign in at the bank again, account choices stay.
  const handleRenewConsent = useCallback(
    async (connectionId: string) => {
      setReconnectingId(connectionId);
      const res = await reconnectBankConnection(connectionId).catch(() => null);
      setReconnectingId(null);
      if (res?.success && res.data?.authUrl) window.location.href = res.data.authUrl;
      else toast.error("Couldn't start renewing", res?.error ?? 'Check your connection and try again.');
    },
    [toast]
  );

  // Connections and their accounts in the user's own display order.
  const sortedConnections = useMemo(
    () => sortConnectionsByAccountOrder(connections, data?.accountOrder),
    [connections, data?.accountOrder]
  );

  // Persist a rearranged connection list as the flat curated id order. Local
  // state updates first so the chips re-sort instantly; the server write
  // re-sanitizes against real link ids and only surfaces a toast on failure.
  const persistOrderFrom = useCallback(
    (conns: BankConnection[]) => {
      const flat = conns.flatMap((c) => c.linkedAccounts.map((a) => a.id));
      setData((prev) => prev && { ...prev, accountOrder: flat });
      movedWhileReorderingRef.current = true;
      void updateBankAccountOrder(flat).then((res) => {
        if (!res.success) toast.error('Could not save order', res.error);
      });
    },
    [toast]
  );

  // Reorder the whole bank blocks (jiggle drag on the bank tabs row).
  const handleReorderBanks = useCallback(
    (nextConnectionIds: string[]) => {
      const byId = new Map(sortedConnections.map((c) => [c.id, c]));
      const reordered = nextConnectionIds.map((id) => byId.get(id)).filter((c): c is BankConnection => !!c);
      for (const c of sortedConnections) if (!nextConnectionIds.includes(c.id)) reordered.push(c);
      persistOrderFrom(reordered);
    },
    [sortedConnections, persistOrderFrom]
  );

  // Reorder the account chips within one bank (jiggle drag on the accounts row).
  const handleReorderAccounts = useCallback(
    (connectionId: string, nextLinkIds: string[]) => {
      const conns = sortedConnections.map((c) => {
        if (c.id !== connectionId) return c;
        const byId = new Map(c.linkedAccounts.map((a) => [a.id, a]));
        const reordered = nextLinkIds.map((id) => byId.get(id)).filter((a): a is BankAccountLink => !!a);
        for (const a of c.linkedAccounts) if (!nextLinkIds.includes(a.id)) reordered.push(a);
        return { ...c, linkedAccounts: reordered };
      });
      persistOrderFrom(conns);
    },
    [sortedConnections, persistOrderFrom]
  );

  const handleJiggleChange = useCallback(
    (next: boolean) => {
      setJiggling(next);
      if (next) movedWhileReorderingRef.current = false;
      else if (movedWhileReorderingRef.current) {
        toast.success('Account order saved');
        movedWhileReorderingRef.current = false;
      }
    },
    [toast]
  );

  const handleSplitSaved = useCallback(
    (expense?: SplitExpense, group?: { id: string; name: string }) => {
      const linkId = selectedLinkId === ALL_ACCOUNTS_ID ? selectedLinkId : expense?.bankLink?.linkedAccountId ?? selectedLinkId;
      if (!linkId) return;
      if (expense) {
        const candidate = splitCandidateFromExpense(expense, group ?? { id: expense.groupId, name: 'Split group' });
        if (candidate) addConfirmedCandidate(linkId, candidate);
      }
      const txs = ledgers[linkId];
      if (txs) void loadCandidatesFor(linkId, txs);
    },
    [selectedLinkId, ledgers, loadCandidatesFor, addConfirmedCandidate]
  );

  const handleConfirmSplitSuggestion = useCallback(async (tx: BankTransaction, match: BankSplitMatch) => {
    if (!selectedLinkId) throw new Error('Select a bank account first');
    const res = await confirmSplitBankLink(match.groupId, {
      expenseId: match.expenseId,
      txId: tx.id,
      linkedAccountId: tx.linkedAccountId,
      bookingDate: tx.bookingDate.slice(0, 10),
      amount: tx.amount,
      currency: tx.currency,
      counterpartyName: tx.counterpartyName,
    });
    if (!res.success) {
      throw new Error(res.error ?? 'Could not confirm split link');
    }
    if (res.data) {
      const candidate = splitCandidateFromExpense(res.data, { id: match.groupId, name: match.groupName });
      if (candidate) addConfirmedCandidate(selectedLinkId, candidate);
    }
    const txs = ledgers[selectedLinkId];
    if (txs) await loadCandidatesFor(selectedLinkId, txs);
  }, [selectedLinkId, ledgers, loadCandidatesFor, addConfirmedCandidate]);

  const splitMatches = useMemo(() => {
    if (!selectedLinkId) return undefined;
    return matchTransactionsToSplits(ledgers[selectedLinkId] ?? [], candidatesByLink[selectedLinkId] ?? []);
  }, [selectedLinkId, ledgers, candidatesByLink]);

  const navigate = useCallback(
    (next: { view?: View; account?: string | null; month?: string }) => {
      const nextView = next.view ?? view;
      const params = new URLSearchParams();
      if (nextView !== 'transactions') params.set('view', nextView);
      const account = next.account ?? selectedLinkIdRef.current;
      if (account && nextView === 'transactions') params.set('account', account);
      const nextMonth = next.month ?? month;
      if (nextView === 'spending' && nextMonth !== currentMonth) params.set('month', nextMonth);
      const query = params.toString();
      router.replace(query ? `/bank?${query}` : '/bank', { scroll: false });
    },
    [router, view, month, currentMonth]
  );

  const selectAccount = (linkId: string) => {
    setSelectedLinkId(linkId);
    navigate({ account: linkId });
  };

  const accountLabels = useMemo(
    () => new Map(connections.flatMap((c) => c.linkedAccounts.map((l) => [l.id, bankAccountLabel(l)] as const))),
    [connections]
  );
  const selected = sortedConnections
    .flatMap((conn) => conn.linkedAccounts.map((link) => ({ link, conn })))
    .find((x) => x.link.id === selectedLinkId);
  const showingAll = selectedLinkId === ALL_ACCOUNTS_ID;
  const ledger = selectedLinkId ? ledgers[selectedLinkId] : undefined;

  const header = (
    <PageHeader
      title="Bank"
      description="Your accounts and transactions. Sampolio can only look, never pay."
      compact
      actions={<>
        <Button
          label="Refresh"
          icon={<MdRefresh />}
          outlined
          size="small"
          loading={refreshingAll}
          disabled={connections.length === 0}
          onClick={handleRefreshAll}
        />
        <Button
          icon={<MdSettings />}
          outlined
          size="small"
          aria-label="Manage connections"
          title="Manage connections"
          onClick={() => router.push('/settings?tab=banking')}
        />
      </>}
    />
  );
  const shell = 'mx-auto max-w-4xl space-y-4 py-4 lg:py-8';

  if (!data) {
    return (
      <div className={shell}>
        {header}
        {loadFailed ? <LoadError what="your bank accounts" onRetry={load} /> : <ListPageSkeleton showTitle={false} />}
      </div>
    );
  }
  if (connections.length === 0) {
    return (
      <div className={shell}>
        {header}
        {loadFailed && <LoadError what="your latest bank data" stale onRetry={load} />}
        <Card>
          <EmptyState
            icon={<MdAccountBalance />}
            title="No bank connected yet"
            body="Connect one, and your balances, bills and spending fill in by themselves."
            action={{ label: 'Connect a bank', onClick: () => router.push('/settings?tab=banking') }}
          />
        </Card>
        {data.savedRules === null && <LoadError what="your shop rules" onRetry={load} />}
        {!!data.savedRules?.length && <ShopRules rules={data.savedRules} onRefresh={load} />}
      </div>
    );
  }

  return (
    <div className={shell}>
      {header}
      {loadFailed && <LoadError what="your latest bank data" stale onRetry={load} />}
      <TabView scrollable activeIndex={VIEWS.indexOf(view)} onTabChange={({ index }) => navigate({ view: VIEWS[index] })}>
        <TabPanel header={VIEW_TITLES.transactions}>
          <div className="space-y-4">
            <RecurringSuggestions suggestions={data.suggestions} />
            <AccountPicker
              connections={sortedConnections}
              selectedId={selectedLinkId}
              onSelect={selectAccount}
              jiggling={jiggling}
              onJiggleChange={handleJiggleChange}
              onReorderBanks={handleReorderBanks}
              onReorderAccounts={handleReorderAccounts}
            />
            {selected && isReferenceReviewRequired(selected.conn.lastError) && (
              <AlertBanner severity="warn">{REFERENCE_REVIEW_MESSAGE}</AlertBanner>
            )}
            {selected && (
              <AccountSummary
                link={selected.link}
                connection={selected.conn}
                reconnecting={reconnectingId === selected.conn.id}
                onReconnect={() => void handleRenewConsent(selected.conn.id)}
              />
            )}
            {selectedLinkId && ledgerFailed[selectedLinkId] && (
              <LoadError what="these transactions" stale={!!ledger} onRetry={() => fetchLedger(selectedLinkId)} />
            )}
            {selectedLinkId && ledger && splitCheckFailed[selectedLinkId] && !ledgerFailed[selectedLinkId] && (
              <LoadError
                what="which purchases are already split"
                stale={!!candidatesByLink[selectedLinkId]?.length}
                onRetry={() => fetchLedger(selectedLinkId)}
              />
            )}
            {(selected || showingAll) && selectedLinkId && (ledger ? (
              <BankLedgerTable
                key={selectedLinkId}
                transactions={ledger}
                linkedAccountId={selectedLinkId}
                bankName={selected?.conn.aspspName ?? ''}
                accountLabels={showingAll ? accountLabels : undefined}
                splitMatches={splitMatches}
                budgets={data.budgets}
                onSplitSaved={handleSplitSaved}
                onConfirmSplitSuggestion={handleConfirmSplitSuggestion}
                highlightTxId={highlightTxId}
              />
            ) : !ledgerFailed[selectedLinkId] && <LedgerSkeleton />)}
          </div>
        </TabPanel>
        <TabPanel header={VIEW_TITLES.spending}>
          <SpendingView month={month} onMonthChange={(next) => navigate({ month: next })} />
        </TabPanel>
        <TabPanel header={VIEW_TITLES.subscriptions}>
          <SubscriptionsView />
        </TabPanel>
      </TabView>

      <JiggleModeBar jiggling={jiggling} onDone={() => handleJiggleChange(false)} hint="Drag to reorder accounts" />
    </div>
  );
}
