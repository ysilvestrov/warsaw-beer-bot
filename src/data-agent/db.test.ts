import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { openReadOnlyDb } from './db';

function fileDb() {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-ro-')), 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  return { path, writer };
}

test('reads what the writer committed', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(db.prepare('SELECT slug, name FROM pubs').all()).toEqual([{ slug: 'p', name: 'Pub' }]);
});

test('sees a row the writer adds while the handle is open', () => {
  const { path, writer } = fileDb();
  const db = openReadOnlyDb(path);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('q', 'Second', 'warszawa')`).run();
  expect(db.prepare('SELECT COUNT(*) AS n FROM pubs').get()).toEqual({ n: 2 });
});

test('refuses an INSERT', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(() => db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('x', 'X', 'warszawa')`).run())
    .toThrow('attempt to write a readonly database');
});

test('refuses DDL', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(() => db.exec('CREATE TABLE zz_probe (x)')).toThrow('attempt to write a readonly database');
});

test('refuses a missing file in an existing directory instead of creating a database', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-ro-')), 'absent.db');
  expect(() => openReadOnlyDb(path)).toThrow(expect.objectContaining({ code: 'SQLITE_CANTOPEN' }));
  expect(existsSync(path)).toBe(false);
});
