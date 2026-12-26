import { readFileSync } from 'node:fs';
import { test, expect, type Page } from './fixtures';
import type { Locator } from '@playwright/test';

function fixture(): { groupId: string; linkedAccountId: string } {
  return JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
}

async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function reachable(page: Page, dialog: Locator, top: number, bottom: number) {
  const close = dialog.getByRole('button', { name: 'Close dialog', exact: true });
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  // Dynamic viewport units settle after resize/focus, particularly in mobile
  // emulation. Check the resulting geometry rather than the intermediate frame.
  await expect.poll(async () => (await close.boundingBox())?.y ?? -Infinity).toBeGreaterThanOrEqual(top);
  await expect.poll(async () => {
    const bounds = await cancel.boundingBox();
    return bounds ? bounds.y + bounds.height : Infinity;
  }).toBeLessThanOrEqual(page.viewportSize()!.height - bottom);
  const closeBox = (await close.boundingBox())!;
  const cancelBox = (await cancel.boundingBox())!;
  expect(closeBox.width).toBeGreaterThanOrEqual(48);
  expect(closeBox.height).toBeGreaterThanOrEqual(48);
  expect(closeBox.y).toBeGreaterThanOrEqual(top);
  expect(cancelBox.y + cancelBox.height).toBeLessThanOrEqual(page.viewportSize()!.height - bottom);
  await close.click({ trial: true });
  await cancel.click({ trial: true });
  await expect(dialog.locator('.ui-dialog-content').getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
  await noOverflow(page);
}

test('quick-add keeps dismissal outside the scrolling form and below safe areas', async ({ page }) => {
  const mobile = test.info().project.name === 'mobile';
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {
    insets: { top: mobile ? 59 : 0, bottom: mobile ? 34 : 0, left: 0, right: 0 },
  });
  await page.goto(`/split/${fixture().groupId}`);
  const open = page.getByRole('button', { name: 'Add shared expense', exact: true }).filter({ visible: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await dialog.getByPlaceholder('What was it for?').fill(`Synthetic discarded draft ${test.info().project.name}`);
  await dialog.getByPlaceholder('0,00').fill('34,56');
  await dialog.getByRole('button', { name: 'More options (date, category)', exact: true }).click();
  await reachable(page, dialog, mobile ? 59 : 0, mobile ? 34 : 0);
  await dialog.locator('.ui-dialog-content').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await reachable(page, dialog, mobile ? 59 : 0, mobile ? 34 : 0);
  await page.screenshot({ path: test.info().outputPath('split-quick-add-safe-area.png') });
  if (mobile) {
    await page.setViewportSize({ width: 390, height: 520 });
    await dialog.getByPlaceholder('What was it for?').focus();
    await reachable(page, dialog, 59, 34);
  }
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(dialog).toBeHidden();
  await open.click();
  await expect(dialog.getByPlaceholder('What was it for?')).toHaveValue('');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.getByText(`Synthetic discarded draft ${test.info().project.name}`, { exact: true })).toHaveCount(0);
});

test('full merchant names wrap and either deletion entry point confirms safely', async ({ page }) => {
  const title = `Synthetic ${test.info().project.name} merchant with a long company name and ${'Unbroken'.repeat(9)}`;
  await page.goto(`/split/${fixture().groupId}`);
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await add.getByLabel('Description', { exact: true }).fill(title);
  await add.getByLabel('Amount', { exact: true }).fill('34,56');
  await expect(add.getByRole('button', { name: 'Delete expense', exact: true })).toHaveCount(0);
  await add.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(add).toBeHidden();
  const row = page.locator('[data-expense-id]').filter({ hasText: title });
  const name = row.getByText(title, { exact: true });
  await expect(name).toBeVisible();
  expect(await name.evaluate(element => {
    const style = getComputedStyle(element);
    return style.whiteSpace !== 'nowrap' && style.textOverflow !== 'ellipsis' && element.scrollWidth <= element.clientWidth;
  })).toBe(true);
  await noOverflow(page);
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('split-full-merchant-name.png') });
  await row.getByRole('button', { name: 'Row actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete entry?', exact: true });
  await expect(confirm).toContainText(title);
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(row).toBeVisible();
  await expect(row.getByRole('button', { name: 'Row actions', exact: true })).toBeFocused();
  await row.getByRole('button').first().click();
  const edit = page.getByRole('dialog', { name: 'Edit expense', exact: true });
  await reachable(page, edit, 0, 0);
  await edit.getByLabel('Description', { exact: true }).fill('Synthetic unsaved change');
  await edit.getByRole('button', { name: 'Delete expense', exact: true }).click();
  await expect(confirm).toContainText(title);
  await expect(confirm).not.toContainText('Synthetic unsaved change');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(edit.getByLabel('Description', { exact: true })).toHaveValue('Synthetic unsaved change');
  await expect(edit.getByRole('button', { name: 'Delete expense', exact: true })).toBeFocused();
  await edit.getByRole('button', { name: 'Delete expense', exact: true }).click();
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(edit).toBeHidden();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(row).toHaveCount(0);
});

test('a member deletes a linked expense while the original bank transaction stays', async ({ page, browser }) => {
  const project = test.info().project.name;
  const transactionIndex: Record<string, number> = { desktop: 2, tablet: 3, mobile: 4 };
  const title = `Synthetic purchase ${transactionIndex[project]}`;
  await page.goto(`/bank?account=${fixture().linkedAccountId}`);
  await page.getByRole('textbox', { name: 'Search transactions', exact: true }).fill(title);
  const row = page.locator('[class*="bank-tx-row-"]:visible').filter({ has: page.getByText(title, { exact: true }) }).first();
  await row.getByRole('button', { name: 'Split this', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await expect(add.getByPlaceholder('What was it for?')).toHaveValue(title);
  await add.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(add).toBeHidden();
  await expect(row.getByRole('button', { name: 'split', exact: true })).toBeVisible();

  const sam = await browser.newContext({
    baseURL: 'http://localhost:4999',
    viewport: page.viewportSize()!,
    isMobile: project === 'mobile',
    hasTouch: project === 'mobile',
    reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': '2001:db8:feed:de1e::1' },
  });
  try {
    const response = await sam.request.post('/api/auth/sign-in/email', {
      headers: { Origin: 'http://localhost:4999' },
      data: { email: 'sam@example.com', password: 'Synthetic-Only-2026!' },
    });
    expect(response.ok()).toBe(true);
    const samPage = await sam.newPage();
    await samPage.goto(`/split/${fixture().groupId}`);
    const expense = samPage.locator('[data-expense-id]').filter({ hasText: title });
    await expense.getByRole('button').first().click();
    const edit = samPage.getByRole('dialog', { name: 'Edit expense', exact: true });
    await edit.getByRole('button', { name: 'Delete expense', exact: true }).click();
    const confirm = samPage.getByRole('alertdialog', { name: 'Delete entry?', exact: true });
    await expect(confirm).toContainText('The original bank transaction will remain.');
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(expense).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'split', exact: true })).toHaveCount(0);
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole('textbox', { name: 'Search transactions', exact: true }).fill(title);
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await expect(row.getByRole('button', { name: 'split', exact: true })).toHaveCount(0);
  } finally {
    await sam.close();
  }
});

test('editing a CSV receipt keeps its recorded balances until an explicit replacement', async ({ page }) => {
  const name = `Synthetic imported receipts ${test.info().project.name}`;
  await page.goto('/split?new=1');
  const create = page.getByRole('dialog', { name: 'New split group' });
  await create.getByLabel('Group name').fill(name);
  await create.getByLabel('Email of someone to add').fill('sam@example.com');
  await create.getByRole('button', { name: 'Add', exact: true }).click();
  await create.getByRole('button', { name: 'Create group' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const csv = page.getByRole('dialog', { name: 'Import from Splitwise' });
  await csv.locator('textarea').fill([
    'Date,Description,Category,Cost,Currency,Alex,Sam',
    '2026-01-02,Archive lunch,Custom dining,100,EUR,20,-20',
    '2026-01-03,Free entry,General,0,EUR,0,0',
  ].join('\n'));
  await csv.getByRole('button', { name: 'Import 2 rows', exact: true }).click();
  await expect(csv).toBeHidden();

  const edit = page.getByRole('dialog', { name: 'Edit expense', exact: true });
  const recorded = edit.getByRole('region', { name: 'Recorded split' });
  const save = edit.getByRole('button', { name: 'Save', exact: true });
  const open = async (title: string) => {
    await page.locator('[data-expense-id]').filter({ hasText: title }).getByRole('button').first().click();
    await expect(edit.getByLabel('Description')).toHaveValue(title);
  };
  await open('Free entry');
  await expect(recorded).toContainText('No balance change');
  await edit.getByLabel('Description').fill('Complimentary entry');
  await save.click();
  await expect(edit).toBeHidden();

  await open('Archive lunch');
  await expect(edit.getByLabel('Category', { exact: true })).toContainText('Custom dining');
  await expect(recorded).toContainText('100,00');
  await expect(recorded.getByRole('listitem')).toHaveText([/You.*20,00/, /Sam.*20,00/]);
  await expect(edit.getByLabel('Amount', { exact: true })).toHaveCount(0);
  await expect(recorded).not.toContainText('Paid by');
  await reachable(page, edit, 0, 0);
  await page.screenshot({ path: test.info().outputPath('split-recorded-net.png') });
  await edit.getByLabel('Description').fill('Lunch for two');
  await edit.getByLabel('Note (optional)').fill('Keep the original balances');
  await save.click();
  await expect(edit).toBeHidden();
  await page.reload();
  await expect(page.locator('[data-expense-id]').filter({ hasText: 'Complimentary entry' })).toBeVisible();
  await open('Lunch for two');
  await expect(edit.getByLabel('Note (optional)')).toHaveValue('Keep the original balances');
  await expect(recorded).toContainText('Recorded balances');
  await expect(recorded.getByRole('listitem')).toHaveText([/You.*20,00/, /Sam.*20,00/]);

  await edit.getByRole('button', { name: 'Change amount or split' }).click();
  await save.click();
  await expect(edit).toContainText('Choose who paid');
  await edit.getByRole('button', { name: 'You paid, split equally', exact: true }).click();
  await save.click();
  const confirm = page.getByRole('alertdialog', { name: 'Replace the recorded balances?' });
  const cancel = confirm.getByRole('button', { name: 'Keep editing' });
  await expect(cancel).toBeFocused();
  const review = confirm.getByRole('table', { name: 'Balance changes for this expense' });
  await expect(review.getByRole('row', { name: /You/ })).toHaveText(/YouGet back .*20,00Get back .*50,00/);
  await expect(review.getByRole('row', { name: /Sam/ })).toHaveText(/SamOwes .*20,00Owes .*50,00/);
  await noOverflow(page);
  await page.screenshot({ path: test.info().outputPath('split-balance-review.png') });
  await cancel.click();
  await expect(confirm).toBeHidden();
  await edit.getByRole('button', { name: 'Keep recorded split' }).click();
  await expect(recorded).toContainText('20,00');
  await edit.getByRole('button', { name: 'Change amount or split' }).click();
  await edit.getByRole('button', { name: 'You paid, split equally', exact: true }).click();
  await save.click();
  await confirm.getByRole('button', { name: 'Replace balances', exact: true }).click();
  await expect(edit).toBeHidden();
  await page.reload();
  await open('Lunch for two');
  await expect(recorded).toContainText('Paid by');
  await expect(recorded.getByRole('listitem')).toHaveText([/You.*100,00/, /You.*50,00/, /Sam.*50,00/]);
  await reachable(page, edit, 0, 0);
  await page.screenshot({ path: test.info().outputPath('split-recorded-shares.png') });
});

test('recurring expenses review missed dates, cancellation and shortening before changing the ledger', async ({ page }) => {
  const name = `Synthetic scheduled bills ${test.info().project.name}`;
  const title = 'Shared electricity and household maintenance';
  await page.goto('/split?new=1');
  const create = page.getByRole('dialog', { name: 'New split group' });
  await create.getByLabel('Group name').fill(name);
  await create.getByLabel('Email of someone to add').fill('sam@example.com');
  await create.getByRole('button', { name: 'Add', exact: true }).click();
  await create.getByRole('button', { name: 'Create group' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByRole('button', { name: 'Recurring', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /recurring expense/i });
  const start = dialog.getByRole('textbox', { name: 'Starting' });
  const end = dialog.getByRole('textbox', { name: 'Ends' });
  const save = dialog.getByRole('button', { name: /^(Create|Save)$/ });
  await dialog.getByLabel('Description').fill(title);
  await dialog.getByLabel('Amount per occurrence').fill('40,00');
  await start.fill('05.01.2025');
  await end.fill('31.02.2025');
  await save.click();
  await expect(end).toHaveValue('31.02.2025');
  await expect(end).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog).toContainText('Use DD.MM.YYYY');
  await end.fill('05.02.2025');
  await reachable(page, dialog, 0, 0);
  await save.click();
  const add = page.getByRole('alertdialog', { name: 'Add missed expenses?' });
  await expect(add).toContainText('Add 2 expenses now');
  await expect(add).toContainText('80,00');
  await expect(add).toContainText('increases by €40,00');
  await expect(add.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await noOverflow(page);
  await page.screenshot({ path: test.info().outputPath('split-backfill.png') });
  await add.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.getByLabel('Description')).toHaveValue(title);
  await expect(page.locator('[data-expense-id]')).toHaveCount(0);
  await save.click();
  await add.getByRole('button', { name: 'Add expenses' }).click();
  await expect(dialog).toBeHidden();
  const rows = page.locator('[data-expense-id]').filter({ hasText: title });
  await expect(rows).toHaveCount(2);
  const list = page.getByRole('region', { name: 'Recurring expenses' });
  await expect(list).toContainText('Ended');
  await list.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(dialog).toContainText('Saved split');
  await expect(dialog).toContainText('Your share€20,00');
  await reachable(page, dialog, 0, 0);
  await page.screenshot({ path: test.info().outputPath('split-schedule.png') });
  await dialog.getByLabel('Description').fill('Electricity');
  await end.fill('05.01.2025');
  await save.click();
  const remove = page.getByRole('alertdialog', { name: 'Remove generated expenses?' });
  await expect(remove).toContainText('Remove 1 expense');
  await expect(remove).toContainText('decreases by €20,00');
  await remove.getByRole('button', { name: 'Apply changes' }).click();
  await expect(dialog).toBeHidden();
  await expect(rows).toHaveCount(1);
  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(list).toContainText('Electricity');
  await noOverflow(page);

  // Pausing preserves entries. Moving a paused rule into the past must
  // wait until Resume before offering to post any missed dates.
  await page.getByRole('button', { name: 'Recurring', exact: true }).click();
  await dialog.getByLabel('Description').fill('Broadband');
  await dialog.getByLabel('Amount per occurrence').fill('10,00');
  await start.fill('05.01.2099');
  await save.click();
  const controls = list.getByRole('group', { name: 'Actions for Broadband' });
  await controls.getByRole('button', { name: 'Pause' }).click();
  await expect(list).toContainText('Paused');
  await controls.getByRole('button', { name: 'Edit', exact: true }).click();
  await start.fill('05.01.2025');
  await end.fill('05.02.2025');
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(list).toContainText('Resuming includes missed dates');
  const resume = controls.getByRole('button', { name: 'Resume' });
  await resume.click();
  await expect(add).toContainText('increases by €10,00');
  await add.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('[data-expense-id]')).toHaveCount(1);
  await resume.click();
  await add.getByRole('button', { name: 'Add expenses' }).click();
  await expect(page.locator('[data-expense-id]').filter({ hasText: 'Broadband' })).toHaveCount(2);
  await expect(resume).toHaveCount(0);
  await noOverflow(page);
});
