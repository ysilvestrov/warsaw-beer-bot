import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseIdentity } from './db-identity';

function file(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-db-identity-')), 'bot.db');
  writeFileSync(path, 'db');
  return path;
}

test('the same file, written to since, is still the same database', () => {
  const path = file();
  const same = databaseIdentity(path);
  writeFileSync(path, 'more rows');
  expect(same()).toBe(true);
});

// What a restore does: a copy next to it, renamed over it (a new inode at the same path).
test('a file replaced by a rename over its path is not the same database', () => {
  const path = file();
  const same = databaseIdentity(path);
  copyFileSync(path, `${path}.new`);
  renameSync(`${path}.new`, path);
  expect(same()).toBe(false);
});

test('a file that is gone is not the same database (no throw)', () => {
  const path = file();
  const same = databaseIdentity(path);
  rmSync(path);
  expect(same()).toBe(false);
});

test('compares dev and ino: the same ino on another device is another file', () => {
  const stats = [{ dev: 1, ino: 7 }, { dev: 2, ino: 7 }, { dev: 1, ino: 7 }];
  const same = databaseIdentity('/x/bot.db', () => stats.shift() as { dev: number; ino: number });
  expect([same(), same()]).toEqual([false, true]);
});

test('a database that cannot be stat-ed at start throws there, not at the first apply', () => {
  expect(() => databaseIdentity(join(mkdtempSync(join(tmpdir(), 'wbb-db-identity-')), 'absent.db')))
    .toThrow(expect.objectContaining({ code: 'ENOENT' }));
});
