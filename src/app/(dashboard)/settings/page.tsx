'use client';

import { PageHeader, ControlGroup } from '@/components/ui/page-header';

import { useState, useEffect, useRef, Suspense, useId, useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSession } from '@/lib/auth-client';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { InputSwitch } from '@/components/ui/input-switch';
import { InputText } from '@/components/ui/input-text';
import { InputNumber } from '@/components/ui/input-number';
import { Chip } from '@/components/ui/chip';
import { Divider } from '@/components/ui/divider';
import { TabView, TabPanel } from '@/components/ui/tab-view';
import { useTheme } from '@/components/providers/theme-provider';
import { useAppContext, useChangeDisplayMode } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { getSettings, updateSettings, revalidateAllCaches } from '@/lib/actions/admin';
import { updateCategories, updateTaxDefaults, updateCheckInReminders, updateCheckInNotifications } from '@/lib/actions/user-preferences';
import { PushNotificationsCard, usePushNotifications } from '@/components/settings/push-notifications-card';
import { LoadError } from '@/components/ui/load-error';
import { MobileNavCard } from '@/components/settings/mobile-nav-card';
import { getSettingsData } from '@/lib/actions/app-info';
import { HistoryCleanupCard } from '@/components/settings/history-cleanup-card';
import { PersonalBackupCard, PersonalBackupResult } from '@/components/settings/personal-backup-card';
import type { ImportSummary } from '@/lib/actions/data-transfer';
import { ITEM_CATEGORIES } from '@/lib/constants';
import { resolveItemCategories } from '@/lib/category-utils';
import dynamic from 'next/dynamic';
import { DelayedSpinner } from '@/components/ui/delayed-loading';

// The banking panel is by far the heaviest settings panel — load it only when
// its tab is opened (TabView renders active-only by default).
const BankConnectionsPanel = dynamic(
    () => import('@/components/bank/bank-connections-panel').then((m) => m.BankConnectionsPanel),
    { ssr: false, loading: () => <DelayedSpinner /> }
);
const AccountPanel = dynamic(
    () => import('@/components/settings/account-panel').then((m) => m.AccountPanel),
    { ssr: false, loading: () => <DelayedSpinner /> }
);
import type { TaxDefaults } from '@/types';
import { MdAccountBalanceWallet, MdAdd, MdCheck, MdGroup, MdCached } from 'react-icons/md';
import { FaGithub } from 'react-icons/fa';
import { notifyDataChanged, useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { replaceUrlParam } from '@/lib/hooks/use-url-param';
import { RecentlyDeleted } from '@/components/settings/recently-deleted';

function SettingsPageInner() {
    const uid = useId();
    const { data: session } = useSession();
    // Reactive so a `?tab=…` deep-link switches the tab even when we're already
    // on /settings (e.g. the user-menu "Account" item navigating in place).
    const searchParams = useSearchParams();
    const { theme, toggleTheme, reducedTransparency, setReducedTransparency } = useTheme();
    const appContext = useAppContext();
    const changeDisplayMode = useChangeDisplayMode();
    const isDark = theme === 'dark';
    const isAdmin = session?.user?.role === 'admin';
    // Simple mode trims the maintenance-heavy tabs (Data & Storage, Admin);
    // switching to Advanced from the General tab brings them back.
    const isSimple = appContext?.displayMode === 'simple';
    const toast = useToast();

    const [selfSignupEnabled, setSelfSignupEnabled] = useState(false);
    const [isSaving, setIsSaving] = useState(false);

    // Categories state
    const [customCategories, setCustomCategories] = useState<string[]>([]);
    const [removedDefaults, setRemovedDefaults] = useState<string[]>([]);
    const categoriesDraftDirty = useRef(false);
    const [newCategoryName, setNewCategoryName] = useState('');
    const [isSavingCategories, setIsSavingCategories] = useState(false);

    // Tax defaults state
    const [taxDefaults, setTaxDefaults] = useState<TaxDefaults>({ taxRate: 0, contributionsRate: 0, otherDeductions: 0 });
    const taxDraftDirty = useRef(false);
    const [isSavingTax, setIsSavingTax] = useState(false);

    // Check-in reminder preference (default on)
    const [checkInReminders, setCheckInReminders] = useState(true);
    // Opt-in local device notification when the check-in is due (default off)
    const [checkInNotifications, setCheckInNotifications] = useState(false);

    const push = usePushNotifications();
    const setPushPrefs = push.setSaved;
    const [pushConfigured, setPushConfigured] = useState<boolean | null>(null);
    const [preferencesFailed, setPreferencesFailed] = useState(false);
    const preferencesGeneration = useRef(0);
    const [preferencesLoaded, setPreferencesLoaded] = useState(false);

    // App version
    const [appVersion, setAppVersion] = useState<string>('');

    // Cache revalidation state
    const [isRevalidating, setIsRevalidating] = useState(false);

    const [backupResult, setBackupResult] = useState<ImportSummary | null>(null);

    // Active tab (deep-linkable via ?tab=general|finance|banking|data|admin|about)
    const tabKeys = ['general', 'finance', 'banking', ...(!isSimple ? ['data'] : []), ...(isAdmin && !isSimple ? ['admin'] : []), 'account', 'about'];
    // Resolve the slug against the available tabs on every render. Mode and
    // role changes can move a tab to a new index or hide it altogether.
    const activeIndex = Math.max(0, tabKeys.indexOf(searchParams.get('tab') ?? 'general'));

    // Active categories = built-in minus removed + custom
    const activeCategories = resolveItemCategories({ customCategories, removedDefaultCategories: removedDefaults });

    const loadPreferences = useCallback(async () => {
        const generation = ++preferencesGeneration.current;
        const result = await getSettingsData().catch(() => null);
        if (generation !== preferencesGeneration.current) return;
        if (!result?.success || !result.data) {
            setPreferencesFailed(true);
            return;
        }
        const { preferences, version, pushConfigured } = result.data;
        if (!categoriesDraftDirty.current) {
            setCustomCategories(preferences.customCategories ?? []);
            setRemovedDefaults(preferences.removedDefaultCategories ?? []);
        }
        if (!taxDraftDirty.current) {
            setTaxDefaults(preferences.taxDefaults ?? { taxRate: 0, contributionsRate: 0, otherDeductions: 0 });
        }
        setCheckInReminders(preferences.checkInRemindersEnabled !== false);
        setCheckInNotifications(preferences.checkInNotificationsEnabled === true);
        setPushPrefs({
            splitNotificationPrefs: preferences.splitNotificationPrefs,
            moneyAlertPrefs: preferences.moneyAlertPrefs,
        });
        setPushConfigured(pushConfigured);
        setAppVersion(version);
        setPreferencesFailed(false);
        setPreferencesLoaded(true);
    }, [setPushPrefs]);

    useEffect(() => {
        async function loadSettings() {
            if (isAdmin) {
                const result = await getSettings();
                if (result.success && result.data) {
                    setSelfSignupEnabled(result.data.selfSignupEnabled);
                }
            }
        }
        void loadSettings();
    }, [isAdmin]);

    useEffect(() => {
        let active = true;
        queueMicrotask(() => { if (active) void loadPreferences(); });
        return () => { active = false; };
    }, [loadPreferences]);

    // Saved settings changed in another view/tab or while this page was away.
    // Keep unsaved category and tax edits intact while refreshing other prefs.
    useDataRefresh(() => loadPreferences());

    const handleSaveAdminSettings = async () => {
        setIsSaving(true);
        try {
            const result = await updateSettings({ selfSignupEnabled });
            if (result.success) {
                notifyDataChanged();
                toast.success('Settings saved successfully');
            } else {
                toast.error('Error', result.error || 'Failed to save settings');
            }
        } catch {
            toast.error('Error', 'An error occurred');
        } finally {
            setIsSaving(false);
        }
    };

    const handleRevalidateAllCaches = async () => {
        setIsRevalidating(true);
        try {
            const result = await revalidateAllCaches();
            if (result.success) {
                notifyDataChanged();
                toast.success('All caches revalidated successfully');
            } else {
                toast.error('Error', result.error || 'Failed to revalidate caches');
            }
        } catch {
            toast.error('Error', 'An error occurred while revalidating caches');
        } finally {
            setIsRevalidating(false);
        }
    };

    const heading = `text-lg font-semibold mb-4 text-foreground`;

    // ---- Section cards (composed into tabs below) ----

    const displayModeCard = (
        <Card>
            <h2 className={heading}>Display Mode</h2>
            <ControlGroup className="grid grid-cols-1 sm:grid-cols-2 gap-3" aria-label="Display mode">
                <button
                    disabled={appContext?.savingDisplayMode}
                    aria-pressed={appContext?.displayMode === 'simple'}
                    onClick={() => void changeDisplayMode('simple')}
                    className={`p-4 rounded-lg border-2 text-left transition-colors ${
                        appContext?.displayMode === 'simple'
                            ? 'border-accent-500 bg-accent-50 dark:bg-accent-400/15'
                            : 'border-border hover:border-input'
                    }`}
                >
                    <p className="font-semibold text-foreground">Simple</p>
                    <p className="text-sm mt-1 text-muted-foreground">
                        Clean overview with key numbers and trends
                    </p>
                </button>
                <button
                    disabled={appContext?.savingDisplayMode}
                    aria-pressed={appContext?.displayMode === 'advanced'}
                    onClick={() => void changeDisplayMode('advanced')}
                    className={`p-4 rounded-lg border-2 text-left transition-colors ${
                        appContext?.displayMode === 'advanced'
                            ? 'border-accent-500 bg-accent-50 dark:bg-accent-400/15'
                            : 'border-border hover:border-input'
                    }`}
                >
                    <p className="font-semibold text-foreground">Advanced</p>
                    <p className="text-sm mt-1 text-muted-foreground">
                        Full details, charts, and projections
                    </p>
                </button>
            </ControlGroup>
        </Card>
    );

    const appearanceCard = (
        <Card>
            <h2 className={heading}>Appearance</h2>
            <div className="flex items-center justify-between">
                <div>
                    <label htmlFor={`${uid}-settings-dark-mode`} className="block text-foreground">Dark Mode</label>
                    <p className="text-sm text-muted-foreground">
                        Use dark theme for the interface
                    </p>
                </div>
                <InputSwitch inputId={`${uid}-settings-dark-mode`} checked={isDark} onChange={toggleTheme} />
            </div>
            <div className="mt-4 flex items-center justify-between gap-4 border-t border-border pt-4">
                <div><label htmlFor={`${uid}-settings-reduce-transparency`} className="block">Reduce transparency</label><p className="text-sm text-muted-foreground">Use solid surfaces on this device for clearer contrast.</p></div>
                <InputSwitch inputId={`${uid}-settings-reduce-transparency`} checked={reducedTransparency} onChange={event => setReducedTransparency(event.value)}/>
            </div>
        </Card>
    );

    const remindersCard = (
        <Card>
            <h2 className={heading}>Reminders</h2>
            <div className="flex items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                    <label htmlFor={`${uid}-settings-checkin-reminders`} className="block text-foreground">Monthly check-in reminders</label>
                    <p className="text-sm text-muted-foreground">
                        Show the &quot;time to check in&quot; banner on Overview each month. With bank sync
                        keeping balances current, you may only need occasional manual check-ins (e.g. investments).
                    </p>
                </div>
                <InputSwitch
                    inputId={`${uid}-settings-checkin-reminders`}
                    className="shrink-0"
                    checked={checkInReminders}
                    disabled={!preferencesLoaded}
                    onChange={async (e) => {
                        const enabled = e.value ?? true;
                        setCheckInReminders(enabled);
                        const result = await updateCheckInReminders(enabled);
                        if (result.success) {
                            notifyDataChanged();
                            toast.success(enabled ? 'Check-in reminders on' : 'Check-in reminders off');
                        } else {
                            setCheckInReminders(!enabled);
                            toast.error('Error', result.error || 'Failed to save preference');
                        }
                    }}
                />
            </div>
            {/* Sub-toggle: local device notification. Only meaningful while reminders are on. */}
            <div className="flex items-center justify-between gap-4 mt-4 pl-4 border-l-2 border-border">
                <div className="min-w-0 flex-1">
                    <label htmlFor={`${uid}-settings-checkin-notifications`} className="block text-foreground">Also notify on this device</label>
                    <p className="text-sm text-muted-foreground">
                        When a monthly check-in is due, show a notification on this device the next time
                        you open the app. Uses the browser&apos;s notification permission — nothing is sent
                        to any server.
                    </p>
                </div>
                <InputSwitch
                    inputId={`${uid}-settings-checkin-notifications`}
                    className="shrink-0"
                    disabled={!preferencesLoaded || !checkInReminders}
                    checked={checkInNotifications}
                    onChange={async (e) => {
                        const enabled = e.value ?? false;
                        if (enabled) {
                            // Ask for the browser permission first; revert if it isn't granted.
                            if (typeof window === 'undefined' || !('Notification' in window)) {
                                toast.error('Not supported', 'This browser does not support notifications.');
                                return;
                            }
                            let permission = Notification.permission;
                            if (permission === 'default') {
                                permission = await Notification.requestPermission();
                            }
                            if (permission !== 'granted') {
                                toast.error(
                                    'Notifications blocked',
                                    'Allow notifications for Sampolio in your browser settings, then try again.'
                                );
                                return;
                            }
                        }
                        setCheckInNotifications(enabled);
                        const result = await updateCheckInNotifications(enabled);
                        if (result.success) {
                            notifyDataChanged();
                            toast.success(enabled ? 'Device notifications on' : 'Device notifications off');
                        } else {
                            setCheckInNotifications(!enabled);
                            toast.error('Error', result.error || 'Failed to save preference');
                        }
                    }}
                />
            </div>
        </Card>
    );

    const shortcutsCard = (
        <Card>
            <h2 className={heading}>Keyboard Shortcuts</h2>
            <div className="space-y-3">
                {[
                    { label: 'Open Command Palette', key: '⌘K' },
                    { label: 'Quick Add Income', key: '⌘I' },
                    { label: 'Quick Add Expense', key: '⌘E' },
                    { label: 'Start monthly check-in', key: '⌘M' },
                ].map(s => (
                    <div key={s.key} className="flex items-center justify-between">
                        <span className={'text-foreground'}>{s.label}</span>
                        <kbd className={`px-2 py-1 rounded text-sm ${isDark ? 'bg-card text-muted-foreground' : 'bg-muted text-muted-foreground'}`}>
                            {s.key}
                        </kbd>
                    </div>
                ))}
            </div>
        </Card>
    );

    const categoriesCard = (
        <Card>
            <h2 className={heading}>Categories</h2>
            <p className="mb-4 text-muted-foreground">
                Manage categories for income and expenses. Click ✕ to remove a category.
            </p>
            <div className="flex flex-wrap gap-2 mb-4">
                {activeCategories.map(cat => (
                    <Chip
                        key={cat}
                        label={cat}
                        removable
                        onRemove={() => {
                            categoriesDraftDirty.current = true;
                            if (ITEM_CATEGORIES.includes(cat)) {
                                setRemovedDefaults(prev => [...prev, cat]);
                            } else {
                                setCustomCategories(prev => prev.filter(c => c !== cat));
                            }
                            return true;
                        }}
                    />
                ))}
            </div>
            {removedDefaults.length > 0 && (
                <div className="mb-4">
                    <p className="text-xs mb-2 text-muted-foreground">Removed defaults (click to restore):</p>
                    <div className="flex flex-wrap gap-1">
                        {removedDefaults.map(cat => (
                            <button
                                type="button"
                                key={cat}
                                aria-label={`Restore ${cat}`}
                                className="ui-badge min-h-11 border border-dashed cursor-pointer text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
                                onClick={() => {
                                    categoriesDraftDirty.current = true;
                                    setRemovedDefaults(prev => prev.filter(c => c !== cat));
                                }}
                            >
                                <span className="p-chip-text">{cat}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}
            <div className="flex gap-2 mb-4">
                <InputText
                    value={newCategoryName}
                    onChange={e => setNewCategoryName(e.target.value)}
                    placeholder="New category name"
                    aria-label="New category name"
                    className="flex-1"
                    onKeyDown={e => {
                        if (e.key === 'Enter' && newCategoryName.trim()) {
                            const name = newCategoryName.trim();
                            if (!activeCategories.includes(name)) {
                                categoriesDraftDirty.current = true;
                                setCustomCategories(prev => [...prev, name]);
                            }
                            setNewCategoryName('');
                        }
                    }}
                />
                <Button
                    icon={<MdAdd />}
                    outlined
                    aria-label="Add category"
                    disabled={!newCategoryName.trim() || activeCategories.includes(newCategoryName.trim())}
                    onClick={() => {
                        const name = newCategoryName.trim();
                        if (name && !activeCategories.includes(name)) {
                            categoriesDraftDirty.current = true;
                            setCustomCategories(prev => [...prev, name]);
                        }
                        setNewCategoryName('');
                    }}
                />
            </div>
            <Button
                label="Save Categories"
                icon={<MdCheck />}
                size="small"
                onClick={async () => {
                    setIsSavingCategories(true);
                    try {
                        const result = await updateCategories(customCategories, removedDefaults);
                        if (result.success) {
                            categoriesDraftDirty.current = false;
                            notifyDataChanged();
                            toast.success('Categories saved');
                        } else toast.error('Error', result.error || 'Failed to save categories');
                    } catch {
                        toast.error('Error', 'An error occurred');
                    } finally {
                        setIsSavingCategories(false);
                    }
                }}
                loading={isSavingCategories}
            />
        </Card>
    );

    const taxCard = (
        <Card>
            <h2 className={heading}>My tax &amp; contribution defaults</h2>
            <p className="mb-4 text-muted-foreground">
                These apply only to your account. They pre-fill the form when you create a new salary
                configuration — changing them never affects existing salaries or other users.
            </p>
            <div className="space-y-4 max-w-md">
                <div>
                    <label htmlFor={`${uid}-default-tax-rate`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                        Default Tax Rate (%)
                    </label>
                    <InputNumber inputId={`${uid}-default-tax-rate`}
                        value={taxDefaults.taxRate}
                        onValueChange={e => {
                            taxDraftDirty.current = true;
                            setTaxDefaults(prev => ({ ...prev, taxRate: e.value ?? 0 }));
                        }}
                        suffix="%"
                        locale="fi-FI"
                        min={0}
                        max={100}
                        minFractionDigits={0}
                        maxFractionDigits={2}
                        className="w-full"
                    />
                </div>
                <div>
                    <label htmlFor={`${uid}-default-contributions-rate`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                        Default Contributions Rate (%)
                    </label>
                    <InputNumber inputId={`${uid}-default-contributions-rate`}
                        value={taxDefaults.contributionsRate}
                        onValueChange={e => {
                            taxDraftDirty.current = true;
                            setTaxDefaults(prev => ({ ...prev, contributionsRate: e.value ?? 0 }));
                        }}
                        suffix="%"
                        locale="fi-FI"
                        min={0}
                        max={100}
                        minFractionDigits={0}
                        maxFractionDigits={2}
                        className="w-full"
                    />
                </div>
                <div>
                    <label htmlFor={`${uid}-default-other-deductions`} className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                        Default Other Deductions (fixed amount)
                    </label>
                    <InputNumber inputId={`${uid}-default-other-deductions`}
                        value={taxDefaults.otherDeductions}
                        onValueChange={e => {
                            taxDraftDirty.current = true;
                            setTaxDefaults(prev => ({ ...prev, otherDeductions: e.value ?? 0 }));
                        }}
                        mode="currency"
                        currency={appContext?.accounts?.find(a => !a.isArchived)?.currency || 'EUR'}
                        locale="fi-FI"
                        min={0}
                        className="w-full"
                    />
                </div>
            </div>
            <div className="mt-4">
                <Button
                    label="Save Tax Defaults"
                    icon={<MdCheck />}
                    size="small"
                    onClick={async () => {
                        setIsSavingTax(true);
                        try {
                            const result = await updateTaxDefaults(taxDefaults);
                            if (result.success) {
                                taxDraftDirty.current = false;
                                notifyDataChanged();
                                toast.success('Tax defaults saved');
                            } else toast.error('Error', result.error || 'Failed to save tax defaults');
                        } catch {
                            toast.error('Error', 'An error occurred');
                        } finally {
                            setIsSavingTax(false);
                        }
                    }}
                    loading={isSavingTax}
                />
            </div>
        </Card>
    );

    const accountsCard = (
        <Card>
            <h2 className={heading}>Accounts</h2>
            <p className="mb-4 text-muted-foreground">
                Manage, archive, or remove your cash accounts
            </p>
            <Button
                label="Manage Accounts"
                icon={<MdAccountBalanceWallet />}
                outlined
                onClick={() => appContext?.openDrawer({ mode: 'view', entityType: 'account' })}
            />
        </Card>
    );

    const adminCard = (
        <Card>
            <h2 className={heading}>Admin Settings</h2>
            <div className="space-y-4">
                <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                        <label htmlFor={`${uid}-settings-self-signup`} className="block text-foreground">Allow Self-Signup</label>
                        <p className="text-sm text-muted-foreground">
                            Enable new users to register without admin approval
                        </p>
                    </div>
                    <InputSwitch inputId={`${uid}-settings-self-signup`} className="shrink-0" checked={selfSignupEnabled} onChange={(e) => setSelfSignupEnabled(e.value)} />
                </div>
                <Divider />
                <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                        <p className={'text-foreground'}>Manage Users</p>
                        <p className="text-sm text-muted-foreground">
                            View and manage user accounts
                        </p>
                    </div>
                    <Button
                        label="Users"
                        icon={<MdGroup />}
                        outlined
                        size="small"
                        className="shrink-0"
                        onClick={() => appContext?.openDrawer({ mode: 'view', entityType: 'users' })}
                    />
                </div>
                <Divider />
                <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                        <p className={'text-foreground'}>Force Revalidate Caches</p>
                        <p className="text-sm text-muted-foreground">
                            Clear all in-memory data caches and force fresh reads from disk
                        </p>
                    </div>
                    <Button
                        label="Revalidate"
                        icon={<MdCached />}
                        outlined
                        severity="warning"
                        size="small"
                        className="shrink-0"
                        onClick={handleRevalidateAllCaches}
                        loading={isRevalidating}
                    />
                </div>
                <div className="flex justify-end">
                    <Button
                        label="Save Admin Settings"
                        icon={<MdCheck />}
                        onClick={handleSaveAdminSettings}
                        loading={isSaving}
                    />
                </div>
            </div>
        </Card>
    );

    const aboutCard = (
        <Card>
            <h2 className={heading}>About</h2>
            <div className="space-y-2">
                <p className={'text-muted-foreground'}>
                    <strong>Sampolio</strong> - Personal Finance Planning Tool
                </p>
                {appVersion && (
                    <p className="text-sm text-muted-foreground">
                        Version {appVersion}
                    </p>
                )}
                <div className="pt-2">
                    <a
                        href="https://github.com/machadolucas/sampolio"
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`inline-flex items-center gap-2 text-sm hover:underline ${isDark ? 'text-accent-400 hover:text-accent-300' : 'text-accent-600 hover:text-accent-700'}`}
                    >
                        <FaGithub />
                        View on GitHub
                    </a>
                </div>
            </div>
        </Card>
    );

    return (
        <div data-display-mode={isSimple ? 'simple' : 'advanced'} className="space-y-4 lg:space-y-6 max-w-3xl py-4 mx-auto">
            <PageHeader title="Settings" description="Configure your preferences and application settings" />
            {preferencesFailed && <LoadError what="your preferences" stale={preferencesLoaded} onRetry={loadPreferences} />}
            {backupResult && <PersonalBackupResult result={backupResult} onDismiss={() => setBackupResult(null)} />}

            <TabView scrollable activeIndex={activeIndex} onTabChange={({ index }) => replaceUrlParam('tab', tabKeys[index], 'general')}>
                <TabPanel header="General">
                    <div className="space-y-6">
                        {displayModeCard}
                        <MobileNavCard />
                        {appearanceCard}
                        {remindersCard}
                        <PushNotificationsCard settings={push} configured={pushConfigured} reload={loadPreferences} />
                        {shortcutsCard}
                    </div>
                </TabPanel>

                <TabPanel header="Finance">
                    <div className="space-y-6">
                        <fieldset disabled={!preferencesLoaded || isSavingCategories} className="min-w-0">
                            {categoriesCard}
                        </fieldset>
                        <fieldset disabled={!preferencesLoaded || isSavingTax} className="min-w-0">
                            {taxCard}
                        </fieldset>
                        <RecentlyDeleted />
                    </div>
                </TabPanel>

                <TabPanel header="Accounts & Banking">
                    <div className="space-y-6">
                        {accountsCard}
                        <BankConnectionsPanel />
                    </div>
                </TabPanel>

                {!isSimple && (
                    <TabPanel header="Data & Storage">
                        <div className="space-y-6">
                            <PersonalBackupCard onResult={setBackupResult} />
                            <HistoryCleanupCard />
                        </div>
                    </TabPanel>
                )}

                {isAdmin && !isSimple && (
                    <TabPanel header="Admin">
                        <div className="space-y-6">
                            {adminCard}
                        </div>
                    </TabPanel>
                )}

                <TabPanel header="Account">
                    <AccountPanel isDark={isDark} />
                </TabPanel>

                <TabPanel header="About">
                    {aboutCard}
                </TabPanel>
            </TabView>
        </div>
    );
}

// useSearchParams() must sit under a Suspense boundary (Next.js CSR-bailout
// rule), or the whole route errors during prerendering.
export default function SettingsPage() {
    return (
        <Suspense fallback={<div className="space-y-4 max-w-3xl py-4 mx-auto">
            <PageHeader title="Settings" description="Configure your preferences and application settings" />
            <DelayedSpinner className="flex justify-center py-12" />
        </div>}>
            <SettingsPageInner />
        </Suspense>
    );
}
