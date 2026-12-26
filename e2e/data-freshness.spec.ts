import { readFileSync } from 'node:fs';
import { expect, test, type Page } from './fixtures';
import { formatYearMonth } from '@/lib/constants';

type SyntheticFixture = {
  groupId: string;
  linkedAccountId: string;
  expenseId: string;
};

function fixture(): SyntheticFixture {
  return JSON.parse(readFileSync('test-results/synthetic.json', 'utf8'));
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
}

async function previousMonthDate(page: Page) {
  return page.evaluate(() => {
    const date = new Date();
    date.setDate(1);
    date.setMonth(date.getMonth() - 1);
    return {
      value: `01.${String(date.getMonth() + 1).padStart(2, '0')}.${date.getFullYear()}`,
      month: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`,
    };
  });
}

test('same-window split saves update the backdated month, Activity, and settlement balance', async ({ page }) => {
  test.skip(test.info().project.name === 'tablet', 'Run freshness coverage at desktop and mobile widths');
  const data = fixture();
  const title = `Synthetic backdated freshness ${test.info().project.name}`;
  await page.goto(`/split/${data.groupId}`);
  await expect(page.locator(`[data-expense-id="${data.expenseId}"]`)).toBeVisible();

  const backdate = await previousMonthDate(page);
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await dialog.getByLabel('Description', { exact: true }).fill(title);
  await dialog.getByLabel('Amount', { exact: true }).fill('7,00');
  await dialog.getByRole('textbox', { name: 'Date', exact: true }).fill(backdate.value);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();

  // The new month was absent from the initial month index. The saved row must
  // add it to the open ledger immediately, without waiting for a refetch.
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await expect(page.locator('[data-slot="split-month-heading"]').filter({ hasText: formatYearMonth(backdate.month) })).toBeVisible();

  await page.getByRole('button', { name: 'Activity', exact: true }).click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Expenses', exact: true }).click();

  await page.getByRole('button', { name: 'Settle up', exact: true }).click();
  const settle = page.getByRole('dialog', { name: 'Record a payment', exact: true });
  await expect(settle).toBeVisible();
  await settle.getByRole('button', { name: 'Record payment', exact: true }).click();
  await expect(settle).toBeHidden();
  await expect(page.getByText('You are all settled up', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Activity', exact: true }).click();
  await expect(page.getByText(/paid/).first()).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('split-after-settlement.png') });
  await expectNoHorizontalOverflow(page);
});

async function observeRevisions(page: Page) {
  await page.evaluate(() => {
    const target = window as Window & {
      __freshnessEvents?: { revision: string; keys: string[] }[];
      __freshnessStream?: EventSource;
    };
    target.__freshnessEvents = [];
    target.__freshnessStream = new EventSource('/api/data-events');
    target.__freshnessStream.addEventListener('changed', (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
      target.__freshnessEvents?.push({ revision: String(payload.revision), keys: Object.keys(payload).sort() });
    });
  });
}

function revisionCount(page: Page) {
  return page.evaluate(() => (window as Window & { __freshnessEvents?: unknown[] }).__freshnessEvents?.length ?? 0);
}

test('shared edits reach another open member while private changes stay scoped to their owner', async ({
  page,
  browser,
}) => {
  test.skip(test.info().project.name === 'tablet', 'Run freshness coverage at desktop and mobile widths');
  const data = fixture();
  const groupUrl = `/split/${data.groupId}`;
  const samContext = await browser.newContext({
    baseURL: 'http://localhost:4999',
    storageState: { cookies: [], origins: [] },
    viewport: page.viewportSize() ?? undefined,
    isMobile: test.info().project.name === 'mobile',
    hasTouch: test.info().project.name === 'mobile',
    extraHTTPHeaders: { 'x-forwarded-for': '2001:db8:feed:beef:cafe::1' },
  });
  const samPage = await samContext.newPage();
  try {
    await samPage.goto('/auth/signin');
    await samPage.getByLabel('Email', { exact: true }).fill('sam@example.com');
    await samPage.getByLabel('Password', { exact: true }).fill('Synthetic-Only-2026!');
    await samPage.keyboard.press('Enter');
    await expect(samPage).not.toHaveURL(/auth\/signin/);
    // First visiting a group writes Sam's own seen watermark. Keep the
    // privacy check on a read-only page so it measures only Alex's edit.
    await samPage.goto('/settings?tab=general');
    await expect(samPage.getByRole('switch', { name: 'Monthly check-in reminders', exact: true })).toBeEnabled();
    await observeRevisions(samPage);
    await expect.poll(() => revisionCount(samPage)).toBe(1);

    // Alex's preference write changes only user:Alex data. Sam's authenticated
    // stream must not learn that a private change happened.
    await page.goto('/settings?tab=general');
    const reminders = page.getByRole('switch', { name: 'Monthly check-in reminders', exact: true });
    await expect(reminders).toBeVisible();
    await expect(reminders).toBeEnabled();
    const reminderState = await reminders.isChecked();
    await reminders.click();
    await expect(reminders).toBeChecked({ checked: !reminderState });
    await expect(page.getByText(`Check-in reminders ${reminderState ? 'off' : 'on'}`, { exact: true })).toBeVisible();
    await page.waitForTimeout(750);
    await expect.poll(() => revisionCount(samPage)).toBe(1);

    // An edit in the shared group is visible to both memberships. Keep Sam's
    // split detail mounted and verify the open Expenses view updates in place.
    const updatedTitle = `Synthetic shared freshness ${test.info().project.name}`;
    await samPage.goto(groupUrl);
    await expect(samPage.locator(`[data-expense-id="${data.expenseId}"]`)).toBeVisible();
    await observeRevisions(samPage);
    await expect.poll(() => revisionCount(samPage)).toBeGreaterThan(0);
    await page.goto(groupUrl);
    const alexExpense = page.locator(`[data-expense-id="${data.expenseId}"]`);
    await expect(alexExpense).toBeVisible();
    await alexExpense.getByRole('button').first().click();
    const edit = page.getByRole('dialog', { name: 'Edit expense', exact: true });
    const originalTitle = await edit.getByLabel('Description', { exact: true }).inputValue();
    await edit.getByLabel('Description', { exact: true }).fill(updatedTitle);
    const beforeEdit = await revisionCount(samPage);
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(edit).toBeHidden();

    await expect.poll(() => revisionCount(samPage)).toBeGreaterThan(beforeEdit);
    await expect(samPage.locator(`[data-expense-id="${data.expenseId}"]`)).toContainText(updatedTitle);
    const received = await samPage.evaluate(() => (window as Window & {
      __freshnessEvents?: { revision: string; keys: string[] }[];
    }).__freshnessEvents ?? []);
    expect(received.slice(1).every((event) => event.keys.join(',') === 'revision')).toBe(true);
    expect(received.slice(1).every((event) => /^[a-f0-9]{64}$/.test(event.revision))).toBe(true);
    await expectNoHorizontalOverflow(samPage);
    await expectNoHorizontalOverflow(page);

    // The shared fixture is also used by later smoke checks. Restore the title
    // through the same authenticated UI and verify the second member refreshes.
    await alexExpense.getByRole('button').first().click();
    await edit.getByLabel('Description', { exact: true }).fill(originalTitle);
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(samPage.locator(`[data-expense-id="${data.expenseId}"]`)).toContainText(originalTitle);
  } finally {
    await samContext.close();
  }
});

test('phone choices saved from two open Settings tabs survive together', async ({ page }) => {
  const second = await page.context().newPage();
  const pages = [page, second];
  const settings = '/settings?tab=general';
  const card = (tab: Page) => tab.getByRole('region', { name: 'Push notifications' });
  const toggle = (tab: Page, name: string) => card(tab).getByRole('switch', { name, exact: true });
  const pairs = [
    { first: 'New expenses', other: 'Edited expenses', initial: true },
    { first: 'Bank connection needs you', other: 'Unusual payment', initial: false },
  ];
  try {
    await Promise.all(pages.map(tab => tab.goto(settings)));
    for (const tab of pages) {
      await expect(toggle(tab, 'New expenses')).toBeEnabled();
      await expect(card(tab)).toContainText('5 of 5 on');
      await expect(card(tab)).toContainText('0 of 3 on');
    }
    for (const { first, other, initial } of pairs) {
      await Promise.all([toggle(page, first).click(), toggle(second, other).click()]);
      for (const tab of pages) {
        await expect(toggle(tab, first)).toBeChecked({ checked: !initial });
        await expect(toggle(tab, other)).toBeChecked({ checked: !initial });
      }
    }
    await page.reload();
    await expect(card(page)).toContainText('3 of 5 on');
    await expect(card(page)).toContainText('2 of 3 on');
    await expect(card(page)).toContainText('expense titles and amounts');
    await expectNoHorizontalOverflow(page);
    await card(page).screenshot({ path: test.info().outputPath('phone-alerts.png') });
    await toggle(page, 'Account may go below zero').evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.screenshot({ path: test.info().outputPath('phone-alerts-page.png') });
    for (const { first, other, initial } of pairs) {
      for (const name of [first, other]) {
        await toggle(page, name).click();
        await expect(toggle(second, name)).toBeChecked({ checked: initial });
      }
    }
    await page.getByRole('tab', { name: 'Finance' }).click();
    await expect(page).toHaveURL(/\/settings\?tab=finance$/);
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Finance' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: 'Save Categories' })).toBeEnabled();
    await page.getByRole('tab', { name: 'General' }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(card(page)).toContainText('5 of 5 on');
  } finally {
    await second.close();
  }
});

test('check-in notifications distinguish the saved choice from this browser permission', async ({ page }) => {
  // Never ask the host browser for permission or deliver a real notification.
  await page.addInitScript(() => {
    class TestNotification {
      static permission = 'default';
      static async requestPermission() {
        TestNotification.permission = 'granted';
        return 'granted';
      }
      close() {}
    }
    Object.defineProperty(window, 'Notification', { value: TestNotification });
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined });
  });
  await page.goto('/settings');
  const card = page.getByRole('region', { name: 'Reminders', exact: true });
  const banner = card.getByRole('switch', { name: 'Monthly check-in reminders' });
  const browser = card.getByRole('switch', { name: 'Browser check-in notifications' });
  const allow = card.getByRole('button', { name: 'Allow on this browser' });
  await expect(banner).toBeEnabled();
  const wasOn = await banner.isChecked();
  if (!wasOn) {
    await banner.click();
    await expect(page.getByText('Check-in reminders on', { exact: true })).toBeVisible();
  }
  await expect(browser).not.toBeChecked();
  await browser.click();
  await expect(page.getByText('Browser notifications on', { exact: true })).toBeVisible();
  await expect(card).toContainText('Notifications allowed in this browser.');
  await page.reload();
  await expect(browser).toBeChecked();
  await expect(allow).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await card.screenshot({ path: test.info().outputPath('browser-reminders.png') });
  await allow.click();
  await expect(allow).toBeHidden();
  await expect(card).toContainText('Notifications allowed in this browser.');
  await expect(browser).toBeChecked();
  await browser.click();
  await expect(page.getByText('Browser notifications off', { exact: true })).toBeVisible();
  if (!wasOn) {
    await banner.click();
    await expect(page.getByText('Check-in reminders off', { exact: true })).toBeVisible();
    await expect(browser).toBeDisabled();
  }
});

test('bank card edits in two tabs keep both dates and a name draft', async ({ page }) => {
  const second = await page.context().newPage();
  const card = (tab: Page) => tab.locator('[data-slot="bank-account-config"]').filter({ hasText: 'Payment due (day)' });
  const name = (tab: Page) => card(tab).getByLabel('Display name', { exact: true });
  const closeDay = (tab: Page) => card(tab).getByLabel('Statement closes (day)', { exact: true });
  const dueDay = (tab: Page) => card(tab).getByLabel('Payment due (day)', { exact: true });
  const draft = 'Shared card ' + test.info().project.name;
  const settings = '/settings?tab=banking';
  try {
    await Promise.all([page.goto(settings), second.goto(settings)]);
    await expect(closeDay(page)).toHaveValue('');
    await expect(dueDay(second)).toHaveValue('');
    await name(second).fill(draft);
    await closeDay(page).fill('25');
    await closeDay(page).press('Enter');
    await expect(closeDay(second)).toHaveValue('25');
    await expect(name(second)).toHaveValue(draft);
    await dueDay(second).fill('4');
    await dueDay(second).press('Enter');
    await expect(name(page)).toHaveValue(draft);
    await expect(dueDay(page)).toHaveValue('4');
    await page.reload();
    await expect(name(page)).toHaveValue(draft);
    await expect(closeDay(page)).toHaveValue('25');
    await expect(dueDay(page)).toHaveValue('4');
    await card(page).getByLabel('Paid from account', { exact: true }).click();
    await expect(page.getByRole('option', { name: 'Everyday account (EUR)' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expectNoHorizontalOverflow(page);
    await card(page).screenshot({ path: test.info().outputPath('bank-card-edits.png') });
    await dueDay(page).fill('');
    await dueDay(page).press('Enter');
    await expect(dueDay(second)).toHaveValue('');
    await closeDay(page).fill('');
    await closeDay(page).press('Enter');
    await expect(closeDay(second)).toHaveValue('');
    await name(page).fill('');
    await name(page).blur();
    await expect(name(second)).toHaveValue('');
  } finally {
    await second.close();
  }
});

test('bank page and settings distinguish an older balance from a new sync', async ({ page }) => {
  test.skip(test.info().project.name === 'tablet', 'Run freshness coverage at desktop and mobile widths');
  const data = fixture();
  await page.goto(`/bank?account=${data.linkedAccountId}`);
  const timing = page.getByText(/^Account last synced .*Balance last fetched /);
  await expect(timing).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('bank-status.png') });
  await expectNoHorizontalOverflow(page);
  await page.goto('/settings?tab=banking');
  const config = page.locator('[data-slot="bank-account-config"]');
  const current = config.filter({ hasText: 'Synthetic current account' });
  await expect(current).toContainText(/Account last synced .*Balance last fetched /);
  await expect(config.filter({ hasText: 'Synthetic savings account' })).toContainText('(balance fetched)');
  await expect(config.filter({ hasText: 'Synthetic holiday account' })).toContainText('Balance fetch time unavailable');
  await expectNoHorizontalOverflow(page);
  await current.screenshot({ path: test.info().outputPath('bank-config.png') });
});

test('a new group member requires a fresh split review and leaves the receipt draft intact', async ({ page, context }) => {
  const name = `Synthetic draft group ${test.info().project.name}`;
  const title = `Synthetic lunch ${test.info().project.name}`;
  await page.goto('/split?new=1');
  const create = page.getByRole('dialog', { name: 'New split group' });
  await create.getByLabel('Group name').fill(name);
  await create.getByRole('button', { name: 'Create group' }).click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await dialog.getByLabel('Description', { exact: true }).fill(title);
  await dialog.getByLabel('Amount', { exact: true }).fill('24,60');
  await dialog.getByLabel('Note (optional)').fill('Keep this note');

  const other = await context.newPage();
  try {
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Group settings' }).click();
    const settings = other.getByRole('dialog', { name: 'Group settings' });
    await settings.getByLabel('Email of someone to add').fill('sam@example.com');
    await settings.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(settings.getByLabel('Email of someone to add')).toHaveValue('');
    await page.bringToFront();
    const review = dialog.getByRole('button', { name: 'Review new split' });
    await expect(review).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Save & add another' })).toBeDisabled();
    await expect(dialog.getByRole('alert')).toContainText('Sam');
    await expectNoHorizontalOverflow(page);
    expect(await dialog.locator('.ui-dialog-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('split-member-review.png') });
    await review.click();
    await expect(dialog.getByLabel('Description', { exact: true })).toHaveValue(title);
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('Keep this note');
    await expect(dialog).toContainText('12,30');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    // The top-expenses card can also show the same title.
    const saved = page.locator('[data-expense-id]').filter({ hasText: title });
    await expect(saved).toHaveCount(1);
    await expect(saved).toContainText('12,30');
  } finally { await other.close(); }
});

test('two expense editors keep independent corrections and reject a conflicting title', async ({ page, context }) => {
  const title = `Synthetic parallel edit ${test.info().project.name}`;
  const group = `/split/${fixture().groupId}`;
  await page.goto(group);
  await page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add expense', exact: true });
  await add.getByLabel('Description').fill(title);
  await add.getByLabel('Amount', { exact: true }).fill('15,50');
  await add.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(add).toBeHidden();
  const row = page.locator('[data-expense-id]').filter({ hasText: title });
  await expect(row).toHaveCount(1);
  const id = await row.getAttribute('data-expense-id');
  const second = await context.newPage();
  const edit = (tab: Page) => tab.getByRole('dialog', { name: 'Edit expense', exact: true });
  const open = async (tab: Page) => {
    await tab.locator(`[data-expense-id="${id}"]`).getByRole('button').first().click();
    await expect(edit(tab).getByRole('region', { name: 'Recorded split' })).toBeVisible();
  };
  const save = (tab: Page) => edit(tab).getByRole('button', { name: 'Save', exact: true }).click();
  try {
    await second.goto(group);
    await open(second);
    await edit(second).getByLabel('Note (optional)').fill('From second tab');
    await open(page);
    await edit(page).getByLabel('Description').fill(`${title} updated`);
    await edit(page).getByRole('button', { name: 'Change amount or split' }).click();
    await edit(page).getByLabel('Amount', { exact: true }).fill('18,80');
    await save(page);
    await expect(edit(page)).toBeHidden();
    await second.bringToFront();
    await expect(edit(second).getByLabel('Note (optional)')).toHaveValue('From second tab');
    await save(second);
    await expect(edit(second)).toBeHidden();
    await page.reload();
    await open(page);
    await expect(edit(page).getByLabel('Description')).toHaveValue(`${title} updated`);
    await expect(edit(page).getByLabel('Note (optional)')).toHaveValue('From second tab');
    await expect(edit(page).getByRole('region', { name: 'Recorded split' })).toContainText('9,40');
    await edit(page).getByLabel('Description').fill('Still typing');
    await open(second);
    await edit(second).getByLabel('Description').fill(`${title} final`);
    await save(second);
    await expect(edit(second)).toBeHidden();
    await page.bringToFront();
    await save(page);
    await expect(edit(page)).toContainText('Someone else changed these details');
    await expect(edit(page).getByLabel('Description')).toHaveValue('Still typing');
    await expectNoHorizontalOverflow(page);
    await edit(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.reload();
    await expect(row).toContainText(`${title} final`);
    await expect(row).toContainText('9,40');
  } finally { await second.close(); }
});
