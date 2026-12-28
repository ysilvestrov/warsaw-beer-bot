import pino from 'pino';
import { openDb, type DB } from './db';
import { migrate } from './schema';
import { ensureOrphan } from './beers';
import { normalizeBrewery, normalizeName } from '../domain/normalize';
import { enrichOneOrphan } from '../jobs/untappd-enrich';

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
