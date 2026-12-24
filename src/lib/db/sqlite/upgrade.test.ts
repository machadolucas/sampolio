import * as fs from 'node:fs';
import * as path from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { useTempDataDir } from '@/test/temp-data-dir';
import { claimAlert } from '../alert-log';
import { getGoals } from '../goals';
import { setMerchantRule } from '../spending';
import { closeDb, getDbPath, getSqlite, openEncryptedDatabase } from './client';
import { getSqliteKeyHex } from './key';
import { getMigrationsFolder } from './migrate';

let tmp: ReturnType<typeof useTempDataDir>;
beforeAll(() => { closeDb(); tmp = useTempDataDir('sampolio-upgrade-'); });
afterAll(() => { closeDb(); tmp.cleanup(); });

/** The committed migrations as they were with only the first `count` of them. */
function migrationsUpTo(count: number): string {
  const folder = path.join(tmp.dir, 'old-drizzle');
  fs.cpSync(getMigrationsFolder(), folder, { recursive: true });
  const journal = path.join(folder, 'meta', '_journal.json');
  const content = JSON.parse(fs.readFileSync(journal, 'utf8'));
  fs.writeFileSync(journal, JSON.stringify({ ...content, entries: content.entries.slice(0, count) }));
  return folder;
}

it('upgrades an existing encrypted 8.x database without touching its data', async () => {
  // A database from before the spending, alert and undo tables, with a goal in it.
  const old = openEncryptedDatabase(getDbPath(), getSqliteKeyHex());
  migrate(drizzle(old), { migrationsFolder: migrationsUpTo(2) });
  const goal = { id: 'goal-1', userId: 'alex', name: 'Cabin', targetAmount: 5000, currency: 'EUR', trackingMethod: 'manual', isArchived: false, createdAt: '', updatedAt: '' };
  old.prepare('INSERT INTO goal (userId, id, data) VALUES (?, ?, ?)').run('alex', 'goal-1', JSON.stringify(goal));
  const tables = () => (old.open ? old : getSqlite()).prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => (r as { name: string }).name);
  const before = tables();
  expect(before).not.toContain('trash');
  old.close();

  // The first use after the update.
  expect(await getGoals('alex')).toEqual([goal]);
  const added = tables().filter((t) => !before.includes(t));
  expect(added).toEqual(['alert_log', 'merchant_rule', 'transaction_category', 'trash']);
  expect(getSqlite().pragma('integrity_check', { simple: true })).toBe('ok');
  await setMerchantRule('alex', { merchantKey: 'alepa', merchantName: 'Alepa', category: 'Food & Groceries' });
  expect(claimAlert('alex', 'k')).toBe(true);

  // Still encrypted, and a second start changes nothing.
  closeDb();
  expect(fs.readFileSync(getDbPath()).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
  expect(claimAlert('alex', 'k')).toBe(false);
  expect(await getGoals('alex')).toEqual([goal]);
});
