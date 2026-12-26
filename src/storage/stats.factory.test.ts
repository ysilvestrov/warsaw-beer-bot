import { cardAbv, cardText } from '../domain/card-text';
import { openDb } from './db';
import { recordEnrichFailure } from './enrich_failures';
import { setJobState } from './job_state';
import { insertLegacyDisposition } from './legacy-orphan-dispositions';
import { upsertMatch } from './match_links';
import { EXITS_SINCE_KEY } from './orphan_exits';
import { upsertPub } from './pubs';
import { migrate } from './schema';
import { seedBeer } from './seed-beer.testing';
import { createSnapshot, insertTaps } from './snapshots';
import { collectStatus } from './stats';

const NOW = new Date('2026-12-26T08:00:00.000Z');
const FRESH = '2026-12-23T08:00:00.000Z';
const STALE = '2026-12-23T07:59:59.999Z';

function world() {
  const db = openDb(':memory:');
  migrate(db);
  const beer = (name: string, untappd_id: number | null) => seedBeer(db, {
    untappd_id, name, brewery: 'B', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'b',
  });
  const pour = (slug: string, at: string, taps: [string, string | null][]) => {
    const pub = upsertPub(db, { slug, name: slug, address: null, city: 'warszawa', lat: null, lon: null });
    insertTaps(db, createSnapshot(db, pub, at), taps.map(([beer_ref, brewery_ref], i) => ({
      tap_number: i + 1, beer_ref, brewery_ref, abv: null, ibu: null, style: null, u_rating: null,
    })));
  };
  const failure = (id: number) => recordEnrichFailure(db, {
    beer_id: id, brewery: 'B', name: 'n', search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 0, candidates_summary: '', at: '2026-12-20T00:00:00.000Z',
  });
  const read = () => {
    const { onTapBeers, onTapOrphans, freshPubs } = collectStatus(db, NOW);
    return { onTapBeers, onTapOrphans, freshPubs };
  };
  return { db, beer, pour, failure, read };
}

test('a pair counts once over pubs; an orphan, an empty link target and a tap without a brewery count', () => {
  const w = world();
  upsertMatch(w.db, 'B', 'Known', w.beer('Known', 5), 1);
  upsertMatch(w.db, 'B', 'Orphan', w.beer('Orphan', null), 1);
  upsertMatch(w.db, null, 'Nameless', null, 0);
  w.pour('one', FRESH, [['Known', 'B'], ['Orphan', 'B'], ['Nameless', null], ['No link', 'B']]);
  w.pour('two', FRESH, [['Known', 'B']]);
  expect(w.read()).toEqual({ onTapBeers: 3, onTapOrphans: 2, freshPubs: 2 });
});

test('another brewery\'s beer of the same name is another pair', () => {
  const w = world();
  upsertMatch(w.db, 'B', 'IPA', w.beer('IPA', 5), 1);
  upsertMatch(w.db, 'C', 'IPA', w.beer('Other IPA', null), 1);
  w.pour('one', FRESH, [['IPA', 'C']]);
  expect(w.read()).toEqual({ onTapBeers: 1, onTapOrphans: 1, freshPubs: 1 });
});

test('a pub last read more than three days ago and an older snapshot do not count', () => {
  const w = world();
  ['Old', 'New', 'Gone'].forEach((n) => upsertMatch(w.db, 'B', n, w.beer(n, null), 1));
  w.pour('stale', STALE, [['Old', 'B']]);
  w.pour('fresh', FRESH, [['Gone', 'B']]);
  w.pour('fresh', '2026-12-26T06:00:00.000Z', [['New', 'B']]);
  expect(w.read()).toEqual({ onTapBeers: 1, onTapOrphans: 1, freshPubs: 1 });
});

test('not a beer and a retired row are out of both numbers', () => {
  const w = world();
  const wine = w.beer('Wine', null);
  const retired = w.beer('Retired', null);
  [wine, retired].forEach((id) => w.failure(id));
  upsertMatch(w.db, 'B', 'Wine', wine, 1);
  upsertMatch(w.db, 'B', 'Retired', retired, 1);
  w.db.prepare("UPDATE enrich_failures SET review_class = 'not_a_beer' WHERE beer_id = ?").run(wine);
  w.db.prepare("UPDATE enrich_failures SET retired_at = '2026-12-01T00:00:00Z' WHERE beer_id = ?").run(retired);
  w.pour('one', FRESH, [['Wine', 'B'], ['Retired', 'B']]);
  expect(w.read()).toEqual({ onTapBeers: 0, onTapOrphans: 0, freshPubs: 1 });
});

test('a row with an active owner disposition is out of both numbers, a reopened one is back', () => {
  const w = world();
  const id = w.beer('Sealed', null);
  upsertMatch(w.db, 'B', 'Sealed', id, 1);
  w.pour('one', FRESH, [['Sealed', 'B']]);
  insertLegacyDisposition(w.db, {
    beerId: id, issueNumber: 1, cardBrewery: 'B', cardName: 'Sealed', cardAbv: null, breweryText: cardText('B'),
    nameText: cardText('Sealed'), abvKey: cardAbv(null), failureSourceUrl: '', reason: 'r', evidenceUrl: 'https://e',
    operator: 'test', inactiveAt: '2026-12-01T00:00:00Z',
  });
  const sealed = w.read();
  w.db.prepare("UPDATE legacy_orphan_dispositions SET reopened_at = '2026-12-02T00:00:00Z', reopening_reason = 'r', reopening_evidence_url = 'https://e', reopening_operator = 'test'").run();
  expect([sealed.onTapBeers, w.read().onTapBeers]).toEqual([0, 1]);
});

test('linked rows: 24 hours and 7 days, each from its own moment', () => {
  const w = world();
  setJobState(w.db, EXITS_SINCE_KEY, '2026-12-19T08:00:00.000Z');
  const add = w.db.prepare('INSERT INTO orphan_exits (beer_id, issue_number, exited_at) VALUES (?, 1, ?)');
  add.run(901, '2026-12-25T08:00:00.000Z');
  add.run(902, '2026-12-25T07:59:59.999Z');
  add.run(903, '2026-12-19T08:00:00.000Z');
  add.run(904, '2026-12-19T07:59:59.999Z');
  const m = collectStatus(w.db, NOW);
  expect([m.rowsLinked24h, m.rowsLinked7d]).toEqual([1, 3]);
  setJobState(w.db, EXITS_SINCE_KEY, '2026-12-19T08:00:00.001Z');
  const later = collectStatus(w.db, NOW);
  expect([later.rowsLinked24h, later.rowsLinked7d]).toEqual([1, null]);
});
