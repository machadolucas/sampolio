/** Synthetic browser fixtures; invoked only by scripts/browser-fixture.mjs. */
import {
  readFileSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { v4 as uuidv4 } from "uuid";
import { addDays, addMonths, format } from "date-fns";
import { createUser } from "@/lib/db/users";
import { createAccount } from "@/lib/db/accounts";
import { createRecurringItem } from "@/lib/db/recurring-items";
import { createPlannedItem } from "@/lib/db/planned-items";
import {
  createBudget,
  addBudgetLine,
  addBudgetExpenseEntry,
  setBudgetStatus,
} from "@/lib/db/budgets";
import { createTrip } from "@/lib/db/trips";
import { createGoal, updateGoal } from "@/lib/db/goals";
import { createReceivable, createRepayment } from "@/lib/db/receivables";
import { createBalanceSnapshot } from "@/lib/db/reconciliation";
import { createMortgage } from "@/lib/db/shared-mortgages";
import { createSplitGroup, addExpense, bulkImportExpenses } from "@/lib/db/split-groups";
import {
  createBankConnection,
  setConnectionLinkedAccounts,
  updateBankConnection,
} from "@/lib/db/bank-connections";
import { writeBankTransactions } from "@/lib/db/bank-transactions";
import { updateUserPreferences } from "@/lib/db/user-preferences";
import { closeDb } from "@/lib/db/sqlite/client";
import type { BankTransaction, SplitExpense, SplitExpenseItem } from "@/types";

function assertThrowawayRoot() {
  const dataDir = process.env.DATA_DIR;
  const token = process.env.SAMPOLIO_SYNTHETIC_TOKEN;
  if (
    !dataDir ||
    !token ||
    !lstatSync(dataDir).isDirectory() ||
    lstatSync(dataDir).isSymbolicLink()
  )
    throw new Error("Synthetic runner context required");
  const canonical = realpathSync(dataDir);
  if (
    dirname(canonical) !== realpathSync(tmpdir()) ||
    !/^sampolio-browser-[A-Za-z0-9]+$/.test(basename(canonical))
  )
    throw new Error("Fixture DATA_DIR must be a runner-created temporary root");
  if (readFileSync(join(canonical, ".synthetic-fixture"), "utf8") !== token)
    throw new Error("Synthetic runner marker mismatch");
  if (
    resolve(dataDir) !==
    resolve(process.env.SAMPOLIO_SYNTHETIC_FIXTURE_DIR ?? "")
  )
    throw new Error("Fixture root mismatch");
}

/** sam1: an account that follows a bank, for what only a live balance shows. */
async function seedLiveBankUser(userId: string, now: Date) {
  const month = format(now, "yyyy-MM");
  const timestamp = now.toISOString();
  const { id: accountId } = await createAccount(userId, {
    name: "Synthetic daily", currency: "EUR", startingBalance: 900, startingDate: format(addMonths(now, -3), "yyyy-MM"), planningHorizonMonths: 24,
  });
  const upcoming = Math.min(28, now.getDate() + 3);
  for (const [name, amount, dueDay] of [["Synthetic internet", 35, upcoming], ["Synthetic insurance", 48, undefined]] as const) {
    await createRecurringItem(userId, { accountId, name, type: "expense", amount, frequency: "monthly", startDate: format(addMonths(now, -3), "yyyy-MM"), category: "Utilities", dueDay });
  }
  const connection = await createBankConnection(userId, { aspspName: "Synthetic Bank", aspspCountry: "FI", status: "active" });
  const linkId = uuidv4();
  await setConnectionLinkedAccounts(userId, connection.id, [{
    id: linkId, connectionId: connection.id, accountUid: "synthetic-live", name: "Synthetic daily", currency: "EUR", accountRole: "cash",
    linkedFinancialAccountId: accountId, lastBalance: 640, lastSyncedAt: timestamp, syncCursor: { lastBookingDate: format(now, "yyyy-MM-dd") },
  }]);
  const rows: BankTransaction[] = Array.from({ length: 40 }, (_, i) => ({
    id: uuidv4(), linkedAccountId: linkId, dedupKey: `live-${i}`, bookingDate: format(addDays(now, -i * 3), "yyyy-MM-dd"),
    amount: -(8 + (i % 5) * 6), currency: "EUR", status: "booked", counterpartyName: ["Prisma", "Alepa", "HSL", "Kahvila", "Apteekki"][i % 5],
    firstSeenAt: timestamp, lastSeenAt: timestamp,
  }));
  await writeBankTransactions(userId, linkId, rows);
  await createBalanceSnapshot(userId, "cash-account", accountId, month, 640, 640, "bank-sync", {
    balanceType: "CLAV", balanceAsOf: format(now, "yyyy-MM-dd"),
    monthStartBalance: 640 - rows.filter((r) => r.bookingDate.startsWith(month)).reduce((sum, r) => sum + r.amount, 0),
  });
  await updateUserPreferences(userId, { hasCompletedOnboarding: true, displayMode: "simple", checkInRemindersEnabled: false });
}

async function seed() {
  assertThrowawayRoot();
  const now = new Date();
  const timestamp = now.toISOString();
  const month = format(now, "yyyy-MM");
  const start = format(addMonths(now, -2), "yyyy-MM");
  const end = format(addMonths(now, 6), "yyyy-MM");
  const today = format(now, "yyyy-MM-dd");
  // Existing DB function hashes passwords through Better Auth and creates the
  // real SQLCipher credential/user records. No fabricated auth rows or sessions.
  const alex = await createUser(
    "alex@example.com",
    "Synthetic-Only-2026!",
    "Alex",
  );
  const sam = await createUser(
    "sam@example.com",
    "Synthetic-Only-2026!",
    "Sam",
  );
  // Additional synthetic accounts make all admin pagination sizes meaningful.
  let bankUserId = "";
  let currencyPeer = "";
  for (let index = 1; index <= 10; index++) {
    const extra = await createUser(
      `sam${index}@example.com`,
      "Synthetic-Only-2026!",
      `Sam ${String(index).padStart(2, "0")}`,
    );
    if (index === 1) bankUserId = extra.id;
    if (index === 2) currencyPeer = extra.id;
    if (index === 3) {
      await updateUserPreferences(extra.id, { hasCompletedOnboarding: true, displayMode: "advanced", checkInRemindersEnabled: false });
      for (const [currency, startingBalance] of [["USD", 240], ["EUR", 1000]] as const) {
        await createAccount(extra.id, {
          name: `Everyday ${currency}`, currency, startingBalance, startingDate: start, planningHorizonMonths: 24,
        });
        await createGoal(extra.id, { name: `${currency} target`, currency, trackingMethod: "net-worth", targetAmount: 2000 });
      }
      const creator = { userId: extra.id, name: extra.name, email: extra.email };
      for (const [currency, cents] of [["EUR", 1300], ["USD", -1300], ["GBP", 5200]] as const) {
        const group = await createSplitGroup(creator, { name: `Shared ${currency}`, currency }, [
          { userId: currencyPeer, name: "Sam", email: "sam2@example.com", role: "member" },
        ]);
        for (const [date, net] of [[today, cents], [format(addDays(now, 1), "yyyy-MM-dd"), 5000]] as const) {
          await addExpense(group.id, {
            id: uuidv4(), groupId: group.id, kind: "expense", title: "Test lunch", category: "Other", date,
            currency, amountCents: Math.abs(net * 2), netByUserId: { [extra.id]: net, [currencyPeer]: -net },
            source: "manual", createdByUserId: extra.id, createdAt: timestamp, updatedAt: timestamp,
          });
        }
      }
    }
    if (process.env.SAMPOLIO_FIXTURE_DELETE === "1" && index >= 4 && index <= 6) {
      await createBankConnection(extra.id, { aspspName: "Synthetic deletion bank", aspspCountry: "FI" });
      await updateUserPreferences(extra.id, { hasCompletedOnboarding: true });
      const creator = { userId: extra.id, name: extra.name, email: extra.email };
      await createSplitGroup(creator, { name: "Synthetic solo group", currency: "EUR" }, []);
      await createSplitGroup(creator, { name: "Synthetic shared group", currency: "EUR" }, [
        { userId: sam.id, name: sam.name, email: sam.email, role: "owner" },
      ]);
    }
    // One throwaway owner per viewport for the real Start fresh workflow.
    if (index >= 7 && index <= 9) {
      await createBankConnection(extra.id, { aspspName: "Synthetic reset bank", aspspCountry: "FI" });
      await updateUserPreferences(extra.id, { hasCompletedOnboarding: true });
    }
  }
  if (process.env.SAMPOLIO_FIXTURE_WHAT_IF === "1") {
    // Keep the mutating mobile and desktop runs independent, without changing
    // the default admin pagination fixture.
    for (const index of [11, 12]) {
      const owner = await createUser(`sam${index}@example.com`, "Synthetic-Only-2026!", `Sam ${index}`);
      await updateUserPreferences(owner.id, { hasCompletedOnboarding: true, displayMode: "advanced", checkInRemindersEnabled: false });
      const euro = await createAccount(owner.id, {
        name: "Scenario euro account", currency: "EUR", startingBalance: 1000, startingDate: month, planningHorizonMonths: 24,
      });
      await createAccount(owner.id, {
        name: "Scenario sterling account", currency: "GBP", startingBalance: 500, startingDate: month, planningHorizonMonths: 24,
      });
      await createPlannedItem(owner.id, {
        accountId: euro.id, name: "Synthetic appliance", type: "expense", kind: "one-off",
        amount: 150, scheduledDate: format(addMonths(now, 3), "yyyy-MM"),
      });
    }
  }
  const loan = await createReceivable(alex.id, {
    name: "Synthetic loan to Sam", currency: "EUR", initialPrincipal: 1000, startDate: start, expectedMonthlyRepayment: 50,
  });
  await createRepayment(alex.id, loan.id, { date: start, amount: 100 });
  await createBalanceSnapshot(alex.id, "receivable", loan.id, month, 900, 600);
  const account = await createAccount(alex.id, {
    name: "Everyday account",
    currency: "EUR",
    startingBalance: 2400,
    startingDate: start,
    planningHorizonMonths: 24,
  });
  await createRecurringItem(alex.id, {
    accountId: account.id,
    name: "Synthetic salary",
    type: "income",
    amount: 3000,
    frequency: "monthly",
    startDate: start,
    category: "Salary",
  });
  const rent = await createRecurringItem(alex.id, {
    accountId: account.id,
    name: "Synthetic rent",
    type: "expense",
    amount: 950.5,
    frequency: "monthly",
    startDate: start,
    category: "Housing",
  });
  // An old exception predating the account's current forecast window.
  await createPlannedItem(alex.id, {
    accountId: account.id,
    name: "Expired synthetic change",
    type: "expense",
    kind: "one-off",
    amount: 900,
    scheduledDate: format(addMonths(now, -6), "yyyy-MM"),
    isRecurringOverride: true,
    linkedRecurringItemId: rent.id,
  });
  await createPlannedItem(alex.id, {
    accountId: account.id,
    name: "Synthetic bike repair",
    type: "expense",
    kind: "one-off",
    amount: 180,
    scheduledDate: month,
    category: "Transport",
  });
  const budget = await createBudget(alex.id, {
    name: "Synthetic workshop",
    currency: "EUR",
    destination: "Example city",
    startMonth: month,
    endMonth: end,
    linkedAccountId: account.id,
  });
  await addBudgetLine(alex.id, budget.id, {
    name: "Materials",
    category: "Other",
    amount: 300,
    kind: "one-off",
    month,
  });
  await addBudgetExpenseEntry(alex.id, budget.id, {
    description: "Synthetic materials",
    category: "Other",
    amount: 42.5,
    date: today,
  });
  await setBudgetStatus(alex.id, budget.id, "confirmed");
  const trip = await createTrip(alex.id, {
    name: "Synthetic training trip",
    destinationCountry: "FI",
    startDateTime: `${today}T08:00`,
    endDateTime: `${format(addDays(now, 2), "yyyy-MM-dd")}T17:00`,
    days: [0, 1, 2].map((index) => ({
      date: format(addDays(now, index), "yyyy-MM-dd"),
      countryCode: "FI",
      freeMeals: 0,
    })),
    rates: {
      domesticFull: 54,
      domesticPartial: 25,
      defaultForeign: 65,
      countryRates: {},
    },
    linkedAccountId: account.id,
    expectedReimbursementMonth: month,
    status: "planned",
  });
  const pastTrip = await createTrip(alex.id, {
    ...trip, name: "Reimbursed conference", status: "reimbursed",
    endDateTime: `${format(addDays(now, 2), "yyyy-MM-dd")}T17:35`,
  });
  const reserve = await createGoal(alex.id, {
    name: "Synthetic reserve",
    currency: "EUR",
    targetAmount: 5000,
    trackingMethod: "manual",
    currentManualAmount: 1000,
    targetDate: end,
  });
  const pastGoal = await createGoal(alex.id, { ...reserve, name: "Previous savings target" });
  await updateGoal(alex.id, pastGoal.id, { isArchived: true });
  const creator = { userId: alex.id, email: alex.email, name: alex.name };
  const mortgage = await createMortgage(
    creator,
    {
      name: "Synthetic home",
      currency: "EUR",
      housePrice: 180000,
      creatorInitialPayment: 10000,
      creatorLoanSharePercent: 0.5,
      creatorOwnershipTargetPercent: 0.5,
      loans: [
        {
          label: "Example loan",
          kind: "regular",
          initialPrincipal: 160000,
          startDate: start,
          originalTermMonths: 240,
          margin: 0.6,
        },
      ],
      rates: [{ effectiveDate: start, euriborRate: 2.3 }],
    },
    [
      {
        userId: sam.id,
        email: sam.email,
        name: sam.name,
        role: "member",
        initialPayment: 10000,
        loanSharePercent: 0.5,
        ownershipTargetPercent: 0.5,
      },
    ],
  );
  const group = await createSplitGroup(
    creator,
    { name: "Synthetic household", emoji: "🏠", currency: "EUR" },
    [{ userId: sam.id, email: sam.email, name: sam.name, role: "member" }],
  );
  const historyGroup = await createSplitGroup(
    creator,
    { name: "Synthetic history archive", currency: "EUR" },
    [{ userId: sam.id, email: sam.email, name: sam.name, role: "member" }],
  );
  const repaymentGroup = await createSplitGroup(
    creator,
    { name: "Synthetic bank repayments", currency: "EUR" },
    [{ userId: sam.id, email: sam.email, name: sam.name, role: "member" }],
  );
  const seedHistoryExpense = (
    title: string, monthsAgo: number, enteredDaysAgo: number, amountCents: number, category: string,
    groupId: string = historyGroup.id,
  ): SplitExpenseItem => {
    const half = amountCents / 2;
    const createdAt = addDays(now, -enteredDaysAgo).toISOString();
    return {
      id: uuidv4(), groupId, kind: "expense", title, category,
      date: format(addMonths(now, -monthsAgo), "yyyy-MM-dd"), createdAt, updatedAt: createdAt,
      currency: "EUR", amountCents, source: "manual", createdByUserId: alex.id, splitMode: "equal",
      paidBy: [{ userId: alex.id, amountCents }],
      owed: [{ userId: alex.id, amountCents: half }, { userId: sam.id, amountCents: half }],
      netByUserId: { [alex.id]: half, [sam.id]: -half },
    };
  };
  const repaymentOpeningExpense = seedHistoryExpense("Synthetic repayment opening balance", 0, 0, 20000, "General", repaymentGroup.id);
  await addExpense(repaymentGroup.id, repaymentOpeningExpense);
  const historyRows: SplitExpense[] = [
    // These two ledger dates sort in the opposite order to their creation times.
    // The train fare also falls outside the default 30-event activity feed.
    seedHistoryExpense("Archive pair train fare", 7, 420, 1250, "Transport"),
    seedHistoryExpense("Archive pair hotel", 9, 1, 8400, "Hotel"),
    ...Array.from({ length: 34 }, (_, index) =>
      seedHistoryExpense(`Usual groceries ${index + 1}`, index % 3, index + 2, 3200, "Groceries"),
    ),
    ...["desktop", "mobile", "tablet"].map((project) =>
      seedHistoryExpense(`Editable receipt ${project}`, 10, 340, 1180, "General"),
    ),
    {
      id: uuidv4(), groupId: historyGroup.id, kind: "payment",
      date: format(addMonths(now, -1), "yyyy-MM-dd"), createdAt: timestamp, updatedAt: timestamp,
      currency: "EUR", amountCents: 1600, source: "manual", createdByUserId: alex.id,
      fromUserId: sam.id, toUserId: alex.id, netByUserId: { [sam.id]: 1600, [alex.id]: -1600 },
    },
  ];
  await bulkImportExpenses(historyGroup.id, historyRows, false);
  const connection = await createBankConnection(alex.id, {
    aspspName: "Synthetic Bank",
    aspspCountry: "FI",
    status: "active",
  });
  const linkedAccountId = uuidv4();
  if (process.env.SAMPOLIO_FIXTURE_REFERENCE_REVIEW === '1') {
    await updateBankConnection(alex.id, connection.id, {
      lastError: 'TRANSACTION_REFERENCE_CHANGED',
      lastSyncStatus: 'error',
      lastSyncAt: timestamp,
    });
  }
  const creditCardAccountId = uuidv4();
  await setConnectionLinkedAccounts(alex.id, connection.id, [
    {
      id: linkedAccountId,
      connectionId: connection.id,
      accountUid: "synthetic-only-no-session",
      name: "Synthetic current account",
      currency: "EUR",
      accountRole: "cash",
      linkedFinancialAccountId: account.id,
      lastBalance: 2400,
      lastBalanceAt: addDays(now, -2).toISOString(),
      lastSyncedAt: timestamp,
    },
    ...["Synthetic savings account", "Synthetic holiday account", "Synthetic long household reserve account"].map((name, index) => ({
      id: uuidv4(),
      connectionId: connection.id,
      accountUid: `synthetic-extra-${index}`,
      name,
      currency: "EUR" as const,
      accountRole: "cash" as const,
      lastBalance: 300 + index * 100,
      lastBalanceAt: index === 0 ? timestamp : undefined,
      lastSyncedAt: timestamp,
    })),
    {
      id: creditCardAccountId,
      connectionId: connection.id,
      accountUid: "synthetic-only-credit-card",
      name: "Synthetic credit card",
      currency: "EUR",
      accountRole: "credit-card",
      lastBalance: -54.65,
      lastSyncedAt: timestamp,
    },
  ]);
  await createBankConnection(alex.id, {
    aspspName: "Synthetic Second Bank",
    aspspCountry: "FI",
    status: "active",
  });
  const transactions: BankTransaction[] = Array.from(
    { length: 125 },
    (_, index) => ({
      id: uuidv4(),
      linkedAccountId,
      dedupKey: `synthetic-${index}`,
      bookingDate: format(
        index >= 122
          ? addMonths(now, -(index - 120))
          : addDays(now, -Math.floor(index / 4)),
        "yyyy-MM-dd",
      ),
      amount: index === 1 ? -50 : -(10 + index / 10),
      currency: "EUR",
      status: index === 0 ? "pending" : "booked",
      counterpartyName:
        index === 0
          ? "Synthetic pending shop"
          : index === 1
            ? "Synthetic linked groceries"
            : `Synthetic purchase ${index}`,
      remittanceInfo: "Synthetic browser fixture",
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
    }),
  );
  // Keep 125 rows and all existing fixture indices; index 18 is reserved for
  // Bank → Split repayment coverage. The displayed date differs from booking.
  transactions[18] = {
    ...transactions[18], amount: 35, counterpartyName: "Sam",
    bookingDate: today, transactionDate: format(addDays(now, -1), "yyyy-MM-dd"),
    remittanceInfo: "Synthetic shared-cost repayment",
  };
  await writeBankTransactions(alex.id, linkedAccountId, transactions);
  const pendingCardTransactions = {
    desktop: {
      id: uuidv4(),
      title: "Synthetic pending card lunch desktop",
      amount: -23.45,
    },
    mobile: {
      id: uuidv4(),
      title: "Synthetic pending card lunch mobile",
      amount: -31.2,
    },
  };
  await writeBankTransactions(
    alex.id,
    creditCardAccountId,
    [
      // A subscription whose price went up last month.
      ...[13.99, 12.99, 12.99, 12.99].map((amount, monthsAgo) => ({
        id: uuidv4(),
        linkedAccountId: creditCardAccountId,
        dedupKey: `synthetic-streaming-${monthsAgo}`,
        bookingDate: format(addDays(addMonths(now, -monthsAgo), -5), "yyyy-MM-dd"),
        amount: -amount,
        currency: "EUR" as const,
        status: "booked" as const,
        counterpartyName: "Synthetic Netflix",
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
      })),
      ...Object.values(pendingCardTransactions).map((transaction) => ({
      id: transaction.id,
      linkedAccountId: creditCardAccountId,
      dedupKey: `synthetic-${transaction.id}`,
      bookingDate: today,
      amount: transaction.amount,
      currency: "EUR" as const,
      status: "pending" as const,
      counterpartyName: transaction.title,
      remittanceInfo: "Synthetic pending credit-card purchase",
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
    })),
    ] satisfies BankTransaction[],
  );
  const expenseId = uuidv4();
  await addExpense(group.id, {
    id: expenseId,
    groupId: group.id,
    kind: "expense",
    date: transactions[1].bookingDate,
    title: "Synthetic linked groceries",
    category: "Groceries",
    currency: "EUR",
    amountCents: 5000,
    paidBy: [{ userId: alex.id, amountCents: 5000 }],
    owed: [
      { userId: alex.id, amountCents: 2500 },
      { userId: sam.id, amountCents: 2500 },
    ],
    netByUserId: { [alex.id]: 2500, [sam.id]: -2500 },
    source: "manual",
    createdByUserId: alex.id,
    createdAt: timestamp,
    updatedAt: timestamp,
    bankLink: {
      txId: transactions[1].id,
      linkedAccountId,
      ownerUserId: alex.id,
      bookingDate: transactions[1].bookingDate,
      amount: -50,
      currency: "EUR",
      counterpartyName: transactions[1].counterpartyName,
      bankName: "Synthetic Bank",
    },
  });
  await updateUserPreferences(alex.id, {
    hasCompletedOnboarding: true,
    displayMode: "advanced",
    defaultSplitGroupId: group.id,
    checkInRemindersEnabled: false,
  });
  await updateUserPreferences(sam.id, { hasCompletedOnboarding: true });
  await seedLiveBankUser(bankUserId, now);
  mkdirSync("test-results", { recursive: true });
  writeFileSync(
    "test-results/synthetic.json",
    JSON.stringify({
      accountId: account.id,
      budgetId: budget.id,
      tripId: trip.id,
      pastTripId: pastTrip.id,
      pastGoalId: pastGoal.id,
      trainId: historyRows[0].id,
      hotelId: historyRows[1].id,
      paymentId: historyRows[historyRows.length - 1].id,
      mortgageId: mortgage.id,
      groupId: group.id,
      historySearchGroupId: historyGroup.id,
      repaymentGroupId: repaymentGroup.id,
      repaymentOpeningExpenseId: repaymentOpeningExpense.id,
      repaymentTransactionId: transactions[18].id,
      repaymentDisplayDate: transactions[18].transactionDate,
      linkedAccountId,
      creditCardAccountId,
      linkedTransactionId: transactions[1].id,
      pendingCardTransactions,
      deepTransactionId: transactions[124].id,
      expenseId,
    }),
  );
  console.log(
    "[synthetic] seeded Alex/Sam, cashflow, budget, trip, goal, mortgage, split and125 bank transactions",
  );
}
seed()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
