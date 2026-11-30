import { readFileSync } from 'node:fs';
import { test, expect, type Page } from './fixtures';
import type { Locator } from '@playwright/test';

interface RepaymentFixture {
  linkedAccountId: string;
  repaymentGroupId: string;
  repaymentOpeningExpenseId: string;
  repaymentTransactionId: string;
  repaymentDisplayDate: string;
}
function fixture(): RepaymentFixture {
  return JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
}
const paymentRows = (page: Page) => page.locator('[data-expense-id]').filter({ hasText: 'Sam paid You' });
const balance = (page: Page, euros: number) => page.getByText(`Sam owes you €${euros},00`, { exact: true });

async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
async function groupPage(page: Page) {
  const data = fixture();
  await page.goto(`/split/${data.repaymentGroupId}`);
  await expect(page.locator(`[data-expense-id="${data.repaymentOpeningExpenseId}"]`)).toBeVisible();
}
async function deletePayment(page: Page, row: Locator) {
  await row.getByRole('button', { name: 'Row actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Delete entry?', exact: true });
  await expect(confirmation).toContainText('this payment');
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expect(row).toHaveCount(0);
}
async function restoreGroup(page: Page) {
  // Only this dedicated group's payment rows are removed; its €100 opening
  // balance and the original bank credit stay intact for the next project.
  await groupPage(page);
  while (await paymentRows(page).count()) {
    const id = await paymentRows(page).first().getAttribute('data-expense-id');
    await deletePayment(page, page.locator(`[data-expense-id="${id}"]`));
  }
  await expect(balance(page, 100)).toBeVisible();
}
async function bankRow(page: Page) {
  const data = fixture();
  await page.goto(`/bank?account=${data.linkedAccountId}`);
  await page.getByRole('textbox', { name: 'Search transactions', exact: true }).fill('Synthetic shared-cost repayment');
  const row = page.locator(`.bank-tx-row-${data.repaymentTransactionId}:visible`);
  await expect(row.getByText('Sam', { exact: true })).toBeVisible();
  return row;
}
async function chooseRepaymentGroup(page: Page, dialog: Locator) {
  // Dropdown options live in a portal outside the dialog.
  await dialog.getByLabel('Split group', { exact: true }).click();
  await page.getByRole('option', { name: 'Synthetic bank repayments', exact: true }).click();
  await expect(dialog.getByLabel('Split group', { exact: true })).toContainText('Synthetic bank repayments');
}
async function checkDialog(page: Page, dialog: Locator) {
  const data = fixture();
  await expect(dialog.getByText('Booked', { exact: true })).toBeVisible();
  const [year, month, day] = data.repaymentDisplayDate.split('-').map(Number);
  await expect(dialog.getByText(`${day}.${month}.${year}`, { exact: true })).toBeVisible();
  const save = dialog.getByRole('button', { name: /^(Record|Link) repayment$/ });
  await save.click({ trial: true });
  const bounds = (await save.boundingBox())!;
  expect(bounds.height).toBeGreaterThanOrEqual(44);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await noOverflow(page);
}

test.beforeEach(async ({ page }) => { await restoreGroup(page); });
test.afterEach(async ({ page }) => { await restoreGroup(page); });

test('incoming bank credit records one repayment, survives reload, navigates to Split, and releases on deletion', async ({ page }) => {
  await expect(balance(page, 100)).toBeVisible();
  let row = await bankRow(page);
  await row.getByRole('button', { name: 'Record repayment', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Record bank repayment', exact: true });
  await chooseRepaymentGroup(page, dialog);
  await expect(dialog.getByText('Outstanding to you from Sam: €100,00')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Record repayment', exact: true })).toBeEnabled();
  await checkDialog(page, dialog);
  await page.screenshot({ path: test.info().outputPath('bank-repayment-dialog.png') });
  await dialog.getByRole('button', { name: 'Record repayment', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByRole('button', { name: 'Repayment recorded', exact: true })).toBeVisible();
  await noOverflow(page);
  await page.reload();
  await page.getByRole('textbox', { name: 'Search transactions', exact: true }).fill('Synthetic shared-cost repayment');
  row = page.locator(`.bank-tx-row-${fixture().repaymentTransactionId}:visible`);
  await row.getByRole('button', { name: 'Repayment recorded', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/split/${fixture().repaymentGroupId}(?:\\?|$)`));
  await expect(balance(page, 65)).toBeVisible();
  await expect(paymentRows(page)).toHaveCount(1);
  await expect(paymentRows(page)).toContainText('€35,00');
  await expect(paymentRows(page).locator('[title="Linked to a bank transaction"]')).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: test.info().outputPath('bank-repayment-split.png') });
  await page.reload();
  await expect(balance(page, 65)).toBeVisible();
  await expect(paymentRows(page)).toHaveCount(1);
  const paymentId = await paymentRows(page).getAttribute('data-expense-id');
  await paymentRows(page).getByRole('button', { name: 'Row actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Delete entry?', exact: true });
  await expect(confirmation).toContainText('The original bank transaction will remain.');
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator(`[data-expense-id="${paymentId}"]`)).toHaveCount(0);
  await expect(balance(page, 100)).toBeVisible();
  row = await bankRow(page);
  await expect(row.getByRole('button', { name: 'Repayment recorded', exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Record repayment', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('textbox', { name: 'Search transactions', exact: true }).fill('Synthetic shared-cost repayment');
  await expect(row.getByRole('button', { name: 'Record repayment', exact: true })).toBeVisible();
  await noOverflow(page);
});

test('linking a matching manual payment leaves its balance and row count unchanged', async ({ page }) => {
  await page.getByRole('button', { name: 'Settle up', exact: true }).click();
  const settle = page.getByRole('dialog', { name: 'Record a payment', exact: true });
  // The normal settlement defaults to Sam → You for this group's €100 debt.
  await settle.locator('[data-slot="number-field"] input').fill('35,00');
  await settle.getByRole('button', { name: 'Record payment', exact: true }).click();
  await expect(settle).toBeHidden();
  await expect(balance(page, 65)).toBeVisible();
  await expect(paymentRows(page)).toHaveCount(1);
  const paymentId = await paymentRows(page).getAttribute('data-expense-id');
  const row = await bankRow(page);
  await row.getByRole('button', { name: 'Record repayment', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Record bank repayment', exact: true });
  await chooseRepaymentGroup(page, dialog);
  await dialog.getByRole('radio', { name: 'Link existing payment', exact: true }).check();
  await checkDialog(page, dialog);
  await dialog.getByRole('button', { name: 'Link repayment', exact: true }).click();
  await expect(dialog).toBeHidden();
  await row.getByRole('button', { name: 'Repayment recorded', exact: true }).click();
  await expect(balance(page, 65)).toBeVisible();
  await expect(paymentRows(page)).toHaveCount(1);
  await expect(paymentRows(page)).toHaveAttribute('data-expense-id', paymentId!);
  await expect(paymentRows(page).locator('[title="Linked to a bank transaction"]')).toBeVisible();
  await page.reload();
  await expect(balance(page, 65)).toBeVisible();
  await expect(paymentRows(page)).toHaveCount(1);
  await noOverflow(page);
});
