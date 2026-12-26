import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';
import { readFileSync } from 'node:fs';

function fixture(): { accountId: string; creditCardAccountId: string } {
  return JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
}
async function expectAccessibleModal(page: Page) {
  const report = await new AxeBuilder({ page }).analyze();
  expect(
    report.violations.filter((violation) =>
      ['serious', 'critical'].includes(violation.impact ?? ''),
    ),
  ).toEqual([]);
}
async function command(page: Page, query: string, name: RegExp) {
  await page
    .getByRole('button', { name: /^Search(?: ⌘K)?$/ })
    .filter({ visible: true })
    .click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill(query);
  await palette.getByRole('option', { name }).click();
  await expect(palette).toBeHidden();
}
async function savePreference(page: Page, click: () => Promise<void>) {
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().headers()['next-action'] !== undefined,
  );
  await click();
  await response;
}

async function ensureAdvanced(page: Page) {
  await page.goto('/settings');
  await savePreference(page, () =>
    page.getByRole('button', { name: /^Advanced / }).click(),
  );
  await expect(
    page.locator('[data-display-mode]').filter({ visible: true }),
  ).toHaveAttribute('data-display-mode', 'advanced');
  await expect(
    page.getByRole('tab', { name: 'Data & Storage', exact: true }),
  ).toBeVisible();
}
async function restorePreferences(page: Page) {
  await ensureAdvanced(page);
  const reset = page.getByRole('button', {
    name: 'Reset to default',
    exact: true,
  });
  if (await reset.isVisible()) await savePreference(page, () => reset.click());
  const dark = page.getByRole('switch', { name: 'Dark Mode', exact: true });
  if (await dark.isChecked()) await dark.click();
  const transparency = page.getByRole('switch', {
    name: 'Reduce transparency',
    exact: true,
  });
  if (await transparency.isChecked()) await transparency.click();
}

test('cashflow saves typed money on Enter, then preserves nested selector and cancellation', async ({
  page,
}) => {
  const title = `Synthetic core cashflow ${test.info().project.name}`;
  await page.goto('/cashflow');
  // Waiting for the forecast before starting the action avoids Playwright's
  // scroll alignment retries on a disabled button collapsing the sticky bar.
  const add = page.getByRole('button', { name: 'Add Expense', exact: true });
  await expect(add).toBeEnabled();
  await expect(add).toBeInViewport();
  if (test.info().project.use.hasTouch) await add.tap();
  else await add.click();
  const create = page.getByRole('dialog', { name: 'Add Item', exact: true });
  await create.getByLabel('Name', { exact: true }).fill(title);
  await create.getByLabel('Amount (EUR)', { exact: true }).fill('12,34');
  await expectAccessibleModal(page);
  await page.keyboard.press('Enter');
  await expect(create).toBeHidden();
  await expect(page.getByText(`${title} is in your plan`, { exact: true })).toBeVisible();
  await page
    .getByRole('button', { name: 'View all items', exact: true })
    .click();
  const list = page.getByRole('dialog', {
    name: 'Cashflow Items',
    exact: true,
  });
  await list
    .getByRole('button', { name: `Edit ${title}`, exact: true })
    .filter({ visible: true })
    .click();
  const edit = page.getByRole('dialog', { name: 'Edit Item', exact: true });
  await expect(edit.getByLabel('Amount (EUR)', { exact: true })).toHaveValue(
    /12,34/,
  );
  await edit.getByLabel(/Category/).click();
  await page
    .getByRole('option', { name: 'Entertainment', exact: true })
    .click();
  await expect(edit.getByLabel(/Category/)).toContainText('Entertainment');
  await edit.getByRole('button', { name: 'Delete item', exact: true }).click();
  const confirm = page.getByRole('alertdialog', {
    name: 'Delete item',
    exact: true,
  });
  await expect(confirm).toContainText(title);
  await expect(
    confirm.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeFocused();
  await expectAccessibleModal(page);
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(edit).toBeVisible();
  await expect(edit.getByLabel('Name', { exact: true })).toHaveValue(title);
  await edit.getByRole('button', { name: 'Delete item', exact: true }).click();
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(list.getByText(title, { exact: true })).toHaveCount(0);
});

test('monthly check-in keeps typed balances after an outside press', async ({
  page,
}) => {
  await page.goto('/overview');
  await command(page, 'Monthly Check-in', /Monthly Check-in/);
  const dialog = page.getByRole('dialog', {
    name: 'Monthly Check-in',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  const continueButton = dialog.getByRole('button', {
    name: 'Continue',
    exact: true,
  });
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  await expect(dialog.getByRole('heading', { name: /Opening balances on 1\./ })).toBeVisible();
  await expect(dialog).toContainText('a live balance can count them twice');
  const amount = dialog.getByLabel('Opening balance for Everyday account', {
    exact: true,
  });
  await amount.fill('2500,50');
  await page
    .locator('.ui-backdrop')
    .click({ position: { x: 5, y: 5 }, force: true });
  await expect(dialog).toBeVisible();
  await expect(amount).toHaveValue(/2.*500,50/);
  await expectAccessibleModal(page);
  await dialog.getByRole('button', { name: 'Back' }).click();
  await continueButton.click();
  await expect(amount).toHaveValue(/2.*500,50/);
  await continueButton.click();
  await expect(dialog).toContainText('Your check-in for');
  await expect(dialog).toContainText('Everyday account');
  await expectAccessibleModal(page);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  const discard = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await discard.getByRole('button', { name: 'Keep editing' }).click();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(amount).toHaveValue(/2.*500,50/);
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await discard.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(dialog).toBeHidden();
});

test('device appearance, display mode and mobile-navigation preferences remain reachable', async ({
  page,
}) => {
  try {
    await ensureAdvanced(page);
    const dark = page.getByRole('switch', { name: 'Dark Mode', exact: true });
    await dark.click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page
      .getByRole('switch', { name: 'Reduce transparency', exact: true })
      .click();
    await expect(page.locator('html')).toHaveAttribute(
      'data-reduce-transparency',
      '',
    );
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page.goto('/overview');
    await page.goto('/settings');
    await expect(
      page.getByRole('switch', { name: 'Reduce transparency', exact: true }),
    ).toBeChecked();
    await savePreference(page, () =>
      page.getByRole('button', { name: /^Simple / }).click(),
    );
    await expect(
      page.locator('[data-display-mode]').filter({ visible: true }),
    ).toHaveAttribute('data-display-mode', 'simple');
    await expect(
      page.getByRole('tab', { name: 'Data & Storage', exact: true }),
    ).toHaveCount(0);
    await savePreference(page, () =>
      page.getByRole('button', { name: /^Advanced / }).click(),
    );
    await expect(
      page.getByRole('tab', { name: 'Data & Storage', exact: true }),
    ).toBeVisible();
    const home = page.getByRole('button', { name: 'Home', exact: true });
    await expect(home).toHaveAttribute('aria-pressed', 'true');
    await savePreference(page, () => home.click());
    await expect(home).toHaveAttribute('aria-pressed', 'false');
    await savePreference(page, () => home.click());
    await expect(home).toHaveAttribute('aria-pressed', 'true');
    await expect(home).toBeEnabled();
    await page.reload();
    await expect(home).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Reset to default' })).toBeVisible();
    await page.getByRole('switch', { name: 'Dark Mode', exact: true }).click();
    await page
      .getByRole('switch', { name: 'Reduce transparency', exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
  } finally {
    await restorePreferences(page);
  }
});

test('demo masking survives reload and never masks editable amounts', async ({
  page,
}) => {
  await page.goto('/cashflow');
  await command(page, 'demo', /Toggle demo mode/);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('demo-mode')))
    .toBe('1');
  await expect(page.getByRole('main')).toContainText('✱✱✱');
  await page.reload();
  await expect(page.getByRole('main')).toContainText('✱✱✱');
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  if ((page.viewportSize()?.width ?? 1280) < 1024) {
    const quickAdd = page.locator('header').getByRole('button', {
      name: 'Add shared expense',
      exact: true,
    });
    await expect(quickAdd).toBeVisible();
    const bounds = await quickAdd.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(44);
    expect(bounds?.height).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: 'Add Expense', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Item', exact: true });
  await dialog.getByLabel('Amount (EUR)', { exact: true }).fill('45,67');
  await expect(dialog.getByLabel('Amount (EUR)', { exact: true })).toHaveValue(
    /45,67/,
  );
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page
    .getByRole('button', {
      name: 'Demo mode active — tap to show amounts',
      exact: true,
    })
    .filter({ visible: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('demo-mode')))
    .toBe('0');
  await expect(page.getByRole('main')).not.toContainText('✱✱✱');
});

test('synthetic backup exports and merges back with confirmation cancellation preserved', async ({
  page,
}) => {
  await ensureAdvanced(page);
  await page.getByRole('tab', { name: 'Data & Storage', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const download = await downloadEvent;
  const path = await download.path();
  expect(path).toBeTruthy();
  const payload = readFileSync(path!, 'utf8');
  const exported = JSON.parse(payload);
  expect(
    exported.entities.accounts.some(
      (account: { id: string }) => account.id === fixture().accountId,
    ),
  ).toBe(true);
  await page
    .locator('input[type="file"][accept=".json,application/json"]')
    .setInputFiles({
      name: 'synthetic-roundtrip.json',
      mimeType: 'application/json',
      buffer: Buffer.from(payload),
    });
  const dialog = page.getByRole('dialog', {
    name: 'Import backup',
    exact: true,
  });
  await expect(dialog).toContainText('synthetic-roundtrip.json');
  await expect(dialog).toContainText('Saved preferences will be replaced');
  await expect(dialog).toContainText('Shop category rules');
  await expect(dialog).toContainText('Balance snapshots');
  await expectAccessibleModal(page);
  await dialog.getByRole('checkbox').check();
  await dialog
    .getByRole('button', { name: 'Review replacement', exact: true })
    .click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('shop category rules');
  await expect(confirm).toContainText('replaces your saved preferences');
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('checkbox').uncheck();
  await dialog
    .getByRole('button', { name: 'Import (merge)', exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText('Import complete', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Personal backup imported')).toBeVisible();
});

test('personal backup rejects an invalid file and distinguishes missing sections from empty sections', async ({ page }) => {
  await ensureAdvanced(page);
  await page.getByRole('tab', { name: 'Data & Storage', exact: true }).click();
  const card = page.getByRole('region', { name: 'Personal backup', exact: true });
  const choose = (file: unknown) => card.locator('input[type="file"]').setInputFiles({
    name: 'synthetic-' + 'long'.repeat(32) + '.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(file)),
  });
  const dialog = page.getByRole('dialog', { name: 'Import backup' });
  await choose({ entities: {} });
  await expect(card).toContainText('Invalid Sampolio backup');
  await expect(dialog).toBeHidden();
  const downloadEvent = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Export', exact: true }).click();
  const file = JSON.parse(readFileSync((await (await downloadEvent).path())!, 'utf8'));
  file.version = 2;
  delete file.entities.merchantRules;
  file.entities.preferences = null;
  const emptyTrips = { ...file, entities: { ...file.entities, trips: [] } };
  await choose(emptyTrips);
  await expect(dialog).toContainText('Export format v2');
  await expect(dialog).toContainText('Saved preferences will be kept');
  await expect(dialog.getByText('Shop category rules').locator('..')).toContainText('Kept');
  await expect(dialog.getByText('Trips').locator('..')).toContainText('0');
  await dialog.getByRole('checkbox').check();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && [...el.querySelectorAll('.ui-dialog-content')].every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
  await dialog.getByRole('button', { name: 'Review replacement' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('current trips will be removed');
  await expect(confirm).toContainText('current shop category rules will be kept');
  await expect(confirm).toContainText('current preferences will be kept');
  await expectAccessibleModal(page);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Restore the exact same synthetic records, leaving optional groups alone.
  delete file.entities.trips;
  await choose({ ...file, version: 1 });
  await expect(dialog.getByRole('checkbox')).not.toBeChecked();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Review replacement' }).click();
  await expect(confirm).toContainText('current trips will be kept');
  await confirm.getByRole('button', { name: 'Delete and replace' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Personal backup imported')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'existing shop rules were kept' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Cashflow repairs an imported expense with incomplete card settings', async ({ page }) => {
  await ensureAdvanced(page);
  await page.getByRole('tab', { name: 'Data & Storage', exact: true }).click();
  const backup = page.getByRole('region', { name: 'Personal backup', exact: true });
  const download = page.waitForEvent('download');
  await backup.getByRole('button', { name: 'Export', exact: true }).click();
  const file = JSON.parse(readFileSync((await (await download).path())!, 'utf8'));
  const account = file.entities.accounts.find((row: { id: string }) => row.id === fixture().accountId);
  const item = account.plannedItems.find((row: { name: string }) => row.name === 'Synthetic bike repair');
  item.paidByCardLinkId = fixture().creditCardAccountId;
  await backup.locator('input[type="file"]').setInputFiles({
    name: 'synthetic-card.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)),
  });
  await page.getByRole('button', { name: 'Import (merge)', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Review Accounts & Banking' })).toBeVisible();
  await page.goto('/cashflow');
  const review = page.getByRole('button', { name: 'Review payment', exact: true });
  await review.click();
  const editor = page.getByRole('dialog', { name: 'Edit Item', exact: true });
  await expect(editor).toContainText('Everyday account (EUR)');
  await expect(editor.getByLabel('Name', { exact: true })).toHaveValue(item.name);
  const selection = editor.getByLabel('Paid by card', { exact: true });
  await expect(selection).toContainText('Card unavailable');
  await expectAccessibleModal(page);
  await selection.click();
  await page.getByRole('option', { name: 'Paid from cash', exact: true }).click();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(review).toBeHidden();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Add Expense', exact: true })).toBeEnabled();
  await expect(review).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Settings previews expired changes, cancels, removes and restores the same batch', async ({ page }) => {
  await ensureAdvanced(page);
  await page.getByRole('tab', { name: 'Data & Storage', exact: true }).click();
  const card = page.getByRole('region', { name: 'Clean up expired changes' });
  const preview = card.getByRole('button', { name: 'Preview cleanup' });
  const remove = card.getByRole('button', { name: 'Remove expired changes' });
  await expect(remove).toBeDisabled();
  await preview.click();
  await expect(card).toContainText('Everyday account');
  await expect(card).toContainText('1 change can be removed');
  await remove.click();
  const confirm = page.getByRole('alertdialog', { name: 'Remove expired changes?' });
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expectAccessibleModal(page);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(remove).toBeEnabled();
  await remove.click();
  await confirm.getByRole('button', { name: 'Remove changes' }).click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await preview.click();
  await expect(card).toContainText('No expired one-time changes to remove');
  await expect(remove).toBeDisabled();
  await undo.click();
  await expect(page.getByText('Cleanup batch is back', { exact: true })).toBeVisible();
  await preview.click();
  await expect(card).toContainText('1 change can be removed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a synthetic profile image can be cropped, saved and removed', async ({
  page,
}) => {
  await page.goto('/settings?tab=account');
  const account = page.getByRole('tabpanel', { name: 'Account', exact: true });
  await account
    .getByRole('button', { name: 'Change photo', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Profile picture',
    exact: true,
  });
  await dialog
    .locator('input[type="file"]')
    .setInputFiles('public/icons/icon-512.png');
  await expect(
    dialog.getByRole('slider', { name: 'Zoom', exact: true }),
  ).toBeVisible();
  await dialog.getByRole('slider', { name: 'Zoom', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    dialog.getByRole('button', { name: 'Save', exact: true }),
  ).toBeEnabled();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  const image = account.locator('img[src^="/api/avatars/"]');
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBe(256);
  await account
    .getByRole('button', { name: 'Change photo', exact: true })
    .click();
  await dialog
    .getByRole('button', { name: 'Remove photo', exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await expect(image).toHaveCount(0);
});

test('an empty synthetic account shows goal guidance', async ({ page }) => {
  await page.context().clearCookies();
  await page.goto('/auth/signin');
  const response = await page.request.post('/api/auth/sign-in/email', {
    headers: { Origin: new URL(page.url()).origin },
    data: { email: 'sam@example.com', password: 'Synthetic-Only-2026!' },
  });
  expect(response.ok()).toBe(true);
  await page.goto('/goals');
  await expect(
    page.getByText('Set your first goal', { exact: true }),
  ).toBeVisible();
  const emptyState = page
    .getByText('Set your first goal', { exact: true })
    .locator('..');
  await expect(
    emptyState.getByRole('button', { name: 'New goal', exact: true }),
  ).toBeVisible();
});

test('a delayed failed read shows loading then recovery without inventing an empty state', async ({
  page,
}) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/goals', async (route) => {
    if (
      route.request().method() === 'POST' &&
      route.request().headers()['next-action']
    ) {
      await pending;
      await route.abort('failed');
    } else await route.continue();
  });
  await page.goto('/goals');
  try {
    await expect(
      page.getByRole('status', { name: 'Loading', exact: true }),
    ).toBeVisible();
  } finally {
    release();
  }
  await expect(
    page.getByRole('button', { name: 'Retry', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Set your first goal', { exact: true }),
  ).toHaveCount(0);
  await page.unroute('**/goals');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(
    page.getByText('Synthetic reserve', { exact: true }),
  ).toBeVisible();
});

test('receivables use the confirmed opening and keep a recorded repayment after reload', async ({ page }) => {
  await page.goto('/overview');
  const details = page.getByRole('button', { name: 'Receivables: view details', exact: true });
  const tile = page.locator('[data-slot="card"]').filter({ has: details }).locator('[data-slot="kpi-value"]');
  await expect(tile).toHaveText('€600,00');
  await details.click();
  const list = page.getByRole('dialog').filter({ hasText: 'Synthetic loan to Sam' });
  await expect(list).toContainText(/€600,00 remaining.*check-in/);
  await list.getByRole('button', { name: 'Record repayment for Synthetic loan to Sam' }).click();
  const form = page.getByRole('dialog', { name: 'Record repayment', exact: true });
  await expect(form).toContainText('Track the deposit separately');
  await form.getByLabel('Amount Received').fill('100,25');
  const description = `Synthetic payment ${test.info().project.name}`;
  await form.getByLabel('Description (optional)').fill(description);
  await expectAccessibleModal(page);
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('repayment-entry.png') });
  await form.getByRole('button', { name: 'Record repayment', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(list).toContainText('€499,75 remaining');
  await page.reload();
  await expect(tile).toHaveText('€499,75');
  await details.click();
  await list.getByRole('button', { name: 'Show Repayments' }).click();
  const payment = list.getByRole('listitem').filter({ hasText: description });
  await expect(payment).toContainText('€100,25');
  await expectAccessibleModal(page);
  expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('repayment-history.png') });
  await payment.getByRole('button', { name: /^Delete .*repayment/ }).click();
  await page.getByRole('alertdialog', { name: 'Delete this repayment?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(list).toContainText('€600,00 remaining');
  await expect(payment).toHaveCount(0);
});

test('Overview Add shortcuts open only the requested form and protect a draft', async ({ page }) => {
  await page.goto('/overview');
  const shortcut = page.getByRole('button', { name: 'Add Receivable', exact: true });
  await shortcut.click();
  const form = page.getByRole('dialog', { name: 'New Receivable', exact: true });
  await expect(form).toBeVisible();
  await expect(page.locator('.ui-sheet[data-open]')).toHaveCount(0);
  const name = form.getByLabel('Name', { exact: true });
  await name.fill('Synthetic unfinished deposit');
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await confirm.getByRole('button', { name: 'Keep editing' }).click();
  await expect(name).toHaveValue('Synthetic unfinished deposit');
  await expectAccessibleModal(page);
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await form.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(form).toBeHidden();
  await shortcut.click();
  await expect(name).toHaveValue('');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Add Debt', exact: true }).click();
  const debt = page.getByRole('dialog', { name: 'New Debt' });
  await expect(debt).toBeVisible();
  await expect(page.locator('.ui-sheet[data-open]')).toHaveCount(0);
  await debt.getByRole('button', { name: 'Cancel' }).click();
  await expect(debt).toBeHidden();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
});

test('a cash account draft blocks the underlying list and returns to it after Cancel', async ({ page }) => {
  await page.goto('/overview');
  await page.getByRole('button', { name: 'Cash: view details', exact: true }).click();
  const list = page.getByRole('dialog', { name: 'Cash Accounts', exact: true });
  const open = list.getByRole('button', { name: 'Edit Everyday account', exact: true });
  await open.click();
  const form = page.getByRole('dialog', { name: 'Edit Account', exact: true });
  const input = form.getByLabel('Account Name');
  await input.focus();
  await input.press('End');
  await input.pressSequentially(' draft');
  await expect(input).toHaveValue('Everyday account draft');
  const close = page.locator('.ui-sheet button[aria-label="Close panel"]');
  const bounds = await close.boundingBox();
  expect(bounds).toBeTruthy();
  const point = { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 };
  expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.ui-sheet'), point)).toBe(false);
  if (test.info().project.name === 'desktop') await page.mouse.click(point.x, point.y);
  await expect(input).toHaveValue('Everyday account draft');
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await confirm.getByRole('button', { name: 'Keep editing' }).click();
  await expect(input).toHaveValue('Everyday account draft');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(open).toBeVisible();
  await expect(open).toBeFocused();
});

test('cash accounts preserve a custom end month through reload', async ({ page }) => {
  await page.goto('/overview');
  const open = page.getByRole('button', { name: 'Cash: view details', exact: true });
  const title = `Synthetic horizon ${test.info().project.name}`;
  const month = `${new Date().getFullYear() + 2}-06`;
  await open.click();
  const list = page.getByRole('dialog', { name: 'Cash Accounts', exact: true });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New Account', exact: true });
  await form.getByLabel('Account Name').fill(title);
  await form.getByLabel('Planning Horizon').click();
  await page.getByRole('option', { name: 'Custom End Date' }).click();
  await form.getByLabel('Custom End Date', { exact: true }).fill(month);
  await expectAccessibleModal(page);
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await form.getByRole('button', { name: 'Create Account' }).click();
  await expect(list.getByText(title)).toBeVisible();
  await page.reload();
  await open.click();
  await list.getByRole('button', { name: `Edit ${title}` }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Account' });
  await expect(edit.getByLabel('Custom End Date', { exact: true })).toHaveValue(month);
  const nextEnd = `${new Date().getFullYear() + 3}-09`;
  const renamed = title + ' renamed';
  await edit.getByLabel('Account Name').fill(renamed);
  const other = await page.context().newPage();
  try {
    await other.goto('/overview');
    await other.getByRole('button', { name: 'Cash: view details', exact: true }).click();
    await other.getByRole('button', { name: `Edit ${title}` }).click();
    const second = other.getByRole('dialog', { name: 'Edit Account' });
    await second.getByLabel('Custom End Date', { exact: true }).fill(nextEnd);
    await second.getByRole('button', { name: 'Save Changes' }).click();
    await expect(second).toBeHidden();
  } finally {
    await other.close();
  }
  await expect(edit.getByLabel('Account Name')).toHaveValue(renamed);
  await edit.getByRole('button', { name: 'Save Changes' }).click();
  await expect(list.getByText(renamed, { exact: true })).toBeVisible();
  await page.reload();
  await open.click();
  await list.getByRole('button', { name: `Edit ${renamed}` }).click();
  await expect(edit.getByLabel('Custom End Date', { exact: true })).toHaveValue(nextEnd);
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await list.getByRole('button', { name: `Delete ${renamed}` }).click();
  await page.getByRole('alertdialog', { name: `Delete ${renamed}?` }).getByRole('button', { name: 'Delete' }).click();
  await expect(list.getByText(title)).toHaveCount(0);
});

test('debt details label projections and retain payment notes without overflowing', async ({ page }) => {
  await page.goto('/overview');
  const title = 'Synthetic-' + 'long'.repeat(13);
  const button = page.getByRole('button', { name: 'Debts: view details', exact: true });
  await button.click();
  const list = page.getByRole('dialog', { name: 'Debts', exact: true });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New Debt' });
  await form.getByLabel('Name', { exact: true }).fill(title);
  await form.getByLabel('Initial Principal', { exact: true }).fill('1000');
  await form.getByRole('button', { name: 'Create Debt' }).click();
  await expect(form.getByRole('alert')).toContainText('monthly payment greater than zero');
  await form.getByLabel('Monthly Payment', { exact: true }).fill('100');
  await form.getByRole('button', { name: 'Create Debt' }).click();
  const expand = list.getByRole('button', { name: `Show Details for ${title}` });
  await expand.click();
  const progress = list.getByRole('progressbar', { name: /Projected at the end of/ });
  await expect(progress).toHaveAttribute('aria-valuenow', '10');
  await expect(list).toContainText('Estimated payoff');
  await list.getByRole('button', { name: 'Add Payment' }).click();
  const payment = page.getByRole('dialog', { name: 'Add Extra Payment' });
  await payment.getByLabel('Amount', { exact: true }).fill('50');
  await payment.getByLabel('Description (optional)').fill('Extra instalment');
  await payment.getByRole('button', { name: 'Add Payment' }).click();
  await expect(progress).toHaveAttribute('aria-valuenow', '15');
  await page.reload();
  await button.click();
  await expand.click();
  await expect(progress).toHaveAttribute('aria-valuenow', '15');
  await expect(list).toContainText('Extra instalment');
  await expectAccessibleModal(page);
  expect(await list.locator('.ui-sheet-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('debt-progress.png') });
  await list.getByRole('button', { name: `Delete ${title}`, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(list.getByText(title)).toHaveCount(0);
});

test('reference rates require a value and make replacing a monthly rate explicit', async ({ page }) => {
  await page.goto('/overview');
  const title = 'Variable loan ' + test.info().project.name;
  const open = page.getByRole('button', { name: 'Debts: view details', exact: true });
  await open.click();
  const list = page.getByRole('dialog', { name: 'Debts', exact: true });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New Debt' });
  await form.getByLabel('Name', { exact: true }).fill(title);
  await form.getByLabel('Initial Principal', { exact: true }).fill('1000');
  await form.getByLabel('Interest Model', { exact: true }).click();
  await page.getByRole('option', { name: 'Variable Rate', exact: true }).click();
  await form.getByLabel('Reference Rate Margin', { exact: true }).fill('0,5');
  await form.getByLabel('Monthly Payment', { exact: true }).fill('100');
  await form.getByRole('button', { name: 'Create Debt' }).click();
  const expand = list.getByRole('button', { name: `Show Details for ${title}` });
  await expand.click();
  const add = list.getByRole('button', { name: 'Add Rate' });
  await add.click();
  const rate = page.getByRole('dialog', { name: 'Add Reference Rate' });
  await rate.getByRole('button', { name: 'Add Rate' }).click();
  await expect(rate.getByRole('alert')).toContainText('Enter a reference rate');
  await rate.getByLabel('Rate', { exact: true }).fill('3,706');
  await rate.getByRole('button', { name: 'Add Rate' }).click();
  const edit = list.getByRole('button', { name: /Edit 3,706 %/ });
  await expect(edit).toBeVisible();
  await add.click();
  await expect(rate.getByRole('status')).toContainText(/Replacing .*3,706 %/);
  await rate.getByLabel('Rate', { exact: true }).fill('0');
  await rate.getByRole('button', { name: 'Replace Rate' }).click();
  await list.getByRole('button', { name: /Edit 0,00 %/ }).click();
  const change = page.getByRole('dialog', { name: 'Edit Reference Rate' });
  await change.getByLabel('Rate', { exact: true }).fill('-0,125');
  await expectAccessibleModal(page);
  await page.screenshot({ path: test.info().outputPath('edit-rate.png') });
  await change.getByRole('button', { name: 'Replace Rate' }).click();
  const negative = list.getByRole('button', { name: /Edit [−-]0,125 %/ });
  await expect(negative).toBeVisible();
  await page.reload();
  await open.click();
  await expand.click();
  await expect(negative).toBeVisible();
  await expect(list.getByRole('button', { name: /^Edit .*%/ })).toHaveCount(1);
  expect(await list.locator('.ui-sheet-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await list.getByRole('button', { name: `Delete ${title}`, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(list.getByText(title)).toHaveCount(0);
});

test('investment edits keep zero growth and custom contribution schedules', async ({ page }) => {
  await page.goto('/overview');
  const title = `Synthetic portfolio ${test.info().project.name}`;
  const button = page.getByRole('button', { name: 'Investments: view details', exact: true });
  await button.click();
  const list = page.getByRole('dialog', { name: 'Investments', exact: true });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'New Investment', exact: true });
  await form.getByLabel('Name', { exact: true }).fill(title);
  await form.getByLabel('Current Valuation').fill('1200');
  await form.getByLabel('Expected Annual Growth Rate').fill('0');
  await form.getByRole('button', { name: 'Create Investment' }).click();
  await list.getByRole('button', { name: `Edit ${title}` }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Investment', exact: true });
  await expect(edit.getByLabel('Starting Valuation')).toHaveValue(/1.*200,00/);
  await expect(edit.getByLabel('Expected Annual Growth Rate')).toHaveValue(/^0,0/);
  await edit.getByLabel('Name', { exact: true }).fill(title + ' renamed');
  await edit.getByRole('button', { name: 'Save Changes' }).click();
  await expect(list.getByText(title + ' renamed')).toBeVisible();
  await expect(list).toContainText('0,00 % annual');
  await list.getByRole('button', { name: 'Show Contributions' }).click();
  await list.getByRole('button', { name: 'Add Contribution' }).click();
  const row = page.getByRole('dialog', { name: 'New Contribution' });
  await expect(row).toBeVisible();
  await expect(page.locator('.ui-toast[data-tone="success"]')).toHaveCount(0, { timeout: 700 });
  await row.getByLabel('Amount', { exact: true }).fill('50');
  await row.getByLabel('Kind', { exact: true }).click();
  await page.getByRole('option', { name: 'Recurring' }).click();
  await row.getByLabel('Frequency', { exact: true }).click();
  await page.getByRole('option', { name: 'Custom Interval' }).click();
  await row.getByLabel('Interval (months)').fill('6');
  await row.getByLabel('Description (optional)').fill('Synthetic deposit');
  const endDate = row.getByLabel('End Date (optional)');
  if (test.info().project.use.hasTouch) await endDate.tap();
  else await endDate.click();
  await endDate.fill(`${new Date().getFullYear() + 1}-12`);
  await expectAccessibleModal(page);
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('custom-contribution.png') });
  await row.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(list).toContainText(/Every 6 months.*through.*Synthetic deposit/);
  const editRow = list.getByRole('button', { name: /Edit .*Every 6 months/ });
  await editRow.click();
  const modify = page.getByRole('dialog', { name: 'Edit Contribution' });
  await modify.getByLabel('End Date (optional)').fill('');
  await modify.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editRow).not.toHaveAccessibleName(/through/);
  await page.reload();
  await button.click();
  await list.getByRole('button', { name: 'Show Contributions' }).click();
  await editRow.click();
  await expect(modify.getByLabel('End Date (optional)')).toHaveValue('');
  await expect(modify.getByLabel('Interval (months)')).toHaveValue('6');
  await modify.getByRole('button', { name: 'Cancel' }).click();
  await list.getByRole('button', { name: `Delete ${title} renamed` }).click();
  await page.getByRole('alertdialog', { name: `Delete ${title} renamed?` }).getByRole('button', { name: 'Delete' }).click();
  await expect(list.getByText(title + ' renamed')).toHaveCount(0);
});
