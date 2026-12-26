import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';
import { formatCurrency } from '@/lib/constants';

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(async ({ page }) => {
  const signIn = await page.request.post('/api/auth/sign-in/email', {
    headers: { Origin: 'http://localhost:4999' },
    data: { email: 'sam3@example.com', password: 'Synthetic-Only-2026!' },
  });
  expect(signIn.ok()).toBe(true);
});

async function checkPage(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const { violations } = await new AxeBuilder({ page }).include('main').analyze();
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))
    .map((v) => [v.id, v.nodes[0].html])).toEqual([]);
}

test('Overview keeps each currency and day together into Cashflow', async ({ page }) => {
  await page.goto('/overview');
  const picker = page.getByLabel('Overview currency');
  const net = page.locator('[data-slot="card"]').filter({
    has: page.getByRole('button', { name: /^Net worth: view details$/i }),
  }).locator('[data-slot="kpi-value"]');
  const details = page.getByRole('button', { name: 'View month details' });
  const choose = async (currency: string) => {
    await picker.click();
    await page.getByRole('option', { name: currency, exact: true }).click();
    await expect(picker).toContainText(currency);
  };
  await expect(picker).toBeVisible();
  const first = (await picker.innerText()).trim();
  expect(['EUR', 'USD']).toContain(first);
  await choose('GBP');
  await expect(net).toHaveText(formatCurrency(52, 'GBP'));
  await expect(details).toHaveCount(0);
  await expect(page.getByText('The forecast carries today’s Split balance forward unchanged.')).toBeVisible();
  const projection = page.getByRole('img', { name: 'Net worth projection' });
  await expect(projection).toHaveAccessibleDescription(/£52,00/);
  await checkPage(page);
  await page.screenshot({ path: test.info().outputPath('overview-split.png') });
  const other = first === 'EUR' ? 'USD' : 'EUR';
  for (const currency of [first, other]) {
    const expected = currency === 'USD' ? formatCurrency(227, 'USD') : formatCurrency(1013, 'EUR');
    await choose(currency);
    await expect(net).toHaveText(expected);
    await expect(projection).toHaveAccessibleDescription(new RegExp(expected.replace('$', '[$]').replace(/\s/g, '\\s')));
    await expect(page.getByText(`Everyday ${currency} · ${currency}`)).toBeVisible();
  }
  await checkPage(page);
  await page.screenshot({ path: test.info().outputPath('overview-cash.png') });
  await details.click();
  await expect(page).toHaveURL(/\/cashflow\?account=/);
  const cash = page.getByLabel('Cash account', { exact: true });
  await expect(cash).toContainText(`Everyday ${other}`);
  await page.reload();
  await expect(cash).toContainText(`Everyday ${other}`);
  await cash.click();
  await page.getByRole('option', { name: new RegExp(`Everyday ${first}`) }).click();
  await expect(cash).toContainText(`Everyday ${first}`);
  await expect(page).not.toHaveURL(/account=/);
});

test('Goal progress is in the target currency and account changes protect the amount', async ({ page }) => {
  await page.goto('/goals');
  await expect(page.getByRole('group', { name: 'EUR target' })).toContainText(formatCurrency(1013, 'EUR'));
  await expect(page.getByRole('group', { name: 'USD target' })).toContainText(formatCurrency(227, 'USD'));
  await checkPage(page);
  await page.getByRole('button', { name: 'New goal', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New goal' });
  await dialog.getByLabel('Name', { exact: true }).fill('My savings');
  await dialog.getByLabel(/Target amount/i).fill('900');
  const account = dialog.getByRole('combobox', { name: /^Account/ });
  const other = (await account.innerText()).includes('EUR') ? 'USD' : 'EUR';
  await account.click();
  await page.getByRole('option', { name: `Everyday ${other} · ${other}` }).click();
  const save = dialog.getByRole('button', { name: /^(Save|Create)/ });
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('Your target is in');
  await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole('button', { name: `Use ${other} for target` }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('review-currency.png') });
  await dialog.getByRole('button', { name: `Use ${other} for target` }).click();
  await expect(save).toBeEnabled();
  await expect(dialog.getByText(`Amount in ${other}`)).toBeVisible();
});
