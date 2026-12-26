import { addMonths, format } from 'date-fns';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';
import { formatCents } from '@/lib/constants';

async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('Split reports keep currencies separate and show full spending despite missing payers and future months', async ({ page }) => {
  const name = `Synthetic calendar review ${test.info().project.name}`;
  const currency = test.info().project.name === 'mobile' ? 'GBP' : test.info().project.name === 'desktop' ? 'USD' : 'CHF';
  const money = (cents: number) => formatCents(cents, currency);
  const now = new Date();
  const day = (offset: number) => format(addMonths(now, offset), 'yyyy-MM-dd');
  await page.goto('/split?new=1');
  const create = page.getByRole('dialog', { name: 'New split group' });
  await create.getByLabel('Group name').fill(name);
  await create.getByLabel('Currency', { exact: true }).click();
  await page.getByRole('option', { name: new RegExp(currency) }).click();
  await create.getByLabel('Email of someone to add').fill('sam@example.com');
  await create.getByRole('button', { name: 'Add', exact: true }).click();
  await create.getByRole('button', { name: 'Create group' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const csv = page.getByRole('dialog', { name: 'Import from Splitwise' });
  await csv.locator('textarea').fill([
    'Date,Description,Category,Cost,Currency,Alex,Sam',
    `${day(-4)},Past trip,Transport,80,${currency},-20,20`,
    `${day(0)},Today market,Groceries,100,${currency},50,-50`,
    ...[1, 2, 3].map((n) => `${day(n)},Future fee ${n},Services,500,${currency},-250,250`),
  ].join('\n'));
  await csv.getByRole('button', { name: 'Import 5 rows', exact: true }).click();
  await expect(csv).toBeHidden();
  const market = page.getByRole('button', { name: /Today market/ }).first();
  await expect(market).toBeVisible();
  await expect(page.getByText('This balance includes future entries.')).toBeVisible();
  await expect(page.getByText('Payer unknown', { exact: true }).first()).toBeVisible();
  await noOverflow(page);
  await market.click();
  const edit = page.getByRole('dialog', { name: 'Edit expense' });
  await expect(edit.getByLabel('Description')).toHaveValue('Today market');
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.goto('/split');
  const panel = page.getByRole('region', { name: 'Split insights' });
  const switcher = panel.getByLabel('Insights currency');
  await switcher.click();
  await page.getByRole('option', { name: currency, exact: true }).click();
  const spending = panel.getByRole('region', { name: 'Shared spending' });
  const balance = panel.getByRole('region', { name: 'Net balance' });
  await expect(spending).toContainText(money(18000));
  await expect(panel).toContainText('Future entries count toward group balances above');
  await expect(balance).toContainText(money(3000));
  await expect(spending.locator('canvas').first()).toBeVisible();
  await expect(balance.locator('canvas').first()).toBeVisible();
  await noOverflow(page);
  await panel.screenshot({ path: test.info().outputPath('split-insights-year.png'), animations: 'disabled' });
  await panel.getByRole('button', { name: '3 mo' }).click();
  await expect(spending).toContainText(money(10000));
  await expect(spending).not.toContainText(money(18000));
  await spending.getByRole('button', { name: 'Who paid' }).click();
  await expect(spending).toContainText(`Payer unknown for ${money(10000)}`);
  await spending.getByText('Monthly spending details', { exact: true }).click();
  const amounts = spending.getByRole('list', { name: 'Monthly spending amounts' });
  await expect(amounts.getByRole('listitem')).toHaveCount(3);
  await expect(amounts.getByRole('listitem').first()).toContainText('Payer unknown');
  await expect(amounts.getByRole('listitem').first()).toContainText(money(10000));
  await balance.getByText('Monthly balance details', { exact: true }).click();
  await expect(balance).toContainText(`Opening net ${money(-2000)}`);
  const latest = balance.getByRole('table').getByRole('row').nth(1);
  await expect(latest).toContainText(`+${money(5000)}`);
  await expect(latest).toContainText(money(3000));
  await latest.scrollIntoViewIfNeeded();
  await expect(latest).toBeInViewport();
  await noOverflow(page);
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))
    .map((v) => [v.id, v.nodes[0].html])).toEqual([]);
  await panel.screenshot({ path: test.info().outputPath('split-insights-recent.png'), animations: 'disabled' });
  const demo = async (option: RegExp) => {
    await page.getByRole('button', { name: /^Search(?: ⌘K)?$/ }).filter({ visible: true }).click();
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.getByRole('combobox').fill('demo');
    await palette.getByRole('option', { name: option }).click();
    await expect(palette).toBeHidden();
  };
  await demo(/Toggle demo mode/);
  await expect(panel).not.toContainText(money(10000));
  await expect(panel).not.toContainText(money(3000));
  await expect(panel).not.toContainText(money(-2000));
  await expect(latest).toBeVisible();
  await demo(/Exit demo mode/);
  await expect(latest).toContainText(money(3000));
  await spending.getByRole('button', { name: 'Group', exact: true }).click();
  await expect(amounts).toContainText(name);
  await switcher.click();
  await page.getByRole('option', { name: 'EUR', exact: true }).click();
  await expect(amounts).not.toContainText(name);
  await expect(panel).not.toContainText(money(10000));
  await noOverflow(page);
  await page.goto('/');
  await expect(page.getByRole('link', { name: new RegExp(name) })).toBeVisible();
  const home = await new AxeBuilder({ page }).include('[data-slot="home-dashboard"]').analyze();
  expect(home.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))
    .map((v) => [v.id, v.nodes[0].html])).toEqual([]);
});
