// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { formatCurrency, formatYearMonthShort } from "@/lib/constants";
import { renderWithProviders } from "@/test/render";
import type { MonthlyProjection, ProjectionLineItem, YearMonth } from "@/types";
import { PlanCheckCard } from "./forecast-vs-actual-card";

vi.mock("@/components/layout/app-layout", () => ({
  useAppContext: () => null,
}));

function expense(
  name: string,
  amount: number,
  fields: Partial<ProjectionLineItem>,
): ProjectionLineItem {
  return { itemId: name, name, amount, source: "recurring", ...fields };
}

function bankExpense(name: string, amount: number, spendingCategory?: string) {
  return expense(name, amount, { source: "bank-actual", spendingCategory });
}

function month(
  yearMonth: YearMonth,
  expenseBreakdown: ProjectionLineItem[],
  options: Pick<MonthlyProjection, "isActual" | "isActualized"> = {},
): MonthlyProjection {
  const [year, monthNumber] = yearMonth.split("-").map(Number);
  const totalExpenses = expenseBreakdown.reduce((sum, item) => sum + item.amount, 0);
  return {
    yearMonth,
    year,
    month: monthNumber,
    startingBalance: 1200,
    totalIncome: 0,
    totalExpenses,
    netChange: -totalExpenses,
    endingBalance: 1200 - totalExpenses,
    incomeBreakdown: [],
    expenseBreakdown,
    ...options,
  };
}

const priorMonth = "2026-08";
const planMonth = "2026-09";

function renderComparison(plan: ProjectionLineItem[] | null, actual: ProjectionLineItem[]) {
  return renderWithProviders(
    <PlanCheckCard
      monthly={plan === null ? [] : [month(planMonth, plan)]}
      retrospective={[month(priorMonth, actual, { isActual: true })]}
      accountName="Everyday account"
      currency="EUR"
    />,
  );
}

const eur = (amount: number) => formatCurrency(amount, "EUR").replace(/\s+/g, " ");

describe("PlanCheckCard", () => {
  it("shows a small unmatched amount beside the categorized on-plan count", () => {
    renderComparison(
      [expense("Monthly rent", 650, { category: "Housing" })],
      [
        bankExpense("Landlord", 650, "Housing"),
        bankExpense("Ref 4827", 3.25),
        bankExpense("Pharmacy", 2),
      ],
    );

    expect(screen.getByText("Everyday account · EUR")).toBeInTheDocument();
    expect(screen.getByText("1 category on plan.")).toBeInTheDocument();
    expect(screen.getByText("Uncategorized spending")).toBeInTheDocument();
    expect(screen.getByText(eur(3.25))).toBeInTheDocument();
  });

  it("keeps an unmatched spend total separate from expandable deviation rows", () => {
    renderComparison(
      [
        expense("Monthly rent", 650, { category: "Housing" }),
        expense("Groceries", 300, { category: "Food & Groceries" }),
      ],
      [
        bankExpense("Landlord", 650, "Housing"),
        bankExpense("Local supermarket", 347.50),
        bankExpense("Ref 4827", 12),
        bankExpense("Ref 9134", 24),
        expense("Card settlement", 200, { source: "credit-card" }),
      ],
    );

    expect(screen.getByText(`${eur(47.50)} over plan`)).toBeInTheDocument();
    expect(screen.getByText("1 other category on plan.")).toBeInTheDocument();
    expect(screen.getByText(eur(36))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /uncategorized/i })).not.toBeInTheDocument();

    const row = screen.getByRole("button", { name: /food & groceries/i });
    const panel = document.getElementById(row.getAttribute("aria-controls") ?? "");
    expect(row).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(panel).not.toHaveAttribute("inert");
    expect(screen.getByText("Local supermarket")).toBeInTheDocument();
  });

  it("shows the unmatched total when the plan month is unavailable", () => {
    renderComparison(null, [bankExpense("Ref 4827", 18)]);

    expect(screen.getByText("No categorized plan to compare.")).toBeInTheDocument();
    expect(screen.getByText("Uncategorized spending")).toBeInTheDocument();
    expect(screen.getByText(eur(18))).toBeInTheDocument();
    expect(screen.queryByText(/on plan\./i)).not.toBeInTheDocument();
  });

  it("keeps categorized payments visible without inventing a comparison when there is no plan", () => {
    renderComparison([], [bankExpense("Landlord", 650, "Housing")]);
    expect(screen.getByText("No categorized plan to compare.")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /Housing/ });
    expect(row).toHaveTextContent(eur(650));
    expect(row).not.toHaveTextContent(/over plan|under plan/);
    fireEvent.click(row);
    expect(screen.getByText("Landlord")).toBeVisible();
  });

  it("offers no categorized verdict when the baseline and ledger have no comparable categories", () => {
    renderComparison(
      [expense("Miscellaneous", 20, {})],
      [bankExpense("Ref 4827", 18, "Uncategorized")],
    );

    expect(screen.getByText("No categorized plan to compare.")).toBeInTheDocument();
    expect(screen.getByText(eur(18))).toBeInTheDocument();
    expect(screen.queryByText(/on plan\./i)).not.toBeInTheDocument();
  });

  it("omits the unmatched section when the reported amount is zero", () => {
    renderComparison([], []);

    expect(screen.getByText("No categorized plan to compare.")).toBeInTheDocument();
    expect(screen.queryByText("Uncategorized spending")).not.toBeInTheDocument();
  });

  it("preserves current-month progress and unique disclosure ids across mounted cards", () => {
    const paidRent = expense("Monthly rent", 650, { category: "Housing", isPaid: true });
    const card = (
      <PlanCheckCard
        monthly={[
          month(planMonth, [
            paidRent,
            expense("Parking permit", 60, { category: "Transportation", remainingAmount: 45 }),
          ], { isActualized: true }),
        ]}
        retrospective={[month(priorMonth, [bankExpense("Ref 4827", 18)], { isActual: true })]}
        accountName="Everyday account"
        currency="EUR"
      />
    );
    renderWithProviders(
      <>
        <div role="region" aria-label="Primary account">{card}</div>
        <div role="region" aria-label="Second account">{card}</div>
      </>,
    );

    const primary = within(screen.getByRole("region", { name: "Primary account" }));
    const second = within(screen.getByRole("region", { name: "Second account" }));
    const currentPeriod = formatYearMonthShort(planMonth);
    fireEvent.click(primary.getByRole("button", { name: currentPeriod }));
    fireEvent.click(second.getByRole("button", { name: currentPeriod }));
    expect(primary.getByText(`${eur(650)} of ${eur(650)}`)).toBeInTheDocument();
    const primaryHousing = primary.getByRole("button", { name: /housing/i });
    const otherHousing = second.getByRole("button", { name: /housing/i });
    const primaryPanelId = primaryHousing.getAttribute("aria-controls");
    const secondPanelId = otherHousing.getAttribute("aria-controls");
    expect(primaryPanelId).toBeTruthy();
    expect(secondPanelId).toBeTruthy();
    expect(primaryPanelId).not.toBe(secondPanelId);

    fireEvent.click(primaryHousing);
    expect(primaryHousing).toHaveAttribute("aria-expanded", "true");
    expect(otherHousing).toHaveAttribute("aria-expanded", "false");
    expect(primary.getByText("Paid")).toBeInTheDocument();
    fireEvent.click(primary.getByRole("button", { name: /transportation/i }));
    expect(primary.getByText(`${eur(45)} left`)).toBeInTheDocument();

    fireEvent.click(primary.getByRole("button", { name: formatYearMonthShort(priorMonth) }));
    expect(primary.getByText("Uncategorized spending")).toBeInTheDocument();
    expect(primary.getByText("No payments matched a category.")).toBeInTheDocument();
    expect(primary.queryByRole("button", { name: /housing/i })).not.toBeInTheDocument();
  });
});
