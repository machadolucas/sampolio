import { readFileSync } from 'node:fs';
import { expect, test, type Page } from './fixtures';

async function openArchive(page: Page) {
  const { historySearchGroupId } = JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
  await page.goto(`/split/${historySearchGroupId}`);
  await expect(page.getByRole('heading', { name: 'Synthetic history archive' })).toBeVisible();
  return page.getByRole('region', { name: 'Split group view' });
}

async function checkWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('search finds older records, respects each view’s order, and updates after editing', async ({ page }) => {
  const toolbar = await openArchive(page);
  const query = toolbar.getByRole('textbox', { name: 'Search group history' });
  const count = toolbar.getByRole('status');
  const archiveTitles = page.getByText(/^Archive pair (train fare|hotel)$/);
  await query.fill('Archive pair');
  await expect(count).toHaveText('2 matches');
  await expect(archiveTitles).toHaveText(['Archive pair train fare', 'Archive pair hotel']);
  await toolbar.getByRole('button', { name: 'Activity', exact: true }).click();
  await expect(query).toHaveValue('Archive pair');
  await expect(archiveTitles).toHaveText(['Archive pair hotel', 'Archive pair train fare']);
  for (const amount of ['12,50', '12.50']) {
    await query.fill(amount);
    await expect(count).toHaveText('1 match');
    await expect(archiveTitles).toHaveText('Archive pair train fare');
  }

  const editTitle = `Editable receipt ${test.info().project.name}`;
  await query.fill(editTitle);
  await page.getByText(editTitle, { exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit expense', exact: true });
  await expect(edit.getByLabel('Description')).toHaveValue(editTitle);
  await edit.getByLabel('Description').fill(`Updated archive receipt ${test.info().project.name}`);
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(count).toHaveText('0 matches');
  await expect(page.getByText('No matching entries', { exact: true })).toBeVisible();

  await toolbar.getByRole('button', { name: 'Expenses', exact: true }).click();
  await query.fill('Usual groceries');
  await expect(count).toHaveText('34 matches');
  const ledgerRows = page.locator('[data-expense-id]');
  await expect(ledgerRows).toHaveCount(30);
  await page.getByRole('button', { name: 'Show more results' }).click();
  await expect(ledgerRows).toHaveCount(34);
  await toolbar.getByRole('button', { name: 'Clear search' }).click();
  await expect(query).toBeFocused();
  await expect(query).toHaveValue('');
  await expect(count).toHaveCount(0);
  await checkWidth(page);
});

test('filters apply together, dismiss without changes, and clear individually or together', async ({ page }) => {
  const toolbar = await openArchive(page);
  const query = toolbar.getByRole('textbox', { name: 'Search group history' });
  const filters = toolbar.getByRole('button', { name: /^Filters/ });
  const dialog = page.getByRole('dialog', { name: 'Filter group history' });
  const count = toolbar.getByRole('status');
  await filters.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  if (test.info().project.name === 'mobile') {
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.y + bounds.height).toBeCloseTo(page.viewportSize()!.height, 0);
  }
  await dialog.getByRole('button', { name: 'Payments', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(filters).toBeFocused();
  await expect(count).toHaveCount(0);

  await filters.click();
  await expect(dialog.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByLabel('Date', { exact: true }).click();
  await page.getByRole('option', { name: 'Last month', exact: true }).click();
  await dialog.getByLabel('Category', { exact: true }).click();
  await page.getByRole('option', { name: 'Groceries', exact: true }).click();
  await dialog.getByLabel('Person involved', { exact: true }).click();
  await page.getByRole('option', { name: 'Sam', exact: true }).click();
  await dialog.getByRole('button', { name: 'Expenses', exact: true }).click();
  await checkWidth(page);
  await page.screenshot({ path: test.info().outputPath('group-history-filters.png') });
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(count).toHaveText('11 matches');
  await toolbar.getByRole('button', { name: 'Activity', exact: true }).click();
  await expect(count).toHaveText('11 matches');
  await toolbar.getByRole('button', { name: 'Remove date filter' }).click();
  await expect(filters).toBeFocused();
  await expect(count).toHaveText('34 matches');
  await query.fill('usual groceries 12');
  await expect(count).toHaveText('1 match');
  await checkWidth(page);
  await toolbar.getByRole('button', { name: 'Clear all' }).click();
  await expect(query).toBeFocused();
  await expect(query).toHaveValue('');
  await expect(toolbar.getByRole('button', { name: /^Remove .* filter$/ })).toHaveCount(0);
  await expect(count).toHaveCount(0);
});
