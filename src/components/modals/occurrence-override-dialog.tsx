'use client';
import { LoaderCircle as UiSpinnerIcon, Undo2 as UiUndoIcon } from 'lucide-react';

import { useState, useEffect } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { InputText } from '@/components/ui/input-text';
import { Dropdown } from '@/components/ui/dropdown';
import { InputNumber } from '@/components/ui/input-number';
import { InputSwitch } from '@/components/ui/input-switch';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { useTheme } from '@/components/providers/theme-provider';
import { useToast } from '@/components/providers/toast-provider';
import { formatYearMonth } from '@/lib/constants';
import {
    upsertRecurringItemOccurrenceOverride,
    deleteRecurringItemOccurrenceOverride,
    getPlannedItems,
} from '@/lib/actions/planned';
import { getRecurringItemById } from '@/lib/actions/recurring';
import { getUserPreferences } from '@/lib/actions/user-preferences';
import { resolveItemCategories, type CategoryPreferences } from '@/lib/category-utils';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import type { RecurringItem, YearMonth } from '@/types';
import { MdSave, MdDelete, MdClose, MdSkipNext } from 'react-icons/md';
import {
    occurrenceOverrideSchema,
    toOccurrenceOverridePayload,
    type OccurrenceOverrideFormData,
} from '@/lib/schemas/occurrence-override.schema';

interface OccurrenceOverrideDialogProps {
    visible: boolean;
    onHide: () => void;
    recurringItemId: string;
    accountId: string;
    yearMonth: YearMonth;
    onDataChange?: () => void;
}

export function OccurrenceOverrideDialog({
    visible,
    onHide,
    recurringItemId,
    accountId,
    yearMonth,
    onDataChange,
}: OccurrenceOverrideDialogProps) {
    const { theme } = useTheme();
    const isDark = theme === 'dark';
    const toast = useToast();

    const [isLoading, setIsLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [hasExistingOverride, setHasExistingOverride] = useState(false);
    const [recurringItem, setRecurringItem] = useState<RecurringItem | null>(null);
    const [categoryPrefs, setCategoryPrefs] = useState<CategoryPreferences | undefined>();
    useEffect(() => {
        if (!visible) return;
        void getUserPreferences().then((res) => { if (res.success) setCategoryPrefs(res.data); });
    }, [visible]);

    const {
        control,
        handleSubmit,
        reset,
        watch,
    } = useForm<OccurrenceOverrideFormData>({
        resolver: zodResolver(occurrenceOverrideSchema),
        defaultValues: {
            name: '',
            amount: 0,
            category: '',
            skipOccurrence: false,
        },
    });

    const skipOccurrence = watch('skipOccurrence');
    const overrideAmount = watch('amount');

    // Load recurring item details + existing override when dialog opens
    useEffect(() => {
        if (visible && recurringItemId && accountId) {
            setIsLoading(true);
            setHasExistingOverride(false);
            Promise.all([
                getRecurringItemById(accountId, recurringItemId),
                getPlannedItems(accountId),
            ]).then(([itemResult, plannedResult]) => {
                if (itemResult.success && itemResult.data) {
                    const item = itemResult.data;
                    setRecurringItem(item);

                    // Check for existing override
                    const existingOverride = plannedResult.success && plannedResult.data
                        ? plannedResult.data.find(
                            p => p.isRecurringOverride &&
                                p.linkedRecurringItemId === recurringItemId &&
                                p.scheduledDate === yearMonth
                        )
                        : undefined;

                    if (existingOverride) {
                        setHasExistingOverride(true);
                        reset({
                            name: existingOverride.name,
                            amount: existingOverride.amount,
                            category: existingOverride.category || '',
                            skipOccurrence: existingOverride.skipOccurrence ?? false,
                        });
                    } else {
                        reset({
                            name: item.name,
                            amount: item.amount,
                            category: item.category || '',
                            skipOccurrence: false,
                        });
                    }
                }
            }).finally(() => setIsLoading(false));
        }
    }, [visible, recurringItemId, accountId, yearMonth, reset]);

    const handleSave = async (formData: OccurrenceOverrideFormData) => {
        setIsSaving(true);
        try {
            const payload = toOccurrenceOverridePayload(formData);
            const result = await upsertRecurringItemOccurrenceOverride(
                accountId,
                recurringItemId,
                yearMonth,
                payload
            );
            if (result.success) {
                toast.success(
                    'Override Saved',
                    payload.skipOccurrence
                        ? `Occurrence skipped for ${formatYearMonth(yearMonth)}`
                        : `Override saved for ${formatYearMonth(yearMonth)}`
                );
                notifyDataChanged();
                onDataChange?.();
                onHide();
            } else {
                toast.error('Error', result.error || 'Failed to save override');
            }
        } finally {
            setIsSaving(false);
        }
    };

    const handleDeleteOverride = () => {
        confirmDialog({
            message: `Remove the override for ${formatYearMonth(yearMonth)}? The original recurring item values will be used.`,
            header: 'Restore Original',
            icon: <UiUndoIcon size={16}/>,
            acceptLabel: 'Restore',
            severity: 'danger',
            accept: async () => {
                setIsSaving(true);
                try {
                    const result = await deleteRecurringItemOccurrenceOverride(
                        accountId,
                        recurringItemId,
                        yearMonth
                    );
                    if (result.success) {
                        toast.success('Override Removed', 'Original recurring item values restored');
                        notifyDataChanged();
                        onDataChange?.();
                        onHide();
                    } else {
                        toast.error('Error', result.error || 'Failed to remove override');
                    }
                } finally {
                    setIsSaving(false);
                }
            },
        });
    };

    const footer = (
        <div className="flex justify-between items-center">
            <div>
                {hasExistingOverride && (
                    <Button
                        label="Restore Original"
                        icon={<MdDelete />}
                        severity="danger"
                        text
                        onClick={handleDeleteOverride}
                        disabled={isSaving}
                    />
                )}
            </div>
            <div className="flex gap-2">
                <Button
                    label="Cancel"
                    icon={<MdClose />}
                    severity="secondary"
                    text
                    onClick={onHide}
                    disabled={isSaving}
                />
                <Button
                    label="Save Override"
                    icon={<MdSave />}
                    onClick={handleSubmit(handleSave)}
                    loading={isSaving}
                    disabled={isLoading}
                />
            </div>
        </div>
    );

    return (
        <>
            <Dialog
                header={`Edit Occurrence — ${formatYearMonth(yearMonth)}`}
                visible={visible}
                onHide={onHide}
                footer={footer}
                style={{ width: '28rem' }}
                modal
                closable
                draggable={false}
            >
                {isLoading ? (
                    <div className="flex items-center justify-center py-8">
                        <UiSpinnerIcon className="animate-spin" size={24}/>
                    </div>
                ) : recurringItem ? (
                    <div className="space-y-4">
                        <p className="text-sm text-muted-foreground">
                            Modify values for this specific month only. The recurring series remains unchanged.
                        </p>

                        {/* Skip occurrence toggle */}
                        <div className={`flex items-center justify-between p-3 rounded-lg ${isDark ? 'bg-card' : 'bg-muted'}`}>
                            <div className="flex items-center gap-2">
                                <MdSkipNext size={20} className={'text-muted-foreground'} />
                                <div>
                                    <div className="text-sm font-medium text-foreground">
                                        Skip this occurrence
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                        Exclude from projection for this month
                                    </div>
                                </div>
                            </div>
                            <Controller
                                name="skipOccurrence"
                                control={control}
                                render={({ field }) => (
                                    <InputSwitch
                                        checked={field.value}
                                        onChange={(e) => field.onChange(e.value ?? false)}
                                    />
                                )}
                            />
                        </div>

                        {/* Fields (dimmed when skipping) */}
                        <div className={`space-y-3 transition-opacity ${skipOccurrence ? 'opacity-40 pointer-events-none' : ''}`}>
                            <div>
                                <label htmlFor="override-name" className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Name
                                </label>
                                <Controller
                                    name="name"
                                    control={control}
                                    render={({ field }) => (
                                        <InputText
                                            id="override-name"
                                            value={field.value}
                                            onChange={(e) => field.onChange(e.target.value)}
                                            className="w-full"
                                            placeholder={recurringItem.name}
                                        />
                                    )}
                                />
                            </div>

                            <div>
                                <label htmlFor="override-amount" className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Amount
                                </label>
                                <Controller
                                    name="amount"
                                    control={control}
                                    render={({ field }) => (
                                        <InputNumber
                                            inputId="override-amount"
                                            value={field.value}
                                            onValueChange={(e) => field.onChange(e.value ?? 0)}
                                            mode="decimal"
                                            locale="fi-FI"
                                            minFractionDigits={2}
                                            maxFractionDigits={2}
                                            className="w-full"
                                            placeholder={recurringItem.amount.toLocaleString('fi-FI', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                            aria-describedby={overrideAmount === 0 ? 'override-amount-hint' : undefined}
                                        />
                                    )}
                                />
                                {overrideAmount === 0 && !skipOccurrence && (
                                    <p id="override-amount-hint" className="text-xs mt-1 text-muted-foreground">
                                        An amount of 0 is saved as a skipped occurrence.
                                    </p>
                                )}
                            </div>

                            <div>
                                <label htmlFor="override-category" className={`block text-sm font-medium mb-1 ${isDark ? 'text-muted-foreground' : 'text-foreground'}`}>
                                    Category
                                </label>
                                <Controller
                                    name="category"
                                    control={control}
                                    render={({ field }) => (
                                        <Dropdown
                                            inputId="override-category"
                                            value={field.value ?? ''}
                                            onChange={(e) => field.onChange(e.value ?? '')}
                                            options={[
                                                { value: '', label: recurringItem.category ? `Same as usual (${recurringItem.category})` : 'None' },
                                                ...resolveItemCategories(categoryPrefs, field.value).map((c) => ({ value: c, label: c })),
                                            ]}
                                            optionLabel="label"
                                            optionValue="value"
                                            className="w-full"
                                        />
                                    )}
                                />
                            </div>
                        </div>
                    </div>
                ) : (
                    <p className="text-center py-4 text-red-500">Recurring item not found</p>
                )}
            </Dialog>
        </>
    );
}
