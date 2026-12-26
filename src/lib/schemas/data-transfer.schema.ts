import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { findReconciliationConflict } from '@/lib/data-transfer-utils';
import { merchantKey } from '@/lib/spending';
import { idSchema, yearMonthSchema } from './id.schema';
import type {
  FinancialAccount,
  RecurringItem,
  PlannedItem,
  SalaryConfig,
  TaxedIncome,
  InvestmentAccount,
  InvestmentContribution,
  Debt,
  DebtReferenceRate,
  DebtExtraPayment,
  Receivable,
  ReceivableRepayment,
  Goal,
  Budget,
  MerchantRule,
  Trip,
  BalanceSnapshot,
  ReconciliationAdjustment,
  ReconciliationSession,
  UserPreferences,
} from '@/types';

// Envelope for the Settings → Data & Export JSON backup. Per-entity validation
// is deliberately minimal: loose objects let unknown/new fields survive an
// export → import round-trip across app versions. Check:
// - safe row identifiers before they become database keys;
// - the month, value and identity of each reconciliation record;
// - the fields the projection loops iterate over (months, frequencies,
//   intervals, horizons) are well-formed, so a stored row can't stall
//   `calculateProjection` (see `getPlannedRepeatingOccurrences`).
// Any mismatch rejects the whole payload — nothing is written.
const entityRow = z.looseObject({ id: idSchema });

// Row caps: the 20 MB server-action body limit is global. Generous for
// a household (years of data), small enough
// to bound the disk/CPU one request can consume.
export const MAX_IMPORT_ROWS_PER_ARRAY = 20_000;
export const MAX_IMPORT_ROWS_TOTAL = 50_000;
const rows = <T extends z.ZodType>(row: T) => z.array(row).max(MAX_IMPORT_ROWS_PER_ARRAY);

// Optional month fields have been stored absent, as '' (cleared form field) or
// as null; all three mean "not set".
const optionalMonth = z.union([yearMonthSchema, z.literal(''), z.null()]).optional();
const frequencySchema = z.enum(['monthly', 'quarterly', 'yearly', 'custom']);
const intervalMonthsSchema = z.number().int().positive().max(1200).nullish();

const recurringRow = entityRow.extend({
  frequency: frequencySchema,
  customIntervalMonths: intervalMonthsSchema,
  startDate: yearMonthSchema,
  endDate: optionalMonth,
});

const plannedRow = entityRow.extend({
  kind: z.enum(['one-off', 'repeating']),
  frequency: frequencySchema.nullish(),
  customIntervalMonths: intervalMonthsSchema,
  scheduledDate: optionalMonth,
  firstOccurrence: optionalMonth,
  endDate: optionalMonth,
});

// `planningHorizonMonths: -1` is the "Custom End Date" option (PLANNING_HORIZONS);
// it must then carry a real `customEndDate`.
const accountRow = entityRow.extend({
  startingDate: yearMonthSchema,
  planningHorizonMonths: z.union([z.literal(-1), z.number().int().min(1).max(600)]),
  customEndDate: optionalMonth,
  recurringItems: rows(recurringRow),
  plannedItems: rows(plannedRow),
  salaryConfigs: rows(entityRow),
  taxedIncomes: rows(entityRow),
});

const budgetLineRow = z.looseObject({
  month: optionalMonth,
  startMonth: optionalMonth,
  endMonth: optionalMonth,
});
const budgetRow = entityRow.extend({
  startMonth: yearMonthSchema,
  endMonth: yearMonthSchema,
  lines: rows(budgetLineRow).optional(),
});

// Trips (export v2+). The per-diem engine iterates one slice per 24 h between
// `startDateTime` and `endDateTime` (`computeTripHours` / `generateTripDays`),
// so both must be real local date-times, in order, and at most
// MAX_IMPORT_TRIP_DAYS apart. `rates` must carry the country-rate map the
// engine reads. Unknown fields still round-trip (loose objects).
export const MAX_IMPORT_TRIP_DAYS = 1830; // 5 years — far beyond any business trip
const tripDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Invalid date/time');
const tripRow = entityRow
  .extend({
    startDateTime: tripDateTime,
    endDateTime: tripDateTime,
    expectedReimbursementMonth: yearMonthSchema,
    days: z.array(z.looseObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date') }))
      .max(MAX_IMPORT_TRIP_DAYS + 1),
    rates: z.looseObject({ countryRates: z.record(z.string(), z.number()) }),
    ratesNextYear: z.looseObject({ countryRates: z.record(z.string(), z.number()) }).nullish(),
  })
  .refine((t) => {
    const start = Date.parse(`${t.startDateTime}:00`);
    const end = Date.parse(`${t.endDateTime}:00`);
    return Number.isFinite(start) && Number.isFinite(end) && end > start
      && end - start <= MAX_IMPORT_TRIP_DAYS * 24 * 60 * 60 * 1000;
  }, { message: `Trip must end after it starts and last at most ${MAX_IMPORT_TRIP_DAYS} days`, path: ['endDateTime'] });

const investmentRow = entityRow.extend({ contributions: rows(entityRow) });
const debtDate = z.union([yearMonthSchema, z.iso.date()]);
const debtCurrency = z.enum(CURRENCY_VALUES);
const debtRow = entityRow.extend({
  referenceRates: rows(entityRow.extend({ yearMonth: yearMonthSchema, rate: z.number() })),
  extraPayments: rows(entityRow.extend({ date: debtDate, amount: z.number().positive() })),
});
const debtsSchema = rows(debtRow).superRefine((debts, ctx) => {
  const debtIds = new Set<string>();
  for (const [index, debt] of debts.entries()) {
    if (debtIds.has(debt.id)) {
      ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'A debt ID appears twice in this backup.' });
    }
    debtIds.add(debt.id);

    const rateIds = new Set<string>();
    const rateMonths = new Set<string>();
    for (const [rateIndex, rate] of debt.referenceRates.entries()) {
      if (rateIds.has(rate.id)) {
        ctx.addIssue({ code: 'custom', path: [index, 'referenceRates', rateIndex, 'id'], message: 'A reference rate ID appears twice for this debt.' });
      }
      if (rateMonths.has(rate.yearMonth)) {
        ctx.addIssue({ code: 'custom', path: [index, 'referenceRates', rateIndex, 'yearMonth'], message: 'More than one reference rate covers this debt and month.' });
      }
      rateIds.add(rate.id);
      rateMonths.add(rate.yearMonth);
    }

    const paymentIds = new Set<string>();
    for (const [paymentIndex, payment] of debt.extraPayments.entries()) {
      if (paymentIds.has(payment.id)) {
        ctx.addIssue({ code: 'custom', path: [index, 'extraPayments', paymentIndex, 'id'], message: 'A payment ID appears twice for this debt.' });
      }
      paymentIds.add(payment.id);
    }
    if (paymentIds.size && !debtCurrency.safeParse(debt.currency).success) {
      ctx.addIssue({ code: 'custom', path: [index, 'currency'], message: 'Debt payments need a supported currency.' });
    }
    if (paymentIds.size && !yearMonthSchema.safeParse(debt.startDate).success) {
      ctx.addIssue({ code: 'custom', path: [index, 'startDate'], message: 'Debt payments need a valid debt start month (YYYY-MM).' });
    }
  }
});
const receivableRow = entityRow.extend({ repayments: rows(entityRow) });

const merchantRuleRow = entityRow.extend({
  merchantName: z.string().refine((name) => name.trim().length > 0, 'Enter a shop name.'),
  merchantKey: z.string().max(200),
  updatedAt: z.string().optional(),
  category: z.string().max(100).refine((category) => category.trim().length > 0, 'Enter a category.'),
}).refine((rule) => rule.merchantKey === merchantKey(rule.merchantName), {
  path: ['merchantKey'],
  message: 'The shop key does not match the shop name.',
});

const merchantRulesSchema = rows(merchantRuleRow).superRefine((rules, ctx) => {
  const ids = new Set<string>();
  for (const [index, rule] of rules.entries()) {
    if (ids.has(rule.id)) {
      ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'A shop rule ID appears twice.' });
    }
    ids.add(rule.id);
  }
});

// Older snapshots can predate source and bank provenance. Historical rows
// may still refer to a removed account or snapshot. Neither needs a live target.
const timestamp = z.iso.datetime({ offset: true });
const snapshotRow = entityRow.extend({
  entityType: z.enum(['cash-account', 'investment', 'debt', 'receivable']),
  entityId: idSchema,
  yearMonth: yearMonthSchema,
  expectedBalance: z.number(),
  actualBalance: z.number(),
  variance: z.number(),
  createdAt: timestamp,
  source: z.enum(['manual', 'bank-sync']).optional(),
  balanceType: z.string().optional(),
  balanceAsOf: z.iso.date().optional(),
  monthStartBalance: z.number().optional(),
});
const adjustmentRow = entityRow.extend({
  snapshotId: z.string().min(1),
  category: z.enum(['untracked-income', 'untracked-expense', 'valuation-change', 'interest-adjustment', 'data-correction', 'other']),
  amount: z.number(),
  description: z.string().optional(),
  createdAt: timestamp,
});
const sessionRow = entityRow.extend({
  yearMonth: yearMonthSchema,
  status: z.enum(['in-progress', 'completed']),
  startedAt: timestamp,
  completedAt: timestamp.optional(),
  snapshots: rows(snapshotRow).default([]),
  adjustments: rows(adjustmentRow).default([]),
});
const reconciliationSchema = z.object({
  snapshots: rows(snapshotRow),
  adjustments: rows(adjustmentRow),
  sessions: rows(sessionRow),
}).superRefine((records, ctx) => {
  const conflict = findReconciliationConflict({ snapshots: [], sessions: [], adjustments: [] }, records);
  if (conflict) ctx.addIssue({ code: 'custom', path: [conflict.group, conflict.index], message: conflict.message });
});

// Keep optional fields optional for older profiles. A malformed category or
// navigation list would otherwise leave Settings unusable after the import.
const preferencesRow = z.looseObject({
  hasCompletedOnboarding: z.boolean().optional(),
  displayMode: z.enum(['simple', 'advanced']).optional(),
  customCategories: rows(z.string()).optional(),
  removedDefaultCategories: rows(z.string()).optional(),
  bankAccountOrder: rows(z.string()).optional(),
  splitGroupOrder: rows(z.string()).optional(),
  bottomNavIds: rows(z.string()).optional(),
  taxDefaults: z.looseObject({
    taxRate: z.number(),
    contributionsRate: z.number(),
    otherDeductions: z.number(),
  }).optional(),
  checkInRemindersEnabled: z.boolean().optional(),
  checkInNotificationsEnabled: z.boolean().optional(),
  splitNotificationPrefs: z.record(z.string(), z.boolean()).optional(),
  moneyAlertPrefs: z.record(z.string(), z.boolean()).optional(),
});

export const EXPORT_FORMAT = 'sampolio-export';
// v2 added `entities.trips`. v1 backups (no trips key) still import; the
// importer then leaves existing trips untouched, even in replace mode.
// v3 added `entities.merchantRules`, with the same rule for older backups.
export const EXPORT_VERSION = 3;

export const dataExportSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.number().int().positive(),
  exportedAt: z.string(),
  appVersion: z.string().optional(),
  userId: z.string(),
  entities: z.object({
    accounts: rows(accountRow),
    investments: rows(investmentRow),
    debts: debtsSchema,
    receivables: rows(receivableRow),
    goals: rows(entityRow),
    budgets: rows(budgetRow),
    trips: rows(tripRow).optional(),
    merchantRules: merchantRulesSchema.optional(),
    reconciliation: reconciliationSchema,
    preferences: preferencesRow.nullable(),
  }).refine((e) => countImportRows(e) <= MAX_IMPORT_ROWS_TOTAL, {
    message: `Backup has too many rows (max ${MAX_IMPORT_ROWS_TOTAL.toLocaleString('fi-FI')})`,
  }),
  notIncluded: z.array(z.string()),
});

type RowList = readonly unknown[];
function countImportRows(e: {
  accounts: Array<{ recurringItems: RowList; plannedItems: RowList; salaryConfigs: RowList; taxedIncomes: RowList }>;
  investments: Array<{ contributions: RowList }>;
  debts: Array<{ referenceRates: RowList; extraPayments: RowList }>;
  receivables: Array<{ repayments: RowList }>;
  goals: RowList;
  budgets: RowList;
  trips?: RowList;
  merchantRules?: RowList;
  reconciliation: { snapshots: RowList; adjustments: RowList; sessions: { snapshots: RowList; adjustments: RowList }[] };
}): number {
  let n = e.goals.length + e.budgets.length + (e.trips?.length ?? 0) + (e.merchantRules?.length ?? 0)
    + e.reconciliation.snapshots.length + e.reconciliation.adjustments.length + e.reconciliation.sessions.length;
  for (const session of e.reconciliation.sessions) n += session.snapshots.length + session.adjustments.length;
  for (const a of e.accounts) {
    n += 1 + a.recurringItems.length + a.plannedItems.length + a.salaryConfigs.length + a.taxedIncomes.length;
  }
  for (const i of e.investments) n += 1 + i.contributions.length;
  for (const d of e.debts) n += 1 + d.referenceRates.length + d.extraPayments.length;
  for (const r of e.receivables) n += 1 + r.repayments.length;
  return n;
}

// The concrete payload type, in app types. The Zod schema above validates the
// same shape structurally (with loose objects so unknown fields survive) —
// import code safeParses with the schema, then treats the result as DataExport.
export interface DataExport {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  appVersion?: string;
  userId: string;
  entities: {
    accounts: Array<FinancialAccount & {
      recurringItems: RecurringItem[];
      plannedItems: PlannedItem[];
      salaryConfigs: SalaryConfig[];
      taxedIncomes: TaxedIncome[];
    }>;
    investments: Array<InvestmentAccount & { contributions: InvestmentContribution[] }>;
    debts: Array<Debt & { referenceRates: DebtReferenceRate[]; extraPayments: DebtExtraPayment[] }>;
    receivables: Array<Receivable & { repayments: ReceivableRepayment[] }>;
    goals: Goal[];
    budgets: Budget[];
    /** Absent in v1 backups (made before trips were exported). */
    trips?: Trip[];
    /** Absent before v3. */
    merchantRules?: MerchantRule[];
    reconciliation: {
      snapshots: BalanceSnapshot[];
      adjustments: ReconciliationAdjustment[];
      sessions: ReconciliationSession[];
    };
    preferences: UserPreferences | null;
  };
  notIncluded: string[];
}

/** Used locally before review and independently on the server before writing. */
export function parseBackup(payload: unknown):
  { success: true; data: DataExport; warnings: string[] } | { success: false; error: string } {
  const envelope = z.object({ format: z.literal(EXPORT_FORMAT), version: z.number().int().positive() }).safeParse(payload);
  if (envelope.success && envelope.data.version > EXPORT_VERSION) {
    return { success: false, error: `This backup uses export v${envelope.data.version}. Update Sampolio first.` };
  }
  const parsed = dataExportSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join('.')}` : '';
    return { success: false, error: `Invalid Sampolio backup${where}. ${issue?.message ?? 'Check the file format.'}` };
  }
  const rules = parsed.data.entities.merchantRules ?? [];
  const warnings = new Set(rules.map((rule) => rule.merchantKey)).size < rules.length
    ? ['This backup contains multiple rules for the same shop. Review the duplicate rules in Bank → Spending.']
    : [];
  return { success: true, data: parsed.data as unknown as DataExport, warnings };
}

export const importOptionsSchema = z.object({
  mode: z.enum(['merge', 'replace']),
});

export type ImportOptions = z.infer<typeof importOptionsSchema>;
