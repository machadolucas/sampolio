import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from './fixtures';

const data = () => JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
const project = () => test.info().project.name;

let errors: string[] = [];
test.beforeEach(({ page }) => {
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && /hydrat|uncaught|cannot update|unique "key"/i.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors).toEqual([]); });

/** Fits the screen, reads well, and leaves a picture behind. */
async function check(page: Page, name: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator('main .invisible[inert]')).toHaveCount(0);
  await expect(page.locator('main .animate-pulse')).toHaveCount(0); // charts and lists are in
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: name !== 'bank-all-accounts' });
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')).map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
}

for (const theme of ['light', 'dark'] as const) {
  test.describe(theme, () => {
    test.use({ colorScheme: theme });

    test(`the new Bank views and Home cards are readable`, async ({ page }) => {
      await page.goto('/');
      await expect(page.locator('[data-slot="home-account-card"]')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Coming up' })).toBeVisible();
      await check(page, 'home');
      await page.goto('/bank?account=all');
      await expect(page.getByRole('button', { name: 'All accounts' })).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Filters' }).click();
      await check(page, 'bank-all-accounts');
      await page.goto('/bank?view=spending');
      await expect(page.getByText('You spent so far')).toBeVisible();
      await expect(page.getByRole('img', { name: 'Spending month by month' })).toBeVisible();
      await check(page, 'bank-spending');
      await page.goto('/bank?view=subscriptions');
      await expect(page.getByText('Synthetic Netflix')).toBeVisible();
      await expect(page.getByText(/Price went up from/)).toBeVisible();
      await check(page, 'bank-subscriptions');
      await page.goto('/playground');
      await check(page, 'what-if');
    });
  });
}

test('Overview keeps the mortgage sign attached and masks the entire balance in Demo', async ({ page }) => {
  await page.goto('/overview');
  const tile = page.locator('[data-slot="card"]').filter({
    has: page.getByRole('button', { name: 'Mortgage (your share): view details', exact: true }),
  });
  const balance = tile.locator('[data-slot="kpi-value"]');
  await expect(balance).toHaveText(/^−€[\d\s]+,\d{2}$/);
  const original = await balance.textContent();
  const fits = () => balance.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
    return rects.length > 0 && rects.every((r) =>
      Math.abs(r.top - rects[0].top) < 1 && r.left >= box.left - 1 && r.right <= box.right + 1);
  });
  await expect.poll(fits).toBe(true);
  await page.evaluate(() => localStorage.setItem('demo-mode', '1'));
  await page.reload();
  await expect(balance).toHaveText('−€✱✱✱,✱✱');
  await expect.poll(fits).toBe(true);
  const projection = page.getByRole('img', { name: 'Net worth projection' });
  await expect(projection).toHaveAccessibleDescription(/€✱✱✱,✱✱/);
  await expect(projection).not.toHaveAccessibleDescription(/\d,\d{2}/);
  await expect(page.getByText('Projected payments leave €✱✱✱,✱✱ of today’s card debt unpaid.')).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('demo-mode'));
  await page.reload();
  await expect(balance).toHaveText(original!);
});

test('Overview uses the same five-year endpoint and Liquid scope in both charts and the summary', async ({ page }) => {
  await page.goto('/overview');
  const end = await page.evaluate(() => {
    const now = new Date();
    return new Date(now.getFullYear() + 5, now.getMonth(), 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  });
  await page.getByRole('button', { name: '5Y', exact: true }).click();
  await expect(page.getByText(`End of ${end} (5Y)`)).toBeVisible();
  const card = page.locator('[data-slot="card"]').filter({ has: page.getByText(`End of ${end} (5Y)`) });
  // The synthetic card has a bank balance and no configured paying account.
  await expect(card).toContainText('Projected payments leave €54,65 of today’s card debt unpaid.');
  const worth = card.locator('[data-slot="projected-worth"]');
  const total = await worth.textContent();
  await expect(page.getByRole('img', { name: 'Net worth projection' })).toHaveAccessibleDescription(new RegExp(end));
  await page.getByRole('button', { name: 'Liquid', exact: true }).click();
  await expect(card.getByRole('heading', { name: 'Projected Liquid Net Worth' })).toBeVisible();
  await expect(worth).not.toHaveText(total!);
  const liquid = await worth.textContent();
  await expect(page.getByRole('img', { name: 'Liquid net worth projection' })).toHaveAccessibleDescription(new RegExp(end));
  await page.getByRole('button', { name: 'Show net worth only' }).click();
  await expect(page.getByRole('img', { name: 'Liquid net worth over time' })).toHaveAccessibleDescription(new RegExp(end));
  await expect(worth).toHaveText(liquid!);
  await check(page, 'liquid-projection');
  await page.getByRole('button', { name: 'Total', exact: true }).click();
  await expect(worth).toHaveText(total!);
  await card.getByRole('button', { name: 'Review card settings' }).click();
  await expect(page).toHaveURL(/\/settings\?tab=banking/);
});

test('Plan Check shows uncategorized bank spending without a positive verdict', async ({ page }) => {
  await page.goto('/overview');
  await expect(page.getByRole('heading', { name: /Plan vs reality/ })).toBeVisible();
  const months = page.getByRole('group', { name: 'Comparison month' });
  await expect(months).toBeVisible();
  for (const button of await months.getByRole('button').all()) {
    const box = await button.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(box?.width).toBeGreaterThanOrEqual(44);
  }
  await months.getByRole('button').last().click();
  await expect(page.getByText('Uncategorized spending', { exact: true })).toBeVisible();
  await expect(page.getByText('Everything was on plan.')).toHaveCount(0);
  await check(page, 'plan-check');
  await months.getByRole('button').first().click();
  await expect(page.getByText('Uncategorized spending', { exact: true })).toHaveCount(0);
});

test('a deleted goal comes back with Undo', async ({ page }) => {
  const name = `Synthetic undo ${project()}`;
  await page.goto('/goals');
  await page.getByRole('button', { name: /New goal/i }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New goal' });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel(/Target amount/i).fill('100');
  await dialog.getByRole('button', { name: /^(Save|Create)/ }).click();
  await expect(dialog).toBeHidden();
  const card = page.getByRole('main').locator('[data-highlight-id]').filter({ hasText: name });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Delete goal' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(card).toBeHidden();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(card).toBeVisible();
  // Tidy up for the next screen size, and find it in Settings this time.
  await card.getByRole('button', { name: 'Delete goal' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(card).toBeHidden();
  await page.goto('/settings?tab=finance');
  const restore = page.getByRole('button', { name: `Restore ${name}` });
  await expect(restore).toBeVisible();
  await check(page, 'recently-deleted');
  await restore.click();
  await expect(restore).toHaveCount(0);
  await page.goto('/goals');
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Delete goal' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(card).toBeHidden();
});

test('the search box finds a bill and a shared expense', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Search/ }).filter({ visible: true }).first().click();
  await page.getByRole('combobox').fill('synthetic rent');
  await expect(page.getByRole('option', { name: /Synthetic rent/ })).toBeVisible();
  await page.getByRole('combobox').fill('linked groceries');
  await page.getByRole('option', { name: /Split · Synthetic household/ }).click();
  await expect(page).toHaveURL(/\/split\//);
  await expect(page.locator(`[data-expense-id="${data().expenseId}"]`)).toBeVisible();
});

test('one month of a repeating bill changes in the same form', async ({ page }) => {
  await page.goto('/cashflow');
  const months = page.locator('[data-slot="cashflow-month-strip"] button[data-month]').filter({ visible: true });
  const offset = { desktop: 3, tablet: 4, mobile: 5 }[project() as 'desktop'] ?? 3;
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const ym = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
  await months.and(page.locator(`[data-month="${ym}"]`)).click();
  await expect(page).toHaveURL(new RegExp(`month=${ym}`));
  await page.getByRole('button', { name: /Synthetic rent/ }).first().click();
  const form = page.getByRole('dialog', { name: 'Edit Item' });
  await form.getByRole('button', { name: /^Only / }).click();
  await form.getByLabel(/^Amount in/).fill('1111');
  await check(page, 'only-this-month');
  const position = () => page.evaluate(() => Math.round(scrollY));
  const before = await position();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(page.getByRole('main')).toContainText(/1\s?111,00/);
  expect(await position()).toBe(before); // saving keeps your place
  // Tap where the button is: click() first scrolls to a sticky button's own
  // place at the top, which swaps the slim header for the full one.
  const box = (await page.getByRole('button', { name: 'Today', exact: true }).filter({ visible: true }).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page).not.toHaveURL(/month=/);
  await expect(page.getByRole('main')).not.toContainText(/1\s?111,00 €.*Synthetic rent/);
});

test('a half-filled form asks before it is thrown away', async ({ page }) => {
  await page.goto(`/split/${data().groupId}`);
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await expect(form.getByLabel('Amount', { exact: true })).toBeFocused();
  await form.getByLabel('Description', { exact: true }).fill('Synthetic draft');
  await form.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(form.getByLabel('Description', { exact: true })).toHaveValue('Synthetic draft');
  await form.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(form).toBeHidden();
});

test('a group can be archived, brought back and deleted once settled', async ({ page }) => {
  const name = `Synthetic archive ${project()}`;
  await page.goto('/split?new=1');
  const create = page.getByRole('dialog', { name: 'New split group' });
  await create.getByLabel('Group name').fill(name);
  await create.getByRole('button', { name: 'Create group' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByRole('button', { name: 'Group settings' }).click();
  await page.getByRole('button', { name: 'Archive group' }).click();
  await expect(page).toHaveURL(/\/split$/);
  await page.getByText(/^Archived groups/).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.getByText('This group is archived.')).toBeVisible();
  await page.getByRole('button', { name: 'Bring back' }).click();
  await expect(page.getByRole('button', { name: 'Add expense', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Group settings' }).click();
  await page.getByRole('button', { name: 'Delete group' }).click();
  await page.getByRole('button', { name: 'Delete for everyone' }).click();
  await expect(page).toHaveURL(/\/split$/);
  await expect(page.getByText(name)).toHaveCount(0);
});

test('What If shows a cancelled bill and can end it for real', async ({ page }) => {
  await page.goto('/playground');
  await page.getByRole('button', { name: /^Cancel something/ }).click();
  await page.getByLabel('Which item?').click();
  await page.getByRole('option', { name: /Synthetic rent/ }).click();
  await page.getByRole('button', { name: 'See what happens' }).click();
  await expect(page.getByText('With your changes')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Projected month-end balances', exact: true }).locator('canvas').first()).toBeVisible();
  await check(page, 'what-if-result');
  await page.getByRole('button', { name: 'End Synthetic rent' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click(); // only looking
  await expect(page.getByRole('button', { name: 'End Synthetic rent' })).toBeEnabled();
});

test('Demo mode hides every amount in the new views', async ({ page }) => {
  await page.goto('/bank?view=spending');
  await expect(page.getByText('You spent so far')).toBeVisible();
  await page.evaluate(() => localStorage.setItem('demo-mode', '1'));
  for (const path of ['/bank?view=spending', '/bank?view=subscriptions', '/bank?account=all', '/']) {
    await page.goto(path);
    await expect(page.getByRole('main')).toContainText('✱');
    expect(await page.getByRole('main').innerText()).not.toMatch(/\d,\d{2}/);
  }
  await page.evaluate(() => localStorage.removeItem('demo-mode'));
});

test.describe('with a live bank balance, in Simple mode', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('Home says what is safe to spend, explains it, and shows a recap', async ({ page }) => {
    const signIn = await page.request.post('/api/auth/sign-in/email', {
      headers: { Origin: 'http://localhost:4999' },
      data: { email: 'sam1@example.com', password: 'Synthetic-Only-2026!' },
    });
    expect(signIn.ok()).toBe(true);
    await page.goto('/');
    await expect(page.getByText(/Safe to spend/i).first()).toBeVisible();
    await expect(page.getByText('Synthetic internet')).toBeVisible();
    await check(page, 'home-live');
    await page.getByRole('button', { name: /Safe to spend/i }).click();
    await expect(page.getByRole('dialog').first()).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('safe-to-spend.png') });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Search/ }).filter({ visible: true }).first().click();
    await page.getByRole('combobox').fill('recap');
    await page.getByRole('option', { name: /Monthly recap/ }).click();
    const recap = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Next', exact: true }) });
    await expect(recap.getByRole('status')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('recap.png') });
  });
});

test('a short scroll on Cashflow stays where it was left', async ({ page }) => {
  await page.goto('/cashflow');
  await expect(page.locator('[data-slot="cashflow-month-strip"]').filter({ visible: true }).first()).toBeVisible();
  // The header can be visible before the delayed loading indicator even
  // appears. Wait for the forecast content that gives the page its height.
  await expect(page.getByText('Selected Month', { exact: true })).toBeVisible();
  await expect(page.locator('main .animate-pulse')).toHaveCount(0);
  for (const y of [150, 0, 200, 260, 60, 10, 180]) {
    await page.evaluate((top) => scrollTo({ top, behavior: 'instant' }), y);
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => Math.round(scrollY))).toBe(y);
  }
});
