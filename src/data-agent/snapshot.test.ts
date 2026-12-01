import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../storage/db';
import { migrate } from '../storage/schema';
import { seedBeer } from '../storage/seed-beer.testing';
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

test('copies an allowlisted column verbatim', () => {
  const { db, beerId } = source();
  const out = outFile();
  buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT name, brewery, abv, untappd_id FROM beers WHERE id = ?').get(beerId))
    .toEqual({ name: 'Atak Chmielu', brewery: 'PINTA', abv: 6.1, untappd_id: 4242 });
});

test('replaces a redacted column instead of copying it', () => {
  const { db, beerId } = source();
  const out = outFile();
  buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT untappd_id_source FROM beers WHERE id = ?').get(beerId))
    .toEqual({ untappd_id_source: null });
});

test('holds exactly the allowlisted tables, none of the others', () => {
  const { db } = source();
  const out = outFile();
  buildSnapshot(db, out);
  expect(tablesOf(out)).toEqual([
    'beer_aliases', 'beers', 'enrich_failures', 'legacy_orphan_dispositions', 'match_links',
    'pubs', 'schema_version', 'tap_snapshots', 'taps',
  ]);
});

test('reports the row count of each table and the schema version', () => {
  const { db } = source();
  const report = buildSnapshot(db, outFile(), { beers: SNAPSHOT_ALLOWLIST.beers, schema_version: { version: 'copy' } });
  const head = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
  expect(report).toEqual({ tables: { beers: 1, schema_version: head }, schemaVersion: head });
});

test('refuses a source column that the allowlist does not name', () => {
  const { db } = source();
  db.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  expect(() => buildSnapshot(db, outFile()))
    .toThrow('snapshot: beers has columns outside the allowlist: secret_note');
});

test('refuses an allowlisted column that the source does not have', () => {
  const { db } = source();
  expect(() => buildSnapshot(db, outFile(), { pubs: { slug: 'copy', owner_phone: 'copy' } }))
    .toThrow('snapshot: pubs lacks allowlisted columns: owner_phone');
});

test('refuses an allowlisted table that the source does not have', () => {
  const { db } = source();
  expect(() => buildSnapshot(db, outFile(), { no_such_table: { id: 'copy' } }))
    .toThrow('snapshot: table no_such_table is missing in the source');
});

test('copies nothing when a table is empty', () => {
  const { db } = source();
  const report = buildSnapshot(db, outFile(), { pubs: SNAPSHOT_ALLOWLIST.pubs });
  expect(report.tables).toEqual({ pubs: 0 });
});

test('leaves no file behind after a column-outside-the-allowlist failure', () => {
  const { db } = source();
  db.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  const out = outFile();
  expect(() => buildSnapshot(db, out)).toThrow('columns outside the allowlist: secret_note');
  expect([existsSync(out), existsSync(`${out}.tmp`)]).toEqual([false, false]);
});

test('validates every table before writing: a bad second table leaves nothing behind', () => {
  const { db } = source();
  const out = outFile();
  expect(() => buildSnapshot(db, out, { pubs: SNAPSHOT_ALLOWLIST.pubs, no_such_table: { id: 'copy' } }))
    .toThrow('snapshot: table no_such_table is missing in the source');
  expect([existsSync(out), existsSync(`${out}.tmp`)]).toEqual([false, false]);
});

test('refuses an output path that already exists and leaves its bytes untouched', () => {
  const { db } = source();
  const out = outFile();
  writeFileSync(out, 'precious');
  expect(() => buildSnapshot(db, out)).toThrow(`snapshot: output path already exists: ${out}`);
  expect(readFileSync(out, 'utf8')).toBe('precious');
});

test('refuses a leftover temp file and leaves its bytes untouched', () => {
  const { db } = source();
  const out = outFile();
  writeFileSync(`${out}.tmp`, 'stale');
  expect(() => buildSnapshot(db, out)).toThrow(`snapshot: output path already exists: ${out}.tmp`);
  expect(readFileSync(`${out}.tmp`, 'utf8')).toBe('stale');
});

test('refuses a source column named like an Object.prototype member', () => {
  const { db } = source();
  db.exec('CREATE TABLE adhoc (id INTEGER, "constructor" TEXT)');
  expect(() => buildSnapshot(db, outFile(), { adhoc: { id: 'copy' } }))
    .toThrow('snapshot: adhoc has columns outside the allowlist: constructor');
});

test('redacts operator logins in legacy_orphan_dispositions and copies the reason verbatim', () => {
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
  buildSnapshot(db, out);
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

test.each(PLANTS)('the snapshot file holds no byte of a sentinel hidden in %s', (_where, sentinel, plant) => {
  const { db } = source();
  plant(db, sentinel);
  const out = outFile();
  buildSnapshot(db, out);
  expect(readFileSync(out).includes(Buffer.from(sentinel))).toBe(false);
});
