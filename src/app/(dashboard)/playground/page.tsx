'use client';

import { PageHeader, ControlGroup } from '@/components/ui/page-header';

import { Suspense, useState, useMemo, useEffect, useCallback, useRef, useId } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { AlertBanner } from '@/components/ui/alert-banner';
import { EmptyState } from '@/components/ui/empty-state';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { ScenarioResults } from '@/components/playground/scenario-results';
import { replaceUrlParam } from '@/lib/hooks/use-url-param';
import { useSearchParams } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Dropdown } from '@/components/ui/dropdown';
import { InputNumber } from '@/components/ui/input-number';
import { InputText } from '@/components/ui/input-text';
import { SelectButton } from '@/components/ui/select-button';
import { Tag } from '@/components/ui/tag';
import { ApplyChanges } from '@/components/playground/apply-changes';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { DelayedSpinner } from '@/components/ui/delayed-loading';
import { formatCurrency, formatYearMonth } from '@/lib/constants';
import { getScenarioItems, runScenarioProjection, type ScenarioItems, type ScenarioResult } from '@/lib/actions/scenario';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import type { GoalShift } from '@/lib/goal-impact';
import { getMonthsBetween } from '@/lib/projection';
import type { ScenarioModification } from '@/lib/scenario-utils';
import type { Currency, FinancialAccount, RecurringItem, PlannedItem } from '@/types';
import { MdPlayArrow, MdRefresh, MdClose, MdPlaylistAdd } from 'react-icons/md';

type ScenarioTemplate = 'raise' | 'add-expense' | 'extra-savings' | 'cancel-item' | 'change-amount';

const TEMPLATES: { label: string; value: ScenarioTemplate; description: string }[] = [
    { label: 'Get a raise', value: 'raise', description: 'Add extra take-home income' },
    { label: 'Add an expense', value: 'add-expense', description: 'Try a one-off or recurring cost' },
    { label: 'Start saving', value: 'extra-savings', description: 'Set money aside as an expense. No transfer is made.' },
    { label: 'Cancel something', value: 'cancel-item', description: 'End a bill or remove a future item' },
    { label: 'Change an amount', value: 'change-amount', description: 'A higher rent, a cheaper phone plan…' },
];

// Templates that target an EXISTING item instead of the add-a-new-item form.
const ITEM_PICKER_TEMPLATES: ScenarioTemplate[] = ['cancel-item', 'change-amount'];

type ScenarioFrequency = 'monthly' | 'quarterly' | 'yearly' | 'once';

function monthToYearMonth(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

const NO_ITEMS: ScenarioItems = { recurring: [], planned: [], salaryByItemId: {} };

/** "May 2027 → March 2027, 2 months sooner" */
function describeShift({ before, after }: GoalShift): string {
    if (!before) return `now reached in ${formatYearMonth(after!)}; without the change, not within the forecast`;
    if (!after) return `no longer reached within the forecast; it was ${formatYearMonth(before)}`;
    const months = getMonthsBetween(before, after);
    const by = `${Math.abs(months)} ${Math.abs(months) === 1 ? 'month' : 'months'} ${months < 0 ? 'sooner' : 'later'}`;
    return `${formatYearMonth(before)} → ${formatYearMonth(after)}, ${by}`;
}
const isBetter = ({ before, after }: GoalShift) => after !== null && (before === null || after < before);

export default function PlaygroundPage() {
    return (
        <Suspense fallback={null}>
            <PlaygroundPageInner />
        </Suspense>
    );
}

type RecentRun = Pick<ScenarioResult, 'accountName' | 'currency' | 'summary'> & {
    start: string;
    end: string;
    mods: ScenarioModification[];
};

function changeLabel(m: ScenarioModification, currency: Currency): string {
    if (m.type === 'remove-item') return `Cancel ${m.name ?? 'item'}`;
    if (m.type === 'modify-amount') return `${m.name ?? 'item'} → ${formatCurrency(m.newAmount!, currency)}`;
    const sign = m.type === 'add-income' ? '+' : '−';
    const when = m.isOneOff ? formatYearMonth(m.scheduledDate!) : m.frequency;
    return `${m.name} ${sign}${formatCurrency(m.amount!, currency)} · ${when}`;
}

function PlaygroundPageInner() {
    const params = useSearchParams();
    const app = useAppContext();
    const [history, setHistory] = useState<RecentRun[]>([]);
    const accounts = (app?.accounts ?? []).filter((a) => !a.isArchived);
    const linked = params.get('account');
    const [initialAccount] = useState(app?.selectedAccountId);
    const preferred = linked || initialAccount;
    const account = accounts.find((a) => a.id === preferred) ?? accounts[0];
    const linkedCancel = linked && account?.id !== linked ? null : params.get('cancel');

    return (
        <div className="space-y-4 lg:space-y-6 max-w-360 mx-auto py-4 lg:py-8">
            {!account && <PageHeader title="What If?" />}
            {app?.accountsFailed && (
                <AlertBanner severity="error" action={{ label: 'Retry', onClick: () => void app.reloadAccounts() }}>
                    Couldn’t load your accounts.
                </AlertBanner>
            )}
            {account ? (
                <ScenarioEditor
                    key={JSON.stringify([account.id, account.currency, linkedCancel])}
                    accounts={accounts} selectedAccount={account} linkedCancel={linkedCancel}
                    unavailable={!!linked && linked !== account.id}
                    onRun={(run) => setHistory((h) => [run, ...h].slice(0, 5))}
                />
            ) : !app?.accountsLoaded ? <DelayedSpinner /> : !app.accountsFailed && (
                <EmptyState title="Choose a starting balance" body="Create an account to try changes against its cashflow."
                    action={{ label: 'Add account', onClick: () => app.openDrawer({ mode: 'create', entityType: 'account' }) }} />
            )}
            {history.length > 1 && (
                <section aria-label="Recent runs">
                    <Card>
                        <h2 className="font-semibold mb-3">Recent runs</h2>
                        <ol className="divide-y divide-border">
                            {history.map((h, i) => {
                                const delta = Math.abs(h.summary.difference) < 0.005 ? 0 : h.summary.difference;
                                return (
                                    <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm wrap-anywhere">
                                        <div className="min-w-0 flex-auto basis-52">
                                            <p className="font-medium">
                                                {i === 0 && <Tag value="Latest" severity="info" className="mr-2" />}
                                                {h.accountName} · {h.currency}
                                            </p>
                                            <p className="text-muted-foreground">{formatYearMonth(h.start)} – {formatYearMonth(h.end)}</p>
                                            {h.mods.map((mod) => <p key={mod.changeId}>{changeLabel(mod, h.currency)}</p>)}
                                        </div>
                                        <div className="sm:text-right">
                                            <p className="text-xs text-muted-foreground">End difference</p>
                                            <p className="font-semibold tabular-nums">{delta > 0 ? '+' : ''}{formatCurrency(delta, h.currency)}</p>
                                        </div>
                                    </li>
                                );
                            })}
                        </ol>
                    </Card>
                </section>
            )}
        </div>
    );
}

function ScenarioEditor({ accounts, selectedAccount, linkedCancel, unavailable, onRun }: {
    accounts: FinancialAccount[];
    selectedAccount: FinancialAccount;
    linkedCancel: string | null;
    unavailable: boolean;
    onRun: (run: RecentRun) => void;
}) {
    const demoMasked = useAppContext()?.demoMasked ?? false;
    const fieldId = useId();
    const { id: selectedAccountId, currency } = selectedAccount;
    const [selectedTemplate, setSelectedTemplate] = useState<ScenarioTemplate>(linkedCancel ? 'cancel-item' : 'raise');
    const [isRunning, setIsRunning] = useState(false);
    const toast = useToast();

    const isItemPicker = ITEM_PICKER_TEMPLATES.includes(selectedTemplate);

    // Add-a-new-item form inputs
    const [scenarioName, setScenarioName] = useState('');
    const [scenarioAmount, setScenarioAmount] = useState<number>(0);
    const [scenarioFrequency, setScenarioFrequency] = useState<ScenarioFrequency>('monthly');
    // One-off month picker (used only when frequency === 'once'); defaults to now.
    const [scenarioMonth, setScenarioMonth] = useState<Date>(() => new Date());

    // Existing-item picker inputs
    const [pickerItems, setPickerItems] = useState<ScenarioItems>(NO_ITEMS);
    const [itemsFailed, setItemsFailed] = useState(false);
    const [selectedItemId, setSelectedItemId] = useState<string | null>(linkedCancel);
    const [changeAmountValue, setChangeAmountValue] = useState<number>(0);

    // Staged modifications — runScenarioProjection takes an array, so you can
    // stack 2–3 changes ("raise + new car payment") before running.
    const [mods, setMods] = useState<ScenarioModification[]>([]);
    const [result, setResult] = useState<ScenarioResult | null>(null);
    const [applying, setApplying] = useState(false);
    const [notice, setNotice] = useState('');
    const [loaded, setLoaded] = useState(false);
    const runRequest = useRef(0);
    const results = useRef<HTMLDivElement>(null);
    const runButton = useRef<HTMLButtonElement>(null);

    const invalidate = (message = '') => {
        ++runRequest.current;
        setIsRunning(false);
        setResult(null);
        setNotice(message);
    };
    useEffect(() => {
        if (result) results.current?.focus();
    }, [result]);

    // The account's real items: to pick from, and to apply changes to.
    const pickerRequestId = useRef(0);
    const loadPickerItems = useCallback(async () => {
        if (!selectedAccountId) return;
        const requestId = ++pickerRequestId.current;
        const res = await getScenarioItems(selectedAccountId).catch(() => null);
        if (requestId !== pickerRequestId.current) return;
        // A failed refetch keeps the list the user is picking from.
        if (res?.success && res.data) setPickerItems(res.data);
        setLoaded(true);
        setItemsFailed(!res?.success || !res.data);
        return res?.success ? res.data : undefined;
    }, [selectedAccountId]);
    const cancelRequests = useCallback(() => {
        ++pickerRequestId.current;
        ++runRequest.current;
        // Next's Activity can hide this view during a request and restore its state.
        setIsRunning(false);
    }, []);
    useEffect(() => {
        let active = true;
        queueMicrotask(() => { if (active) void loadPickerItems(); });
        return () => { active = false; cancelRequests(); };
    }, [cancelRequests, loadPickerItems]);
    useDataRefresh(async () => {
        // Our own save can also arrive as a later server notification. It must
        // not discard a new run already calculated against that revision.
        const request = runRequest.current;
        const latest = await loadPickerItems();
        if (!applying && result && latest && request === runRequest.current &&
            (latest.revision !== result.revision || latest.month !== result.month)) {
            invalidate('Your plan has changed. Run the scenario again to compare it with the latest plan.');
        }
    });

    const selectAccount = (id: string) => {
        if (applying || id === selectedAccountId) return;
        const switchAccount = () => {
            invalidate();
            replaceUrlParam('cancel', '', '');
            replaceUrlParam('account', id, '');
        };
        if (mods.length || scenarioName.trim() || scenarioAmount || selectedItemId || changeAmountValue) {
            confirmDialog({
                header: 'Switch accounts?',
                message: 'Switching clears the changes you are trying on this account. Recent runs stay available.',
                acceptLabel: 'Switch account', defaultFocus: 'reject', accept: switchAccount,
            });
        } else switchAccount();
    };

    // Flat lookup + grouped dropdown options for the item picker.
    const itemById = useMemo(() => {
        const map = new Map<string, RecurringItem | PlannedItem>();
        pickerItems.recurring.forEach((r) => map.set(r.id, r));
        pickerItems.planned.forEach((p) => map.set(p.id, p));
        return map;
    }, [pickerItems]);

    const itemGroups = useMemo(() => {
        const groups: { label: string; items: { label: string; value: string }[] }[] = [];
        if (pickerItems.recurring.length > 0) {
            groups.push({
                label: 'Recurring',
                items: pickerItems.recurring.map((r) => ({
                    label: `${r.name} — ${formatCurrency(r.amount, currency)} / ${r.frequency}`,
                    value: r.id,
                })),
            });
        }
        for (const kind of ['repeating', 'one-off'] as const) {
            const planned = pickerItems.planned.filter((item) => item.kind === kind);
            if (planned.length) groups.push({
                label: kind === 'repeating' ? 'Repeating plans' : 'One-off',
                items: planned.map((p) => ({
                    label: `${p.name} — ${formatCurrency(p.amount, currency)} · ${p.kind === 'repeating' ? p.frequency : formatYearMonth(p.scheduledDate!)}`,
                    value: p.id,
                })),
            });
        }
        return groups;
        // demoMasked: formatCurrency reads the global demo mask, so the labels
        // must be rebuilt when demo mode toggles (docs/features.md §10).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pickerItems, currency, demoMasked]);

    const buildFormMod = (): ScenarioModification | null => {
        if (selectedTemplate === 'cancel-item') {
            if (!selectedItemId || !itemById.has(selectedItemId)) return null;
            return { type: 'remove-item', itemId: selectedItemId, name: itemById.get(selectedItemId)?.name };
        }
        if (selectedTemplate === 'change-amount') {
            if (!selectedItemId || !itemById.has(selectedItemId) || !changeAmountValue) return null;
            return {
                type: 'modify-amount',
                itemId: selectedItemId,
                newAmount: changeAmountValue,
                name: itemById.get(selectedItemId)?.name,
            };
        }
        if (!scenarioAmount) return null;
        // Saving is an expense to yourself.
        const modType = selectedTemplate === 'raise' ? 'add-income' : 'add-expense';
        const base: ScenarioModification = {
            type: modType,
            name: scenarioName.trim() || TEMPLATES.find(t => t.value === selectedTemplate)?.label || 'Scenario',
            amount: scenarioAmount,
        };
        if (scenarioFrequency === 'once') {
            return { ...base, isOneOff: true, scheduledDate: monthToYearMonth(scenarioMonth) };
        }
        return { ...base, frequency: scenarioFrequency };
    };

    const resetFormInputs = () => {
        setScenarioAmount(0);
        setScenarioName('');
        setSelectedItemId(null);
        setChangeAmountValue(0);
    };

    const pendingMod = buildFormMod();
    const duplicate = pendingMod?.itemId && mods.some((m) => m.itemId === pendingMod.itemId);
    const incomplete = !pendingMod && (isItemPicker ? !!(selectedItemId || changeAmountValue) : !!scenarioName.trim());

    const handleStage = () => {
        if (!pendingMod || duplicate || applying) return;
        invalidate();
        setMods((m) => [...m, { ...pendingMod, changeId: uuidv4() }]);
        resetFormInputs();
    };

    const handleRun = async () => {
        if (applying || isRunning || duplicate || incomplete) return;
        const toRun = pendingMod ? [...mods, { ...pendingMod, changeId: uuidv4() }] : mods;
        if (!toRun.length) return;
        if (pendingMod) {
            setMods(toRun);
            resetFormInputs();
        }
        invalidate();
        const request = runRequest.current;
        setIsRunning(true);
        const res = await runScenarioProjection(selectedAccountId, toRun).catch(() => null);
        if (request !== runRequest.current) return;
        setIsRunning(false);
        const run = res?.data;
        if (!res?.success || !run || run.accountId !== selectedAccountId || run.currency !== currency) {
            toast.error("Couldn't run this scenario", res?.error ?? (run
                ? 'This account has changed. Check its currency before trying again.'
                : 'Check your connection. Your changes are still here.'));
            return;
        }
        const reviewed = run.changes.map((c) => c.mod);
        setMods(reviewed);
        setResult(run);
        onRun({
            accountName: run.accountName, currency, summary: run.summary, mods: reviewed,
            start: run.current[0].yearMonth, end: run.current[run.current.length - 1].yearMonth,
        });
    };

    const handleReset = () => {
        invalidate();
        resetFormInputs();
        setScenarioMonth(new Date());
        setScenarioFrequency('monthly');
        setMods([]);
    };

    const chipClass = (m: ScenarioModification): string => {
        if (m.type === 'add-income') return 'border-green-300 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300';
        if (m.type === 'modify-amount') return 'border-blue-300 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-300';
        return 'border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300';
    };

    return (
        <>
            <PageHeader title="What If?" description="Try changes to your cashflow. Nothing is saved until you confirm it.">
                {accounts.length > 1 ? (
                    <Dropdown
                        value={selectedAccountId}
                        options={accounts.map((a) => ({ label: `${a.name} · ${a.currency}`, value: a.id }))}
                        onChange={(e) => { if (e.value) selectAccount(e.value); }}
                        aria-label="Account" disabled={applying} className="w-full md:w-64"
                        placeholder="Select account"
                    />
                ) : <p className="wrap-anywhere text-sm font-medium">{selectedAccount.name} · {currency}</p>}
            </PageHeader>
            {unavailable && <AlertBanner severity="warn">The linked account is unavailable. Showing {selectedAccount.name}.</AlertBanner>}
            <fieldset disabled={applying} className="min-w-0 space-y-4 lg:space-y-6">
                {/* Scenario templates */}
                <ControlGroup className="grid grid-cols-2 items-stretch lg:grid-cols-5 gap-2" aria-label="Scenario templates">
                    {TEMPLATES.map(template => (
                        <button
                            key={template.value}
                            type="button"
                            aria-pressed={selectedTemplate === template.value}
                            onClick={() => {
                                if (selectedTemplate === template.value) return;
                                invalidate();
                                resetFormInputs();
                                setSelectedTemplate(template.value);
                            }}
                            className={`min-h-11 rounded-lg border-2 p-2 text-left last:col-span-2 md:p-3 lg:last:col-span-1 transition-colors ${selectedTemplate === template.value
                                ? 'border-accent-500 bg-accent-50 dark:bg-accent-400/15'
                                : 'border-border hover:border-input'
                                }`}
                        >
                            <p className="text-sm md:text-base font-semibold text-foreground">
                                {template.label}
                            </p>
                            <p className="hidden md:block text-sm mt-1 text-muted-foreground">
                                {template.description}
                            </p>
                        </button>
                    ))}
                </ControlGroup>

                {/* Input form */}
                <Card>
                    <div className="space-y-4">
                        <h2 className="text-lg font-semibold text-foreground">
                            {TEMPLATES.find(t => t.value === selectedTemplate)?.label}
                        </h2>
                        <p className="md:hidden -mt-2 text-sm text-muted-foreground">
                            {TEMPLATES.find(t => t.value === selectedTemplate)?.description}
                        </p>

                        {isItemPicker ? (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label htmlFor={`${fieldId}-item`} className="block text-sm font-medium mb-1 text-foreground">
                                        Which item?
                                    </label>
                                    <Dropdown
                                        inputId={`${fieldId}-item`}
                                        value={selectedItemId}
                                        options={itemGroups}
                                        optionGroupLabel="label"
                                        optionGroupChildren="items"
                                        optionLabel="label"
                                        optionValue="value"
                                        onChange={(e) => { invalidate(); setSelectedItemId(e.value); }}
                                        placeholder={!loaded ? 'Loading items…' : itemGroups.length > 0 ? 'Select an item' : itemsFailed ? "Couldn't load your items" : 'No items on this account'}
                                        disabled={itemGroups.length === 0}
                                        className="w-full"
                                        filter
                                    />
                                </div>
                                {selectedTemplate === 'change-amount' && (
                                    <div>
                                        <label htmlFor={`${fieldId}-new-amount`} className="block text-sm font-medium mb-1 text-foreground">
                                            New amount
                                        </label>
                                        <InputNumber
                                            inputId={`${fieldId}-new-amount`}
                                            value={changeAmountValue}
                                            onValueChange={e => { invalidate(); setChangeAmountValue(e.value ?? 0); }}
                                            mode="currency"
                                            currency={currency}
                                            locale="fi-FI"
                                            min={0}
                                            className="w-full"
                                        />
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div>
                                    <label htmlFor={`${fieldId}-name`} className="block text-sm font-medium mb-1 text-foreground">
                                        Name (optional)
                                    </label>
                                    <InputText
                                        id={`${fieldId}-name`}
                                        value={scenarioName}
                                        onChange={e => { invalidate(); setScenarioName(e.target.value); }}
                                        placeholder={selectedTemplate === 'raise' ? 'e.g. Pay increase' : 'e.g. Gym membership'}
                                        className="w-full"
                                    />
                                </div>
                                <div>
                                    <label htmlFor={`${fieldId}-amount`} className="block text-sm font-medium mb-1 text-foreground">
                                        Amount
                                    </label>
                                    <InputNumber
                                        inputId={`${fieldId}-amount`}
                                        value={scenarioAmount}
                                        onValueChange={e => { invalidate(); setScenarioAmount(e.value ?? 0); }}
                                        mode="currency"
                                        currency={currency}
                                        locale="fi-FI"
                                        min={0}
                                        className="w-full"
                                    />
                                </div>
                                <div>
                                    <span id={`${fieldId}-frequency`} className="block text-sm font-medium mb-1 text-foreground">
                                        Frequency
                                    </span>
                                    <SelectButton
                                        aria-labelledby={`${fieldId}-frequency`}
                                        value={scenarioFrequency}
                                        options={[
                                            { label: 'Monthly', value: 'monthly' },
                                            { label: 'Quarterly', value: 'quarterly' },
                                            { label: 'Yearly', value: 'yearly' },
                                            { label: 'Once', value: 'once' },
                                        ]}
                                        onChange={e => { if (e.value) { invalidate(); setScenarioFrequency(e.value); } }}
                                        className="w-full"
                                    />
                                    {scenarioFrequency === 'once' && (
                                        <Calendar
                                            value={scenarioMonth}
                                            onChange={(e) => { if (e.value) { invalidate(); setScenarioMonth(e.value as Date); } }}
                                            view="month"
                                            dateFormat="mm/yy"
                                            minDate={new Date()}
                                            className="w-full mt-2"
                                            placeholder="Which month?"
                                            ariaLabel="Which month?"
                                        />
                                    )}
                                </div>
                            </div>
                        )}

                        {isItemPicker && itemsFailed && (
                            <AlertBanner severity="error" action={{ label: 'Retry', onClick: () => void loadPickerItems() }}>
                                Couldn’t refresh the items for this account.
                            </AlertBanner>
                        )}
                        {isItemPicker && loaded && !itemsFailed && selectedItemId && !itemById.has(selectedItemId) && (
                            <AlertBanner severity="warn">That item is unavailable. Choose another item or reset the scenario.</AlertBanner>
                        )}
                        {duplicate && <AlertBanner severity="warn">This item already has a change. Remove the earlier change to replace it.</AlertBanner>}
                        {incomplete && mods.length > 0 && <p className="text-sm text-muted-foreground">Finish or clear the current change before running the scenario.</p>}
                        {selectedTemplate === 'change-amount' && <p className="text-sm text-muted-foreground">Changing a repeating amount affects the whole series. Individual overrides stay as entered.</p>}
                        {/* Staged changes — stack a few before running */}
                        {mods.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm text-muted-foreground">Scenario so far:</span>
                                {mods.map((m, i) => (
                                    <span
                                        key={m.changeId}
                                        className={`inline-flex max-w-full items-center gap-1.5 rounded-2xl pl-3 text-sm border ${chipClass(m)}`}
                                    >
                                        <span className="py-1.5 wrap-anywhere">{changeLabel(m, currency)}</span>
                                        <button
                                            type="button"
                                            aria-label={`Remove ${m.name ?? 'change'} from scenario`}
                                            className="flex size-11 shrink-0 items-center justify-center"
                                            onClick={() => { setMods((all) => all.filter((_, j) => j !== i)); invalidate(); }}
                                        >
                                            <MdClose size={14} />
                                        </button>
                                    </span>
                                ))}
                            </div>
                        )}

                        <ControlGroup aria-label="Scenario actions">
                            <Button
                                ref={runButton}
                                label="See what happens"
                                icon={<MdPlayArrow />}
                                onClick={handleRun}
                                loading={isRunning}
                                disabled={!!duplicate || incomplete || (mods.length === 0 && !pendingMod)}
                            />
                            <Button
                                label="Add another change"
                                icon={<MdPlaylistAdd />}
                                severity="secondary"
                                outlined
                                onClick={handleStage}
                                disabled={!pendingMod || !!duplicate}
                                tooltip="Stage this change, then set up the next one — run them together"
                                tooltipOptions={{ position: 'top', showOnDisabled: false }}
                            />
                            {(result || mods.length > 0 || incomplete || pendingMod) && (
                                <Button
                                    label="Reset"
                                    icon={<MdRefresh />}
                                    severity="secondary"
                                    text
                                    onClick={handleReset}
                                />
                            )}
                        </ControlGroup>
                    </div>
                </Card>

            </fieldset>
            <div role="status" className="empty:hidden text-sm text-muted-foreground">{notice}</div>
            {/* Results */}
            {isRunning && <DelayedSpinner className="flex items-center justify-center py-12" />}

            {result && !isRunning && (
                <div ref={results} tabIndex={-1} className="space-y-6 scroll-mt-24 outline-none">
                    {result.rematched.length > 0 && (
                        <AlertBanner severity="warn">
                            A paid item appears again in this month’s forecast after bank matching changed ({result.rematched.join(', ')}).
                            Check this month in Cashflow before saving.
                        </AlertBanner>
                    )}
                    <ScenarioResults result={result} />
                    {result.goalsFailed && <AlertBanner severity="warn">Couldn’t compare goal dates. The account forecast is still available.</AlertBanner>}
                    {result.goalShifts.length > 0 && (
                        <Card>
                            <h2 className="mb-2 font-semibold text-foreground">Your goals move</h2>
                            <ul className="space-y-1.5 text-sm">
                                {result.goalShifts.map((shift) => (
                                    <li key={shift.goalId}>
                                        <span className="font-medium">{shift.emoji ?? '🎯'} {shift.name}: </span>
                                        <span className={isBetter(shift) ? 'text-green-800 dark:text-green-400' : 'text-amber-700 dark:text-amber-400'}>{describeShift(shift)}</span>
                                    </li>
                                ))}
                            </ul>
                        </Card>
                    )}
                    <ApplyChanges
                        changes={result.changes}
                        accountName={result.accountName}
                        onBusyChange={setApplying}
                        onApplied={({ mod }) => {
                            setMods((all) => all.filter((m) => m.changeId !== mod.changeId));
                            invalidate(mods.length > 1 ? 'Saved. Run the remaining changes against your updated plan.' : 'Saved to your plan.');
                            requestAnimationFrame(() => runButton.current?.focus());
                        }}
                    />
                </div>
            )}
        </>
    );
}
