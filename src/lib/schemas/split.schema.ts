import { z } from 'zod';
import { CURRENCY_VALUES } from '@/lib/constants';
import { idSchema } from '@/lib/schemas/id.schema';

const currencyEnum = z.enum(CURRENCY_VALUES);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)');
const cents = z.number().int('Amount must be whole cents');
// Sent with the editor's draft. Member order also determines who receives
// the extra cent when an equal allocation cannot divide evenly.
const reviewedMemberIds = z.array(idSchema).min(1).optional();

export const splitModeEnum = z.enum(['equal', 'full', 'exact', 'percent', 'shares']);
export const splitIntervalEnum = z.enum(['daily', 'weekly', 'biweekly', 'monthly', 'yearly']);

// Weighted/exact modes carry their allocation in splitConfig, so it is required
// there: without it the payer is credited the full amount and nobody owes it.
// resolveSplit re-checks the zero-sum invariant against the group's members.
const CONFIGURED_SPLIT_MODES = new Set(['exact', 'percent', 'shares']);

export const splitSpecSchema = z
  .object({
    paidByUserId: z.string().min(1, 'Pick who paid'),
    splitMode: splitModeEnum,
    splitConfig: z.record(z.string(), z.number().min(0, 'Split values cannot be negative')).optional(),
    participantUserIds: z
      .array(z.string().min(1))
      .refine((ids) => new Set(ids).size === ids.length, 'Each participant can only be listed once')
      .optional(),
  })
  .superRefine((spec, ctx) => {
    if (!CONFIGURED_SPLIT_MODES.has(spec.splitMode)) return;
    const values = Object.values(spec.splitConfig ?? {});
    if (values.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['splitConfig'], message: 'Enter how to split this expense' });
    } else if (spec.splitMode !== 'exact' && values.reduce((a, b) => a + b, 0) <= 0) {
      ctx.addIssue({ code: 'custom', path: ['splitConfig'], message: 'Split weights must add up to more than zero' });
    }
  });

export const createSplitGroupSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  emoji: z.string().max(8).optional(),
  currency: currencyEnum,
  members: z
    .array(z.object({ email: z.string().email(), role: z.enum(['owner', 'member']).optional() }))
    .optional(),
});

export const updateSplitGroupSchema = z.object({
  name: z.string().min(1).optional(),
  emoji: z.string().max(8).optional(),
  isArchived: z.boolean().optional(),
});

export const addSplitMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(['owner', 'member']).optional(),
});

export const splitGroupMemberRoleSchema = z.enum(['owner', 'member']);

// Deliberately NO ownerUserId field — the server stamps it from the session in
// createSplitExpense; never client-trusted (a member could otherwise forge whose
// bank connection an expense claims to come from).
export const splitExpenseBankLinkSchema = z.object({
  txId: z.string().min(1),
  linkedAccountId: z.string().min(1),
  bookingDate: isoDate,
  amount: z.number(),
  currency: currencyEnum,
  counterpartyName: z.string().optional(),
  bankName: z.string().optional(),
});

export const createSplitExpenseSchema = z.object({
  reviewedMemberIds,
  title: z.string().min(1, 'Description is required'),
  category: z.string().min(1),
  amountCents: cents.positive('Amount must be positive'),
  date: isoDate,
  note: z.string().optional(),
  split: splitSpecSchema,
  bankLink: splitExpenseBankLinkSchema.optional(),
  /** Expense ids the user explicitly chose to duplicate after a warning. */
  acknowledgedDuplicateExpenseIds: z.array(z.string().min(1)).max(20).optional(),
});

// Receipt corrections can apply even when an old split cannot be reconstructed
// (e.g. a CSV only recorded net balances). No money or link fields in this path.
const expenseDetailsSchema = z.strictObject({
  preserveSplit: z.literal(true),
  original: z.strictObject({
    title: z.string(), category: z.string(), date: z.string(), note: z.string().optional(),
  }),
  changes: z.strictObject({
    title: z.string().trim().min(1, 'Description is required').optional(),
    category: z.string().trim().min(1, 'Choose a category').optional(),
    date: z.iso.date('Choose a valid date').optional(),
    note: z.string().trim().nullable().optional(),
  }),
});

// Neither path can supply or remove a bank link. The server carries it over.
export const updateSplitExpenseSchema = z.discriminatedUnion('preserveSplit', [
  expenseDetailsSchema,
  createSplitExpenseSchema.omit({ bankLink: true, acknowledgedDuplicateExpenseIds: true }).extend({
    preserveSplit: z.literal(false).optional(),
    expectedUpdatedAt: z.string().optional(),
    confirmReplaceImported: z.boolean().optional(),
    date: z.iso.date('Choose a valid date'),
  }),
]);

export const confirmSplitBankLinkSchema = splitExpenseBankLinkSchema.extend({
  expenseId: z.string().min(1),
});

export const quickAddSplitExpenseSchema = z.object({
  reviewedMemberIds,
  title: z.string().min(1, 'Description is required'),
  amountCents: cents.positive('Amount must be positive'),
  category: z.string().optional(),
  date: isoDate.optional(),
});

export const settleUpSchema = z
  .object({
    fromUserId: z.string().min(1),
    toUserId: z.string().min(1),
    amountCents: cents.positive('Amount must be positive'),
    date: isoDate.optional(),
    note: z.string().optional(),
  })
  .refine((d) => d.fromUserId !== d.toUserId, { message: 'Payer and payee must differ' });

/** Only references cross the action boundary; bank amounts and metadata are server-owned. */
export const reviewBankRepaymentSchema = z.object({
  linkedAccountId: idSchema,
  txId: z.string().min(1).max(512),
  fromUserId: idSchema,
});

export const recordBankRepaymentSchema = reviewBankRepaymentSchema.extend({
  existingPaymentId: idSchema.optional(),
  acknowledgedPaymentIds: z.array(idSchema).max(100).optional(),
  expectedAmountCents: cents.positive('Amount must be positive').max(Number.MAX_SAFE_INTEGER),
});

export const createSplitRecurrenceRuleSchema = z.object({
  reviewedMemberIds,
  reviewToken: z.string().min(1).max(128).optional(),
  title: z.string().trim().min(1),
  category: z.string().min(1),
  amountCents: cents.positive(),
  note: z.string().optional(),
  split: splitSpecSchema,
  interval: splitIntervalEnum,
  anchorDate: z.iso.date('Choose a valid start date'),
  endDate: z.iso.date('Choose a valid end date').optional(),
  isActive: z.boolean().optional(),
});

// endDate is tri-state on update: absent = unchanged, null = clear, date = set.
export const updateSplitRecurrenceRuleSchema = createSplitRecurrenceRuleSchema
  .partial()
  .extend({
    endDate: z.iso.date('Choose a valid end date').nullable().optional(),
    expectedUpdatedAt: z.string().optional(),
  });

export const markSplitGroupSeenSchema = z.object({ seenAt: z.iso.datetime() });

export const importSplitwiseSchema = z.object({
  groupId: z.string().min(1),
  columnUserIds: z.array(z.string()),
  rows: z
    .array(
      z.object({
        date: isoDate,
        description: z.string(),
        category: z.string(),
        amountCents: cents.min(0),
        currency: z.string(),
        netByColumn: z.array(z.number().int()),
        isPayment: z.boolean(),
      }),
    )
    .min(1, 'No rows to import'),
  replaceAll: z.boolean().optional(),
});

export type CreateSplitGroupFormData = z.infer<typeof createSplitGroupSchema>;
export type CreateSplitExpenseFormData = z.infer<typeof createSplitExpenseSchema>;
export type QuickAddSplitExpenseFormData = z.infer<typeof quickAddSplitExpenseSchema>;
export type SettleUpFormData = z.infer<typeof settleUpSchema>;
export type CreateSplitRecurrenceRuleFormData = z.infer<typeof createSplitRecurrenceRuleSchema>;
