import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../storage/db';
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
