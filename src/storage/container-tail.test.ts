import pino from 'pino';
import { openDb, type DB } from './db';
import { migrate } from './schema';
import { ensureOrphan, upsertBeerByBid } from './beers';
import { normalizeBrewery, normalizeName } from '../domain/normalize';
import { enrichOneOrphan } from '../jobs/untappd-enrich';
import { dedupeBreweryAliases } from '../jobs/dedupe-brewery-aliases';

// #1164: rows stored before the change keep the container in `normalized_name`; nothing rewrites them.

const BREWERY = 'Nepo Brewing';
const NAME = 'Origo - 500 ml can';
const OLD_KEY = 'origo ml can';

function freshDb(): DB {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

function insertOldRow(db: DB, untappdId: number | null): number {
  const res = db
    .prepare('INSERT INTO beers (untappd_id, name, brewery, normalized_name, normalized_brewery) VALUES (?, ?, ?, ?, ?)')
    .run(untappdId, NAME, BREWERY, OLD_KEY, normalizeBrewery(BREWERY));
  return Number(res.lastInsertRowid);
}

function newCard(db: DB): number {
  return ensureOrphan(db, {
    name: NAME, brewery: BREWERY, normalized_name: normalizeName(NAME), normalized_brewery: normalizeBrewery(BREWERY),
  });
}

const enrich = (db: DB, id: number) =>
  enrichOneOrphan(
    {
      db,
      log: pino({ level: 'silent' }),
      search: {
        search: async () => [{ bid: 77, beer_name: 'Origo', brewery_name: BREWERY, style: 'IPA', abv: 5, global_rating: 3.5 }],
      },
    },
    id,
  );

const rows = (db: DB) => db.prepare('SELECT id, untappd_id, normalized_name FROM beers ORDER BY id').all();

describe('rows stored with the container in the key', () => {
  test('an old orphan is linked', async () => {
    const db = freshDb();
    const id = insertOldRow(db, null);
    expect(await enrich(db, id)).toBe('matched');
    expect(rows(db)).toEqual([{ id, untappd_id: 77, normalized_name: OLD_KEY }]);
  });

  test('a duplicate next to an old linked row merges into it', async () => {
    const db = freshDb();
    const linked = insertOldRow(db, 77);
    const duplicate = newCard(db);
    expect(await enrich(db, duplicate)).toBe('merged');
    expect(rows(db)).toEqual([{ id: linked, untappd_id: 77, normalized_name: OLD_KEY }]);
  });

  test('both keys of one card coexist, whichever release wrote first', () => {
    const db = freshDb();
    const current = newCard(db);
    const previousRelease = insertOldRow(db, null);
    expect(rows(db)).toEqual([
      { id: current, untappd_id: null, normalized_name: 'origo' },
      { id: previousRelease, untappd_id: null, normalized_name: OLD_KEY },
    ]);
    expect(newCard(db)).toBe(current);
  });
});

// The key is shared by `X`, `X - 330 ml` and `X - 750 ml`, so every reader that links by key must tell them apart.
describe('rows of one key with different containers', () => {
  const key = (name: string, brewery = BREWERY) => ({
    name, brewery, normalized_name: normalizeName(name), normalized_brewery: normalizeBrewery(brewery),
  });
  const checkin = (db: DB, bid: number, name: string) =>
    upsertBeerByBid(db, { untappd_id: bid, untappd_id_source: 'checkin', ...key(name) });
  const linked = (db: DB) => db.prepare('SELECT name, untappd_id FROM beers ORDER BY id').all();

  test.each([
    ['Lager - 330 ml bottle', 'Lager - 750 Ml'],
    ['Lager', 'Lager - 750 Ml'],
  ])('a check-in does not give orphan %s the bid of %s', (orphan, untappdName) => {
    const db = freshDb();
    ensureOrphan(db, key(`Oak ${orphan}`));
    checkin(db, 750, `Oak ${untappdName}`);
    expect(linked(db)).toEqual([
      { name: `Oak ${orphan}`, untappd_id: null },
      { name: `Oak ${untappdName}`, untappd_id: 750 },
    ]);
  });

  test('a check-in of the plain beer links the orphan with a container', () => {
    const db = freshDb();
    ensureOrphan(db, key(NAME));
    checkin(db, 77, 'Origo');
    expect(linked(db)).toEqual([{ name: NAME, untappd_id: 77 }]);
  });

  test('cards of two volumes are two orphans; a card without a container joins the first', () => {
    const db = freshDb();
    const small = ensureOrphan(db, key('Oak Origo - 330 ml can'));
    const large = ensureOrphan(db, key('Oak Origo - 500 ml can'));
    expect(large).not.toBe(small);
    expect(ensureOrphan(db, key('Oak Origo'))).toBe(small);
  });

  test.each([
    ['Oak Origo - 750 ml bottle', ['Oak Origo - 330 Ml', 'Oak Origo - 750 Ml']],
    ['Oak Origo', ['Oak Origo - 500ml Bottle', 'Oak Origo']],
    ['Oak Origo - 500 ml can', ['Oak Origo - 500ml Bottle', 'Oak Origo']],
  ])('dedupe merges %s into its own entry, not the lowest id', (orphan, canonicals) => {
    const db = freshDb();
    checkin(db, 1, canonicals[0]);
    checkin(db, 2, canonicals[1]);
    ensureOrphan(db, key(orphan, `${BREWERY} / Foo`));
    db.prepare('INSERT INTO match_links (ontap_ref, untappd_beer_id, confidence) SELECT ?, id, 1 FROM beers WHERE untappd_id IS NULL').run('tap');
    dedupeBreweryAliases(db, pino({ level: 'silent' }));
    expect(linked(db)).toEqual([
      { name: canonicals[0], untappd_id: 1 },
      { name: canonicals[1], untappd_id: 2 },
    ]);
    expect(
      db.prepare('SELECT b.untappd_id FROM match_links m JOIN beers b ON b.id = m.untappd_beer_id').get(),
    ).toEqual({ untappd_id: 2 });
  });
});
