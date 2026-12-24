import { test, expect, type Page } from './fixtures';

const itemForm = (page: Page) => page.getByRole('dialog', { name: 'Add Item', exact: true });

test('the search box opens the form with what was typed', async ({ page }) => {
  await page.goto('/overview');
  await page.getByRole('button', { name: /Search/ }).filter({ visible: true }).first().click();
  await page.getByRole('combobox').fill('add 12,50 lunch feb');
  const option = page.getByRole('option', { name: /Add expense: Lunch/ });
  await expect(option).toContainText('€12,50 in February');
  await option.click();
  const form = itemForm(page);
  await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Lunch');
  await expect(form.getByLabel('Amount (EUR)', { exact: true })).toHaveValue(/12,50/);
  await expect(form.getByLabel(/Category/)).toContainText('Food & Groceries');
  await expect(form.getByLabel('Scheduled Month')).toHaveValue(/02|Feb/i);
});

test('adding from a later month starts the item there', async ({ page }) => {
  await page.goto('/cashflow');
  // The collapsed header holds a second, hidden strip.
  const months = page.locator('[data-slot="cashflow-month-strip"] button[data-month]').filter({ visible: true });
  await expect(months.first()).toBeVisible();
  const last = months.last();
  const year = (await last.getAttribute('data-month'))!.slice(0, 4);
  await last.click();
  await page.getByRole('button', { name: 'Add Expense', exact: true }).click();
  await expect(itemForm(page).getByText(new RegExp(`Starts in .*${year}`))).toBeVisible();
});

test('a half-typed goal survives leaving and returning to the app', async ({ page }) => {
  await page.goto('/goals');
  await page.getByRole('button', { name: /New goal/i }).first().click();
  const dialog = page.getByRole('dialog', { name: /goal/i });
  const name = dialog.getByLabel('Name', { exact: true });
  await name.fill('Synthetic half-typed goal');
  // What the data bus does when the window regains focus or another tab saves.
  const refreshed = page.waitForResponse((r) => r.request().method() === 'POST');
  await page.evaluate(() => new BroadcastChannel('sampolio-data').postMessage({ type: 'changed', at: Date.now() }));
  await refreshed;
  await page.waitForTimeout(300);
  await expect(name).toHaveValue('Synthetic half-typed goal');
});

test('the Cash list shows the current balance and where it comes from', async ({ page }) => {
  await page.goto('/overview');
  await page.getByRole('button', { name: 'Cash: view details', exact: true }).click();
  const list = page.getByRole('dialog').filter({ hasText: 'Everyday account' });
  await expect(list).toContainText(/Starting balance|From your bank|Check-in/);
});

test('moving between Home and another page keeps the app shell', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, Alex' })).toBeVisible();
  await page.evaluate(() => { document.querySelector('main')!.setAttribute('data-kept', 'yes'); });
  await page.getByRole('main').getByRole('link', { name: 'Goals', exact: true }).click();
  await expect(page).toHaveURL(/\/goals$/);
  await expect(page.locator('main[data-kept="yes"]')).toBeVisible();
});
