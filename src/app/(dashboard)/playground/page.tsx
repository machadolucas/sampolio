'use client';

import { PageHeader, ControlGroup } from '@/components/ui/page-header';

import { Suspense, useState, useMemo, useEffect, useCallback, useRef, useId } from 'react';
import dynamic from 'next/dynamic';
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
import { getCurrentYearMonth, getMonthsBetween } from '@/lib/projection';
import type { ScenarioModification } from '@/lib/scenario-utils';
import type { Currency, FinancialAccount, RecurringItem, PlannedItem } from '@/types';
import { MdPlayArrow, MdTrendingUp, MdRefresh, MdClose, MdPlaylistAdd } from 'react-icons/md';

// The comparison chart is a heavy ECharts bundle — code-split it (ssr:false;
// it's client-only) so it never bloats the playground's initial JS.
const ChartLoading = () => <div className="h-72 lg:h-96 rounded-lg bg-muted animate-pulse" />;
const ScenarioComparisonChart = dynamic(
    () => import('@/components/charts/scenario-comparison-chart').then((m) => m.ScenarioComparisonChart),
    { ssr: false, loading: ChartLoading },
);

type ScenarioTemplate = 'raise' | 'add-expense' | 'extra-savings' | 'cancel-item' | 'change-amount';

const TEMPLATES: { label: string; value: ScenarioTemplate; description: string }[] = [
    { label: 'Get a raise', value: 'raise', description: 'See the impact of earning more' },
    { label: 'Add an expense', value: 'add-expense', description: 'What if you add a new regular cost?' },
    { label: 'Start saving', value: 'extra-savings', description: 'Start putting aside money each month' },
    { label: 'Cancel something', value: 'cancel-item', description: 'What would you save without it?' },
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

function PlaygroundPageInner() {
    // "Try cancelling" on a subscription links here with the item to leave out.
    const searchParams = useSearchParams();
    const linkedAccount = searchParams.get('account');
    const linkedCancel = searchParams.get('cancel');
    const appContext = useAppContext();
    // Demo mode masks formatCurrency output; memoized labels must re-run when it flips.
    const demoMasked = appContext?.demoMasked ?? false;
    const fieldId = useId();
    const accounts = useMemo(() =>
        (appContext?.accounts || []).filter((a: FinancialAccount) => !a.isArchived),
        [appContext?.accounts]
    );

    const [selectedAccountId, setSelectedAccountId] = useState<string>(linkedAccount || accounts[0]?.id || '');
    // Accounts load async in AppLayout — on a direct page load the state above
    // initializes empty and (with a single account) no dropdown ever renders to
    // fix it, leaving Run permanently disabled. Backfill once accounts arrive.
    useEffect(() => {
        if (!selectedAccountId && accounts.length > 0) {
            setSelectedAccountId(accounts[0].id);
        }
    }, [accounts, selectedAccountId]);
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
    // Session-local history of the last few runs, for quick comparison.
    const [history, setHistory] = useState<{ label: string; summary: ScenarioResult['summary'] }[]>([]);

    const selectedAccount = accounts.find((a: FinancialAccount) => a.id === selectedAccountId);
    const currency = (selectedAccount?.currency || 'EUR') as Currency;

    // The account's real items: to pick from, and to apply changes to.
    const pickerRequestId = useRef(0);
    const loadPickerItems = useCallback(async () => {
        if (!selectedAccountId) return;
        const requestId = ++pickerRequestId.current;
        const res = await getScenarioItems(selectedAccountId).catch(() => null);
        if (requestId !== pickerRequestId.current) return;
        // A failed refetch keeps the list the user is picking from.
        if (res?.success && res.data) setPickerItems(res.data);
        setItemsFailed(!res?.success);
    }, [selectedAccountId]);
    useEffect(() => { void loadPickerItems(); }, [loadPickerItems]);
    // Items edited elsewhere refresh the list without touching the selection.
    useDataRefresh(loadPickerItems);

    const selectAccount = (id: string) => {
        setSelectedAccountId(id);
        setPickerItems(NO_ITEMS);
        setSelectedItemId(null);
        // Staged changes point at the other account's items.
        setMods([]);
        setResult(null);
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
        if (pickerItems.planned.length > 0) {
            groups.push({
                label: 'One-off',
                items: pickerItems.planned.map((p) => ({
                    label: `${p.name} — ${formatCurrency(p.amount, currency)}${p.scheduledDate ? ` · ${p.scheduledDate}` : ''}`,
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
            if (!selectedItemId) return null;
            return { type: 'remove-item', itemId: selectedItemId, name: itemById.get(selectedItemId)?.name };
        }
        if (selectedTemplate === 'change-amount') {
            if (!selectedItemId || !changeAmountValue) return null;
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
            name: scenarioName || TEMPLATES.find(t => t.value === selectedTemplate)?.label || 'Scenario',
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

    const handleStage = () => {
        const mod = buildFormMod();
        if (!mod) return;
        setMods((m) => [...m, mod]);
        resetFormInputs();
    };

    const handleRun = async () => {
        // Run the staged stack; an unstaged filled form joins in implicitly so
        // the one-change flow stays a single tap.
        const formMod = buildFormMod();
        const toRun = [...mods, ...(formMod ? [formMod] : [])];
        if (!selectedAccountId || toRun.length === 0) return;
        if (formMod) {
            setMods(toRun);
            resetFormInputs();
        }
        setIsRunning(true);
        try {
            const res = await runScenarioProjection(selectedAccountId, toRun);
            if (res.success && res.data) {
                setResult(res.data);
                const label = toRun.map((m) => m.name ?? m.type).join(' + ');
                setHistory((h) => [{ label, summary: res.data!.summary }, ...h].slice(0, 5));
            } else {
                toast.error("Couldn't run this scenario", `${res.error ?? 'Something went wrong'}. Your changes are still here; try again.`);
            }
        } catch {
            toast.error("Couldn't run this scenario", 'Check your connection. Your changes are still here; try again.');
        } finally {
            setIsRunning(false);
        }
    };

    const handleReset = () => {
        setResult(null);
        resetFormInputs();
        setMods([]);
    };

    // Chip label + color for a staged modification.
    const chipLabel = (m: ScenarioModification): string => {
        if (m.type === 'remove-item') return `✕ ${m.name ?? 'item'}`;
        if (m.type === 'modify-amount') return `${m.name ?? 'item'} → ${formatCurrency(m.newAmount ?? 0, currency)}`;
        const sign = m.type === 'add-income' ? '+' : '−';
        return `${sign}${formatCurrency(m.amount ?? 0, currency)} ${m.name ?? ''}${m.isOneOff ? ' (once)' : ''}`;
    };
    const chipClass = (m: ScenarioModification): string => {
        if (m.type === 'add-income') return 'border-green-300 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300';
        if (m.type === 'modify-amount') return 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-300';
        return 'border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300';
    };

    // Lowest projected point of the modified run (with its month).
    const lowestPoint = useMemo(() => {
        const ahead = result?.modified.filter((m) => m.yearMonth >= getCurrentYearMonth()) ?? [];
        return ahead.length > 0 ? ahead.reduce((min, m) => (m.endingBalance < min.endingBalance ? m : min)) : null;
    }, [result]);

    const pendingMod = buildFormMod();

    return (
        <div className="space-y-4 lg:space-y-6 max-w-360 mx-auto py-4 lg:py-8">
            <PageHeader title="What If?" description="Test changes against your real plan — the same account, income, and bills as your Cashflow — without saving anything.">
                {accounts.length > 1 && (
                <Dropdown
                    value={selectedAccountId}
                    options={accounts.map((a: FinancialAccount) => ({ label: a.name, value: a.id }))}
                    onChange={(e) => { if (e.value !== null) selectAccount(e.value); }}
                    aria-label="Account"
                    className="w-full md:w-64"
                    placeholder="Select account"
                />
            )}
            </PageHeader>

            {/* Scenario templates */}
            <ControlGroup className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3" aria-label="Scenario templates">
                {TEMPLATES.map(template => (
                    <button
                        key={template.value}
                        type="button"
                        aria-pressed={selectedTemplate === template.value}
                        onClick={() => { setSelectedTemplate(template.value); setSelectedItemId(null); setResult(null); }}
                        className={`p-4 rounded-lg border-2 text-left transition-colors ${selectedTemplate === template.value
                            ? 'border-accent-500 bg-accent-50 dark:bg-accent-400/15'
                            : 'border-border hover:border-input'
                            }`}
                    >
                        <p className="font-semibold text-foreground">
                            {template.label}
                        </p>
                        <p className="text-sm mt-1 text-muted-foreground">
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
                                    onChange={(e) => setSelectedItemId(e.value)}
                                    placeholder={itemGroups.length > 0 ? 'Select an item' : itemsFailed ? "Couldn't load your items" : 'No items on this account'}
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
                                        onValueChange={e => setChangeAmountValue(e.value ?? 0)}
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
                                    onChange={e => setScenarioName(e.target.value)}
                                    placeholder="e.g. Netflix, Gym membership"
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
                                    onValueChange={e => setScenarioAmount(e.value ?? 0)}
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
                                    onChange={e => { if (e.value) setScenarioFrequency(e.value); }}
                                    className="w-full"
                                />
                                {scenarioFrequency === 'once' && (
                                    <Calendar
                                        value={scenarioMonth}
                                        onChange={(e) => { if (e.value) setScenarioMonth(e.value as Date); }}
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

                    {/* Staged changes — stack a few before running */}
                    {mods.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm text-muted-foreground">Scenario so far:</span>
                            {mods.map((m, i) => (
                                <span
                                    key={i}
                                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm border ${chipClass(m)}`}
                                >
                                    {chipLabel(m)}
                                    <button
                                        type="button"
                                        aria-label={`Remove ${m.name ?? 'change'}`}
                                        className="-my-2 -mr-3 flex size-11 items-center justify-center"
                                        onClick={() => { setMods((all) => all.filter((_, j) => j !== i)); setResult(null); }}
                                    >
                                        <MdClose size={14} />
                                    </button>
                                </span>
                            ))}
                        </div>
                    )}

                    <ControlGroup aria-label="Scenario actions">
                        <Button
                            label="See what happens"
                            icon={<MdPlayArrow />}
                            onClick={handleRun}
                            loading={isRunning}
                            disabled={!selectedAccountId || (mods.length === 0 && !pendingMod)}
                        />
                        <Button
                            label="Add another change"
                            icon={<MdPlaylistAdd />}
                            severity="secondary"
                            outlined
                            onClick={handleStage}
                            disabled={!pendingMod}
                            tooltip="Stage this change, then set up the next one — run them together"
                            tooltipOptions={{ position: 'top', showOnDisabled: false }}
                        />
                        {(result || mods.length > 0) && (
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

            {/* Results */}
            {isRunning && <DelayedSpinner className="flex items-center justify-center py-12" />}

            {result && !isRunning && (
                <div className="space-y-6 animate-fade-in">
                    {result.goalShifts.length > 0 && (
                        <Card>
                            <h2 className="mb-2 font-semibold text-foreground">Your goals move</h2>
                            <ul className="space-y-1.5 text-sm">
                                {result.goalShifts.map((shift) => (
                                    <li key={shift.goalId}>
                                        <span className="font-medium">{shift.emoji ?? '🎯'} {shift.name}: </span>
                                        <span className={isBetter(shift) ? 'text-green-700 dark:text-green-400' : 'text-amber-700 dark:text-amber-400'}>{describeShift(shift)}</span>
                                    </li>
                                ))}
                            </ul>
                        </Card>
                    )}
                    <ApplyChanges accountId={selectedAccountId} currency={currency} mods={mods} items={pickerItems} />
                    {/* Key metrics */}
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                        <Card>
                            <p className="text-sm text-muted-foreground">Balance at the end, as planned</p>
                            <p className="text-xl sm:text-2xl font-bold mt-1 text-foreground">
                                {formatCurrency(result.summary.currentEndBalance, currency)}
                            </p>
                        </Card>
                        <Card>
                            <p className="text-sm text-muted-foreground">With your changes</p>
                            <p className="text-xl sm:text-2xl font-bold mt-1 text-foreground">
                                {formatCurrency(result.summary.modifiedEndBalance, currency)}
                            </p>
                        </Card>
                        <Card>
                            <p className="text-sm text-muted-foreground">Difference</p>
                            <p className={`text-xl sm:text-2xl font-bold mt-1 whitespace-nowrap ${result.summary.difference >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                {result.summary.difference >= 0 ? '+' : ''}{formatCurrency(result.summary.difference, currency)}
                            </p>
                            <Tag
                                value={`Over ${result.summary.monthsProjected} months`}
                                severity="info"
                                className="mt-2"
                            />
                        </Card>
                        <Card>
                            <p className="text-sm text-muted-foreground">Lowest point</p>
                            <p className={`text-xl sm:text-2xl font-bold mt-1 ${lowestPoint && lowestPoint.endingBalance < 0 ? 'text-red-500' : 'text-foreground'}`}>
                                {lowestPoint ? formatCurrency(lowestPoint.endingBalance, currency) : '—'}
                            </p>
                            {lowestPoint && (
                                <p className="text-xs mt-1 text-muted-foreground">
                                    {formatYearMonth(lowestPoint.yearMonth)}
                                </p>
                            )}
                        </Card>
                    </div>

                    {/* Comparison chart — current vs modified over the full horizon */}
                    <Card>
                        <h2 className="font-semibold mb-3 text-foreground">
                            <MdTrendingUp className="inline mr-2" />
                            Balance over time
                        </h2>
                        <ScenarioComparisonChart current={result.current} modified={result.modified} currency={currency} />
                    </Card>

                    {/* Monthly comparison */}
                    <Card>
                        <h2 className="font-semibold mb-4 text-foreground">
                            The next 12 months
                        </h2>
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm text-muted-foreground">
                                <thead>
                                    <tr className="border-b border-border">
                                        <th className="text-left py-2">Month</th>
                                        {/* Phones show the result and the difference; the plan itself is on Cashflow. */}
                                        <th className="hidden py-2 pl-3 text-right sm:table-cell">As planned</th>
                                        <th className="py-2 pl-3 text-right">Changed</th>
                                        <th className="py-2 pl-3 text-right">Difference</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {result.current.filter((m) => m.yearMonth >= getCurrentYearMonth()).slice(0, 12).map((month) => {
                                        const mod = result.modified.find((m) => m.yearMonth === month.yearMonth);
                                        const diff = (mod?.endingBalance ?? 0) - month.endingBalance;
                                        return (
                                            <tr key={month.yearMonth} className="border-b border-border">
                                                <td className="whitespace-nowrap py-2 pr-3">{formatYearMonth(month.yearMonth)}</td>
                                                <td className="hidden whitespace-nowrap pl-3 text-right tabular-nums sm:table-cell">{formatCurrency(month.endingBalance, currency)}</td>
                                                <td className="whitespace-nowrap pl-3 text-right tabular-nums">{formatCurrency(mod?.endingBalance ?? 0, currency)}</td>
                                                <td className={`whitespace-nowrap pl-3 text-right font-medium tabular-nums ${diff >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                                    {diff >= 0 ? '+' : ''}{formatCurrency(diff, currency)}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </Card>

                    {/* Recent runs — quick comparison of the last few scenarios */}
                    {history.length > 1 && (
                        <Card>
                            <h2 className="font-semibold mb-3 text-foreground">Recent runs</h2>
                            <div className="flex flex-col divide-y divide-gray-100 dark:divide-gray-800">
                                {history.map((h, i) => (
                                    <div key={i} className="flex items-center justify-between gap-3 py-2 text-sm">
                                        <span className="truncate text-foreground">
                                            {i === 0 && <Tag value="latest" severity="info" className="mr-2 text-xs !py-0 !px-1" />}
                                            {h.label}
                                        </span>
                                        <span className={`shrink-0 font-medium ${h.summary.difference >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                                            {h.summary.difference >= 0 ? '+' : ''}{formatCurrency(h.summary.difference, currency)}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div>
            )}
        </div>
    );
}
