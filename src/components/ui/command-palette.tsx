'use client';

import { Fragment, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { InputText } from '@/components/ui/input-text';
import { MdHome, MdSpaceDashboard, MdSettings, MdSync, MdAddCircle, MdRemoveCircle, MdSearch, MdHouse, MdLuggage, MdAccountBalance, MdGroups, MdInsights, MdFlag, MdFlightTakeoff, MdVisibilityOff, MdExplore, MdAutoAwesome } from 'react-icons/md';
import { useTheme } from '@/components/providers/theme-provider';
import { useAppContext } from '@/components/layout/app-layout';
import { searchEverything, type SearchResult } from '@/lib/actions/search';
import { formatCurrency, formatDate, formatYearMonth } from '@/lib/constants';
import { addMonths, getCurrentYearMonth } from '@/lib/projection';
import type { RecapRequest } from '@/lib/monthly-recap';
import { parseQuickAdd, type QuickAddDraft } from '@/lib/quick-add-parse';
import type { Command, CommandType } from '@/types';

interface CommandPaletteProps {
    isOpen: boolean;
    onClose: () => void;
    onNavigate?: (path: string) => void;
    onAddItem?: (type: 'income' | 'expense') => void;
    /** "add 120 groceries feb" — opens the form with these values filled in. */
    onQuickAdd?: (draft: QuickAddDraft) => void;
    onOpenRecap?: (request: RecapRequest) => void;
    onReconcile?: () => void;
    onAddSplitExpense?: () => void;
    onOpenEntity?: (entityType: string, entityId?: string) => void;
}

const SEARCH_DELAY_MS = 200;
const NOTHING_FOUND = { query: '', results: [], failed: false };

const NAVIGATION_COMMANDS: Command[] = [
    {
        id: 'nav-home',
        label: 'Go to Home',
        description: 'Quick add, split balances, and recent activity',
        type: 'navigate',
        icon: <MdHome />,
        keywords: ['home', 'start', 'dashboard'],
        action: () => { },
    },
    {
        id: 'nav-split',
        label: 'Go to Split',
        description: 'Shared expense groups with your partner',
        type: 'navigate',
        icon: <MdGroups />,
        keywords: ['split', 'splitwise', 'shared', 'group', 'expense', 'owe', 'settle'],
        action: () => { },
    },
    {
        id: 'nav-overview',
        label: 'Go to Overview',
        description: 'Wealth dashboard with net worth and projections',
        type: 'navigate',
        icon: <MdSpaceDashboard />,
        keywords: ['overview', 'dashboard', 'wealth', 'net worth'],
        action: () => { },
    },
    {
        id: 'nav-cashflow',
        label: 'Go to Cashflow',
        description: 'Cash accounts and monthly projections',
        type: 'navigate',
        icon: <MdInsights />,
        keywords: ['cash', 'flow', 'monthly', 'income', 'expense'],
        action: () => { },
    },
    {
        id: 'nav-mortgage',
        label: 'Go to Mortgage',
        description: 'Your shared home loan, ownership split, and payment schedule',
        type: 'navigate',
        icon: <MdHouse />,
        keywords: ['mortgage', 'loan', 'house', 'home', 'asp', 'euribor', 'ownership'],
        action: () => { },
    },
    {
        id: 'nav-budgets',
        label: 'Go to Trips & Budgets',
        description: 'Plan trips and projects, per-diems, and track grant money',
        type: 'navigate',
        icon: <MdLuggage />,
        keywords: ['budget', 'trip', 'trips', 'travel', 'grant', 'project', 'per diem', 'päiväraha', 'matka', 'allowance', 'reimbursement'],
        action: () => { },
    },
    {
        id: 'nav-goals',
        label: 'Go to Goals',
        description: 'Savings targets and progress toward them',
        type: 'navigate',
        icon: <MdFlag />,
        keywords: ['goal', 'goals', 'target', 'savings', 'milestone'],
        action: () => { },
    },
    {
        id: 'nav-trips',
        label: 'Go to Trips (per diem)',
        description: 'Per-diem travel reimbursement calculator',
        type: 'navigate',
        icon: <MdFlightTakeoff />,
        keywords: ['trip', 'trips', 'travel', 'per diem', 'daily allowance', 'päiväraha', 'reimbursement'],
        action: () => { },
    },
    {
        id: 'nav-bank',
        label: 'Go to Bank',
        description: 'Connected bank accounts and imported transactions',
        type: 'navigate',
        icon: <MdAccountBalance />,
        keywords: ['bank', 'accounts', 'transactions', 'sync', 'enable banking', 'psd2', 'card'],
        action: () => { },
    },
    {
        id: 'nav-playground',
        label: 'Go to What If?',
        description: 'Explore financial scenarios and hypotheticals',
        type: 'navigate',
        icon: <MdExplore />,
        keywords: ['what if', 'scenario', 'playground', 'explore', 'hypothetical'],
        action: () => { },
    },
    {
        id: 'nav-settings',
        label: 'Go to Settings',
        description: 'Configure tax profiles, categories, and preferences',
        type: 'navigate',
        icon: <MdSettings />,
        keywords: ['settings', 'config', 'preferences', 'tax'],
        action: () => { },
    },
];

const ACTION_COMMANDS: Command[] = [
    {
        id: 'action-reconcile',
        label: 'Monthly Check-in',
        description: 'Check balances at the start of the month',
        type: 'reconcile',
        icon: <MdSync />,
        shortcut: '⌘M',
        keywords: ['reconcile', 'check-in', 'update', 'actual', 'balance', 'monthly'],
        action: () => { },
    },
    {
        id: 'action-add-income',
        label: 'Add Income',
        description: 'Add a new income item',
        type: 'add',
        icon: <MdAddCircle />,
        keywords: ['add', 'new', 'income', 'money'],
        action: () => { },
    },
    {
        id: 'action-add-expense',
        label: 'Add Expense',
        description: 'Add a new expense item',
        type: 'add',
        icon: <MdRemoveCircle />,
        keywords: ['add', 'new', 'expense', 'spend'],
        action: () => { },
    },
    {
        id: 'action-add-split-expense',
        label: 'Add Shared Expense',
        description: 'Split a new expense with your partner',
        type: 'add',
        icon: <MdGroups />,
        keywords: ['add', 'split', 'shared', 'expense', 'splitwise', 'owe'],
        action: () => { },
    },
    {
        id: 'action-recap-month',
        label: 'Monthly recap',
        description: 'Last month in a few cards',
        type: 'action',
        icon: <MdAutoAwesome />,
        keywords: ['recap', 'summary', 'month', 'story', 'review'],
        action: () => { },
    },
    {
        id: 'action-recap-year',
        label: 'Year in review',
        description: 'Your money this year in a few cards',
        type: 'action',
        icon: <MdAutoAwesome />,
        keywords: ['recap', 'year', 'review', 'wrapped', 'summary'],
        action: () => { },
    },
    {
        id: 'action-demo-mode',
        label: 'Toggle demo mode (hide amounts)',
        description: 'Mask all monetary values for showing the app to friends',
        type: 'action',
        icon: <MdVisibilityOff />,
        keywords: ['demo', 'hide', 'mask', 'amounts', 'privacy', 'present', 'screenshot', 'blur'],
        action: () => { },
    },
];

export function CommandPalette({
    isOpen,
    onClose,
    onNavigate,
    onAddItem,
    onQuickAdd,
    onOpenRecap,
    onReconcile,
    onAddSplitExpense,
}: CommandPaletteProps) {
    const router = useRouter();
    const { theme } = useTheme();
    // The palette renders inside AppLayout's provider, so app-context actions
    // (e.g. the demo-mode toggle) are available directly here — no extra prop.
    const appContext = useAppContext();
    const isDark = theme === 'dark';
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState('');
    const [selectedIndex, setSelectedIndex] = useState(0);
    // The user's own things that match, with the text they were found for.
    const [found, setFound] = useState<{ query: string; results: SearchResult[]; failed: boolean }>(NOTHING_FOUND);
    const searchText = query.trim();
    useEffect(() => {
        if (!isOpen || searchText.length < 2) return;
        let current = true;
        const timer = setTimeout(async () => {
            const res = await searchEverything(searchText).catch(() => null);
            if (current) setFound({ query: searchText, results: res?.data ?? [], failed: !res?.success });
        }, SEARCH_DELAY_MS);
        return () => { current = false; clearTimeout(timer); };
    }, [isOpen, searchText]);
    const searching = searchText.length >= 2 && found.query !== searchText;

    // Build all commands
    const allCommands = useMemo(() => {
        const commands: Command[] = [
            ...ACTION_COMMANDS,
            ...NAVIGATION_COMMANDS,
        ];
        return commands;
    }, []);

    // Commands that match the text
    const matchingCommands = useMemo(() => {
        if (!query.trim()) return allCommands;

        const lowerQuery = query.toLowerCase();

        // Check for natural language add
        const parsed = parseQuickAdd(query, getCurrentYearMonth());
        if (parsed) {
            return [{
                id: 'dynamic-add',
                label: `Add ${parsed.type}: ${parsed.name}`,
                description: `${formatCurrency(parsed.amount, 'EUR')}${parsed.yearMonth ? ` in ${formatYearMonth(parsed.yearMonth)}` : ' every month'} — check and save`,
                type: 'add' as CommandType,
                icon: parsed.type === 'income' ? <MdAddCircle /> : <MdRemoveCircle />,
                shortcut: undefined,
                keywords: [] as string[],
                action: () => onQuickAdd?.(parsed),
            } satisfies Command];
        }

        return allCommands.filter(cmd => {
            const searchText = [cmd.label, cmd.description, ...(cmd.keywords || [])].join(' ').toLowerCase();
            return searchText.includes(lowerQuery);
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Quick-add descriptions include formatted money.
    }, [query, allCommands, onQuickAdd, appContext?.demoMasked]);

    // Older results stay while the next ones load, unless they can't match.
    const filteredCommands = useMemo(() => {
        if (!isOpen) return [];
        if (searchText.length < 2 || !searchText.startsWith(found.query.slice(0, 2))) return matchingCommands;
        const dataCommands: Command[] = found.results.map((r) => ({
            id: r.key,
            label: r.title,
            description: [
                r.kind,
                r.amount !== undefined && r.currency && formatCurrency(r.amount, r.currency),
                r.date && formatDate(r.date),
            ].filter(Boolean).join(' · '),
            type: 'search' as CommandType,
            icon: <MdSearch />,
            action: () => {
                if (r.href) router.push(r.href);
                else if (r.drawer) appContext?.openDrawer({ mode: 'edit', ...r.drawer });
            },
        }));
        return [...matchingCommands, ...dataCommands];
    }, [isOpen, matchingCommands, searchText, found, router, appContext]);

    const executeCommand = useCallback((command: Command) => {
        switch (command.type) {
            case 'navigate': {
                const paths: Record<string, string> = {
                    'nav-home': '/',
                    'nav-split': '/split',
                    'nav-overview': '/overview',
                    'nav-cashflow': '/cashflow',
                    'nav-mortgage': '/mortgage',
                    'nav-budgets': '/budgets',
                    'nav-goals': '/goals',
                    'nav-trips': '/budgets',
                    'nav-bank': '/bank',
                    'nav-playground': '/playground',
                    'nav-settings': '/settings',
                };
                const path = paths[command.id];
                if (path) {
                    if (onNavigate) {
                        onNavigate(path);
                    } else {
                        router.push(path);
                    }
                }
                break;
            }
            case 'reconcile':
                onReconcile?.();
                break;
            case 'add':
                if (command.id === 'action-add-income') {
                    onAddItem?.('income');
                } else if (command.id === 'action-add-expense') {
                    onAddItem?.('expense');
                } else if (command.id === 'action-add-split-expense') {
                    onAddSplitExpense?.();
                } else {
                    command.action();
                }
                break;
            case 'action':
                if (command.id === 'action-demo-mode') {
                    appContext?.setDemoMode(!appContext.demoMode);
                } else if (command.id === 'action-recap-month') {
                    onOpenRecap?.({ kind: 'month', month: addMonths(getCurrentYearMonth(), -1) });
                } else if (command.id === 'action-recap-year') {
                    // January looks back at the year that just ended.
                    onOpenRecap?.({ kind: 'year', year: Number(addMonths(getCurrentYearMonth(), -1).slice(0, 4)) });
                } else {
                    command.action();
                }
                break;
            default:
                command.action();
        }
        onClose();
    }, [onNavigate, onReconcile, onAddItem, onAddSplitExpense, onOpenRecap, onClose, router, appContext]);

    // Handle keyboard navigation
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (!isOpen) return;

            switch (e.key) {
                case 'ArrowDown':
                    e.preventDefault();
                    setSelectedIndex(i => Math.min(i + 1, filteredCommands.length - 1));
                    break;
                case 'ArrowUp':
                    e.preventDefault();
                    setSelectedIndex(i => Math.max(i - 1, 0));
                    break;
                case 'Enter':
                    e.preventDefault();
                    if (filteredCommands[selectedIndex]) {
                        executeCommand(filteredCommands[selectedIndex]);
                    }
                    break;
                case 'Escape':
                    e.preventDefault();
                    onClose();
                    break;
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, filteredCommands, selectedIndex, onClose, executeCommand]);

    // Focus input when opened (reset transient palette state on open).
    useEffect(() => {
        if (isOpen) {
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setQuery('');
            setFound(NOTHING_FOUND);
            setSelectedIndex(0);
            setTimeout(() => inputRef.current?.focus(), 50);
        }
    }, [isOpen]);

    // Reset selection when filtered results change
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSelectedIndex(0);
    }, [query]);

    const getTypeColor = (type: CommandType) => {
        switch (type) {
            case 'navigate': return isDark ? 'text-accent-400' : 'text-accent-600';
            case 'add': return isDark ? 'text-green-400' : 'text-green-600';
            case 'reconcile': return isDark ? 'text-purple-400' : 'text-purple-600';
            default: return 'text-muted-foreground';
        }
    };

    if (!isOpen) return null;

    return (
        <>
            {/* Backdrop */}
            <div
                data-slot="modal-backdrop" className="animate-fade-in ui-backdrop ui-palette-backdrop"
                onClick={onClose}
            />

            {/* Palette — the outer div only positions (its -translate-x-1/2 must not be
                clobbered by the entrance animation's transform); the inner div carries
                the visual shell and the scale-fade entrance. Close stays instant. */}
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Command palette"
                className="fixed top-[8%] sm:top-[20%] left-1/2 -translate-x-1/2 z-50 w-[95vw] sm:w-full max-w-xl"
            >
            <div className="animate-scale-in rounded-3xl border border-border shadow-2xl overflow-hidden">
                {/* Search Input */}
                <div className="glass-chrome flex items-center gap-3 px-4 py-3 border-b border-border">
                    <MdSearch className={'text-muted-foreground'} />
                    <InputText
                        ref={inputRef}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Find anything, or type what to do"
                        aria-label="Search"
                        role="combobox"
                        aria-expanded={filteredCommands.length > 0}
                        aria-controls="command-palette-listbox"
                        aria-activedescendant={filteredCommands[selectedIndex] ? `command-option-${filteredCommands[selectedIndex].id}` : undefined}
                        aria-autocomplete="list"
                        className="flex-1 border-none shadow-none p-0 focus:ring-0"
                        style={{ background: 'transparent' }}
                    />
                    <kbd className={`px-2 py-0.5 text-xs rounded ${isDark ? 'bg-card text-muted-foreground' : 'bg-muted text-muted-foreground'
                        }`}>
                        ESC
                    </kbd>
                </div>

                {/* Results */}
                <div id="command-palette-listbox" role="listbox" aria-label="Commands" className="max-h-80 overflow-y-auto bg-card p-2">
                    {filteredCommands.length === 0 ? (
                        <div role="status" aria-live="polite" className="px-4 py-8 text-center text-muted-foreground">
                            <p>{searching ? 'Searching…' : found.failed ? "Couldn't search your data. Check your connection." : `Nothing called “${searchText}”`}</p>
                        </div>
                    ) : (
                        filteredCommands.map((command, index) => (
                            <Fragment key={command.id}>
                            {index === matchingCommands.length && (
                                <p role="presentation" className="px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground">In your data</p>
                            )}
                            <button
                                type="button"
                                id={`command-option-${command.id}`}
                                role="option"
                                aria-selected={index === selectedIndex}
                                onClick={() => executeCommand(command)}
                                className={`w-full min-h-11 rounded-xl flex items-center gap-3 px-3 py-2.5 text-left transition-colors duration-(--motion-fast) ${index === selectedIndex
                                    ? 'bg-accent text-accent-foreground active:bg-accent'
                                    : 'hover:bg-muted active:bg-accent'
                                    }`}
                            >
                                <span className={getTypeColor(command.type)}>{command.icon}</span>
                                <div className="flex-1 min-w-0">
                                    <div className={'text-foreground'}>
                                        {command.label}
                                    </div>
                                    {command.description && (
                                        <div className="text-sm truncate text-muted-foreground">
                                            {command.description}
                                        </div>
                                    )}
                                </div>
                                {command.shortcut && (
                                    <kbd className={`px-2 py-0.5 text-xs rounded ${isDark ? 'bg-card text-muted-foreground' : 'bg-muted text-muted-foreground'
                                        }`}>
                                        {command.shortcut}
                                    </kbd>
                                )}
                            </button>
                            </Fragment>
                        ))
                    )}
                </div>

                {/* Footer Hint */}
                <div className="bg-card px-4 py-3 border-t text-xs border-border text-muted-foreground">
                    Try “add 12,50 lunch feb”, or the name of a shop, goal or bill.
                </div>
            </div>
            </div>
        </>
    );
}

// Hook for keyboard shortcuts
export function useCommandPalette(shortcuts?: {
    onReconcile?: () => void;
    onAddIncome?: () => void;
    onAddExpense?: () => void;
}) {
    const [isOpen, setIsOpen] = useState(false);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || !['k', 'm', 'i', 'e'].includes(e.key)) return;
            const target = e.target as HTMLElement;
            const isInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
            if (isInput && e.key !== 'k') return;
            e.preventDefault();
            // Keep global actions from replacing a draft or bypassing a confirmation.
            // The palette itself is not a Base UI dialog, so its toggle still works.
            if (document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')) return;
            switch (e.key) {
                case 'k': setIsOpen(prev => !prev); break;
                case 'm': shortcuts?.onReconcile?.(); break;
                case 'i': shortcuts?.onAddIncome?.(); break;
                case 'e': shortcuts?.onAddExpense?.(); break;
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [shortcuts]);

    return {
        isOpen,
        open: () => setIsOpen(true),
        close: () => setIsOpen(false),
        toggle: () => setIsOpen(prev => !prev),
    };
}
