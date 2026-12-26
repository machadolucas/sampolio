import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures';

test('bank cancellation opens banking settings with friendly feedback', async ({ page }) => {
  await page.goto('/api/bank/callback?error=access_denied&state=synthetic-cancel');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Bank connection cancelled. You can try again whenever you are ready.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bank connections', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\?tab=banking$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('technical bank failures never display provider error details', async ({ page }) => {
  await page.goto('/api/bank/callback?error=server_error&error_description=sensitive-example&state=synthetic-failure');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Could not connect your bank. Please try again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bank connections', exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('sensitive-example');
  await expect(page.locator('body')).not.toContainText('server_error');
  await expect(page).toHaveURL(/\/settings\?tab=banking$/);
});

test('consent success distinguishes incomplete sync and clears the notice on reload', async ({ page }) => {
  await page.goto('/settings?tab=banking&bankConnected=100%25%20Bank&bankSync=incomplete');
  const message = page.getByRole('region', { name: 'Notifications' }).getByText(/Connected 100% Bank. The first sync did not finish/);
  await expect(message).toBeVisible();
  await expect(page).toHaveURL(/\/settings\?tab=banking$/);
  await expect(page.getByRole('heading', { name: 'Bank connections', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('bank-import-feedback.png') });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Bank connections', exact: true })).toBeVisible();
  await expect(message).toHaveCount(0);
});

test('reference review is visible without removing the saved ledger', async ({ page }) => {
  test.skip(process.env.SAMPOLIO_FIXTURE_REFERENCE_REVIEW !== '1', 'Requires isolated review fixture');
  const fixture = JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
  await page.goto(`/bank?account=${fixture.linkedAccountId}`);
  await expect(page.getByText(/transaction may have changed its reference/)).toBeVisible();
  await expect(page.getByText('Synthetic purchase 2', { exact: true }).filter({ visible: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('bank-reference-review.png') });
});

test('global search opens a transaction hidden by filters on the same ledger', async ({ page }) => {
  const { linkedAccountId, deepTransactionId } = JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
  await page.goto(`/bank?account=${linkedAccountId}`);
  const search = page.getByRole('textbox', { name: 'Search transactions', exact: true });
  const row = page.locator(`.bank-tx-row-${deepTransactionId}:visible`);
  await search.fill('Synthetic linked groceries');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const direction = page.getByRole('button', { name: 'Money out', exact: true });
  await direction.click();
  await expect(page.getByText(/^1 of \d+ transactions match$/)).toBeVisible();
  await expect(row).toBeHidden();

  await page.getByRole('button', { name: /^Search(?: ⌘K)?$/ }).filter({ visible: true }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox', { name: 'Search' }).fill('Synthetic purchase 124');
  await palette.getByRole('option', { name: /^Synthetic purchase 124.*Bank · Synthetic current account/ }).click();

  await expect(row).toBeInViewport();
  await expect(page.getByText('Booking date', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText('Filters adjusted to show the linked transaction.')).toBeVisible();
  await expect(search).toHaveValue('');
  await expect(direction).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(`/bank?account=${linkedAccountId}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
