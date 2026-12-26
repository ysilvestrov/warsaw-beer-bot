import { openDb } from './db';
import { recordEnrichFailure } from './enrich_failures';
import { countLinkedExits, dropExitsOf, pruneOrphanExits } from './orphan_exits';
import { migrate } from './schema';
import { seedBeer } from './seed-beer.testing';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

function orphan(db: ReturnType<typeof fresh>, name: string, issue: number | null): number {
  const id = seedBeer(db, {
    untappd_id: null, name, brewery: 'B', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'b',
  });
  recordEnrichFailure(db, {
    beer_id: id, brewery: 'B', name, search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 0, candidates_summary: '', at: '2026-12-01T00:00:00.000Z',
  });
  db.prepare('UPDATE enrich_failures SET issue_number = ? WHERE beer_id = ?').run(issue, id);
  return id;
}
const exits = (db: ReturnType<typeof fresh>) => db.prepare('SELECT beer_id, issue_number FROM orphan_exits ORDER BY beer_id').all();
const LONG_AGO = '2000-01-01T00:00:00.000Z';

test('migration v54 records its version', () => {
  expect(fresh().prepare('SELECT version FROM schema_version WHERE version = 54').get()).toEqual({ version: 54 });
});

test('a row of an issue leaves an exit, deleted directly or with its beer; a row without an issue leaves none', () => {
  const db = fresh();
  const direct = orphan(db, 'Direct', 700);
  const cascade = orphan(db, 'Cascade', 701);
  const loose = orphan(db, 'Loose', null);
  db.prepare('DELETE FROM enrich_failures WHERE beer_id IN (?, ?)').run(direct, loose);
  db.prepare('DELETE FROM beers WHERE id = ?').run(cascade);
  expect(exits(db)).toEqual([{ beer_id: direct, issue_number: 700 }, { beer_id: cascade, issue_number: 701 }]);
  expect(db.prepare("SELECT COUNT(*) AS n FROM orphan_exits WHERE exited_at GLOB '????-??-??T??:??:??.???Z'").get()).toEqual({ n: 2 });
});

test('linked: a beer with a link or merged away, once each; a beer still without a link is not', () => {
  const db = fresh();
  const linked = orphan(db, 'Linked', 700);
  const merged = orphan(db, 'Merged', 700);
  const waiting = orphan(db, 'Waiting', 700);
  db.prepare('UPDATE beers SET untappd_id = 5 WHERE id = ?').run(linked);
  db.prepare('DELETE FROM enrich_failures WHERE beer_id IN (?, ?)').run(linked, waiting);
  db.prepare('DELETE FROM beers WHERE id = ?').run(merged);
  db.prepare('INSERT INTO orphan_exits (beer_id, issue_number, exited_at) SELECT beer_id, 701, exited_at FROM orphan_exits WHERE beer_id = ?').run(linked);
  expect(countLinkedExits(db, LONG_AGO)).toBe(2);
  dropExitsOf(db, merged);
  expect(countLinkedExits(db, LONG_AGO)).toBe(1);
});

test('the window starts at its moment, and pruning deletes strictly older exits', () => {
  const db = fresh();
  const add = db.prepare('INSERT INTO orphan_exits (beer_id, issue_number, exited_at) VALUES (?, 1, ?)');
  add.run(901, '2026-12-19T07:59:59.999Z');
  add.run(902, '2026-12-19T08:00:00.000Z');
  expect(countLinkedExits(db, '2026-12-19T08:00:00.000Z')).toBe(1);
  pruneOrphanExits(db, '2026-12-19T08:00:00.000Z');
  expect(db.prepare('SELECT beer_id FROM orphan_exits').all()).toEqual([{ beer_id: 902 }]);
});
