import { formatCurrency } from '@/lib/constants';
import { expect, test, type Page } from './fixtures';

const euroAccount = 'Scenario euro account';
const sterlingAccount = 'Scenario sterling account';
const income = 'Synthetic extra income';
const expense = 'Synthetic extra expense';
const poundExpense = 'Synthetic pound bill';
const appliance = 'Synthetic appliance';

test.use({ storageState: { cookies: [], origins: [] } });

async function signInAs(page: Page, email: string) {
  const signIn = await page.request.post('/api/auth/sign-in/email', {
    headers: { Origin: 'http://localhost:4999' },
    data: { email, password: 'Synthetic-Only-2026!' },
  });
  expect(signIn.ok()).toBe(true);
}

async function enterChange(page: Page, name: string, amount: string) {
  await page.getByLabel('Name (optional)', { exact: true }).fill(name);
  const field = page.getByLabel('Amount', { exact: true });
  await field.fill(amount);
  await field.blur();
}

async function checkWidth(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('What If clears the preview when the draft changes and shows the new run', async ({ page }) => {
  await signInAs(page, 'sam3@example.com');
  await page.goto('/playground');

  const run = page.getByRole('button', { name: 'See what happens', exact: true });
  const preview = page.getByRole('region', { name: 'Projected month-end balances', exact: true });
  await page.getByRole('button', { name: /^Get a raise/ }).click();
  await enterChange(page, 'Preview income', '100');
  await run.click();
  await expect(preview).toBeVisible();
  const incomeApply = page.getByRole('button', { name: 'Add Preview income', exact: true });
  await expect(incomeApply).toBeVisible();

  await enterChange(page, 'Second preview income', '12');
  await page.getByRole('button', { name: 'Add another change', exact: true }).click();
  await expect(preview).toBeHidden();
  await expect(incomeApply).toBeHidden();
  const secondApply = page.getByRole('button', { name: 'Add Second preview income', exact: true });
  await expect(secondApply).toBeHidden();
  await run.click();
  await expect(preview).toBeVisible();
  await expect(incomeApply).toBeVisible();
  await expect(secondApply).toBeVisible();
  await checkWidth(page);
});

test('What If previews staged changes, saves one, carries the right currency and supports Undo', async ({ page }) => {
  test.skip(process.env.SAMPOLIO_FIXTURE_WHAT_IF !== '1', 'Needs isolated What If owners');
  const project = test.info().project.name;
  test.skip(project !== 'desktop' && project !== 'mobile', 'Covers the 1280 px and 390 px layouts');
  await signInAs(page, project === 'desktop' ? 'sam11@example.com' : 'sam12@example.com');

  await page.goto('/playground');
  const account = page.getByLabel('Account', { exact: true });
  await expect(account).toBeVisible();
  if (!(await account.textContent())?.includes(euroAccount)) {
    await account.click();
    await page.getByRole('option', { name: /Scenario euro account.*EUR/ }).click();
  }
  await expect(account).toContainText(euroAccount);
  await checkWidth(page);

  const run = page.getByRole('button', { name: 'See what happens', exact: true });
  const stage = page.getByRole('button', { name: 'Add another change', exact: true });
  const preview = page.getByRole('region', { name: 'Projected month-end balances', exact: true });
  const table = preview.getByRole('table');
  const firstMonth = table.getByRole('row').nth(1);
  const period = preview.getByLabel('Forecast period', { exact: true });
  const confirm = page.getByRole('alertdialog');

  await page.getByRole('button', { name: /^Get a raise/ }).click();
  await enterChange(page, income, '100');
  await stage.click();
  const incomeChip = page.getByRole('button', { name: `Remove ${income} from scenario`, exact: true });
  await expect(incomeChip).toBeVisible();
  await page.getByRole('button', { name: /^Add an expense/ }).click();
  await enterChange(page, expense, '30');
  await run.click();
  await expect(preview).toContainText(`${euroAccount} · EUR`);
  await expect(firstMonth.getByRole('cell').nth(0)).toHaveText(formatCurrency(1000, 'EUR'));
  await expect(firstMonth.getByRole('cell').nth(1)).toHaveText(formatCurrency(1070, 'EUR'));
  const caption = table.locator('caption');
  const firstPeriod = await caption.textContent();
  await period.selectOption('12');
  await expect(period).toHaveValue('12');
  await expect(caption).not.toHaveText(firstPeriod ?? '');
  await checkWidth(page);

  await page.getByRole('button', { name: `Add ${income}`, exact: true }).click();
  await confirm.getByRole('button', { name: 'Add to plan', exact: true }).click();
  await expect(preview).toBeHidden();
  await expect(incomeChip).toHaveCount(0);
  const expenseChip = page.getByRole('button', { name: `Remove ${expense} from scenario`, exact: true });
  await expect(expenseChip).toBeVisible();

  await run.click();
  await expect(firstMonth.getByRole('cell').nth(0)).toHaveText(formatCurrency(1100, 'EUR'));
  await expect(firstMonth.getByRole('cell').nth(1)).toHaveText(formatCurrency(1070, 'EUR'));
  await expect(page.getByRole('button', { name: `Add ${income}`, exact: true })).toHaveCount(0);

  await account.click();
  await page.getByRole('option', { name: /Scenario sterling account.*GBP/ }).click();
  await confirm.getByRole('button', { name: 'Switch account', exact: true }).click();
  await expect(account).toContainText(sterlingAccount);
  await expect(preview).toBeHidden();
  await expect(expenseChip).toHaveCount(0);
  await page.getByRole('button', { name: /^Add an expense/ }).click();
  await enterChange(page, poundExpense, '20');
  await run.click();
  await expect(preview).toContainText(`${sterlingAccount} · GBP`);
  await expect(firstMonth.getByRole('cell').nth(0)).toHaveText(formatCurrency(500, 'GBP'));
  await expect(firstMonth.getByRole('cell').nth(1)).toHaveText(formatCurrency(480, 'GBP'));
  const history = page.getByRole('region', { name: 'Recent runs', exact: true });
  await expect(history).toContainText(expense);
  await expect(history).toContainText(poundExpense);
  await expect(history).toContainText('€');
  await expect(history).toContainText('£');
  await checkWidth(page);

  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await account.click();
  await page.getByRole('option', { name: /Scenario euro account.*EUR/ }).click();
  await expect(account).toContainText(euroAccount);
  await page.getByRole('button', { name: /^Cancel something/ }).click();
  const itemPicker = page.getByLabel('Which item?', { exact: true });
  await itemPicker.click();
  await expect(page.getByRole('option', { name: /^Synthetic extra income/ })).toHaveCount(1);
  const applianceOption = page.getByRole('option', { name: /^Synthetic appliance/ });
  await applianceOption.click();
  await run.click();
  await page.getByRole('button', { name: `Remove ${appliance}`, exact: true }).click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(page.getByText(`${appliance} is back`, { exact: true })).toBeVisible();
  await itemPicker.click();
  await expect(applianceOption).toBeVisible();
  await checkWidth(page);
});

test('What If ignores a completed projection after Reset, including in history', async ({ page }) => {
  await signInAs(page, 'sam3@example.com');
  await page.goto('/playground');
  const run = page.getByRole('button', { name: 'See what happens', exact: true });
  const reset = page.getByRole('button', { name: 'Reset', exact: true });
  let release!: () => void;
  let waiting = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/playground', async (route) => {
    if (route.request().headers()['next-action'] && route.request().postData()?.includes('Earlier preview')) {
      waiting = true;
      await gate;
    }
    await route.continue();
  });
  try {
    await enterChange(page, 'Earlier preview', '50');
    await run.click();
    await expect.poll(() => waiting).toBe(true);
    await reset.click();
    await enterChange(page, 'Replacement preview', '70');
    await run.click();
  } finally {
    release();
  }
  await expect(page.getByRole('button', { name: 'Add Replacement preview' })).toBeVisible();
  await expect(page.getByText(/Earlier preview/)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Recent runs' })).toHaveCount(0);
  await checkWidth(page);
});
