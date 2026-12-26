'use client';

import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  createContext,
  useContext,
  startTransition,
} from 'react';
import {
  useDeviceBoolean,
  useDevicePreferencesReady,
} from '@/lib/hooks/use-device-boolean';
import { useRouter, usePathname } from 'next/navigation';
import dynamic from 'next/dynamic';
import { SidebarNav } from './sidebar-nav';
import { MobileTopBar } from './mobile-top-bar';
import { BottomNav } from './bottom-nav';
import { MobileNavDrawer } from './mobile-nav-drawer';
import {
  CommandPalette,
  useCommandPalette,
} from '@/components/ui/command-palette';
import { EntityModalRouter } from '@/components/ui/entity-modal-router';
import { DelayedSpinner } from '@/components/ui/delayed-loading';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ToastProvider, useToast } from '@/components/providers/toast-provider';
import { CelebrationProvider } from '@/components/providers/celebration-provider';
import { CheckinNotifier } from '@/components/providers/checkin-notifier';
import { LiveData } from '@/components/providers/live-data';
import { getAccounts } from '@/lib/actions/accounts';
import { useLayoutPreference } from './use-layout-preference';
import { getUserPreferences, updateDisplayMode, updateBottomNavIds } from '@/lib/actions/user-preferences';
import { MdVisibilityOff } from 'react-icons/md';
import { setDemoMask, DEMO_MODE_STORAGE_KEY } from '@/lib/demo-mode';
import {
  notifyDataChanged,
  useDataRefresh,
} from '@/lib/hooks/use-data-refresh';
import type { QuickAddDraft } from '@/lib/quick-add-parse';
import type { RecapRequest } from '@/lib/monthly-recap';
import type { ApiResponse, FinancialAccount, DrawerState, DisplayMode, UserPreferences } from '@/types';

// Both wizards are large and rarely open — lazy-load them out of the shared
// first-load bundle (same pattern as EntityModalRouter's modals) and mount
// each only once it has been opened (see `reconcileMounted`/`onboardingMounted`).
const wizardLoading = () => (
  <DelayedSpinner className="fixed inset-0 z-50 flex items-center justify-center" />
);
const ReconcileWizard = dynamic(
  () =>
    import('@/components/reconcile/reconcile-wizard').then(
      (m) => m.ReconcileWizard,
    ),
  { ssr: false, loading: wizardLoading },
);
const RecapDialog = dynamic(
  () => import('@/components/recap/recap-dialog').then((m) => m.RecapDialog),
  { ssr: false, loading: wizardLoading },
);
const OnboardingWizard = dynamic(
  () =>
    import('@/components/onboarding/onboarding-wizard').then(
      (m) => m.OnboardingWizard,
    ),
  { ssr: false, loading: wizardLoading },
);

interface AppLayoutProps {
  children: React.ReactNode;
  /** Read on the server; undefined when that failed, then fetched here. */
  initialAccounts?: FinancialAccount[];
  initialPreferences?: UserPreferences;
}

const isActive = (account: FinancialAccount) => !account.isArchived;

// Context to communicate with pages for data refresh and drawer control
interface AppContextValue {
  /** Announce a successful mutation: refetches every mounted data view (see
   * `useDataRefresh` in src/lib/hooks/use-data-refresh.ts). */
  refreshData: () => void;
  selectedAccountId: string;
  setSelectedAccountId: (id: string) => void;
  accounts: FinancialAccount[];
  /** True once the first accounts fetch has settled (success or failure). */
  accountsLoaded: boolean;
  /** The account list could not be read (never treat that as "no accounts"). */
  accountsFailed: boolean;
  reloadAccounts: () => Promise<void>;
  // Drawer control
  drawerState: DrawerState;
  openDrawer: (options: Partial<DrawerState>) => void;
  closeDrawer: () => void;
  // Reconcile wizard
  openReconcile: () => void;
  /** Show the recap of a finished month, or a year in review. */
  openRecap: (request: RecapRequest) => void;
  // Selected month for cashflow
  // Sidebar collapsed state
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  // Display mode
  displayMode: DisplayMode;
  setDisplayMode: (mode: DisplayMode) => Promise<ApiResponse<void>>;
  savingDisplayMode: boolean;
  // Custom mobile bottom-nav tab ids (null = not customized ⇒ per-mode defaults).
  bottomNavIds: string[] | null;
  setBottomNavIds: (ids: string[] | null) => Promise<ApiResponse<void>>;
  savingBottomNav: boolean;
  // Demo mode (UI-only monetary masking for showing the app to friends)
  demoMode: boolean;
  /** Whether values render masked right now (mirrors `demoMode`). */
  demoMasked: boolean;
  setDemoMode: (on: boolean) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useAppContext() {
  return useContext(AppContext);
}

export function useChangeDisplayMode() {
  const context = useAppContext();
  const toast = useToast();
  return async (mode: DisplayMode) => {
    if (!context || context.savingDisplayMode) return;
    const result = await context.setDisplayMode(mode);
    if (result.success) toast.success(mode === 'simple' ? 'Simple mode saved' : 'Advanced mode saved');
    else toast.error('Could not save display mode', result.error);
  };
}

/** New users start in Simple mode (onboarding lets them pick); accounts that
 * predate the choice keep Advanced. */
const startingDisplayMode = (preferences?: UserPreferences): DisplayMode =>
  preferences?.displayMode ?? (preferences?.hasCompletedOnboarding === false ? 'simple' : 'advanced');

function browserRemindersEnabled(prefs?: UserPreferences) {
  return prefs?.checkInNotificationsEnabled === true && prefs.checkInRemindersEnabled !== false;
}

const initialDrawerState: DrawerState = {
  isOpen: false,
  mode: 'view',
};

export function AppLayout({ children, initialAccounts, initialPreferences }: AppLayoutProps) {
  const router = useRouter();

  // Reconcile wizard state
  const [reconcileVisible, setReconcileVisible] = useState(false);
  const handleOpenReconcile = useCallback(() => {
    setReconcileVisible(true);
  }, []);

  const [recapRequest, setRecapRequest] = useState<RecapRequest | null>(null);
  const [recapMounted, setRecapMounted] = useState(false);
  if (recapRequest && !recapMounted) setRecapMounted(true);

  // Mobile nav drawer (opened by the top-bar hamburger and the bottom-nav "More")
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [accounts, setAccounts] = useState<FinancialAccount[]>(initialAccounts ?? []);
  const [accountsLoaded, setAccountsLoaded] = useState(!!initialAccounts);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string>(initialAccounts?.find(isActive)?.id ?? '');
  const [drawerState, setDrawerState] =
    useState<DrawerState>(initialDrawerState);
  const preferencesReady = useDevicePreferencesReady();
  const [sidebarCollapsed, setSidebarCollapsed] =
    useDeviceBoolean('sidebar-collapsed');
  const [demoMode, setDemoMode] = useDeviceBoolean(DEMO_MODE_STORAGE_KEY, '1');

  const openDrawer = useCallback((options: Partial<DrawerState>) => {
    setDrawerState({
      isOpen: true,
      mode: options.mode || 'view',
      entityType: options.entityType,
      entityId: options.entityId,
      yearMonth: options.yearMonth,
      accountId: options.accountId,
      prefill: options.prefill,
    });
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerState(initialDrawerState);
  }, []);

  // AppLayout persists across route changes, so an entity modal / wizard /
  // nav drawer opened on one page would otherwise survive navigation and sit
  // (with its blocking mask) over the next page — the "stuck modal after
  // going back" bug. Close every layout-owned overlay whenever the route
  // actually changes.
  const pathname = usePathname();
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    setDrawerState(initialDrawerState);
    setMobileNavOpen(false);
    setReconcileVisible(false);
    setRecapRequest(null);
  }, [pathname]);

  // Render-phase sync of the process-wide demo mask (see src/lib/demo-mode.ts).
  // Money formatters are pure and can't subscribe to React state, so AppLayout
  // pushes the effective flag here — DURING render, before returning JSX — so
  // the first paint after a toggle already formats correctly; an effect would
  // be one paint late. The write is idempotent, hence safe under StrictMode /
  // concurrent re-renders.
  const demoMasked = demoMode;
  if (typeof window !== 'undefined') setDemoMask(demoMasked);

  // Keyboard shortcuts — declared after openDrawer
  const commandPalette = useCommandPalette({
    onReconcile: handleOpenReconcile,
    onAddIncome: useCallback(
      () =>
        openDrawer({
          mode: 'create',
          entityType: 'income',
        }),
      [openDrawer],
    ),
    onAddExpense: useCallback(
      () =>
        openDrawer({
          mode: 'create',
          entityType: 'expense',
        }),
      [openDrawer],
    ),
  });

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((previous) => !previous);
  }, [setSidebarCollapsed]);

  const {
    value: displayMode, saving: savingDisplayMode, save: setDisplayMode, beginRead: readMode,
  } = useLayoutPreference(startingDisplayMode(initialPreferences), updateDisplayMode);
  const {
    value: bottomNavIds, saving: savingBottomNav, save: setBottomNavIds, beginRead: readNav,
  } = useLayoutPreference<string[] | null>(initialPreferences?.bottomNavIds ?? null, updateBottomNavIds);
  const [browserReminders, setBrowserReminders] = useState(browserRemindersEnabled(initialPreferences));
  const preferencesGeneration = useRef(0);

  // Onboarding wizard state
  const [showOnboarding, setShowOnboarding] = useState(initialPreferences?.hasCompletedOnboarding === false);

  // Lazy wizards mount on first open and stay mounted afterwards (derived
  // during render — React's "adjust state on prop change" pattern).
  const [reconcileMounted, setReconcileMounted] = useState(false);
  if (reconcileVisible && !reconcileMounted) setReconcileMounted(true);
  const [onboardingMounted, setOnboardingMounted] = useState(false);
  if (showOnboarding && !onboardingMounted) setOnboardingMounted(true);

  const fetchPreferences = useCallback(async (initial = false) => {
    const generation = ++preferencesGeneration.current;
    const acceptMode = readMode();
    const acceptNav = readNav();
    try {
      const result = await getUserPreferences();
      if (generation !== preferencesGeneration.current || !result.success || !result.data) return;
      if (initial && !result.data.hasCompletedOnboarding) setShowOnboarding(true);
      setBrowserReminders(browserRemindersEnabled(result.data));
      acceptNav(result.data.bottomNavIds ?? null);
      if (result.data.displayMode || initial) acceptMode(startingDisplayMode(result.data));
    } catch (err) {
      console.error('Failed to fetch preferences:', err);
    }
  }, [readMode, readNav]);

  const needsPreferences = !initialPreferences;
  useEffect(() => {
    if (needsPreferences) void fetchPreferences(true);
  }, [needsPreferences, fetchPreferences]);
  // Preferences are shared with settings and other open tabs. Refresh their
  // server-backed values on announced changes and when returning to the app.
  useDataRefresh(() => fetchPreferences(false));

  // Fetch accounts. Stable identity (no selectedAccountId dep): the default
  // selection uses a functional update, so picking the first account no
  // longer re-creates this callback and re-runs the mount effect (which
  // used to call getAccounts twice on every page load).
  const accountsGeneration = useRef(0);
  const fetchAccounts = useCallback(async () => {
    const generation = ++accountsGeneration.current;
    try {
      const result = await getAccounts();
      if (generation !== accountsGeneration.current) return;
      if (result.success && result.data) {
        const activeAccounts = result.data.filter(isActive);
        // `accountsLoaded` flips in the SAME transition as the list, so
        // no consumer ever sees "loaded" with a still-empty list.
        startTransition(() => {
          setAccounts(result.data!);
          setAccountsLoaded(true);
          setAccountsFailed(false);
          if (activeAccounts.length > 0) {
            // Keep the current pick unless it was archived or deleted.
            setSelectedAccountId((prev) =>
              prev && activeAccounts.some((a) => a.id === prev)
                ? prev
                : activeAccounts[0].id,
            );
          }
        });
        return;
      }
    } catch (err) {
      console.error('Failed to fetch accounts:', err);
    }
    if (generation === accountsGeneration.current) {
      setAccountsLoaded(true);
      setAccountsFailed(true);
    }
  }, []);

  const needsAccounts = !initialAccounts;
  useEffect(() => {
    if (needsAccounts) void fetchAccounts();
  }, [needsAccounts, fetchAccounts]);
  // The accounts list is shared state too: refetch it on every data change.
  useDataRefresh(fetchAccounts);

  const handleDataChange = useCallback(() => notifyDataChanged(), []);

  const handleAddItem = (type: 'income' | 'expense') =>
    openDrawer({ mode: 'create', entityType: type });

  // A named month means one occasion in that month; without one it repeats
  // monthly, like the plain "Add" buttons.
  const handleQuickAdd = ({ type, name, amount, yearMonth }: QuickAddDraft) =>
    openDrawer({
      mode: 'create',
      entityType: yearMonth ? 'planned' : type,
      yearMonth,
      prefill: { type, name, amount },
    });

  const openSplitQuickAdd = useCallback(
    () => openDrawer({ mode: 'create', entityType: 'split-expense' }),
    [openDrawer],
  );

  // Pages read `appContext` in effect deps — an un-memoized object literal
  // here is a new reference every AppLayout render, re-running those effects
  // (and their fetches) in a loop that flickered the page's loading skeleton.
  // Memoize with every value referenced in the object listed as a dep.
  const contextValue: AppContextValue = useMemo(
    () => ({
      refreshData: handleDataChange,
      selectedAccountId,
      setSelectedAccountId,
      accounts,
      accountsLoaded,
      accountsFailed,
      reloadAccounts: fetchAccounts,
      drawerState,
      openDrawer,
      closeDrawer,
      openReconcile: handleOpenReconcile,
      openRecap: setRecapRequest,
      sidebarCollapsed,
      setSidebarCollapsed,
      displayMode,
      setDisplayMode,
      savingDisplayMode,
      bottomNavIds,
      setBottomNavIds,
      savingBottomNav,
      demoMode,
      demoMasked,
      setDemoMode,
    }),
    [
      handleDataChange,
      selectedAccountId,
      setSelectedAccountId,
      accounts,
      accountsLoaded,
      accountsFailed,
      fetchAccounts,
      drawerState,
      openDrawer,
      closeDrawer,
      handleOpenReconcile,
      sidebarCollapsed,
      setSidebarCollapsed,
      displayMode,
      setDisplayMode,
      savingDisplayMode,
      bottomNavIds,
      setBottomNavIds,
      savingBottomNav,
      demoMode,
      demoMasked,
      setDemoMode,
    ],
  );

  return (
    <AppContext.Provider value={contextValue}>
      <ToastProvider>
        <CelebrationProvider>
          {/* One app-wide queued confirmation host. */}
          <ConfirmDialog />
          {/* Opt-in local check-in notification (renders nothing). */}
          <CheckinNotifier enabled={browserReminders} />
          <LiveData />
          <div className="min-h-screen bg-transparent">
            {/* Desktop (lg+) sidebar */}
            <SidebarNav
              onOpenCommandPalette={commandPalette.open}
              onOpenSplitQuickAdd={openSplitQuickAdd}
              collapsed={sidebarCollapsed}
              onToggleCollapse={handleToggleSidebar}
            />

            {/* Mobile (< lg) chrome */}
            <MobileTopBar
              onOpenMenu={() => setMobileNavOpen(true)}
              onOpenCommandPalette={commandPalette.open}
              onOpenSplitQuickAdd={openSplitQuickAdd}
              demoMode={demoMode}
              onExitDemo={() => setDemoMode(false)}
            />
            <BottomNav onOpenMore={() => setMobileNavOpen(true)} />
            <MobileNavDrawer
              visible={mobileNavOpen}
              onHide={() => setMobileNavOpen(false)}
            />

            {/* Desktop-breakpoint installed PWA (e.g. iPad): the app runs
                        edge-to-edge under the OS status bar (viewport-fit=cover),
                        and the desktop layout has no mobile top bar to clear it.
                        Paint a glass strip under the status bar so scrolled
                        content never shows through the clock/battery area.
                        env() is 0 in a normal desktop browser — zero height. */}
            {/* A solid mobile safe-area cap reaches the viewport edge without
                filtering status-bar text; installed iOS behavior needs device verification. */}
            <div aria-hidden="true" data-slot="mobile-safearea-cap" className="mobile-safearea-cap lg:hidden" />
            <div className="hidden lg:block fixed top-0 inset-x-0 h-[env(safe-area-inset-top)] z-40 glass-chrome" />

            {/* Demo-mode indicator pill (lg+) — shown on ALL pages while demo
                        mode is on. Tap to turn it off. Below lg the pill lives inside
                        MobileTopBar (in flow, never over the Search button).
                        z-45: above the chrome (z-40), below overlays (z-50). */}
            {demoMode && (
              <button
                type="button"
                onClick={() => setDemoMode(false)}
                title="Demo mode — amounts hidden. Tap to show them again."
                aria-label="Demo mode active — tap to show amounts"
                className="hidden lg:flex min-h-11 fixed z-[45] right-3 top-[calc(0.75rem+env(safe-area-inset-top))] rounded-full border surface-border bg-[var(--surface-card)]/80 backdrop-blur px-3 py-1.5 text-xs items-center gap-1.5 shadow-sm cursor-pointer"
              >
                <MdVisibilityOff size={14} />
                <span>Demo</span>
              </button>
            )}

            <main
              className={`transition-[margin-left] duration-(--motion-slow) ease-fluid motion-reduce:transition-none pt-[calc(4.5rem+env(safe-area-inset-top))] pb-[calc(6rem+env(safe-area-inset-bottom))] lg:pt-[env(safe-area-inset-top)] lg:pb-[env(safe-area-inset-bottom)] ${sidebarCollapsed ? 'lg:ml-22' : 'lg:ml-68'}`}
            >
              <div className="relative px-2 sm:px-4 lg:px-6">
                <div
                  className={preferencesReady ? undefined : 'invisible'}
                  inert={!preferencesReady}
                  aria-hidden={!preferencesReady || undefined}
                >
                  {children}
                </div>
                {!preferencesReady && (
                  <div
                    role="status"
                    aria-label="Loading your preferences"
                    className="absolute inset-x-2 top-0 space-y-4 py-8 sm:inset-x-4 lg:inset-x-6"
                  >
                    <div className="h-8 w-40 animate-pulse rounded-lg bg-muted" />
                    <div className="h-36 animate-pulse rounded-2xl bg-muted" />
                  </div>
                )}
              </div>
            </main>

            {/* Command Palette */}
            <CommandPalette
              isOpen={commandPalette.isOpen}
              onClose={commandPalette.close}
              onNavigate={(path) => router.push(path)}
              onAddItem={handleAddItem}
              onQuickAdd={handleQuickAdd}
              onOpenRecap={setRecapRequest}
              onReconcile={() => setReconcileVisible(true)}
              onAddSplitExpense={openSplitQuickAdd}
            />

            {/* Entity Modal Router */}
            <EntityModalRouter
              drawerState={drawerState}
              onClose={closeDrawer}
              onDataChange={handleDataChange}
              accounts={accounts}
              selectedAccountId={selectedAccountId}
              onAccountChange={setSelectedAccountId}
            />

            {/* Reconcile Wizard — lazy; mounted from its first open on so
                        the dialog keeps its close animation (it resets on open). */}
            {reconcileMounted && (
              <ReconcileWizard
                visible={reconcileVisible}
                onHide={() => setReconcileVisible(false)}
                onComplete={handleDataChange}
              />
            )}

            {recapMounted && (
              <RecapDialog request={recapRequest} onHide={() => setRecapRequest(null)} />
            )}

            {/* Onboarding Wizard — lazy; only ever mounted for users who
                        haven't completed onboarding. */}
            {onboardingMounted && (
              <OnboardingWizard
                visible={showOnboarding}
                onComplete={() => {
                  setShowOnboarding(false);
                  handleDataChange();
                }}
              />
            )}
          </div>
        </CelebrationProvider>
      </ToastProvider>
    </AppContext.Provider>
  );
}
