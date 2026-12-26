import { test, expect } from './fixtures';

test.use({ storageState: { cookies: [], origins: [] } });
test('Start fresh names one synthetic account, allows cancel and reports unconfirmed access', async ({ page }) => {
  const owner = { desktop: 7, mobile: 8, tablet: 9 }[test.info().project.name];
  expect(owner).toBeDefined();
  const email = `sam${owner}@example.com`;
  await page.goto('/auth/signin');
  expect(new URL(page.url()).origin).toBe('http://localhost:4999');
  const response = await page.request.post('/api/auth/sign-in/email', {
    headers: { Origin: new URL(page.url()).origin }, data: { email, password: 'Synthetic-Only-2026!' },
  });
  expect(response.ok()).toBe(true);
  await page.goto('/settings?tab=banking');
  await expect(page.getByText('Synthetic reset bank', { exact: true }).first()).toBeVisible();
  await page.goto('/settings?tab=account');
  await page.getByRole('button', { name: 'Start fresh…' }).click();
  const review = page.getByRole('dialog', { name: 'Start fresh?' });
  const next = review.getByRole('button', { name: 'Start fresh', exact: true });
  await expect(review).toContainText(email);
  await expect(review).toContainText('Undo history');
  await expect(next).toBeDisabled();
  await review.getByRole('checkbox', { name: /I understand/ }).click();
  expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('start-fresh.png') });
  await next.click();
  const confirmation = page.getByRole('alertdialog', { name: 'Permanently delete your financial data?' });
  await expect(confirmation).toContainText(email);
  const cancel = confirmation.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  await page.screenshot({ path: test.info().outputPath('confirm-reset.png') });
  await cancel.click();
  await expect(confirmation).toBeHidden();
  await expect(next).toBeEnabled();
  await next.click();
  await expect(confirmation).toContainText(email);
  await confirmation.getByRole('button', { name: 'Delete my data' }).click();
  await expect(review).toBeHidden();
  await expect(page.getByText(/Check access at your bank/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('reset-result.png') });
  await page.goto('/bank');
  await expect(page.getByText('No bank connected yet', { exact: true })).toBeVisible();
});
