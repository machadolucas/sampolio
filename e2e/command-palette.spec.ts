import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';

function controls(page: Page) {
  const trigger = page.getByRole('button', { name: /^Search(?: ⌘K)?$/ }).filter({ visible: true });
  const popup = page.getByRole('dialog', { name: 'Command palette' });
  const input = popup.getByRole('combobox', { name: 'Search' });
  const close = popup.getByRole('button', { name: 'Close search' });
  return { trigger, popup, input, close };
}

test('palette keeps keyboard selection visible and returns focus on close', async ({ page }) => {
  await page.goto('/settings');
  const { trigger, popup, input, close } = controls(page);
  await trigger.click();
  await expect(input).toBeFocused();
  const options = popup.getByRole('option');
  const count = await options.count();
  expect(count).toBeGreaterThan(10);
  for (let i = 1; i < count; i++) await input.press('ArrowDown');
  const selected = popup.getByRole('option', { selected: true });
  await expect(selected).toHaveAttribute('id', 'command-option-nav-settings');
  await expect(input).toHaveAttribute('aria-activedescendant', 'command-option-nav-settings');
  await expect(selected).toBeInViewport({ ratio: 0.96 });
  await expect(options.first()).not.toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('palette-navigation.png') });

  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(popup).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(popup).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await input.fill('  go to home  ');
  await expect(selected).toHaveText(/Go to Home/);
  await input.press('Enter');
  await expect(popup).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
});

test('palette keeps the search and close controls reachable at short heights', async ({ page }) => {
  await page.goto('/settings');
  const { trigger, popup, input, close } = controls(page);
  await trigger.click();
  await expect(input).toBeFocused();
  const { width } = page.viewportSize()!;
  await page.setViewportSize({ width, height: 346 });
  await input.fill('synthetic purchase');
  const matches = popup.getByRole('option');
  await expect(matches).toHaveCount(5);
  for (let i = 1; i < 5; i++) await input.press('ArrowDown');
  await expect(matches.last()).toBeInViewport({ ratio: 0.95 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  expect(await close.evaluate(node => Math.min(node.clientHeight, node.clientWidth))).toBeGreaterThanOrEqual(44);
  expect(await popup.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('palette-short.png') });
  const report = await new AxeBuilder({ page }).include('[data-slot="command-palette"]').analyze();
  expect(report.violations.filter(issue => ['critical', 'serious'].includes(issue.impact ?? ''))).toEqual([]);
  await close.click();
  await expect(popup).toBeHidden();
});

test('palette shows what the Demo command will do and resets its query on reopen', async ({ page }) => {
  await page.goto('/overview');
  const { trigger, popup, input } = controls(page);
  await trigger.click();
  await input.fill('demo');
  await popup.getByRole('option', { name: /Toggle demo mode \(hide amounts\)/ }).click();
  await expect(popup).toBeHidden();
  await trigger.click();
  await expect(input).toHaveValue('');
  await input.fill('synthetic purchase 124');
  const transaction = popup.getByRole('option', { name: /Synthetic purchase 124/ });
  await expect(transaction).toContainText('✱✱✱');
  await expect(transaction).not.toContainText(/€\s*\d|\d[\d\s,.]*\s*€/);
  await page.screenshot({ path: test.info().outputPath('palette-masked.png') });
  await input.fill('demo');
  await popup.getByRole('option', { name: /Exit demo mode \(show amounts\)/ }).click();
  await expect(popup).toBeHidden();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('demo-mode'))).not.toBe('1');
});
