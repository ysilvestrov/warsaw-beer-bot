import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openWritableDb } from './write-db';

// A plain SQLite file in rollback-journal mode (`delete`, SQLite's default), with one table.
function plainFile(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-write-db-')), 'bot.db');
  const db = new Database(path);
  db.exec('CREATE TABLE t (v INTEGER)');
  db.close();
  return path;
}

test('opens an existing file and writes to it', () => {
  const path = plainFile();
  const db = openWritableDb(path);
  db.prepare('INSERT INTO t (v) VALUES (?)').run(7);
  db.close();
  const reader = new Database(path, { readonly: true });
  const rows = reader.prepare('SELECT v FROM t').all();
  reader.close();
  expect(rows).toEqual([{ v: 7 }]);
});

test('a missing file throws SQLITE_CANTOPEN and is not created', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-write-db-')), 'absent.db');
  expect(() => openWritableDb(path)).toThrow(expect.objectContaining({ code: 'SQLITE_CANTOPEN' }));
  expect(existsSync(path)).toBe(false);
});

test('leaves the journal mode as it found it: a delete-mode file stays in delete mode', () => {
  const path = plainFile();
  const db = openWritableDb(path);
  const mode = db.pragma('journal_mode', { simple: true });
  db.close();
  expect(mode).toBe('delete');
});

test('runs no migrations: the file holds only the table it had', () => {
  const path = plainFile();
  openWritableDb(path).close();
  const reader = new Database(path, { readonly: true });
  const names = reader.prepare("SELECT name FROM sqlite_master ORDER BY name").all();
  reader.close();
  expect(names).toEqual([{ name: 't' }]);
});

// AI review round 1, finding 8: a commit in rollback-journal mode waits for readers through the busy
// handler, and this handle is synchronous on the service's event loop: better-sqlite3's default 5 s
// would hold /healthz and every other request that long.
test('waits at most 1 s for a lock: busy_timeout is 1000, not the library default of 5000', () => {
  const path = plainFile();
  const db = openWritableDb(path);
  const timeout = db.pragma('busy_timeout', { simple: true });
  db.close();
  expect(timeout).toBe(1000);
});
