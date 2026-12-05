import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseIdentity, fileIdentity, openPinned } from './db-identity';

function file(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-db-identity-')), 'bot.db');
  writeFileSync(path, 'db');
  return path;
}

// What a restore does: a copy next to it, renamed over it (a new inode at the same path).
function replace(path: string): void {
  copyFileSync(path, `${path}.new`);
  renameSync(`${path}.new`, path);
}

/** A stand-in for a database handle: what openPinned needs of one is `close`. */
function handle() {
  return { closed: 0, close() { this.closed += 1; } };
}

test('the same file, written to since, is still the same database', () => {
  const path = file();
  const same = databaseIdentity(path);
  writeFileSync(path, 'more rows');
  expect(same()).toBe(true);
});

test('a file replaced by a rename over its path is not the same database', () => {
  const path = file();
  const same = databaseIdentity(path);
  replace(path);
  expect(same()).toBe(false);
});

test('a file that is gone is not the same database (no throw)', () => {
  const path = file();
  const same = databaseIdentity(path);
  rmSync(path);
  expect(same()).toBe(false);
});

test('compares dev and ino: the same ino on another device is another file', () => {
  const stats = [{ dev: 1n, ino: 7n }, { dev: 2n, ino: 7n }, { dev: 1n, ino: 7n }];
  const same = databaseIdentity('/x/bot.db', () => stats.shift() as { dev: bigint; ino: bigint });
  expect([same(), same()]).toEqual([false, true]);
});

// AI review round 2, finding 12: two inodes above 2^53 that differ by one read as one Number.
test('two inodes that differ only above 2^53 are two files', () => {
  const stats = [{ dev: 1n, ino: 2n ** 60n }, { dev: 1n, ino: 2n ** 60n + 1n }];
  const same = databaseIdentity('/x/bot.db', () => stats.shift() as { dev: bigint; ino: bigint });
  expect(same()).toBe(false);
});

test('the production stat reads dev and ino as bigints, never as rounded Numbers', () => {
  const id = fileIdentity(file());
  expect([typeof id.dev, typeof id.ino]).toEqual(['bigint', 'bigint']);
});

test('a database that cannot be stat-ed at start throws there, not at the first apply', () => {
  expect(() => databaseIdentity(join(mkdtempSync(join(tmpdir(), 'wbb-db-identity-')), 'absent.db')))
    .toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

// AI review round 2, findings 5 and 9: the identity is taken before AND after the open, so a file
// renamed over the path on either side of the open is caught, and a failure leaks no handle.
describe('openPinned: the long-lived handle and the identity of the file it opened', () => {
  test('an unchanged file: the handle the opener returned, open, and the same database until a replacement', () => {
    const path = file();
    const h = handle();
    const pinned = openPinned(path, () => h);
    const before = pinned.sameDatabase();
    replace(path);
    expect({ same: pinned.db === h, closed: h.closed, before, after: pinned.sameDatabase() })
      .toEqual({ same: true, closed: 0, before: true, after: false });
  });

  test('a file renamed over the path just after the open: refused, the handle closed', () => {
    const path = file();
    const h = handle();
    expect(() => openPinned(path, () => { replace(path); return h; }))
      .toThrow(`the database file ${path} was replaced while it was being opened (its dev/ino before and after the open differ); start the service again`);
    expect(h.closed).toBe(1);
  });

  test('a file renamed over the path just before the open: the handle is on the new file, the start identity is not — refused, the handle closed', () => {
    const path = file();
    const h = handle();
    const stats = [{ dev: 1n, ino: 7n }, { dev: 1n, ino: 8n }];
    expect(() => openPinned(path, () => h, () => stats.shift() as { dev: bigint; ino: bigint }))
      .toThrow(`the database file ${path} was replaced while it was being opened (its dev/ino before and after the open differ); start the service again`);
    expect(h.closed).toBe(1);
  });

  test('a file removed just after the open: the stat error is rethrown and the handle is closed', () => {
    const path = file();
    const h = handle();
    expect(() => openPinned(path, () => { rmSync(path); return h; })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(h.closed).toBe(1);
  });

  test('a file missing at start: the stat error, and the opener is never called', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'wbb-db-identity-')), 'absent.db');
    const opened = { count: 0 };
    expect(() => openPinned(path, () => { opened.count += 1; return handle(); })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(opened.count).toBe(0);
  });
});
