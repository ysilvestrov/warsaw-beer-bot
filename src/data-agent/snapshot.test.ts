import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../storage/db';
import { migrate } from '../storage/schema';
import { seedBeer } from '../storage/seed-beer.testing';
import { openReadOnlyDb } from './db';
import { buildSnapshot } from './snapshot';
import { SNAPSHOT_ALLOWLIST } from './snapshot-allowlist';

function source() {
  const db = openDb(':memory:');
  migrate(db);
  const beerId = seedBeer(db, {
    name: 'Atak Chmielu', brewery: 'PINTA', style: 'IPA', abv: 6.1, rating_global: 3.9,
    normalized_name: 'atak chmielu', normalized_brewery: 'pinta',
  });
  db.prepare(`UPDATE beers SET untappd_id = 4242, untappd_id_source = 'checkin' WHERE id = ?`).run(beerId);
  return { db, beerId };
}

const outFile = () => join(mkdtempSync(join(tmpdir(), 'wbb-snap-')), 'snap.db');

const tablesOf = (path: string) => {
  const db = new Database(path, { readonly: true });
  const names = (db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  ).all() as { name: string }[]).map((r) => r.name);
  db.close();
  return names;
};

test('copies an allowlisted column verbatim', async () => {
  const { db, beerId } = source();
  const out = outFile();
  await buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT name, brewery, abv, untappd_id FROM beers WHERE id = ?').get(beerId))
    .toEqual({ name: 'Atak Chmielu', brewery: 'PINTA', abv: 6.1, untappd_id: 4242 });
});

test('replaces a redacted column instead of copying it', async () => {
  const { db, beerId } = source();
  const out = outFile();
  await buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT untappd_id_source FROM beers WHERE id = ?').get(beerId))
    .toEqual({ untappd_id_source: null });
});

test('holds exactly the allowlisted tables, none of the others', async () => {
  const { db } = source();
  const out = outFile();
  await buildSnapshot(db, out);
  expect(tablesOf(out)).toEqual([
    'beer_aliases', 'beers', 'enrich_failures', 'legacy_orphan_dispositions', 'match_links',
    'pubs', 'schema_version', 'tap_snapshots', 'taps',
  ]);
});

test('reports the row count of each table and the schema version', async () => {
  const { db } = source();
  const report = await buildSnapshot(db, outFile(), { beers: SNAPSHOT_ALLOWLIST.beers, schema_version: { version: 'copy' } });
  const head = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
  expect(report).toEqual({ tables: { beers: 1, schema_version: head }, schemaVersion: head });
});

test('refuses a source column that the allowlist does not name', async () => {
  const { db } = source();
  db.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  await expect(buildSnapshot(db, outFile()))
    .rejects.toThrow('snapshot: beers has columns outside the allowlist: secret_note');
});

// table_info leaves generated columns out; the copied DDL would still recreate them.
test('refuses a generated column that the allowlist does not name', async () => {
  const { db } = source();
  db.exec(`ALTER TABLE beers ADD COLUMN secret_echo TEXT GENERATED ALWAYS AS (name || '!') VIRTUAL`);
  await expect(buildSnapshot(db, outFile()))
    .rejects.toThrow('snapshot: beers has columns outside the allowlist: secret_echo');
});

test('an allowlisted generated column is recomputed by the copied DDL, not inserted', async () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, doubled INTEGER GENERATED ALWAYS AS (id * 2) STORED)');
  db.exec('INSERT INTO adhoc (id) VALUES (21)');
  const out = outFile();
  await buildSnapshot(db, out, { adhoc: { id: 'copy', doubled: 'copy' } });
  expect(new Database(out, { readonly: true }).prepare('SELECT id, doubled FROM adhoc').all()).toEqual([{ id: 21, doubled: 42 }]);
});

// Its value is recomputed from the DDL, so a replacement could never be honoured.
test('refuses a replace policy on a generated column', async () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, doubled INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL)');
  await expect(buildSnapshot(db, outFile(), { adhoc: { id: 'copy', doubled: { replace: 0 } } }))
    .rejects.toThrow('snapshot: adhoc has generated columns that can only be copied: doubled');
});

test('refuses an allowlisted column that the source does not have', async () => {
  const { db } = source();
  await expect(buildSnapshot(db, outFile(), { pubs: { slug: 'copy', owner_phone: 'copy' } }))
    .rejects.toThrow('snapshot: pubs lacks allowlisted columns: owner_phone');
});

test('refuses an allowlisted table that the source does not have', async () => {
  const { db } = source();
  await expect(buildSnapshot(db, outFile(), { no_such_table: { id: 'copy' } }))
    .rejects.toThrow('snapshot: table no_such_table is missing in the source');
});

test('copies nothing when a table is empty', async () => {
  const { db } = source();
  const report = await buildSnapshot(db, outFile(), { pubs: SNAPSHOT_ALLOWLIST.pubs });
  expect(report.tables).toEqual({ pubs: 0 });
});

test('leaves no file behind after a column-outside-the-allowlist failure', async () => {
  const { db } = source();
  db.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  const out = outFile();
  await expect(buildSnapshot(db, out)).rejects.toThrow('columns outside the allowlist: secret_note');
  expect([existsSync(out), existsSync(`${out}.tmp`)]).toEqual([false, false]);
});

test('validates every table before writing: a bad second table leaves nothing behind', async () => {
  const { db } = source();
  const out = outFile();
  await expect(buildSnapshot(db, out, { pubs: SNAPSHOT_ALLOWLIST.pubs, no_such_table: { id: 'copy' } }))
    .rejects.toThrow('snapshot: table no_such_table is missing in the source');
  expect([existsSync(out), existsSync(`${out}.tmp`)]).toEqual([false, false]);
});

test('refuses an output path that already exists and leaves its bytes untouched', async () => {
  const { db } = source();
  const out = outFile();
  writeFileSync(out, 'precious');
  await expect(buildSnapshot(db, out)).rejects.toThrow(`snapshot: output path already exists: ${out}`);
  expect(readFileSync(out, 'utf8')).toBe('precious');
});

test('refuses a leftover temp file and leaves its bytes untouched', async () => {
  const { db } = source();
  const out = outFile();
  writeFileSync(`${out}.tmp`, 'stale');
  await expect(buildSnapshot(db, out)).rejects.toThrow(`snapshot: output path already exists: ${out}.tmp`);
  expect(readFileSync(`${out}.tmp`, 'utf8')).toBe('stale');
});

test('refuses a source column named like an Object.prototype member', async () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, "constructor" TEXT)');
  await expect(buildSnapshot(db, outFile(), { adhoc: { id: 'copy' } }))
    .rejects.toThrow('snapshot: adhoc has columns outside the allowlist: constructor');
});

test('redacts operator logins in legacy_orphan_dispositions and copies the reason verbatim', async () => {
  const { db } = source();
  db.prepare(
    `INSERT INTO legacy_orphan_dispositions
       (beer_id, issue_number, card_brewery, card_name, brewery_text, name_text, abv_key,
        failure_source_url, reason, evidence_url, operator, inactive_at,
        reopened_at, reopening_reason, reopening_evidence_url, reopening_operator)
     VALUES (1, 7, 'PINTA', 'Atak', 'pinta', 'atak', '6.1', 'http://s', 'not a beer', 'http://e',
        'alice', '2026-01-01', '2026-02-01', 'back', 'http://r', 'bob')`,
  ).run();
  db.prepare(
    `INSERT INTO legacy_orphan_dispositions
       (beer_id, issue_number, card_brewery, card_name, brewery_text, name_text, abv_key,
        failure_source_url, reason, evidence_url, operator, inactive_at)
     VALUES (2, 8, 'PINTA', 'Other', 'pinta', 'other', '5.0', 'http://s', 'second', 'http://e',
        'carol', '2026-01-02')`,
  ).run();
  const out = outFile();
  await buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT reason, operator, reopening_operator FROM legacy_orphan_dispositions ORDER BY beer_id').all())
    .toEqual([
      { reason: 'not a beer', operator: 'redacted', reopening_operator: 'redacted' },
      { reason: 'second', operator: 'redacted', reopening_operator: null },
    ]);
});

type Plant = (db: DB, sentinel: string) => void;

// Each row hides the sentinel where the snapshot must not carry it: a table outside the
// allowlist, a replaced column of an allowlisted table, and both operator columns of a reopened row.
const PLANTS: [string, string, Plant][] = [
  ['a table outside the allowlist', 'SENTINEL-7f3a9c-table', (db, s) => {
    db.prepare(`INSERT INTO job_state (key, value) VALUES ('probe', ?)`).run(s);
  }],
  ['beers.untappd_id_source', 'SENTINEL-7f3a9c-source', (db, s) => {
    // The column has a CHECK on its values; the probe needs an arbitrary string there.
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`UPDATE beers SET untappd_id_source = ?`).run(s);
    db.pragma('ignore_check_constraints = OFF');
  }],
  ['both operator columns of a reopened disposition', 'SENTINEL-7f3a9c-operator', (db, s) => {
    db.prepare(
      `INSERT INTO legacy_orphan_dispositions
         (beer_id, issue_number, card_brewery, card_name, brewery_text, name_text, abv_key,
          failure_source_url, reason, evidence_url, operator, inactive_at,
          reopened_at, reopening_reason, reopening_evidence_url, reopening_operator)
       VALUES (1, 7, 'PINTA', 'Atak', 'pinta', 'atak', '6.1', 'http://s', 'r', 'http://e',
          ?, '2026-01-01', '2026-02-01', 'back', 'http://r', ?)`,
    ).run(s, s);
  }],
];

test.each(PLANTS)('the snapshot file holds no byte of a sentinel hidden in %s', async (_where, sentinel, plant) => {
  const { db } = source();
  plant(db, sentinel);
  const out = outFile();
  await buildSnapshot(db, out);
  expect(readFileSync(out).includes(Buffer.from(sentinel))).toBe(false);
});

// A WAL file database with a writer, and the build's own read-only connection on the same file.
function fileSource(pubs: string[]) {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-snap-src-')), 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  for (const slug of pubs) writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES (?, 'Pub', 'warszawa')`).run(slug);
  return { writer, reader: openReadOnlyDb(path) };
}

const slugsOf = (path: string) => {
  const db = new Database(path, { readonly: true });
  const slugs = (db.prepare('SELECT slug FROM pubs ORDER BY slug').all() as { slug: string }[]).map((r) => r.slug);
  db.close();
  return slugs;
};

test('the event loop keeps turning while the snapshot is built', async () => {
  const { db } = source();
  // A table with no index: every yield the build makes here is a row yield.
  db.exec('CREATE TABLE adhoc (id INTEGER); INSERT INTO adhoc VALUES (1), (2), (3)');
  let ticks = 0;
  let stopped = false;
  const tick = () => { if (stopped) return; ticks += 1; setImmediate(tick); };
  setImmediate(tick);
  // One yield per row, three rows: the ticker, queued before the build, runs once ahead of each.
  await buildSnapshot(db, outFile(), { adhoc: { id: 'copy' } }, { yieldEvery: 1 }).finally(() => { stopped = true; });
  expect(ticks).toBe(3);
});

test('a row another connection commits after the build started is not in the snapshot', async () => {
  const { writer, reader } = fileSource(['a', 'b', 'c']);
  const out = outFile();
  // The build runs synchronously up to its first yield (after the first pubs row), then the writer commits.
  const build = buildSnapshot(reader, out, { pubs: SNAPSHOT_ALLOWLIST.pubs, beers: SNAPSHOT_ALLOWLIST.beers }, { yieldEvery: 1 });
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('late', 'Pub', 'warszawa')`).run();
  seedBeer(writer, { name: 'Late', brewery: 'PINTA', normalized_name: 'late', normalized_brewery: 'pinta' });
  const report = await build;
  reader.close();
  expect({ tables: report.tables, slugs: slugsOf(out) }).toEqual({ tables: { pubs: 3, beers: 0 }, slugs: ['a', 'b', 'c'] });
});

test('a failure in the middle of a table rolls back, removes the temp file and releases the WAL read lock', async () => {
  const { writer, reader } = fileSource([]);
  writer.exec('CREATE TABLE adhoc (id INTEGER, v INTEGER CHECK (v > 0))');
  // The second row breaks the CHECK that the snapshot copies with the DDL, so the insert fails mid-iteration.
  writer.pragma('ignore_check_constraints = ON');
  writer.exec('INSERT INTO adhoc VALUES (1, 1), (2, -1), (3, 1)');
  writer.pragma('ignore_check_constraints = OFF');
  const out = outFile();
  await expect(buildSnapshot(reader, out, { adhoc: { id: 'copy', v: 'copy' } }, { yieldEvery: 1 }))
    .rejects.toThrow('CHECK constraint failed: v > 0');
  // A reader still holding a WAL snapshot makes a TRUNCATE checkpoint report busy = 1.
  const checkpoint = writer.pragma('wal_checkpoint(TRUNCATE)');
  expect({ inTransaction: reader.inTransaction, checkpoint, files: [existsSync(out), existsSync(`${out}.tmp`)] })
    .toEqual({ inTransaction: false, checkpoint: [{ busy: 0, log: 0, checkpointed: 0 }], files: [false, false] });
});

test('an index on a copied table is rebuilt in the snapshot', async () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, v TEXT); CREATE INDEX idx_adhoc_v ON adhoc (v); INSERT INTO adhoc VALUES (1, \'x\')');
  const out = outFile();
  await buildSnapshot(db, out, { adhoc: { id: 'copy', v: 'copy' } });
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'adhoc'`).all())
    .toEqual([{ name: 'idx_adhoc_v' }]);
});

test('a finished build leaves the source connection outside any transaction', async () => {
  const { db } = source();
  await buildSnapshot(db, outFile(), { pubs: SNAPSHOT_ALLOWLIST.pubs });
  expect(db.inTransaction).toBe(false);
});

test('the snapshot carries the source indexes of beers and taps', async () => {
  const { db } = source();
  const out = outFile();
  await buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare(
    `SELECT tbl_name, name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('beers', 'taps') AND sql IS NOT NULL ORDER BY tbl_name, name`,
  ).all()).toEqual([
    { tbl_name: 'beers', name: 'idx_beers_norm' },
    { tbl_name: 'taps', name: 'idx_taps_snapshot' },
  ]);
});

test('the output keeps a rollback journal next to its temp file while the build runs, and none after', async () => {
  const { db } = source();
  const out = outFile();
  const build = buildSnapshot(db, out, { beers: SNAPSHOT_ALLOWLIST.beers }, { yieldEvery: 1 });
  const during = existsSync(`${out}.tmp-journal`);
  await build;
  expect({ during, after: existsSync(`${out}.tmp-journal`) }).toEqual({ during: true, after: false });
});

test('a failing ROLLBACK does not replace the error that failed the build, and the temp file still goes', async () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, v INTEGER CHECK (v > 0))');
  db.pragma('ignore_check_constraints = ON');
  db.exec('INSERT INTO adhoc VALUES (1, 1), (2, -1)');
  db.pragma('ignore_check_constraints = OFF');
  const out = outFile();
  const build = buildSnapshot(db, out, { adhoc: { id: 'copy', v: 'copy' } }, { yieldEvery: 1 });
  // The build is parked at its first yield: from here on its only exec on the source is COMMIT or
  // ROLLBACK, and the second row's CHECK failure makes it the ROLLBACK.
  db.exec = () => { throw new Error('rollback failed'); };
  await expect(build).rejects.toThrow('CHECK constraint failed: v > 0');
  expect([existsSync(out), existsSync(`${out}.tmp`)]).toEqual([false, false]);
});
