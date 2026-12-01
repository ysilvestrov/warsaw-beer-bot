import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openDb } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { createSnapshotFile, snapshotFilePath } from './snapshot-skill';

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  return { db, stateDir: mkdtempSync(join(tmpdir(), 'wbb-state-')) };
}

test('writes a gzip whose checksum and size it reports', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  const bytes = readFileSync(file.path);
  expect({ sha256: file.sha256, bytes: file.bytes })
    .toEqual({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
});

test('the gzip unpacks into a database holding the copied rows', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  const unpacked = join(stateDir, 'check.db');
  writeFileSync(unpacked, gunzipSync(readFileSync(file.path)));
  const snap = new Database(unpacked, { readonly: true });
  expect(snap.prepare('SELECT slug, name, city FROM pubs').all())
    .toEqual([{ slug: 'p', name: 'Pub', city: 'warszawa' }]);
});

test('leaves only the gzip behind, not the uncompressed database', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([`${file.id}.db.gz`]);
});

test('keeps the newest files up to the limit and removes the older ones', () => {
  const { db, stateDir } = setup();
  const first = createSnapshotFile(db, stateDir, 2);
  const second = createSnapshotFile(db, stateDir, 2);
  const third = createSnapshotFile(db, stateDir, 2);
  expect({
    first: snapshotFilePath(stateDir, first.id),
    second: snapshotFilePath(stateDir, second.id),
    third: snapshotFilePath(stateDir, third.id),
  }).toEqual({ first: null, second: second.path, third: third.path });
});

test('resolves no path for an id that is not a UUID', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '../../etc/passwd')).toBe(null);
});

test('resolves no path for a UUID that was never issued', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '00000000-0000-4000-8000-000000000000')).toBe(null);
});

test('a gzip write that fails part-way leaves nothing behind', () => {
  const { db, stateDir } = setup();
  const failingWrite = (path: string, data: Buffer) => {
    writeFileSync(path, data.subarray(0, 10));
    throw new Error('disk full');
  };
  expect(() => createSnapshotFile(db, stateDir, 3, failingWrite)).toThrow('disk full');
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([]);
});

test('retention counts only finished gzips, not another run\'s temporary file', () => {
  const { db, stateDir } = setup();
  mkdirSync(join(stateDir, 'snapshots'));
  writeFileSync(join(stateDir, 'snapshots', 'other.db.gz.tmp'), 'in progress');
  createSnapshotFile(db, stateDir, 1);
  const newest = createSnapshotFile(db, stateDir, 1);
  expect(readdirSync(join(stateDir, 'snapshots')).sort())
    .toEqual([`${newest.id}.db.gz`, 'other.db.gz.tmp']);
});
