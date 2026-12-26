'use client';

import { Fragment, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DialogPrimitive } from '@/components/ui/dialog';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { InputText } from '@/components/ui/input-text';
import { MdHome, MdSpaceDashboard, MdSettings, MdSync, MdAddCircle, MdRemoveCircle, MdSearch, MdHouse, MdLuggage, MdAccountBalance, MdGroups, MdInsights, MdFlag, MdFlightTakeoff, MdVisibility, MdVisibilityOff, MdExplore, MdAutoAwesome } from 'react-icons/md';
import { useTheme } from '@/components/providers/theme-provider';
import { useAppContext } from '@/components/layout/app-layout';
import { searchEverything, type SearchResult } from '@/lib/actions/search';
import { searchResultHref } from '@/lib/line-links';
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
type PaletteCommand = Command & { result?: SearchResult };

interface SearchPage {
    query: string;
    revision: number;
    results: SearchResult[];
    failed: boolean;
    partial: boolean;
}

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

export function CommandPalette(props: CommandPaletteProps) {
    return (
        <DialogPrimitive.Root open={props.isOpen} onOpenChange={open => { if (!open) props.onClose(); }}>
            <DialogPrimitive.Portal>
                <DialogPrimitive.Backdrop data-slot="modal-backdrop" className="ui-backdrop ui-palette-backdrop" />
                <PaletteContent {...props} />
            </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
    );
}

function PaletteContent({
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
    const popupRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [found, setFound] = useState<SearchPage | null>(null);
    const [revision, setRevision] = useState(0);
    const inFlight = useRef<Promise<void> | null>(null);
    const searchText = query.trim();
    const searchable = searchText.length >= 2 && searchText.length <= 100;
    const refresh = () => setRevision(value => value + 1);
    useDataRefresh(() => { if (isOpen && searchable) refresh(); });
    useEffect(() => {
        if (!isOpen || !searchable) return;
        let current = true;
        const timer = setTimeout(async () => {
            // Server actions already in progress cannot be cancelled. Only the
            // latest debounced term should follow one that's still running.
            if (inFlight.current) await inFlight.current;
            if (!current) return;
            const job = searchEverything(searchText).catch(() => null).then(res => {
                if (current) setFound({
                    query: searchText, revision, results: res?.data ?? [],
                    failed: !res?.success, partial: !!res?.partial,
                });
            });
            inFlight.current = job;
            await job;
            if (inFlight.current === job) inFlight.current = null;
        }, SEARCH_DELAY_MS);
        return () => { current = false; clearTimeout(timer); };
    }, [isOpen, searchText, searchable, revision]);
    const page = searchable && found?.query === searchText && found.revision === revision ? found : null;
    const searching = searchable && !page;

    // Keep the search field and the scrollable choices above the phone keyboard.
    useEffect(() => {
        const viewport = window.visualViewport;
        if (!viewport || !isOpen) return;
        const resize = () => {
            popupRef.current?.style.setProperty('--palette-height', `${viewport.height}px`);
            popupRef.current?.style.setProperty('--palette-offset', `${viewport.offsetTop}px`);
        };
        resize();
        viewport.addEventListener('resize', resize);
        viewport.addEventListener('scroll', resize);
        return () => {
            viewport.removeEventListener('resize', resize);
            viewport.removeEventListener('scroll', resize);
        };
    }, [isOpen]);

    const allCommands = useMemo(() => {
        const actions = ACTION_COMMANDS.map(command => {
            if (command.id !== 'action-demo-mode' || !appContext?.demoMode) return command;
            return {
                ...command, label: 'Exit demo mode (show amounts)', description: 'Show monetary values on this device',
                icon: <MdVisibility />, keywords: ['demo', 'show', 'unmask', 'amounts', 'privacy', 'reveal'],
            };
        });
        return [...actions, ...NAVIGATION_COMMANDS];
    }, [appContext?.demoMode]);

    // Commands that match the text
    const matchingCommands = useMemo(() => {
        if (!query.trim()) return allCommands;

        const lowerQuery = query.trim().toLowerCase();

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

    // Never let an earlier query supply a clickable or keyboard-selected hit.
    const filteredCommands = useMemo<PaletteCommand[]>(() => {
        if (!isOpen) return [];
        if (!page) return matchingCommands;
        const dataCommands: PaletteCommand[] = page.results.map((r) => ({
            id: r.key,
            label: r.title,
            description: r.kind,
            result: r,
            type: 'search' as CommandType,
            icon: <MdSearch />,
            action: () => {
                if (r.href) {
                    const href = searchResultHref(r.href, new URL(window.location.href));
                    if (href.startsWith('/split/') && /[?&]expense=/.test(href)) router.push(href, { scroll: false });
                    else router.push(href);
                } else if (r.drawer) appContext?.openDrawer({ mode: 'edit', ...r.drawer });
            },
        }));
        return [...matchingCommands, ...dataCommands];
    }, [isOpen, matchingCommands, page, router, appContext]);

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

    // Keep selection attached to an identity. A shared edit can move a result
    // while the query stays the same, or remove it altogether.
    const selectedIndex = selectedId === null ? 0 : filteredCommands.findIndex(command => command.id === selectedId);
    const selected = filteredCommands[selectedIndex];
    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        if (selectedIndex <= 0) list.scrollTop = 0;
        else list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }, [selectedIndex, selected?.id]);

    const problem = page?.failed ? "Couldn't search your data." : page?.partial ? 'Some results may be missing.' : null;
    const status = problem ?? (searching ? 'Searching…'
        : searchText.length > 100 ? 'Use up to 100 characters to search your data.'
        : !filteredCommands.length ? searchText.length < 2 ? 'Type at least two characters to search your data.' : 'No matches found.'
        : null);

    const getTypeColor = (type: CommandType) => {
        switch (type) {
            case 'navigate': return isDark ? 'text-accent-400' : 'text-accent-600';
            case 'add': return isDark ? 'text-green-400' : 'text-green-600';
            case 'reconcile': return isDark ? 'text-purple-400' : 'text-purple-600';
            default: return 'text-muted-foreground';
        }
    };

    return (
        <DialogPrimitive.Popup
            ref={popupRef}
            initialFocus={inputRef}
            aria-label="Command palette"
            aria-describedby={undefined}
            data-slot="command-palette"
            className="ui-command-palette outline-none"
        >
            <div className="animate-scale-in flex min-h-0 flex-col overflow-hidden rounded-3xl border border-border shadow-2xl">
                <div className="glass-chrome flex shrink-0 items-center gap-3 border-b border-border py-2 pl-4 pr-2">
                    <MdSearch aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                    <InputText
                        ref={inputRef}
                        value={query}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setSelectedId(null);
                            refresh();
                        }}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
                            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                event.preventDefault();
                                const next = event.key === 'ArrowDown' ? selectedIndex + 1 : selectedIndex - 1;
                                const index = Math.max(0, Math.min(next, filteredCommands.length - 1));
                                setSelectedId(filteredCommands[index]?.id ?? null);
                            } else if (event.key === 'Enter') {
                                event.preventDefault();
                                if (selected) executeCommand(selected);
                            }
                        }}
                        placeholder="Search or type a command"
                        aria-label="Search"
                        role="combobox"
                        aria-expanded={filteredCommands.length > 0}
                        aria-controls="command-palette-listbox"
                        aria-activedescendant={selected ? `command-option-${selected.id}` : undefined}
                        aria-autocomplete="list"
                        className="flex-1 border-none bg-transparent p-0 shadow-none focus:ring-0"
                    />
                    <DialogPrimitive.Close render={<Button
                        variant="ghost" aria-label="Close search" icon={<X />}
                        className="min-h-12 min-w-12 shrink-0 [&>span>svg]:size-5"
                    />} />
                </div>
                <div ref={listRef} id="command-palette-listbox" role="listbox" aria-label="Commands" tabIndex={-1}
                    aria-busy={searching} className="min-h-0 max-h-80 overflow-y-auto overscroll-contain bg-card p-2 empty:p-0">
                    {filteredCommands.map((command, index) => (
                        <Fragment key={command.id}>
                            {index === matchingCommands.length && (
                                <p role="presentation" className="px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground">In your data</p>
                            )}
                            <button
                                type="button"
                                id={`command-option-${command.id}`}
                                role="option"
                                tabIndex={-1}
                                aria-selected={index === selectedIndex}
                                onClick={() => executeCommand(command)}
                                className={`w-full min-h-11 rounded-xl flex items-center gap-3 px-3 py-2.5 text-left transition-colors duration-(--motion-fast) ${index === selectedIndex
                                    ? 'bg-accent text-accent-foreground active:bg-accent'
                                    : 'hover:bg-muted active:bg-accent'
                                    }`}
                            >
                                <span aria-hidden className={getTypeColor(command.type)}>{command.icon}</span>
                                <div className="flex-1 min-w-0">
                                    <div className="text-foreground wrap-anywhere">{command.label}</div>
                                    {command.description && (
                                        <div className="text-sm wrap-anywhere text-muted-foreground">{command.description}</div>
                                    )}
                                </div>
                                {command.result && (command.result.amount !== undefined || command.result.date) && (
                                    <div className="max-w-[46%] shrink-0 text-right tabular-nums">
                                        {command.result.amount !== undefined && command.result.currency && (
                                            <div className="text-sm font-semibold wrap-anywhere text-foreground">
                                                {formatCurrency(command.result.amount, command.result.currency)}
                                            </div>
                                        )}
                                        {command.result.date && (
                                            <div className="text-sm text-muted-foreground">{formatDate(command.result.date)}</div>
                                        )}
                                    </div>
                                )}
                                {command.shortcut && (
                                    <kbd className={`hidden sm:inline-block px-2 py-0.5 text-xs rounded ${isDark ? 'bg-card text-muted-foreground' : 'bg-muted text-muted-foreground'}`}>
                                        {command.shortcut}
                                    </kbd>
                                )}
                            </button>
                        </Fragment>
                    ))}
                </div>
                <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-t border-border bg-card px-4 py-1 text-sm text-muted-foreground">
                    <div role="status" aria-live="polite">
                        {status ?? (page?.results.length
                            ? `Showing ${page.results.length} ${page.results.length === 1 ? 'match' : 'matches'} from your data`
                            : 'Try “add 12,50 lunch feb”, or a shop, goal or bill.')}
                    </div>
                    {problem && <Button variant="outline" label="Retry" onClick={() => {
                        inputRef.current?.focus();
                        refresh();
                    }} />}
                </div>
            </div>
        </DialogPrimitive.Popup>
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
            const dialog = document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]');
            if (dialog && (dialog.getAttribute('data-slot') !== 'command-palette' || e.key !== 'k')) return;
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
