import { test, expect } from './fixtures';

// Opt-in so deleting three synthetic owners cannot affect admin pagination
// or other tests using the same fixture.
test.use({ storageState: { cookies: [], origins: [] } });
test('account deletion reviews shared records and reaches a signed-out receipt', async ({ browser, page }) => {
  test.skip(process.env.SAMPOLIO_FIXTURE_DELETE !== '1', 'Needs isolated deletion owners');
  const index = { desktop: 4, mobile: 5, tablet: 6 }[test.info().project.name];
  expect(index).toBeDefined();
  const email = `sam${index}@example.com`;
  await page.goto('/auth/signin');
  const origin = new URL(page.url()).origin;
  expect(origin).toBe('http://localhost:4999');
  const signIn = { headers: { Origin: origin }, data: { email, password: 'Synthetic-Only-2026!' } };
  expect((await page.request.post('/api/auth/sign-in/email', signIn)).ok()).toBe(true);
  const otherSession = await browser.newContext({ baseURL: origin });
  const viewer = await browser.newContext({ baseURL: origin, storageState: 'test-results/.auth/alex.json' });
  try {
    expect((await otherSession.request.post('/api/auth/sign-in/email', signIn)).ok()).toBe(true);
    await page.goto('/settings?tab=banking');
    await expect(page.getByText('Synthetic deletion bank', { exact: true }).first()).toBeVisible();
    await page.goto('/settings?tab=account');
    await page.getByRole('button', { name: 'Change photo', exact: true }).click();
    const avatar = page.getByRole('dialog', { name: 'Profile picture' });
    await avatar.locator('input[type="file"]').setInputFiles('public/icons/icon-512.png');
    await avatar.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(avatar).toBeHidden();
    const photo = await page.getByRole('tabpanel', { name: 'Account', exact: true }).locator('img[src^="/api/avatars/"]').getAttribute('src');
    expect((await viewer.request.get(photo!)).status()).toBe(200);

    await page.getByRole('button', { name: 'Delete account…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete account' });
    await expect(dialog).toContainText(email);
    await expect(dialog).toContainText('1 Split group where you are the only member');
    await expect(dialog).toContainText('1 shared Split group');
    const review = dialog.getByRole('button', { name: 'Review deletion' });
    await expect(review).toBeDisabled();
    await dialog.getByLabel('Type your email to confirm').fill(email);
    expect(await dialog.locator('.ui-dialog-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('delete-account.png') });
    await review.click();
    const confirm = page.getByRole('alertdialog', { name: 'Permanently delete your account?' });
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(confirm).toContainText(email);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(review).toBeEnabled();
    await review.click();
    await expect(confirm).toContainText(email);
    await confirm.getByRole('button', { name: 'Delete my account', exact: true }).click();
    await expect(page).toHaveURL(origin + '/auth/signin');
    await expect(page.getByText('Account deleted', { exact: true })).toBeVisible();
    await expect(page.getByText(/Check access at your bank/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText(email);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('account-receipt.png') });
    expect((await viewer.request.get(photo!)).status()).toBe(404);
    const stale = await otherSession.request.get('/api/auth/get-session');
    expect(await stale.json()).toBeNull();
    await page.reload();
    await expect(page.getByText('Account deleted', { exact: true })).toHaveCount(0);
    await page.goto('/settings?tab=account');
    await expect(page).toHaveURL(/\/auth\/signin/);
  } finally {
    await otherSession.close();
    await viewer.close();
  }
});
