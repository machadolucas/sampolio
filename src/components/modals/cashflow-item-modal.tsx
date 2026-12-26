'use client';
import {
  ChevronDown as UiChevronIcon,
  X as UiCloseIcon,
  Trash2 as UiTrashIcon,
} from 'lucide-react';

import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useId,
  useRef,
} from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Tag } from '@/components/ui/tag';
import { Dropdown } from '@/components/ui/dropdown';
import { InputText } from '@/components/ui/input-text';
import { InputNumber } from '@/components/ui/input-number';
import { InputSwitch } from '@/components/ui/input-switch';
import { Checkbox } from '@/components/ui/checkbox';
import { SelectButton } from '@/components/ui/select-button';
import { Calendar } from '@/components/ui/calendar';
import { OccurrenceForm } from './occurrence-form';
import { DataTable } from '@/components/ui/datatable';
import { Column } from '@/components/ui/column';
import { ProgressSpinner } from '@/components/ui/progress-spinner';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { DemoMoney } from '@/components/ui/demo-money';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import { useToast } from '@/components/providers/toast-provider';
import { useAppContext } from '@/components/layout/app-layout';
import { useIsMobile } from '@/lib/hooks/use-media-query';
import { useDataRefresh } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import {
  formatCurrency,
  FREQUENCIES,
  formatYearMonth,
} from '@/lib/constants';
import { guessItemCategory, resolveItemCategories, type CategoryPreferences } from '@/lib/category-utils';
import { getCurrentYearMonth, getIntervalMonths, isRecurringItemActiveInMonth } from '@/lib/projection';
import {
  calculateTaxedIncomeNet,
  getUpcomingTaxedIncomeOccurrences,
} from '@/lib/taxed-income-utils';
import {
  createRecurringItem,
  updateRecurringItem,
  deleteRecurringItem,
} from '@/lib/actions/recurring';
import {
  createPlannedItem,
  updatePlannedItem,
  deletePlannedItem,
} from '@/lib/actions/planned';
import {
  createSalaryConfig,
  updateSalaryConfig,
  deleteSalaryConfig,
} from '@/lib/actions/salary';
import {
  createTaxedIncome,
  updateTaxedIncome,
  deleteTaxedIncome,
} from '@/lib/actions/taxed-income';
import { getCashflowItems } from '@/lib/actions/cashflow-page';
import { calculateNetSalary } from '@/lib/salary-utils';
import {
  cashflowItemSchema,
  type CashflowItemFormData,
} from '@/lib/schemas/cashflow-item.schema';
import {
  MdArrowUpward,
  MdArrowDownward,
  MdAdd,
  MdCheckCircle,
  MdRadioButtonUnchecked,
  MdEdit,
  MdDelete,
  MdClose,
  MdCheck,
} from 'react-icons/md';
import type {
  ApiResponse,
  Deleted,
  ItemPrefill,
  FinancialAccount,
  RecurringItem,
  PlannedItem,
  SalaryConfig,
  TaxedIncome,
  Currency,
  TaxDefaults,
  Frequency,
  YearMonth,
} from '@/types';

type FormRecurrence = 'recurring' | 'one-off' | 'salary' | 'taxed-income';

// Unified item wrapper for the list
type UnifiedItem = {
  id: string;
  name: string;
  amount: number;
  displayAmount: number;
  type: 'income' | 'expense';
  recurrence: FormRecurrence;
  category?: string;
  schedule: string;
  isActive: boolean;
  paidByCardLinkId?: string;
  // Per-month equivalent for the "Regular items" section (recurring/salary/
  // repeating/recurring-taxed). null for one-time items.
  monthlyEquivalent: number | null;
  // Set for one-time items (planned one-off, one-off taxed income) — the month
  // the money is expected. Drives the "One-time items" section.
  scheduledYm?: YearMonth;
  // References back to original data
  sourceType: 'recurring' | 'planned' | 'salary' | 'taxed-income';
  originalItem: RecurringItem | PlannedItem | SalaryConfig | TaxedIncome;
};

// Mobile list sorting (the desktop DataTables sort via their column headers).
// Same keys and default directions as the tables' initial sort.
type MobileSortKey = 'monthly' | 'month' | 'amount' | 'name';
const MOBILE_SORT_LABELS: Record<MobileSortKey, string> = {
  monthly: '≈ / month',
  month: 'Month',
  amount: 'Amount',
  name: 'Name',
};
function sortMobileItems(
  items: UnifiedItem[],
  key: MobileSortKey,
): UnifiedItem[] {
  const sorted = [...items];
  switch (key) {
    case 'monthly':
      return sorted.sort(
        (a, b) => (b.monthlyEquivalent ?? 0) - (a.monthlyEquivalent ?? 0),
      );
    case 'month':
      return sorted.sort((a, b) =>
        (a.scheduledYm ?? '').localeCompare(b.scheduledYm ?? ''),
      );
    case 'amount':
      return sorted.sort((a, b) => b.displayAmount - a.displayAmount);
    case 'name':
      return sorted.sort((a, b) => a.name.localeCompare(b.name, 'fi-FI'));
  }
}

interface CashflowItemModalProps {
  visible: boolean;
  onHide: () => void;
  selectedAccountId: string;
  accounts: FinancialAccount[];
  onAccountChange: (accountId: string) => void;
  onDataChange?: () => void;
  editItemId?: string;
  editItemSource?: string;
  initialType?: 'income' | 'expense';
  initialRecurrence?: FormRecurrence;
  /** Month a new item starts (or happens) in; a past month falls back to this one. */
  initialYearMonth?: YearMonth;
  prefill?: ItemPrefill;
  autoOpenForm?: boolean;
}

const TYPE_OPTIONS = [
  { label: 'Income', value: 'income', icon: <MdArrowUpward /> },
  { label: 'Expense', value: 'expense', icon: <MdArrowDownward /> },
];

const RECURRENCE_OPTIONS = [
  { label: 'Repeats', value: 'recurring' },
  { label: 'Once', value: 'one-off' },
  { label: 'Salary', value: 'salary' },
  { label: 'Gross income', value: 'taxed-income' },
];

const RECURRENCE_OPTIONS_EXPENSE = [
  { label: 'Repeats', value: 'recurring' },
  { label: 'Once', value: 'one-off' },
];

const TI_KIND_OPTIONS = [
  { label: 'One-time', value: 'one-off' },
  { label: 'Recurring', value: 'recurring' },
];

const REIMBURSEMENT_STATUS_OPTIONS = [
  { label: 'Pending', value: 'pending' },
  { label: 'Received', value: 'received' },
];

const findOverride = (planned: PlannedItem[], seriesId: string, month: YearMonth) =>
  planned.find((p) => p.isRecurringOverride && p.linkedRecurringItemId === seriesId && p.scheduledDate === month);

/** Convert YYYY-MM string to Date (1st of that month) */
function yearMonthToDate(ym: string): Date | null {
  if (!ym) return null;
  const [year, month] = ym.split('-').map(Number);
  if (!year || !month) return null;
  return new Date(year, month - 1, 1);
}

/** Convert Date to YYYY-MM string */
function dateToYearMonth(date: Date | null | undefined): string {
  if (!date) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function HelpTip({ text }: { text: string }) {
  return <small className="block mt-1 text-muted-foreground">{text}</small>;
}

function MonthPicker({
  value,
  onChange,
  placeholder,
  helpText,
  inputId,
}: {
  value: string;
  onChange: (ym: string) => void;
  placeholder?: string;
  helpText?: string;
  inputId?: string;
}) {
  return (
    <div>
      <Calendar
        inputId={inputId}
        value={yearMonthToDate(value)}
        onChange={(e) => onChange(dateToYearMonth(e.value as Date))}
        view="month"
        dateFormat="yy-mm"
        placeholder={placeholder || 'Select month'}
        showIcon
        className="w-full"
      />
      {helpText && <HelpTip text={helpText} />}
    </div>
  );
}

/** Tag label + severity for a unified item's recurrence. */
function recurrenceTag(recurrence: FormRecurrence): {
  label: string;
  severity: 'info' | 'warning' | 'secondary' | 'contrast';
} {
  switch (recurrence) {
    case 'salary':
      return { label: 'Salary', severity: 'info' };
    case 'taxed-income':
      return { label: 'Gross income', severity: 'contrast' };
    case 'one-off':
      return { label: 'Once', severity: 'warning' };
    default:
      return { label: 'Repeats', severity: 'secondary' };
  }
}

export function CashflowItemModal({
  visible,
  onHide,
  selectedAccountId,
  accounts,
  onAccountChange,
  onDataChange,
  editItemId,
  initialType,
  initialRecurrence,
  initialYearMonth,
  prefill,
  autoOpenForm,
}: CashflowItemModalProps) {
  const uid = useId();
  const isMobile = useIsMobile();
  const toast = useToast();
  const demoMasked = useAppContext()?.demoMasked;
  const announceDeleted = useUndoToast();
  const [isSaving, setIsSaving] = useState(false);
  const [regularMobileSort, setRegularMobileSort] =
    useState<MobileSortKey>('monthly');
  const [oneTimeMobileSort, setOneTimeMobileSort] =
    useState<MobileSortKey>('month');
  const [isDeleting, setIsDeleting] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const addAnotherRef = useRef(false);
  // For a repeating item opened from a month: change all of it, or that month.
  const [editScope, setEditScope] = useState<'series' | 'month'>('series');
  const [recurringItems, setRecurringItems] = useState<RecurringItem[]>([]);
  const [plannedItems, setPlannedItems] = useState<PlannedItem[]>([]);
  const [salaryConfigs, setSalaryConfigs] = useState<SalaryConfig[]>([]);
  const [taxedIncomes, setTaxedIncomes] = useState<TaxedIncome[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // Account whose items finished loading in the current open cycle (null until
  // then, and again after the modal closes). Gates the "item not found" check
  // so it never judges a stale or still-loading list.
  const [loadedAccountId, setLoadedAccountId] = useState<string | null>(null);
  const [failedAccountId, setFailedAccountId] = useState<string | null>(null);
  // Newest in-flight fetch; older responses are dropped (account switches, bursts).
  const fetchSeqRef = useRef(0);
  // Which standalone-form open (edit target / create variant) already auto-opened.
  const autoOpenKeyRef = useRef<string | null>(null);
  const [isFormOpen, setIsFormOpen] = useState(false);
  // Quick-add pattern: the create form shows name/amount/category + schedule
  // first; secondary fields (card, dates, reimbursement, active) sit behind
  // "More options". Editing always shows everything.
  const [showMore, setShowMore] = useState(false);
  // True while the category value came from guessItemCategory (keeps
  // re-guessing as the name changes); a manual pick turns it off.
  const [categoryAutoSet, setCategoryAutoSet] = useState(false);
  const [editingItem, setEditingItem] = useState<(UnifiedItem & { owner: string }) | null>(null);
  const [filterType, setFilterType] = useState<'all' | 'income' | 'expense'>(
    'all',
  );
  const [taxDefaults, setTaxDefaults] = useState<TaxDefaults | null>(null);
  const [categoryPrefs, setCategoryPrefs] = useState<CategoryPreferences | undefined>();
  const [cardOptions, setCardOptions] = useState<
    { label: string; value: string }[]
  >([]);

  // Keep an open edit bound to the account that owns the item, even if the
  // shared account selection changes in the background.
  const formAccountId = editingItem && (!editItemId || editingItem.id === editItemId)
    ? editingItem.owner
    : selectedAccountId;
  const currentFetchAccount = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentFetchAccount.current = visible ? formAccountId : null;
    return () => {
      currentFetchAccount.current = null;
      fetchSeqRef.current += 1;
    };
  }, [visible, formAccountId]);

  const account = accounts.find((a) => a.id === formAccountId);
  const currency = (account?.currency || 'EUR') as Currency;
  const cardsFailed = failedAccountId === formAccountId;
  const cardsLoaded = loadedAccountId === formAccountId && !cardsFailed;
  const availableCards = cardsLoaded ? cardOptions : [];
  const currentYearMonth = getCurrentYearMonth();
  const activeSalary = useMemo(
    () => salaryConfigs.find((s) => s.isActive),
    [salaryConfigs],
  );
  const hasActiveSalary = !!activeSalary;

  // Items can't start in the past: the plan begins at the latest known balance.
  const newItemMonth =
    initialYearMonth && initialYearMonth > currentYearMonth
      ? initialYearMonth
      : currentYearMonth;

  const buildDefaults = useCallback(
    (): CashflowItemFormData => ({
      recurrence: initialRecurrence ?? 'recurring',
      type: initialType ?? 'income',
      name: prefill?.name ?? '',
      amount: prefill?.amount,
      category: prefill?.category ?? (prefill?.name && guessItemCategory(prefill.name, initialType)) ?? '',
      frequency: prefill?.frequency ?? 'monthly',
      customIntervalMonths: 1,
      startDate: newItemMonth,
      endDate: '',
      isActive: true,
      paidByCardLinkId: prefill?.paidByCardLinkId ?? '',
      isFixedAmount: false,
      dueDay: prefill?.dueDay ?? null,
      scheduledDate: newItemMonth,
      isReimbursable: false,
      expectedReimbursementMonth: '',
      reimbursementStatus: 'pending',
      grossSalary: undefined,
      taxRate: taxDefaults?.taxRate,
      contributionsRate: taxDefaults?.contributionsRate,
      otherDeductions: taxDefaults?.otherDeductions ?? 0,
      benefits: [],
      isLinkedToRecurring: true,
      grossAmount: undefined,
      tiKind: 'one-off',
      useSalaryTaxSettings: hasActiveSalary,
      customTaxRate: taxDefaults?.taxRate,
      customContributionsRate: taxDefaults?.contributionsRate,
      customOtherDeductions: taxDefaults?.otherDeductions ?? 0,
      skippedOccurrences: [],
    }),
    [initialRecurrence, initialType, prefill, newItemMonth, taxDefaults, hasActiveSalary],
  );

  const {
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    getValues,
    formState: { errors, isDirty },
  } = useForm<CashflowItemFormData>({
    resolver: zodResolver(cashflowItemSchema),
    defaultValues: buildDefaults(),
  });

  const recurrence = watch('recurrence');
  const type = watch('type');
  const paidByCardLinkId = watch('paidByCardLinkId');
  const selectedCardUnavailable = !!paidByCardLinkId &&
    !availableCards.some((card) => card.value === paidByCardLinkId);
  const cardSelectionNeedsRepair = type === 'expense' && selectedCardUnavailable &&
    paidByCardLinkId !== editingItem?.paidByCardLinkId;
  const cardStatus = cardsFailed
    ? 'Couldn’t load the cards for this account.'
    : cardsLoaded ? 'This card is unavailable for this account.' : 'Checking cards for this account…';
  const unavailableCardLabel = cardsLoaded || cardsFailed ? 'Card unavailable' : 'Checking card…';
  const tiKind = watch('tiKind');
  const frequency = watch('frequency');
  const useSalaryTaxSettings = watch('useSalaryTaxSettings');
  const isReimbursable = watch('isReimbursable');
  const benefits = watch('benefits') ?? [];
  const grossSalary = watch('grossSalary');
  const taxRate = watch('taxRate');
  const contributionsRate = watch('contributionsRate');
  const otherDeductions = watch('otherDeductions');
  const grossAmount = watch('grossAmount');
  const customTaxRate = watch('customTaxRate');
  const customContributionsRate = watch('customContributionsRate');
  const customOtherDeductions = watch('customOtherDeductions');
  const startDate = watch('startDate');
  const endDate = watch('endDate');
  const customIntervalMonths = watch('customIntervalMonths');
  // Kept as the raw watched value (stable reference) so the skipChipMonths memo
  // below doesn't recompute every render; default with `?? []` at use sites.
  const skippedOccurrences = watch('skippedOccurrences');

  // Fetch all items. `silent` skips the list spinner (refetch after a
  // mutation or an external change, when the list is already on screen).
  const fetchAll = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!formAccountId || currentFetchAccount.current !== formAccountId) return;
      const seq = ++fetchSeqRef.current;
      const currentRequest = () => seq === fetchSeqRef.current && currentFetchAccount.current === formAccountId;
      if (!opts?.silent) setIsLoading(true);
      try {
        const res = await getCashflowItems(formAccountId);
        if (!currentRequest()) return;
        if (!res.success || !res.data) {
          setFailedAccountId(formAccountId);
          toast.error("Couldn't load the items", res.error);
          return;
        }
        const { recurring, planned, salaries, taxedIncomes: taxed, preferences, cards } = res.data;
        setRecurringItems(recurring);
        setPlannedItems(planned);
        setSalaryConfigs(salaries);
        setTaxedIncomes(taxed);
        setTaxDefaults(preferences?.taxDefaults ?? null);
        setCategoryPrefs(preferences ?? undefined);
        setCardOptions(cards.map((c) => ({ label: c.label, value: c.linkId })));
        setFailedAccountId(null);
        setLoadedAccountId(formAccountId);
      } catch (err) {
        if (currentRequest()) {
          setFailedAccountId(formAccountId);
          console.error('Failed to fetch items:', err);
        }
      } finally {
        if (currentRequest()) setIsLoading(false);
      }
    },
    [formAccountId, toast],
  );

  // (Re)load whenever the modal opens or what it was opened for changes — the
  // instance can stay mounted across opens, so a one-time fetch would go stale.
  useEffect(() => {
    setLoadedAccountId(null);
    setFailedAccountId(null);
    if (!visible) {
      autoOpenKeyRef.current = null;
      setIsFormOpen(false);
      setEditingItem(null);
      return;
    }
    if (formAccountId) {
      fetchAll();
    }
  }, [
    visible,
    formAccountId,
    editItemId,
    autoOpenForm,
    initialType,
    initialRecurrence,
    fetchAll,
  ]);

  // Changes made elsewhere (other pages, other tabs, bank sync) while open.
  useDataRefresh(
    useCallback(
      () => (visible ? fetchAll({ silent: true }) : undefined),
      [visible, fetchAll],
    ),
    { focus: false },
  );

  // Build unified list
  const unifiedItems: UnifiedItem[] = useMemo(() => {
    const items: UnifiedItem[] = [];

    // Collect IDs of recurring items linked to salary configs
    const salaryLinkedIds = new Set(
      salaryConfigs
        .filter((s) => s.isLinkedToRecurring && s.linkedRecurringItemId)
        .map((s) => s.linkedRecurringItemId!),
    );

    recurringItems.forEach((item) => {
      // Skip recurring items that are linked to a salary config (shown as salary instead)
      if (salaryLinkedIds.has(item.id)) return;

      items.push({
        id: item.id,
        name: item.name,
        amount: item.amount,
        displayAmount: item.amount,
        type: item.type,
        recurrence: 'recurring',
        category: item.category,
        paidByCardLinkId: item.paidByCardLinkId,
        schedule: `${item.frequency}${item.endDate ? `, until ${formatYearMonth(item.endDate)}` : ''}`,
        isActive: item.isActive,
        monthlyEquivalent:
          item.amount /
          getIntervalMonths(item.frequency, item.customIntervalMonths),
        sourceType: 'recurring',
        originalItem: item,
      });
    });

    plannedItems.forEach((item) => {
      // Occurrence overrides belong to their recurring series and are edited
      // via "This Occurrence" — they are not items of their own.
      if (item.isRecurringOverride) return;
      const isOneOff = item.kind === 'one-off';
      items.push({
        id: item.id,
        name: item.name,
        amount: item.amount,
        displayAmount: item.amount,
        type: item.type,
        recurrence: isOneOff ? 'one-off' : 'recurring',
        category: item.category,
        paidByCardLinkId: item.paidByCardLinkId,
        schedule: isOneOff
          ? item.scheduledDate
            ? formatYearMonth(item.scheduledDate)
            : ''
          : `${item.frequency || ''} from ${item.firstOccurrence ? formatYearMonth(item.firstOccurrence) : ''}`,
        isActive: true,
        monthlyEquivalent: isOneOff
          ? null
          : item.amount /
            getIntervalMonths(
              item.frequency ?? 'monthly',
              item.customIntervalMonths,
            ),
        scheduledYm: isOneOff ? item.scheduledDate : undefined,
        sourceType: 'planned',
        originalItem: item,
      });
    });

    salaryConfigs.forEach((config) => {
      items.push({
        id: config.id,
        name: config.name,
        amount: config.netSalary,
        displayAmount: config.netSalary,
        type: 'income',
        recurrence: 'salary',
        category: 'Salary',
        schedule: `Gross: ${formatCurrency(config.grossSalary, currency)}`,
        isActive: config.isActive,
        monthlyEquivalent: config.netSalary,
        sourceType: 'salary',
        originalItem: config,
      });
    });

    taxedIncomes.forEach((ti) => {
      const isOneOff = ti.kind === 'one-off';
      const grossLabel = `Gross ${formatCurrency(ti.grossAmount, currency)}`;
      items.push({
        id: ti.id,
        name: ti.name,
        amount: ti.netAmount,
        displayAmount: ti.netAmount,
        type: 'income',
        recurrence: 'taxed-income',
        schedule: isOneOff
          ? `${ti.scheduledDate ? formatYearMonth(ti.scheduledDate) : ''} · ${grossLabel}`
          : `${ti.frequency || ''}${ti.startDate ? ` from ${formatYearMonth(ti.startDate)}` : ''} · ${grossLabel}`,
        isActive: ti.isActive,
        monthlyEquivalent: isOneOff
          ? null
          : ti.netAmount /
            getIntervalMonths(
              ti.frequency ?? 'yearly',
              ti.customIntervalMonths,
            ),
        scheduledYm: isOneOff ? ti.scheduledDate : undefined,
        sourceType: 'taxed-income',
        originalItem: ti,
      });
    });

    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Salary and taxed-income schedules include formatted money.
  }, [recurringItems, plannedItems, salaryConfigs, taxedIncomes, currency, demoMasked]);

  const resetForm = useCallback(() => {
    reset(buildDefaults());
    setEditingItem(null);
    setCategoryAutoSet(false);
  }, [reset, buildDefaults]);

  const openEditForm = useCallback(
    (item: UnifiedItem) => {
      setEditingItem({ ...item, owner: formAccountId });
      // A month that already differs is what the user is looking at.
      const seriesId = item.sourceType === 'salary' ? (item.originalItem as SalaryConfig).linkedRecurringItemId : item.id;
      setEditScope(seriesId && initialYearMonth && findOverride(plannedItems, seriesId, initialYearMonth) ? 'month' : 'series');
      setShowMore(true); // editing: show every field, nothing hidden
      setCategoryAutoSet(false);
      const orig = item.originalItem;
      const base = buildDefaults();

      if (item.sourceType === 'recurring') {
        const r = orig as RecurringItem;
        reset({
          ...base,
          type: r.type,
          recurrence: 'recurring',
          name: r.name,
          amount: r.amount,
          category: r.category || '',
          frequency: r.frequency,
          customIntervalMonths: r.customIntervalMonths ?? 1,
          startDate: r.startDate,
          endDate: r.endDate || '',
          isActive: r.isActive,
          paidByCardLinkId: r.paidByCardLinkId || '',
          isFixedAmount: r.isFixedAmount ?? false,
          dueDay: r.dueDay ?? null,
        });
      } else if (item.sourceType === 'planned') {
        const p = orig as PlannedItem;
        reset({
          ...base,
          type: p.type,
          recurrence: p.kind === 'one-off' ? 'one-off' : 'recurring',
          name: p.name,
          amount: p.amount,
          category: p.category || '',
          scheduledDate: p.scheduledDate || getCurrentYearMonth(),
          frequency: p.frequency || 'yearly',
          customIntervalMonths: p.customIntervalMonths ?? 12,
          startDate: p.firstOccurrence || getCurrentYearMonth(),
          endDate: p.endDate || '',
          paidByCardLinkId: p.paidByCardLinkId || '',
          isFixedAmount: p.isFixedAmount ?? false,
          dueDay: p.dueDay ?? null,
          isReimbursable: !!p.isReimbursable,
          expectedReimbursementMonth: p.expectedReimbursementMonth || '',
          reimbursementStatus: p.reimbursementStatus || 'pending',
        });
      } else if (item.sourceType === 'salary') {
        const s = orig as SalaryConfig;
        reset({
          ...base,
          type: 'income',
          recurrence: 'salary',
          name: s.name,
          grossSalary: s.grossSalary,
          taxRate: s.taxRate,
          contributionsRate: s.contributionsRate,
          otherDeductions: s.otherDeductions,
          benefits: s.benefits || [],
          startDate: s.startDate,
          endDate: s.endDate || '',
          isActive: s.isActive,
          isLinkedToRecurring: s.isLinkedToRecurring,
        });
      } else if (item.sourceType === 'taxed-income') {
        const t = orig as TaxedIncome;
        reset({
          ...base,
          type: 'income',
          recurrence: 'taxed-income',
          name: t.name,
          grossAmount: t.grossAmount,
          tiKind: t.kind,
          useSalaryTaxSettings: t.useSalaryTaxSettings,
          customTaxRate: t.customTaxRate ?? taxDefaults?.taxRate,
          customContributionsRate:
            t.customContributionsRate ?? taxDefaults?.contributionsRate,
          customOtherDeductions: t.customOtherDeductions ?? 0,
          scheduledDate: t.scheduledDate || getCurrentYearMonth(),
          frequency: t.frequency || 'yearly',
          customIntervalMonths: t.customIntervalMonths ?? 12,
          startDate: t.startDate || getCurrentYearMonth(),
          endDate: t.endDate || '',
          isActive: t.isActive,
          skippedOccurrences: t.skippedOccurrences ?? [],
        });
      }
      setIsFormOpen(true);
    },
    [reset, buildDefaults, taxDefaults, initialYearMonth, plannedItems, formAccountId],
  );

  // Standalone form mode: open the edit form for `editItemId` (once its list has
  // loaded) or the create form. An edit target that does not exist (deleted,
  // another account) closes the drawer with a message instead of leaving an
  // invisible open drawer behind. Runs once per open — `autoOpenKeyRef` keeps a
  // later list refetch from reopening a form the user just closed.
  useEffect(() => {
    if (!visible || (!editItemId && !autoOpenForm)) return;
    const key = `${editItemId ?? ''}|${autoOpenForm ? 1 : 0}|${initialType ?? ''}|${initialRecurrence ?? ''}`;
    if (autoOpenKeyRef.current === key) return;
    if (editItemId) {
      if (loadedAccountId !== formAccountId) return;
      autoOpenKeyRef.current = key;
      const item = unifiedItems.find((i) => i.id === editItemId);
      if (item) {
        openEditForm(item);
      } else {
        toast.error(
          'Item not found',
          'It may have been deleted or belongs to another account.',
        );
        onHide();
      }
      return;
    }
    autoOpenKeyRef.current = key;
    setEditingItem(null);
    reset(buildDefaults());
    setCategoryAutoSet(!!prefill?.name && !prefill.category);
    setShowMore(!!(prefill?.dueDay || prefill?.paidByCardLinkId));
    setIsFormOpen(true);
  }, [
    visible,
    editItemId,
    autoOpenForm,
    initialType,
    initialRecurrence,
    prefill,
    loadedAccountId,
    formAccountId,
    unifiedItems,
    openEditForm,
    buildDefaults,
    reset,
    toast,
    onHide,
  ]);

  const openNewForm = (
    nextType?: 'income' | 'expense',
    nextRecurrence?: FormRecurrence,
  ) => {
    setEditingItem(null);
    setCategoryAutoSet(false);
    reset({
      ...buildDefaults(),
      ...(nextType ? { type: nextType } : {}),
      ...(nextRecurrence ? { recurrence: nextRecurrence } : {}),
    });
    setShowMore(false);
    setIsFormOpen(true);
  };

  const onValid = async (data: CashflowItemFormData) => {
    if (!account || cardSelectionNeedsRepair) {
      addAnotherRef.current = false;
      return;
    }
    setIsSaving(true);
    try {
      // Actions return `{ success: false }` instead of throwing, so every
      // branch hands its ApiResponse back for one shared success check.
      // On update, cleared optional fields are sent as `null` — an
      // `undefined` key is dropped in transit and would leave the stored
      // value untouched.
      const cardLink = data.type === 'expense' ? data.paidByCardLinkId || undefined : undefined;
      const cardUpdate = cardLink !== editingItem?.paidByCardLinkId
        ? { paidByCardLinkId: cardLink ?? null }
        : {};
      let res: { success: boolean; error?: string };
      if (data.recurrence === 'salary') {
        const body = {
          name: data.name,
          grossSalary: data.grossSalary ?? 0,
          benefits: data.benefits ?? [],
          taxRate: data.taxRate ?? 0,
          contributionsRate: data.contributionsRate ?? 0,
          otherDeductions: data.otherDeductions ?? 0,
          startDate: data.startDate || getCurrentYearMonth(),
          endDate: data.endDate || undefined,
          isActive: data.isActive,
          isLinkedToRecurring: data.isLinkedToRecurring,
        };
        if (editingItem?.sourceType === 'salary') {
          res = await updateSalaryConfig(formAccountId, editingItem.id, {
            ...body,
            endDate: data.endDate || null,
          });
        } else {
          res = await createSalaryConfig(formAccountId, body);
        }
      } else if (data.recurrence === 'taxed-income') {
        const kind = data.tiKind ?? 'one-off';
        const useSalary = data.useSalaryTaxSettings ?? false;
        const body = {
          name: data.name,
          grossAmount: data.grossAmount ?? 0,
          useSalaryTaxSettings: useSalary,
          customTaxRate: useSalary ? undefined : data.customTaxRate,
          customContributionsRate: useSalary
            ? undefined
            : data.customContributionsRate,
          customOtherDeductions: useSalary
            ? undefined
            : data.customOtherDeductions,
          kind,
          scheduledDate:
            kind === 'one-off'
              ? data.scheduledDate || getCurrentYearMonth()
              : undefined,
          frequency:
            kind === 'recurring' ? (data.frequency as Frequency) : undefined,
          customIntervalMonths:
            kind === 'recurring' && data.frequency === 'custom'
              ? data.customIntervalMonths
              : undefined,
          startDate:
            kind === 'recurring'
              ? data.startDate || getCurrentYearMonth()
              : undefined,
          endDate: kind === 'recurring' ? data.endDate || undefined : undefined,
          // Always send the full array on update so a cleared skip actually clears.
          skippedOccurrences:
            kind === 'recurring' ? (data.skippedOccurrences ?? []) : undefined,
          isActive: data.isActive,
        };
        if (editingItem?.sourceType === 'taxed-income') {
          // Cleared / no-longer-applicable fields go as `null` so the
          // stored values are actually removed (e.g. an end date,
          // custom rates after switching to salary tax settings, or
          // the other kind's schedule fields).
          res = await updateTaxedIncome(formAccountId, editingItem.id, {
            ...body,
            customTaxRate: useSalary ? null : (data.customTaxRate ?? null),
            customContributionsRate: useSalary
              ? null
              : (data.customContributionsRate ?? null),
            customOtherDeductions: useSalary
              ? null
              : (data.customOtherDeductions ?? null),
            scheduledDate: body.scheduledDate ?? null,
            frequency: body.frequency ?? null,
            customIntervalMonths: body.customIntervalMonths ?? null,
            startDate: body.startDate ?? null,
            endDate: kind === 'recurring' ? data.endDate || null : null,
          });
        } else {
          res = await createTaxedIncome(formAccountId, body);
        }
      } else if (data.recurrence === 'one-off') {
        const wantsReimbursement =
          data.type === 'expense' && !!data.isReimbursable;
        const body = {
          type: data.type,
          kind: 'one-off' as const,
          name: data.name,
          amount: data.amount ?? 0,
          category: data.category || undefined,
          scheduledDate: data.scheduledDate || getCurrentYearMonth(),
          isFixedAmount:
            data.type === 'expense'
              ? data.isFixedAmount || undefined
              : undefined,
          dueDay: data.dueDay ?? undefined,
          // Explicit false on update clears status + expected month in the db layer.
          isReimbursable: wantsReimbursement,
          expectedReimbursementMonth: wantsReimbursement
            ? data.expectedReimbursementMonth
            : undefined,
        };
        if (editingItem?.sourceType === 'planned') {
          res = await updatePlannedItem(formAccountId, editingItem.id, {
            ...body,
            category: data.category || null,
            ...cardUpdate,
            isFixedAmount: data.type === 'expense' && !!data.isFixedAmount,
            dueDay: data.dueDay ?? null,
            reimbursementStatus: wantsReimbursement
              ? data.reimbursementStatus
              : undefined,
          });
        } else {
          res = await createPlannedItem(formAccountId, { ...body, paidByCardLinkId: cardLink });
        }
      } else {
        const body = {
          type: data.type,
          name: data.name,
          amount: data.amount ?? 0,
          category: data.category || undefined,
          frequency: data.frequency as Frequency,
          customIntervalMonths:
            data.frequency === 'custom' ? data.customIntervalMonths : undefined,
          startDate: data.startDate || getCurrentYearMonth(),
          endDate: data.endDate || undefined,
          isActive: data.isActive,
          isFixedAmount:
            data.type === 'expense'
              ? data.isFixedAmount || undefined
              : undefined,
          dueDay: data.dueDay ?? undefined,
        };
        const clearedOnUpdate = {
          category: data.category || null,
          endDate: data.endDate || null,
          ...cardUpdate,
          isFixedAmount: data.type === 'expense' && !!data.isFixedAmount,
          dueDay: data.dueDay ?? null,
        };
        if (editingItem?.sourceType === 'recurring') {
          res = await updateRecurringItem(formAccountId, editingItem.id, {
            ...body,
            ...clearedOnUpdate,
          });
        } else if (editingItem?.sourceType === 'planned') {
          // A legacy/imported repeating planned item opens in the
          // recurring form; update it in place instead of creating a
          // recurring copy next to it.
          res = await updatePlannedItem(formAccountId, editingItem.id, {
            type: body.type,
            kind: 'repeating',
            name: body.name,
            amount: body.amount,
            frequency: body.frequency,
            customIntervalMonths: body.customIntervalMonths,
            firstOccurrence: body.startDate,
            ...clearedOnUpdate,
          });
        } else {
          res = await createRecurringItem(formAccountId, { ...body, paidByCardLinkId: cardLink });
        }
      }

      if (!res.success) {
        toast.error(res.error || 'Failed to save item');
        return;
      }

      await fetchAll({ silent: true });
      onDataChange?.();
      toast.success(editingItem ? `${data.name} is updated` : `${data.name} is in your plan`);
      if (addAnotherRef.current) {
        // Same kind of item; only what it is and what it costs start over.
        reset({ ...data, name: '', amount: undefined, category: '' });
        setCategoryAutoSet(false);
        requestAnimationFrame(() => amountRef.current?.focus());
        return;
      }
      setIsFormOpen(false);
      resetForm();
      if (isStandaloneFormMode) onHide();
    } catch (err) {
      console.error('Failed to save:', err);
      toast.error('Failed to save item');
    } finally {
      addAnotherRef.current = false;
      setIsSaving(false);
    }
  };

  const submitForm = useFormSubmit(() => handleSubmit(onValid, () => { addAnotherRef.current = false; })(), {
    disabled: isSaving || isDeleting,
  });

  const performDelete = async (item: UnifiedItem) => {
    setIsDeleting(true);
    try {
      let res: ApiResponse<Deleted> = {
        success: false,
        error: 'Unsupported item',
      };
      if (item.sourceType === 'recurring') {
        res = await deleteRecurringItem(formAccountId, item.id);
      } else if (item.sourceType === 'planned') {
        res = await deletePlannedItem(formAccountId, item.id);
      } else if (item.sourceType === 'salary') {
        res = await deleteSalaryConfig(formAccountId, item.id);
      } else if (item.sourceType === 'taxed-income') {
        res = await deleteTaxedIncome(formAccountId, item.id);
      }
      if (!res.success) {
        toast.error(res.error || 'Failed to delete item');
        return false;
      }
      await fetchAll({ silent: true });
      onDataChange?.();
      announceDeleted(item.name, res.data?.undoId);
      return true;
    } catch (err) {
      console.error('Failed to delete:', err);
      toast.error('Failed to delete item');
      return false;
    } finally {
      setIsDeleting(false);
    }
  };

  const confirmDelete = (item: UnifiedItem, accept: () => unknown) =>
    confirmDialog({
      message:
        item.sourceType === 'salary'
          ? `Delete “${item.name}”? This also removes its monthly income from your plan.`
          : <>Delete “{item.name}” (<DemoMoney amount={item.displayAmount} currency={currency} />)?</>,
      header: 'Delete item',
      icon: <UiTrashIcon size={16} />,
      acceptLabel: 'Delete',
      severity: 'danger',
      accept,
    });

  const handleDelete = (item: UnifiedItem) =>
    confirmDelete(item, () => performDelete(item));

  const handleDeleteFromForm = () => {
    if (!editingItem) return;
    const item = editingItem;
    confirmDelete(item, async () => {
      if (!(await performDelete(item))) return;
      setIsFormOpen(false);
      resetForm();
      if (isStandaloneFormMode) onHide();
    });
  };

  const handleToggleActive = async (item: UnifiedItem) => {
    try {
      let res: { success: boolean; error?: string } = {
        success: false,
        error: 'Unsupported item',
      };
      if (item.sourceType === 'recurring') {
        res = await updateRecurringItem(formAccountId, item.id, {
          isActive: !item.isActive,
        });
      } else if (item.sourceType === 'salary') {
        res = await updateSalaryConfig(formAccountId, item.id, {
          isActive: !item.isActive,
        });
      } else if (item.sourceType === 'taxed-income') {
        res = await updateTaxedIncome(formAccountId, item.id, {
          isActive: !item.isActive,
        });
      }
      if (!res.success) {
        toast.error(res.error || 'Failed to update status');
        return;
      }
      await fetchAll({ silent: true });
      onDataChange?.();
      toast.success(`Item ${!item.isActive ? 'activated' : 'deactivated'}`);
    } catch (err) {
      console.error('Failed to toggle:', err);
      toast.error('Failed to update status');
    }
  };

  // Income/expense filter applies to both sections.
  const filteredItems = unifiedItems.filter(
    (item) => filterType === 'all' || item.type === filterType,
  );

  // Two sections: regular (has a monthly equivalent) and one-time (has a scheduled month).
  const regularItems = useMemo(
    () =>
      filteredItems
        .filter((i) => i.monthlyEquivalent !== null)
        .sort(
          (a, b) => (b.monthlyEquivalent ?? 0) - (a.monthlyEquivalent ?? 0),
        ),
    [filteredItems],
  );
  const oneTimeItems = useMemo(
    () =>
      filteredItems
        .filter((i) => i.scheduledYm !== undefined)
        .sort((a, b) =>
          (a.scheduledYm ?? '').localeCompare(b.scheduledYm ?? ''),
        ),
    [filteredItems],
  );

  const activeRegular = regularItems.filter((i) => i.isActive);
  const monthlyIncome = activeRegular
    .filter((i) => i.type === 'income')
    .reduce((s, i) => s + (i.monthlyEquivalent ?? 0), 0);
  const monthlyExpenses = activeRegular
    .filter((i) => i.type === 'expense')
    .reduce((s, i) => s + (i.monthlyEquivalent ?? 0), 0);
  const monthlyNet = monthlyIncome - monthlyExpenses;

  const upcomingOneTime = oneTimeItems.filter(
    (i) => i.isActive && i.scheduledYm && i.scheduledYm >= currentYearMonth,
  );
  const upcomingIncome = upcomingOneTime
    .filter((i) => i.type === 'income')
    .reduce((s, i) => s + i.displayAmount, 0);
  const upcomingExpense = upcomingOneTime
    .filter((i) => i.type === 'expense')
    .reduce((s, i) => s + i.displayAmount, 0);

  // Salary net preview
  const previewNetSalary =
    recurrence === 'salary'
      ? calculateNetSalary(
          grossSalary ?? 0,
          taxRate ?? 0,
          contributionsRate ?? 0,
          otherDeductions ?? 0,
          benefits,
        )
      : 0;

  // Taxed-income net preview
  const tiNet = useMemo(() => {
    if (recurrence !== 'taxed-income') return null;
    const gross = grossAmount ?? 0;
    const tr = useSalaryTaxSettings
      ? (activeSalary?.taxRate ?? 0)
      : (customTaxRate ?? 0);
    const cr = useSalaryTaxSettings
      ? (activeSalary?.contributionsRate ?? 0)
      : (customContributionsRate ?? 0);
    const od = useSalaryTaxSettings
      ? (activeSalary?.otherDeductions ?? 0)
      : (customOtherDeductions ?? 0);
    return calculateTaxedIncomeNet(gross, tr, cr, od);
  }, [
    recurrence,
    grossAmount,
    useSalaryTaxSettings,
    customTaxRate,
    customContributionsRate,
    customOtherDeductions,
    activeSalary,
  ]);

  // Skip-occurrence chips: upcoming occurrences ∪ future months already skipped.
  const skipChipMonths = useMemo(() => {
    if (recurrence !== 'taxed-income' || tiKind !== 'recurring') return [];
    const upcoming = getUpcomingTaxedIncomeOccurrences(
      {
        kind: 'recurring',
        frequency: frequency as Frequency,
        customIntervalMonths,
        startDate: startDate || undefined,
        scheduledDate: undefined,
        endDate: endDate || undefined,
      },
      currentYearMonth,
      3,
    );
    const futureSkipped = (skippedOccurrences ?? []).filter(
      (m) => m >= currentYearMonth,
    );
    return Array.from(new Set([...upcoming, ...futureSkipped])).sort();
  }, [
    recurrence,
    tiKind,
    frequency,
    customIntervalMonths,
    startDate,
    endDate,
    skippedOccurrences,
    currentYearMonth,
  ]);

  const toggleSkip = (month: string) => {
    const current = getValues('skippedOccurrences') ?? [];
    const next = current.includes(month)
      ? current.filter((m) => m !== month)
      : [...current, month].sort();
    setValue('skippedOccurrences', next, { shouldDirty: true });
  };

  const recurrenceOptions =
    type === 'expense' ? RECURRENCE_OPTIONS_EXPENSE : RECURRENCE_OPTIONS;
  const showAmountAndCategory =
    recurrence === 'recurring' || recurrence === 'one-off';
  const showDateRange =
    showMore &&
    (recurrence === 'recurring' ||
      recurrence === 'salary' ||
      (recurrence === 'taxed-income' && tiKind === 'recurring'));
  const showActiveToggle = showMore && recurrence !== 'one-off';

  // The series behind a repeating item (a salary's is its monthly net income)
  // and the month it was opened from, when that month can be changed on its own.
  const monthTarget = useMemo(() => {
    if (!editingItem || !initialYearMonth || initialYearMonth < currentYearMonth) return null;
    const seriesId =
      editingItem.sourceType === 'recurring'
        ? editingItem.id
        : editingItem.sourceType === 'salary'
          ? (editingItem.originalItem as SalaryConfig).linkedRecurringItemId
          : undefined;
    const item = recurringItems.find((r) => r.id === seriesId);
    if (!item || !isRecurringItemActiveInMonth(item, initialYearMonth)) return null;
    return { item, yearMonth: initialYearMonth, override: findOverride(plannedItems, item.id, initialYearMonth) };
  }, [editingItem, initialYearMonth, currentYearMonth, recurringItems, plannedItems]);
  const editingMonth = !!monthTarget && editScope === 'month';

  const formTitle = editingItem
    ? `Edit ${editingItem.recurrence === 'salary' ? 'Salary' : editingItem.recurrence === 'taxed-income' ? 'Gross Income' : 'Item'}`
    : 'Add Item';

  // Skip the full items list dialog and show only the form when:
  // - autoOpenForm is true (create mode from Add Income/Expense buttons), or
  // - editItemId is set (editing a specific item directly)
  const isStandaloneFormMode = autoOpenForm || !!editItemId;

  const handleFormClose = () => {
    setIsFormOpen(false);
    resetForm();
    if (isStandaloneFormMode) onHide();
  };

  const itemCardDetail = (item: UnifiedItem) => {
    if (!item.paidByCardLinkId || item.type !== 'expense') return null;
    const card = availableCards.find((option) => option.value === item.paidByCardLinkId);
    return (
      <span className="block break-words text-xs text-muted-foreground">
        {card ? `Card: ${card.label}` : cardsLoaded ? 'Card needs review' : 'Card payment'}
      </span>
    );
  };

  const amountColumn = (item: UnifiedItem) => (
    <span
      className={`font-medium ${item.type === 'income' ? 'text-green-600' : 'text-red-600'}`}
    >
      {item.type === 'income' ? '+' : '-'}
      {formatCurrency(item.displayAmount, currency)}
    </span>
  );
  const typeTag = (item: UnifiedItem) => (
    <Tag
      value={item.type}
      severity={item.type === 'income' ? 'success' : 'danger'}
    />
  );
  const statusTag = (item: UnifiedItem) => (
    <Tag
      value={item.isActive ? 'Active' : 'Inactive'}
      severity={item.isActive ? 'success' : 'secondary'}
    />
  );
  const actionsColumn = (item: UnifiedItem) => (
    <div className="flex justify-end gap-1">
      {(item.sourceType === 'recurring' ||
        item.sourceType === 'salary' ||
        item.sourceType === 'taxed-income') && (
        <Button
          icon={item.isActive ? <MdCheckCircle /> : <MdRadioButtonUnchecked />}
          text
          size="small"
          tooltip={item.isActive ? 'Deactivate' : 'Activate'}
          tooltipOptions={{ position: 'top' }}
          aria-label={`${item.isActive ? 'Deactivate' : 'Activate'} ${item.name}`}
          onClick={() => handleToggleActive(item)}
        />
      )}
      <Button
        icon={<MdEdit />}
        text
        size="small"
        tooltip="Edit"
        tooltipOptions={{ position: 'top' }}
        aria-label={`Edit ${item.name}`}
        onClick={() => openEditForm(item)}
      />
      <Button
        icon={<MdDelete />}
        text
        size="small"
        severity="danger"
        tooltip="Delete"
        tooltipOptions={{ position: 'top' }}
        aria-label={`Delete ${item.name}`}
        onClick={() => handleDelete(item)}
      />
    </div>
  );
  // Mobile (< lg) stacked list next to the desktop DataTables (§17 table
  // pattern): name + amount on top, details + the same actions below, so
  // nothing hides off-screen at 390px.
  const mobileItemList = (
    items: UnifiedItem[],
    detail: (item: UnifiedItem) => string,
    sort: {
      value: MobileSortKey;
      options: MobileSortKey[];
      onChange: (key: MobileSortKey) => void;
    },
  ) => (
    isMobile && <div className="space-y-1">
      <div
        className="flex items-center justify-end gap-1 text-xs"
        role="group"
        aria-label="Sort items"
      >
        <span className="text-muted-foreground mr-1">Sort:</span>
        {sort.options.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={sort.value === key}
            onClick={() => sort.onChange(key)}
            className={`min-h-11 px-2 rounded ${sort.value === key ? 'font-semibold bg-muted' : 'opacity-70'}`}
          >
            {MOBILE_SORT_LABELS[key]}
          </button>
        ))}
      </div>
      <ul className="divide-y surface-border border-y">
        {sortMobileItems(items, sort.value).map((item) => (
          <li key={item.id} className="py-2 space-y-1">
            <div className="flex items-start justify-between gap-2">
              <span
                className={`font-medium min-w-0 break-words ${item.isActive ? '' : 'text-muted-foreground'}`}
              >
                {item.name}
              </span>
              <span className="shrink-0 text-right">{amountColumn(item)}</span>
            </div>
            {itemCardDetail(item)}
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground min-w-0 truncate">
                {!item.isActive && 'Inactive · '}
                {detail(item)}
              </span>
              {actionsColumn(item)}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <>
      {!isStandaloneFormMode && (
        <Dialog
          header="Cashflow Items"
          visible={visible}
          onHide={onHide}
          style={{ width: '95vw', maxWidth: '1400px' }}
          maximizable
          modal
          dismissableMask
        >
          <div className="space-y-6">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <Dropdown
                  value={selectedAccountId}
                  aria-label="Cash account"
                  onChange={(e) => {
                    if (e.value !== null) onAccountChange(e.value);
                  }}
                  options={accounts
                    .filter((a) => !a.isArchived)
                    .map((a) => ({ value: a.id, label: a.name }))}
                  optionLabel="label"
                  optionValue="value"
                  placeholder="Select Account"
                  className="w-48"
                />
                <SelectButton
                  aria-label="Show"
                  value={filterType}
                  allowEmpty={false}
                  options={[
                    { label: 'All', value: 'all' },
                    { label: 'Income', value: 'income' },
                    { label: 'Expenses', value: 'expense' },
                  ]}
                  onChange={(e) => { if (e.value) setFilterType(e.value as typeof filterType); }}
                />
              </div>
              <Button
                label="Add Item"
                icon={<MdAdd />}
                disabled={!account || formAccountId !== selectedAccountId}
                onClick={() => openNewForm()}
              />
            </div>

            {/* Items */}
            {failedAccountId === selectedAccountId && (
              <div className="flex flex-wrap items-center justify-center gap-2 py-8" role="status">
                <p>Couldn’t load the items for this account.</p>
                <Button label="Retry" outlined disabled={isLoading} onClick={() => void fetchAll()} />
              </div>
            )}
            {isLoading || (!!selectedAccountId && loadedAccountId !== selectedAccountId && failedAccountId !== selectedAccountId) ? (
              <div className="flex justify-center py-8">
                <ProgressSpinner style={{ width: '40px', height: '40px' }} />
              </div>
            ) : loadedAccountId !== selectedAccountId ? null : regularItems.length === 0 && oneTimeItems.length === 0 ? (
              <div className="text-center py-8 opacity-50">
                No items yet. Click &quot;Add Item&quot; to create one.
              </div>
            ) : (
              <>
                {/* === Regular items === */}
                {regularItems.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold opacity-70">
                      Regular items
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <Card className="p-3!">
                        <div className="text-center">
                          <p className="text-sm text-muted-foreground">
                            ≈ Monthly income
                          </p>
                          <p className="text-xl font-bold text-green-600">
                            {formatCurrency(monthlyIncome, currency)}
                          </p>
                        </div>
                      </Card>
                      <Card className="p-3!">
                        <div className="text-center">
                          <p className="text-sm text-muted-foreground">
                            ≈ Monthly expenses
                          </p>
                          <p className="text-xl font-bold text-red-600">
                            {formatCurrency(monthlyExpenses, currency)}
                          </p>
                        </div>
                      </Card>
                      <Card className="p-3!">
                        <div className="text-center">
                          <p className="text-sm text-muted-foreground">
                            ≈ Net per month
                          </p>
                          <p
                            className={`text-xl font-bold ${monthlyNet >= 0 ? 'text-green-600' : 'text-red-600'}`}
                          >
                            {formatCurrency(monthlyNet, currency)}
                          </p>
                        </div>
                      </Card>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Quarterly amounts are ÷3 and yearly ÷12 to estimate the
                      monthly figure.
                    </p>
                    {mobileItemList(
                      regularItems,
                      (item) =>
                        [
                          recurrenceTag(item.recurrence).label,
                          item.monthlyEquivalent === null
                            ? null
                            : `≈ ${formatCurrency(item.monthlyEquivalent, currency)} / month`,
                          item.category,
                        ]
                          .filter(Boolean)
                          .join(' · '),
                      {
                        value: regularMobileSort,
                        options: ['monthly', 'amount', 'name'],
                        onChange: setRegularMobileSort,
                      },
                    )}
                    {!isMobile && <div className="overflow-x-auto">
                      <DataTable
                        value={regularItems}
                        dataKey="id"
                        size="small"
                        stripedRows
                        rowHover
                        sortField="monthlyEquivalent"
                        sortOrder={-1}
                      >
                        <Column
                          header="Name"
                          body={(item: UnifiedItem) => (
                            <div>
                              <span className="font-medium">{item.name}</span>
                              {item.category && (
                                <span className="block text-xs text-muted-foreground">
                                  {item.category}
                                </span>
                              )}
                              {itemCardDetail(item)}
                            </div>
                          )}
                        />
                        <Column header="Type" body={typeTag} />
                        <Column
                          header="Kind"
                          body={(item: UnifiedItem) => {
                            const t = recurrenceTag(item.recurrence);
                            return (
                              <Tag value={t.label} severity={t.severity} />
                            );
                          }}
                        />
                        <Column
                          header="Amount"
                          align="right"
                          body={amountColumn}
                          sortable
                          sortField="displayAmount"
                        />
                        <Column
                          header="≈ / month"
                          align="right"
                          sortable
                          sortField="monthlyEquivalent"
                          body={(item: UnifiedItem) => (
                            <span
                              className={`${item.type === 'income' ? 'text-green-600' : 'text-red-600'}`}
                            >
                              {item.monthlyEquivalent === null
                                ? '—'
                                : `${item.type === 'income' ? '+' : '-'}${formatCurrency(item.monthlyEquivalent, currency)}`}
                            </span>
                          )}
                        />
                        <Column
                          header="Schedule"
                          body={(item: UnifiedItem) => (
                            <span className="text-xs text-muted-foreground">
                              {item.schedule}
                            </span>
                          )}
                        />
                        <Column
                          header="Status"
                          align="center"
                          body={statusTag}
                        />
                        <Column
                          header="Actions"
                          align="right"
                          body={actionsColumn}
                        />
                      </DataTable>
                    </div>}
                  </div>
                )}

                {/* === One-time items === */}
                {oneTimeItems.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold opacity-70">
                      One-time items
                    </h3>
                    <div className="text-sm flex flex-wrap gap-x-4 gap-y-1">
                      <span className="text-muted-foreground">Upcoming:</span>
                      <span className="text-green-600 font-medium">
                        +{formatCurrency(upcomingIncome, currency)}
                      </span>
                      <span className="text-red-600 font-medium">
                        -{formatCurrency(upcomingExpense, currency)}
                      </span>
                    </div>
                    {mobileItemList(
                      oneTimeItems,
                      (item) =>
                        [
                          item.scheduledYm
                            ? formatYearMonth(item.scheduledYm)
                            : null,
                          item.recurrence === 'taxed-income'
                            ? 'Gross income'
                            : null,
                          item.category,
                        ]
                          .filter(Boolean)
                          .join(' · '),
                      {
                        value: oneTimeMobileSort,
                        options: ['month', 'amount', 'name'],
                        onChange: setOneTimeMobileSort,
                      },
                    )}
                    {!isMobile && <div className="overflow-x-auto">
                      <DataTable
                        value={oneTimeItems}
                        dataKey="id"
                        size="small"
                        stripedRows
                        rowHover
                        sortField="scheduledYm"
                        sortOrder={1}
                      >
                        <Column
                          header="Name"
                          body={(item: UnifiedItem) => (
                            <div>
                              <span className="font-medium">{item.name}</span>
                              {item.recurrence === 'taxed-income' && (
                                <span className="block text-xs text-muted-foreground">
                                  Gross income
                                </span>
                              )}
                              {item.category && (
                                <span className="block text-xs text-muted-foreground">
                                  {item.category}
                                </span>
                              )}
                              {itemCardDetail(item)}
                            </div>
                          )}
                        />
                        <Column header="Type" body={typeTag} />
                        <Column
                          header="Amount"
                          align="right"
                          body={amountColumn}
                          sortable
                          sortField="displayAmount"
                        />
                        <Column
                          header="Month"
                          body={(item: UnifiedItem) => (
                            <span className="text-xs text-muted-foreground">
                              {item.scheduledYm
                                ? formatYearMonth(item.scheduledYm)
                                : ''}
                            </span>
                          )}
                          sortable
                          sortField="scheduledYm"
                        />
                        <Column
                          header="Status"
                          align="center"
                          body={statusTag}
                        />
                        <Column
                          header="Actions"
                          align="right"
                          body={actionsColumn}
                        />
                      </DataTable>
                    </div>}
                  </div>
                )}
              </>
            )}
          </div>
        </Dialog>
      )}

      {/* Form Dialog */}
      <Dialog
        header={formTitle}
        visible={isFormOpen}
        onHide={handleFormClose}
        // The one-month form reports its own changes.
        draft={editingMonth ? undefined : isDirty}
        style={{ width: '550px' }}
        modal
      >
        <p className="mb-4 break-words text-sm text-muted-foreground">
          {account ? `${account.name} (${currency})` : 'Cash account unavailable'}
        </p>
        {monthTarget && (
          <SelectButton
            aria-label="What to change"
            className="mb-4 w-full"
            value={editScope}
            allowEmpty={false}
            options={[
              { label: 'Every time', value: 'series' },
              { label: `Only ${formatYearMonth(monthTarget.yearMonth)}`, value: 'month' },
            ]}
            onChange={(e) => { if (e.value) setEditScope(e.value as 'series' | 'month'); }}
          />
        )}
        {editingMonth && monthTarget && (
          <OccurrenceForm
            key={`${monthTarget.item.id}-${monthTarget.yearMonth}`}
            {...monthTarget}
            categoryPrefs={categoryPrefs}
            currency={currency}
            onCancel={handleFormClose}
            onDone={() => {
              void fetchAll({ silent: true });
              onDataChange?.();
              handleFormClose();
            }}
          />
        )}
        <form onSubmit={submitForm} noValidate hidden={editingMonth} className="space-y-4">
          {/* Type: Income / Expense */}
          <div>
            <label
              id={`${uid}-type`}
              className="text-sm font-medium mb-1 block"
            >
              Type
            </label>
            <Controller
              name="type"
              control={control}
              render={({ field }) => (
                <SelectButton
                  aria-labelledby={`${uid}-type`}
                  value={field.value}
                  onChange={(e) => {
                    const val = e.value as 'income' | 'expense';
                    if (!val) return;
                    field.onChange(val);
                    const rec = getValues('recurrence');
                    if (
                      val === 'expense' &&
                      (rec === 'salary' || rec === 'taxed-income')
                    ) {
                      setValue('recurrence', 'recurring');
                    }
                  }}
                  options={TYPE_OPTIONS}
                  optionLabel="label"
                  optionValue="value"
                  className="w-full"
                  disabled={
                    editingItem?.sourceType === 'salary' ||
                    editingItem?.sourceType === 'taxed-income'
                  }
                />
              )}
            />
          </div>

          {/* Amount (recurring / one-off) */}
          {showAmountAndCategory && (
            <div>
              <label htmlFor={`${uid}-amount`} className="text-sm font-medium">
                Amount ({currency})
              </label>
              <Controller
                name="amount"
                control={control}
                render={({ field }) => (
                  <InputNumber
                    aria-invalid={!!errors.amount}
                    aria-describedby={
                      errors.amount ? `${uid}-amount-error` : undefined
                    }
                    inputId={`${uid}-amount`}
                    inputRef={amountRef}
                    autoFocus={!editingItem}
                    value={field.value ?? null}
                    onValueChange={(e) => field.onChange(e.value ?? undefined)}
                    mode="currency"
                    currency={currency}
                    locale="fi-FI"
                    placeholder="0,00"
                    className="w-full"
                  />
                )}
              />
              {errors.amount && (
                <small
                  id={`${uid}-amount-error`}
                  role="alert"
                  className="text-red-500"
                >
                  {errors.amount.message}
                </small>
              )}
            </div>
          )}

          {/* Name */}
          <div>
            <label htmlFor={`${uid}-name`} className="text-sm font-medium">
              Name
            </label>
            <Controller
              name="name"
              control={control}
              render={({ field }) => (
                <InputText
                  aria-invalid={!!errors.name}
                  aria-describedby={
                    errors.name ? `${uid}-name-error` : undefined
                  }
                  id={`${uid}-name`}
                  value={field.value}
                  onChange={(e) => {
                    const name = e.target.value;
                    field.onChange(name);
                    // Auto-suggest a category from the name while the category is
                    // untouched ("Netflix" → Entertainment). Recurring/one-off only.
                    const cat = getValues('category');
                    const canGuess =
                      !editingItem &&
                      showAmountAndCategory &&
                      (!cat || categoryAutoSet);
                    if (canGuess) {
                      const guess = guessItemCategory(name, getValues('type'));
                      // Never suggest a category the user removed in Settings.
                      const suggested = guess && resolveItemCategories(categoryPrefs).includes(guess) ? guess : null;
                      if (suggested && suggested !== cat) {
                        setCategoryAutoSet(true);
                        setValue('category', suggested);
                      } else if (!suggested && categoryAutoSet) {
                        setValue('category', '');
                      }
                    }
                  }}
                  placeholder={
                    recurrence === 'salary'
                      ? 'e.g., Main Job'
                      : recurrence === 'taxed-income'
                        ? 'e.g., Holiday bonus, Annual bonus'
                        : type === 'income'
                          ? 'e.g., Freelance Work, Dividends'
                          : 'e.g., Rent, Groceries, Netflix'
                  }
                  className="w-full"
                />
              )}
            />
            {errors.name && (
              <small
                id={`${uid}-name-error`}
                role="alert"
                className="text-red-500"
              >
                {errors.name.message}
              </small>
            )}
          </div>

          {/* Category (recurring / one-off) */}
          {showAmountAndCategory && (
            <div>
              <Controller
                name="category"
                control={control}
                render={({ field }) => (
                  <>
                    <label
                      htmlFor={`${uid}-category`}
                      className="text-sm font-medium"
                    >
                      Category
                      {categoryAutoSet && field.value ? (
                        <span className="ml-1 text-xs text-muted-foreground">
                          (suggested)
                        </span>
                      ) : null}
                    </label>
                    <Dropdown
                      inputId={`${uid}-category`}
                      value={field.value}
                      onChange={(e) => {
                        setCategoryAutoSet(false);
                        field.onChange(e.value);
                      }}
                      options={[
                        { value: '', label: 'None' },
                        ...resolveItemCategories(categoryPrefs, field.value).map((c) => ({ value: c, label: c })),
                      ]}
                      optionLabel="label"
                      optionValue="value"
                      placeholder="Select a category"
                      className="w-full"
                    />
                  </>
                )}
              />
            </div>
          )}

          {/* Recurrence */}
          <div>
            <label
              id={`${uid}-recurrence`}
              className="text-sm font-medium mb-1 block"
            >
              How often
            </label>
            <Controller
              name="recurrence"
              control={control}
              render={({ field }) => (
                <SelectButton
                  aria-labelledby={`${uid}-recurrence`}
                  value={field.value}
                  onChange={(e) => {
                    const val = e.value as FormRecurrence;
                    if (!val) return;
                    field.onChange(val);
                    if (val === 'salary' || val === 'taxed-income')
                      setValue('type', 'income');
                    if (val === 'taxed-income' && !editingItem)
                      setValue('frequency', 'yearly');
                  }}
                  options={recurrenceOptions}
                  optionLabel="label"
                  optionValue="value"
                  className="w-full"
                  disabled={!!editingItem}
                />
              )}
            />
            {type === 'income' && <HelpTip text="Salary and gross income work out what is left after tax. Use gross income for a bonus or holiday pay." />}
          </div>

          {/* Paid by card (expenses only) */}
          {(showMore || paidByCardLinkId) &&
            type === 'expense' &&
            showAmountAndCategory &&
            (availableCards.length > 0 || paidByCardLinkId) && (
              <div>
                <label
                  htmlFor={`${uid}-paid-by-card`}
                  className="text-sm font-medium"
                >
                  Paid by card
                </label>
                <Controller
                  name="paidByCardLinkId"
                  control={control}
                  render={({ field }) => (
                    <Dropdown
                      inputId={`${uid}-paid-by-card`}
                      value={field.value}
                      onChange={(e) => { if (e.value !== null) field.onChange(e.value); }}
                      aria-invalid={cardSelectionNeedsRepair && cardsLoaded}
                      aria-describedby={selectedCardUnavailable ? `${uid}-card-status` : undefined}
                      options={[
                        { value: '', label: 'Paid from cash' },
                        ...availableCards,
                      ]}
                      optionLabel="label"
                      optionValue="value"
                      placeholder={selectedCardUnavailable ? unavailableCardLabel : 'Paid from cash'}
                      className="w-full"
                    />
                  )}
                />
                {selectedCardUnavailable ? (
                  <p id={`${uid}-card-status`} role="status" className="mt-1 text-sm text-muted-foreground">
                    {cardStatus} {cardsLoaded || cardsFailed ? 'Choose a card or cash to change the payment.' : ''}
                  </p>
                ) : (
                  <HelpTip text="Card expenses are included in the card bill for this account." />
                )}
              </div>
            )}

          {/* Usual day (recurring / one-off) — feeds Home's "Coming up" */}
          {showMore && showAmountAndCategory && (
            <div>
              <label htmlFor={`${uid}-due-day`} className="text-sm font-medium">
                Day of the month (optional)
              </label>
              <Controller
                name="dueDay"
                control={control}
                render={({ field }) => (
                  <InputNumber
                    inputId={`${uid}-due-day`}
                    aria-invalid={!!errors.dueDay}
                    value={field.value ?? null}
                    onValueChange={(e) => field.onChange(e.value)}
                    min={1}
                    max={31}
                    maxFractionDigits={0}
                    placeholder="e.g. 15"
                    className="w-full"
                  />
                )}
              />
              {errors.dueDay && (
                <small role="alert" className="text-red-500">{errors.dueDay.message}</small>
              )}
              <HelpTip text="Shown under Coming up on Home. Leave empty to use the day it usually appears in your bank history." />
            </div>
          )}

          {/* Fixed amount (expenses only) */}
          {showMore && type === 'expense' && showAmountAndCategory && (
            <div>
              <div className="flex items-center gap-2">
                <Controller
                  name="isFixedAmount"
                  control={control}
                  render={({ field }) => (
                    <Checkbox
                      inputId="fixed-amount"
                      checked={!!field.value}
                      onChange={(e) => field.onChange(e.checked ?? false)}
                    />
                  )}
                />
                <label
                  htmlFor="fixed-amount"
                  className="text-sm font-medium cursor-pointer"
                >
                  Fixed amount
                </label>
              </div>
              <HelpTip text="This bill is always exactly this amount. Don't estimate what's left from other spending in its category — only mark it paid when the matching bank payment appears." />
            </div>
          )}

          {/* === SALARY SPECIFIC FIELDS === */}
          {recurrence === 'salary' && (
            <>
              {!editingItem && taxDefaults && (
                <p className="text-xs text-muted-foreground">
                  Rates below are prefilled from your defaults (Settings →
                  Finance). Editing them here only affects this salary.
                </p>
              )}
              <div>
                <label
                  htmlFor={`${uid}-gross-salary-monthly`}
                  className="text-sm font-medium"
                >
                  Gross Salary (Monthly)
                </label>
                <Controller
                  name="grossSalary"
                  control={control}
                  render={({ field }) => (
                    <InputNumber
                      aria-invalid={!!errors.grossSalary}
                      aria-describedby={
                        errors.grossSalary
                          ? `${uid}-grossSalary-error`
                          : undefined
                      }
                      inputId={`${uid}-gross-salary-monthly`}
                      value={field.value ?? null}
                      onValueChange={(e) =>
                        field.onChange(e.value ?? undefined)
                      }
                      mode="currency"
                      currency={currency}
                      locale="fi-FI"
                      placeholder="Your monthly gross salary"
                      className="w-full"
                    />
                  )}
                />
                {errors.grossSalary && (
                  <small
                    id={`${uid}-grossSalary-error`}
                    role="alert"
                    className="text-red-500"
                  >
                    {errors.grossSalary.message}
                  </small>
                )}
                <HelpTip text="Your salary before taxes and deductions. The net amount will be calculated automatically." />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor={`${uid}-tax-rate`}
                    className="text-sm font-medium"
                  >
                    Tax Rate (%)
                  </label>
                  <Controller
                    name="taxRate"
                    control={control}
                    render={({ field }) => (
                      <InputNumber
                        inputId={`${uid}-tax-rate`}
                        value={field.value ?? null}
                        onValueChange={(e) =>
                          field.onChange(e.value ?? undefined)
                        }
                        suffix=" %"
                        locale="fi-FI"
                        minFractionDigits={0}
                        maxFractionDigits={2}
                        placeholder="e.g., 25,50"
                        className="w-full"
                      />
                    )}
                  />
                  <HelpTip text="Your income tax rate." />
                </div>
                <div>
                  <label
                    htmlFor={`${uid}-contributions`}
                    className="text-sm font-medium"
                  >
                    Contributions (%)
                  </label>
                  <Controller
                    name="contributionsRate"
                    control={control}
                    render={({ field }) => (
                      <InputNumber
                        inputId={`${uid}-contributions`}
                        value={field.value ?? null}
                        onValueChange={(e) =>
                          field.onChange(e.value ?? undefined)
                        }
                        suffix=" %"
                        locale="fi-FI"
                        minFractionDigits={0}
                        maxFractionDigits={2}
                        placeholder="e.g., 7,15"
                        className="w-full"
                      />
                    )}
                  />
                  <HelpTip text="Social security or pension contributions." />
                </div>
              </div>
              <div>
                <label
                  htmlFor={`${uid}-other-deductions-fixed`}
                  className="text-sm font-medium"
                >
                  Other Deductions (Fixed Amount)
                </label>
                <Controller
                  name="otherDeductions"
                  control={control}
                  render={({ field }) => (
                    <InputNumber
                      inputId={`${uid}-other-deductions-fixed`}
                      value={field.value ?? null}
                      onValueChange={(e) => field.onChange(e.value ?? 0)}
                      mode="currency"
                      currency={currency}
                      locale="fi-FI"
                      placeholder="0,00"
                      className="w-full"
                    />
                  )}
                />
                <HelpTip text="Any fixed monthly deductions (e.g., union fees, insurance)." />
              </div>

              {/* Benefits */}
              <Controller
                name="benefits"
                control={control}
                render={({ field }) => {
                  const list = field.value ?? [];
                  return (
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <label className="text-sm font-medium">Benefits</label>
                        <Button
                          label="Add Benefit"
                          icon={<MdAdd />}
                          size="small"
                          text
                          onClick={() =>
                            field.onChange([
                              ...list,
                              {
                                id: crypto.randomUUID(),
                                name: '',
                                amount: 0,
                                isTaxable: true,
                              },
                            ])
                          }
                        />
                      </div>
                      <HelpTip text="Additional benefits like meal vouchers, health insurance, etc. Mark whether each benefit is taxable." />
                      {list.length > 0 && (
                        <div className="space-y-2 mt-2">
                          {list.map((benefit, index) => (
                            <div
                              key={benefit.id}
                              className="flex items-center gap-2 p-2 bg-muted rounded-lg"
                            >
                              <InputText
                                aria-label="Benefit name"
                                placeholder="e.g., Meal Voucher"
                                value={benefit.name}
                                onChange={(e) => {
                                  const next = [...list];
                                  next[index] = {
                                    ...next[index],
                                    name: e.target.value,
                                  };
                                  field.onChange(next);
                                }}
                                className="flex-1"
                                size={1}
                              />
                              <InputNumber
                                placeholder="0"
                                value={benefit.amount}
                                onValueChange={(e) => {
                                  const next = [...list];
                                  next[index] = {
                                    ...next[index],
                                    amount: e.value ?? 0,
                                  };
                                  field.onChange(next);
                                }}
                                mode="currency"
                                currency={currency}
                                locale="fi-FI"
                                className="w-36"
                              />
                              <div className="flex items-center gap-1 shrink-0">
                                <InputSwitch
                                  aria-label={`${benefit.name || 'Benefit'} is taxable`}
                                  checked={benefit.isTaxable}
                                  onChange={(e) => {
                                    const next = [...list];
                                    next[index] = {
                                      ...next[index],
                                      isTaxable: e.value ?? true,
                                    };
                                    field.onChange(next);
                                  }}
                                />
                                <span className="text-xs whitespace-nowrap">
                                  {benefit.isTaxable ? 'Taxable' : 'Non-tax'}
                                </span>
                              </div>
                              <Button
                                icon={<MdClose />}
                                rounded
                                text
                                severity="danger"
                                size="small"
                                aria-label={`Remove ${benefit.name || 'benefit'}`}
                                onClick={() =>
                                  field.onChange(
                                    list.filter((_, i) => i !== index),
                                  )
                                }
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }}
              />

              {/* Net salary preview */}
              <div className="p-4 bg-muted rounded-lg space-y-1">
                {benefits.length > 0 && (
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Taxable Gross</span>
                    <span>
                      {formatCurrency(
                        (grossSalary ?? 0) +
                          benefits
                            .filter((b) => b.isTaxable)
                            .reduce((s, b) => s + b.amount, 0),
                        currency,
                      )}
                    </span>
                  </div>
                )}
                <div className="flex justify-between items-center">
                  <span className="text-sm text-muted-foreground">
                    Calculated Net Salary
                  </span>
                  <span className="text-xl font-bold text-green-600">
                    {formatCurrency(previewNetSalary, currency)}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Controller
                  name="isLinkedToRecurring"
                  control={control}
                  render={({ field }) => (
                    <InputSwitch
                      inputId={`${uid}-linked-recurring`}
                      checked={!!field.value}
                      onChange={(e) => field.onChange(e.value ?? false)}
                    />
                  )}
                />
                <label htmlFor={`${uid}-linked-recurring`} className="text-sm">
                  Add as recurring income item
                </label>
              </div>
              <HelpTip text="When enabled, a recurring income entry is automatically created based on the net salary." />
            </>
          )}

          {/* === GROSS (TAXED) INCOME SPECIFIC FIELDS === */}
          {recurrence === 'taxed-income' && (
            <>
              <div>
                <label
                  htmlFor={`${uid}-gross-amount`}
                  className="text-sm font-medium"
                >
                  Gross Amount ({currency})
                </label>
                <Controller
                  name="grossAmount"
                  control={control}
                  render={({ field }) => (
                    <InputNumber
                      aria-invalid={!!errors.grossAmount}
                      aria-describedby={
                        errors.grossAmount
                          ? `${uid}-grossAmount-error`
                          : undefined
                      }
                      inputId={`${uid}-gross-amount`}
                      value={field.value ?? null}
                      onValueChange={(e) =>
                        field.onChange(e.value ?? undefined)
                      }
                      mode="currency"
                      currency={currency}
                      locale="fi-FI"
                      placeholder="Amount before tax"
                      className="w-full"
                    />
                  )}
                />
                {errors.grossAmount && (
                  <small
                    id={`${uid}-grossAmount-error`}
                    role="alert"
                    className="text-red-500"
                  >
                    {errors.grossAmount.message}
                  </small>
                )}
                <HelpTip text="The gross (pre-tax) amount, e.g. a holiday bonus or one-time bonus." />
              </div>

              <div>
                <label
                  id={`${uid}-when`}
                  className="text-sm font-medium mb-1 block"
                >
                  When
                </label>
                <Controller
                  name="tiKind"
                  control={control}
                  render={({ field }) => (
                    <SelectButton
                      aria-labelledby={`${uid}-when`}
                      value={field.value}
                      onChange={(e) => {
                        if (e.value) field.onChange(e.value);
                      }}
                      options={TI_KIND_OPTIONS}
                      optionLabel="label"
                      optionValue="value"
                      className="w-full"
                    />
                  )}
                />
              </div>

              <div className="flex items-center gap-2">
                <Controller
                  name="useSalaryTaxSettings"
                  control={control}
                  render={({ field }) => (
                    <InputSwitch
                      inputId={`${uid}-use-salary-tax`}
                      checked={!!field.value}
                      disabled={!hasActiveSalary}
                      onChange={(e) => field.onChange(e.value ?? false)}
                    />
                  )}
                />
                <label htmlFor={`${uid}-use-salary-tax`} className="text-sm">
                  Use my salary&apos;s tax settings
                </label>
              </div>
              {hasActiveSalary ? (
                <HelpTip text="Applies the active salary's tax and contribution rates. If those rates change, this recomputes automatically." />
              ) : (
                <HelpTip text="No active salary on this account — enter the tax and contribution rates manually below." />
              )}

              {!useSalaryTaxSettings && (
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label
                        htmlFor={`${uid}-tax-rate-2`}
                        className="text-sm font-medium"
                      >
                        Tax Rate (%)
                      </label>
                      <Controller
                        name="customTaxRate"
                        control={control}
                        render={({ field }) => (
                          <InputNumber
                            inputId={`${uid}-tax-rate-2`}
                            value={field.value ?? null}
                            onValueChange={(e) =>
                              field.onChange(e.value ?? undefined)
                            }
                            suffix=" %"
                            locale="fi-FI"
                            minFractionDigits={0}
                            maxFractionDigits={2}
                            placeholder="e.g., 30"
                            className="w-full"
                          />
                        )}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`${uid}-contributions-2`}
                        className="text-sm font-medium"
                      >
                        Contributions (%)
                      </label>
                      <Controller
                        name="customContributionsRate"
                        control={control}
                        render={({ field }) => (
                          <InputNumber
                            inputId={`${uid}-contributions-2`}
                            value={field.value ?? null}
                            onValueChange={(e) =>
                              field.onChange(e.value ?? undefined)
                            }
                            suffix=" %"
                            locale="fi-FI"
                            minFractionDigits={0}
                            maxFractionDigits={2}
                            placeholder="e.g., 8"
                            className="w-full"
                          />
                        )}
                      />
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor={`${uid}-other-deductions-fixed-2`}
                      className="text-sm font-medium"
                    >
                      Other Deductions (Fixed Amount)
                    </label>
                    <Controller
                      name="customOtherDeductions"
                      control={control}
                      render={({ field }) => (
                        <InputNumber
                          inputId={`${uid}-other-deductions-fixed-2`}
                          value={field.value ?? null}
                          onValueChange={(e) => field.onChange(e.value ?? 0)}
                          mode="currency"
                          currency={currency}
                          locale="fi-FI"
                          placeholder="0,00"
                          className="w-full"
                        />
                      )}
                    />
                  </div>
                </>
              )}

              {/* Net preview */}
              {tiNet && (
                <div className="p-4 bg-muted rounded-lg space-y-1">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Tax</span>
                    <span>−{formatCurrency(tiNet.taxAmount, currency)}</span>
                  </div>
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Contributions</span>
                    <span>
                      −{formatCurrency(tiNet.contributionsAmount, currency)}
                    </span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-sm text-muted-foreground">Calculated Net</span>
                    <span className="text-xl font-bold text-green-600">
                      {formatCurrency(tiNet.netAmount, currency)}
                    </span>
                  </div>
                </div>
              )}

              {/* Schedule */}
              {tiKind === 'one-off' ? (
                <div>
                  <label
                    htmlFor={`${uid}-scheduled-month`}
                    className="text-sm font-medium"
                  >
                    Scheduled Month
                  </label>
                  <Controller
                    name="scheduledDate"
                    control={control}
                    render={({ field }) => (
                      <MonthPicker
                        aria-invalid={!!errors.scheduledDate}
                        aria-describedby={
                          errors.scheduledDate
                            ? `${uid}-scheduledDate-error`
                            : undefined
                        }
                        inputId={`${uid}-scheduled-month`}
                        value={field.value ?? ''}
                        onChange={field.onChange}
                        placeholder="When is it paid?"
                      />
                    )}
                  />
                  {errors.scheduledDate && (
                    <small
                      id={`${uid}-scheduledDate-error`}
                      role="alert"
                      className="text-red-500"
                    >
                      {errors.scheduledDate.message}
                    </small>
                  )}
                </div>
              ) : (
                <>
                  <div>
                    <label
                      htmlFor={`${uid}-frequency`}
                      className="text-sm font-medium"
                    >
                      Frequency
                    </label>
                    <Controller
                      name="frequency"
                      control={control}
                      render={({ field }) => (
                        <Dropdown
                          inputId={`${uid}-frequency`}
                          value={field.value}
                          onChange={(e) => field.onChange(e.value)}
                          options={FREQUENCIES}
                          optionLabel="label"
                          optionValue="value"
                          className="w-full"
                        />
                      )}
                    />
                    <HelpTip text="How often this amount is paid (holiday pay is typically yearly)." />
                  </div>
                  {frequency === 'custom' && (
                    <div>
                      <label
                        htmlFor={`${uid}-interval-months`}
                        className="text-sm font-medium"
                      >
                        Interval (months)
                      </label>
                      <Controller
                        name="customIntervalMonths"
                        control={control}
                        render={({ field }) => (
                          <InputNumber
                            inputId={`${uid}-interval-months`}
                            value={field.value ?? null}
                            onValueChange={(e) =>
                              field.onChange(e.value ?? undefined)
                            }
                            placeholder="e.g., 6"
                            className="w-full"
                            min={1}
                            showButtons
                          />
                        )}
                      />
                    </div>
                  )}
                  {skipChipMonths.length > 0 && (
                    <div>
                      <label className="text-sm font-medium mb-1 block">
                        Skip occurrences
                      </label>
                      <div className="flex flex-wrap gap-2">
                        {skipChipMonths.map((month) => {
                          const isSkipped = (skippedOccurrences ?? []).includes(
                            month,
                          );
                          return (
                            <Button
                              key={month}
                              label={formatYearMonth(month)}
                              size="small"
                              outlined={!isSkipped}
                              severity={isSkipped ? 'danger' : 'secondary'}
                              icon={
                                isSkipped ? (
                                  <UiCloseIcon size={16} />
                                ) : undefined
                              }
                              onClick={() => toggleSkip(month)}
                            />
                          );
                        })}
                      </div>
                      <HelpTip text="Tap a month to skip that occurrence — e.g. a year when the holiday bonus isn't paid." />
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {/* === RECURRING SPECIFIC FIELDS === */}
          {recurrence === 'recurring' && (
            <>
              <div>
                <label
                  htmlFor={`${uid}-frequency-2`}
                  className="text-sm font-medium"
                >
                  Frequency
                </label>
                <Controller
                  name="frequency"
                  control={control}
                  render={({ field }) => (
                    <Dropdown
                      inputId={`${uid}-frequency-2`}
                      value={field.value}
                      onChange={(e) => field.onChange(e.value)}
                      options={FREQUENCIES}
                      optionLabel="label"
                      optionValue="value"
                      className="w-full"
                    />
                  )}
                />
                <HelpTip text="How often this item repeats. Use 'Custom' for non-standard intervals." />
              </div>
              {frequency === 'custom' && (
                <div>
                  <label
                    htmlFor={`${uid}-interval-months-2`}
                    className="text-sm font-medium"
                  >
                    Interval (months)
                  </label>
                  <Controller
                    name="customIntervalMonths"
                    control={control}
                    render={({ field }) => (
                      <InputNumber
                        inputId={`${uid}-interval-months-2`}
                        value={field.value ?? null}
                        onValueChange={(e) =>
                          field.onChange(e.value ?? undefined)
                        }
                        placeholder="e.g., 3 for quarterly"
                        className="w-full"
                        min={1}
                        showButtons
                      />
                    )}
                  />
                  <HelpTip text="Number of months between each occurrence." />
                </div>
              )}
            </>
          )}

          {/* === ONE-OFF SPECIFIC FIELDS === */}
          {recurrence === 'one-off' && (
            <div>
              <label
                htmlFor={`${uid}-scheduled-month-2`}
                className="text-sm font-medium"
              >
                Scheduled Month
              </label>
              <Controller
                name="scheduledDate"
                control={control}
                render={({ field }) => (
                  <MonthPicker
                    aria-invalid={!!errors.scheduledDate}
                    aria-describedby={
                      errors.scheduledDate
                        ? `${uid}-scheduledDate-error`
                        : undefined
                    }
                    inputId={`${uid}-scheduled-month-2`}
                    value={field.value ?? ''}
                    onChange={field.onChange}
                    placeholder="When will this happen?"
                  />
                )}
              />
              {errors.scheduledDate && (
                <small
                  id={`${uid}-scheduledDate-error`}
                  role="alert"
                  className="text-red-500"
                >
                  {errors.scheduledDate.message}
                </small>
              )}
              <HelpTip text="The month this one-time item is expected to occur." />
            </div>
          )}

          {/* Reimbursement (one-off expenses only) */}
          {showMore && recurrence === 'one-off' && type === 'expense' && (
            <div>
              <div className="flex items-center gap-2">
                <Controller
                  name="isReimbursable"
                  control={control}
                  render={({ field }) => (
                    <Checkbox
                      inputId="expect-reimbursement"
                      checked={!!field.value}
                      onChange={(e) => {
                        field.onChange(e.checked ?? false);
                        if (
                          e.checked &&
                          !getValues('expectedReimbursementMonth')
                        ) {
                          setValue(
                            'expectedReimbursementMonth',
                            getCurrentYearMonth(),
                          );
                        }
                      }}
                    />
                  )}
                />
                <label
                  htmlFor="expect-reimbursement"
                  className="text-sm font-medium cursor-pointer"
                >
                  Expect reimbursement
                </label>
              </div>
              <HelpTip text="The expense still hits your cash as usual; a matching 'Reimbursement' income line is projected in the month you expect the money back, until it's marked received." />
              {isReimbursable && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                  <div>
                    <label
                      htmlFor={`${uid}-expected-month`}
                      className="text-sm font-medium"
                    >
                      Expected Month
                    </label>
                    <Controller
                      name="expectedReimbursementMonth"
                      control={control}
                      render={({ field }) => (
                        <MonthPicker
                          aria-invalid={!!errors.expectedReimbursementMonth}
                          aria-describedby={
                            errors.expectedReimbursementMonth
                              ? `${uid}-expectedReimbursementMonth-error`
                              : undefined
                          }
                          inputId={`${uid}-expected-month`}
                          value={field.value ?? ''}
                          onChange={field.onChange}
                          placeholder="When is it paid back?"
                        />
                      )}
                    />
                    {errors.expectedReimbursementMonth && (
                      <small
                        id={`${uid}-expectedReimbursementMonth-error`}
                        role="alert"
                        className="text-red-500"
                      >
                        {errors.expectedReimbursementMonth.message}
                      </small>
                    )}
                  </div>
                  {editingItem?.sourceType === 'planned' &&
                    !!(editingItem.originalItem as PlannedItem)
                      .isReimbursable && (
                      <div>
                        <label
                          id={`${uid}-status`}
                          className="text-sm font-medium"
                        >
                          Status
                        </label>
                        <Controller
                          name="reimbursementStatus"
                          control={control}
                          render={({ field }) => (
                            <SelectButton
                              aria-labelledby={`${uid}-status`}
                              value={field.value}
                              onChange={(e) => {
                                if (e.value) field.onChange(e.value);
                              }}
                              options={REIMBURSEMENT_STATUS_OPTIONS}
                              optionLabel="label"
                              optionValue="value"
                              className="w-full"
                            />
                          )}
                        />
                        <HelpTip text="Mark as received once the money arrives — the projected income line then disappears." />
                      </div>
                    )}
                </div>
              )}
            </div>
          )}

          {/* Date range (recurring / salary / recurring taxed income) */}
          {showDateRange && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor={`${uid}-start-month`}
                  className="text-sm font-medium"
                >
                  Start Month
                </label>
                <Controller
                  name="startDate"
                  control={control}
                  render={({ field }) => (
                    <MonthPicker
                      inputId={`${uid}-start-month`}
                      value={field.value ?? ''}
                      onChange={field.onChange}
                      placeholder="First month"
                    />
                  )}
                />
                <HelpTip text="First month this item takes effect." />
              </div>
              <div>
                <label
                  htmlFor={`${uid}-end-month-opt`}
                  className="text-sm font-medium"
                >
                  End Month (opt)
                </label>
                <Controller
                  name="endDate"
                  control={control}
                  render={({ field }) => (
                    <MonthPicker
                      inputId={`${uid}-end-month-opt`}
                      value={field.value ?? ''}
                      onChange={field.onChange}
                      placeholder="Leave empty = ongoing"
                    />
                  )}
                />
                <HelpTip text="Leave empty to continue indefinitely." />
              </div>
            </div>
          )}

          {/* Active toggle (recurring / salary / taxed income) */}
          {showActiveToggle && (
            <div className="flex items-center gap-2">
              <Controller
                name="isActive"
                control={control}
                render={({ field }) => (
                  <InputSwitch
                    inputId={`${uid}-active`}
                    checked={!!field.value}
                    onChange={(e) => field.onChange(e.value ?? false)}
                  />
                )}
              />
              <label htmlFor={`${uid}-active`} className="text-sm">
                Active
              </label>
              <HelpTip text="Inactive items are paused and won't appear in projections." />
            </div>
          )}

          {/* A recurring item opened from another month starts there; say so while
              the date fields are still tucked away. */}
          {!showMore && !editingItem && recurrence !== 'one-off' && startDate && startDate > currentYearMonth && (
            <p className="text-sm text-muted-foreground">
              Starts in {formatYearMonth(startDate)}. Change it under “More options”.
            </p>
          )}

          {/* More options */}
          {!showMore && (
            <Button
              label="More options"
              icon={<UiChevronIcon size={16} />}
              text
              size="small"
              severity="secondary"
              className="self-start"
              onClick={() => setShowMore(true)}
            />
          )}

          {/* Buttons */}
          <div className="flex flex-wrap justify-between gap-2 pt-2">
            <div>
              {editingItem && (
                <Button
                  icon={<MdDelete />}
                  severity="danger"
                  outlined
                  aria-label="Delete item"
                  onClick={handleDeleteFromForm}
                  loading={isDeleting}
                  disabled={isSaving}
                >
                  <span className="hidden sm:inline ml-2">Delete</span>
                </Button>
              )}
            </div>
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              <Button
                label="Cancel"
                severity="secondary"
                outlined
                onClick={handleFormClose}
                disabled={isSaving || isDeleting}
              />
              {!editingItem && showAmountAndCategory && (
                <Button
                  // Not a submit button: Enter presses the first of those, and
                  // Enter means "Save".
                  label="Save & add another"
                  outlined
                  disabled={isSaving || !account || cardSelectionNeedsRepair}
                  onClick={(e) => { addAnotherRef.current = true; e.currentTarget.form?.requestSubmit(); }}
                />
              )}
              <Button
                type="submit"
                label="Save"
                icon={<MdCheck />}
                loading={isSaving}
                disabled={isDeleting || !account || cardSelectionNeedsRepair}
              />
            </div>
          </div>
        </form>
      </Dialog>
    </>
  );
}
