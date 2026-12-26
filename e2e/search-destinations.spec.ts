import { readFileSync } from 'node:fs';
import { expect, test, type Page } from './fixtures';

function fixture() {
  return JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
}

async function selectResult(page: Page, title: string) {
  await page.getByRole('button', { name: /^Search(?: ⌘K)?$/ }).filter({ visible: true }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const field = palette.getByRole('combobox', { name: 'Search' });
  await field.fill(title);
  await expect(palette.getByRole('option', { name: new RegExp(title) })).toBeVisible();
  await field.press('Enter');
  await expect(palette).toBeHidden();
}

async function checkWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('repeated global results reveal an older Split entry without clearing a local search', async ({ page }) => {
  const { historySearchGroupId, trainId, hotelId } = fixture();
  const path = `/split/${historySearchGroupId}`;
  await page.goto(path);
  const query = page.getByRole('textbox', { name: 'Search group history' });
  await query.fill('Usual groceries');
  await expect(page.getByText('34 matches', { exact: true })).toBeVisible();
  const linked = page.getByRole('region', { name: 'Linked entry' });
  for (const [title, id] of [['Archive pair train fare', trainId], ['Archive pair hotel', hotelId], ['Archive pair train fare', trainId]]) {
    await selectResult(page, title);
    const row = linked.locator(`[data-expense-id="${id}"]`);
    await expect(row).toBeInViewport();
    await expect(row.locator('button').first()).toBeFocused();
    await expect(page).toHaveURL(path);
    await expect(query).toHaveValue('Usual groceries');
    await expect(linked.locator('[data-expense-id]')).toHaveCount(1);
    await checkWidth(page);
  }
  await page.screenshot({ path: test.info().outputPath('split-destination.png') });
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Edit expense' });
  await expect(dialog.getByLabel('Description')).toHaveValue('Archive pair train fare');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await linked.getByRole('button', { name: 'Dismiss linked entry' }).click();
  await expect(linked).toBeHidden();
  await expect(page.locator('[data-expense-id]')).toHaveCount(30);
});

test('a stale month hint opens the actual payment and preserves Activity and the fragment', async ({ page }) => {
  const { historySearchGroupId, paymentId } = fixture();
  const path = `/split/${historySearchGroupId}`;
  await page.goto(`${path}?view=activity&expense=${paymentId}&month=2001-01#history`);
  const linked = page.getByRole('region', { name: 'Linked entry' });
  const row = linked.locator(`[data-expense-id="${paymentId}"]`);
  await expect(row).toBeInViewport();
  await expect(page).toHaveURL(`${path}?view=activity#history`);
  await row.locator('button').first().click();
  await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await selectResult(page, 'Archive pair train fare');
  await expect(linked).toContainText('Archive pair train fare');
  await expect(page).toHaveURL(`${path}?view=activity#history`);
  await checkWidth(page);
});

test('a missing or ambiguous Split link gives feedback and leaves pagination intact', async ({ page }) => {
  const { historySearchGroupId, trainId } = fixture();
  const path = `/split/${historySearchGroupId}`;
  for (const params of ['expense=removed', `expense=${trainId}&expense=another`, 'expense=']) {
    await page.goto(`${path}?${params}&month=2010-02&keep=yes#history`);
    await expect(page.getByText('This entry is no longer available in this group.')).toBeVisible();
    await expect(page).toHaveURL(`${path}?keep=yes#history`);
    await expect(page.getByRole('button', { name: 'Load older months' })).toBeAttached();
    await expect(page.locator(`[data-expense-id="${trainId}"]`)).toHaveCount(0);
  }
});

test('a reimbursed trip can be reopened from search after collapsing the section', async ({ page }) => {
  const { pastTripId, tripId } = fixture();
  await page.goto('/budgets');
  const past = page.locator(`[data-highlight-id="${pastTripId}"]`);
  await expect(page.getByRole('button', { name: /Show reimbursed/ })).toBeVisible();
  await expect(past).toHaveCount(0);
  for (const [title, id] of [['Reimbursed conference', pastTripId], ['Synthetic training trip', tripId], ['Reimbursed conference', pastTripId]]) {
    await selectResult(page, title);
    await expect(page.locator(`[data-highlight-id="${id}"].flash-highlight`)).toBeInViewport();
    await expect(page).toHaveURL('/budgets#trips');
    await expect(page.locator('[data-highlight-id].flash-highlight')).toHaveCount(1);
    await expect(page.locator(`[data-highlight-id="${id}"]`)).toBeFocused();
    await expect(page.locator(`[data-highlight-id="${tripId}"]`)).toContainText('Expected reimbursement');
    await checkWidth(page);
    if (id === pastTripId) {
      await expect(past).toContainText('9 h 35 min');
      await expect(past).toContainText('Originally expected');
      await page.screenshot({ path: test.info().outputPath('past-trip.png') });
      await page.getByRole('button', { name: 'Hide reimbursed' }).click();
      await expect(past).toHaveCount(0);
    }
  }
});

test('a direct archived goal link remains expanded until the user hides it', async ({ page }) => {
  const { pastGoalId } = fixture();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/goals?goal=${pastGoalId}&keep=yes#savings`);
  const past = page.locator(`[data-highlight-id="${pastGoalId}"]`);
  await expect(past).toBeInViewport();
  await expect(page).toHaveURL('/goals?keep=yes#savings');
  await expect(past).toContainText('Previous savings target');
  await checkWidth(page);
  await page.getByRole('button', { name: 'Hide archived' }).click();
  await expect(past).toHaveCount(0);
});

test('a late Split entry read cannot scroll or clean up a newer link', async ({ page }) => {
  const { historySearchGroupId, trainId, hotelId } = fixture();
  const path = `/split/${historySearchGroupId}`;
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Synthetic history archive' })).toBeVisible();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  await page.route('**/split/**', async (route) => {
    const body = route.request().postData();
    if (body?.includes('entryId') && body.includes(trainId)) {
      started = true;
      await delayed;
    }
    await route.continue();
  });
  const navigate = (id: string) => page.evaluate((url) => window.history.pushState(null, '', url),
    `${path}?expense=${id}&month=2011-01&keep=yes#history`);
  try {
    await navigate(trainId);
    await expect.poll(() => started).toBe(true);
    await navigate(hotelId);
  } finally {
    release();
  }
  await expect(page.locator(`[data-expense-id="${hotelId}"] button`).first()).toBeFocused();
  await expect(page).toHaveURL(`${path}?keep=yes#history`);
  await expect(page.locator(`[data-expense-id="${trainId}"]`)).toHaveCount(0);
});

test('older months can be retried after a network interruption without skipping a page', async ({ page }) => {
  const { historySearchGroupId, trainId, hotelId } = fixture();
  const path = `/split/${historySearchGroupId}`;
  await page.goto(path);
  const older = page.getByRole('button', { name: 'Load older months' });
  await expect(older).toBeAttached();
  let failed = false;
  await page.route('**/split/**', (route) => {
    const body = route.request().postData();
    if (!failed && body?.includes(historySearchGroupId) && /\d{4}-\d{2}"/.test(body) && !body.includes('monthCount')) {
      failed = true;
      return route.abort('failed');
    }
    return route.continue();
  });
  await older.scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: 'Retry loading older months' }).click();
  await expect(page.locator(`[data-expense-id="${trainId}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-expense-id="${hotelId}"]`)).toHaveCount(1);
  await expect(older).toHaveCount(0);
});
