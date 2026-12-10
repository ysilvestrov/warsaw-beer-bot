import { seedMergeHistory, mergedHistoryRows } from '../storage/history-merge.testing';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import pino from 'pino';
import { seedBeer } from '../storage/seed-beer.testing';
import { getMatch, upsertMatch } from '../storage/match_links';
import { mergeCheckin } from '../storage/checkins';
import { ensureProfile } from '../storage/user_profiles';
import { catalogVersion } from '../storage/catalog-version';
import { dedupeBreweryAliases } from './dedupe-brewery-aliases';
import { cardAbv, cardText } from '../domain/card-text';
import { insertLegacyDisposition } from '../storage/legacy-orphan-dispositions';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const silentLog = pino({ level: 'silent' });

describe('dedupeBreweryAliases', () => {
  test('does not delete or redirect an inactive orphan', () => {
    const db = fresh();
    seedBeer(db, { untappd_id: 1905189, name: 'Juicilicious',
      brewery: 'Piwne Podziemie / Beer Underground', style: null, abv: 6,
      rating_global: null, normalized_name: 'juicilicious', normalized_brewery: 'piwne podziemie beer underground' });
    const old = seedBeer(db, { untappd_id: null, name: 'Juicilicious',
      brewery: 'Piwne Podziemie Brewery', style: null, abv: null,
      rating_global: null, normalized_name: 'juicilicious', normalized_brewery: 'piwne podziemie' });
    upsertMatch(db, null, 'Juicilicious', old, 1.0);
    insertLegacyDisposition(db, {
      beerId: old, issueNumber: 677, cardBrewery: 'Piwne Podziemie Brewery', cardName: 'Juicilicious', cardAbv: null,
      breweryText: cardText('Piwne Podziemie Brewery'), nameText: cardText('Juicilicious'), abvKey: cardAbv(null),
      failureSourceUrl: '', reason: 'Identity unknown', evidenceUrl: 'https://example.com/evidence',
      operator: 'test', inactiveAt: '2026-09-23T00:00:00Z',
    });
    expect(dedupeBreweryAliases(db, silentLog)).toEqual({ pairsMerged: 0, beersDeleted: 0 });
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(old)).toEqual({ id: old });
    expect(getMatch(db, null, 'Juicilicious')?.untappd_beer_id).toBe(old);
    db.close();
  });
  test('returns zero when catalog is clean', () => {
    const db = fresh();
    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 0, beersDeleted: 0 });
  });

  test('merges Piwne-Podziemie style alias pair', () => {
    const db = fresh();
    // Canonical Untappd-side row.
    const aId = seedBeer(db, {
      untappd_id: 1905189,
      name: 'Juicilicious',
      brewery: 'Piwne Podziemie / Beer Underground',
      style: 'NEIPA',
      abv: 6.0,
      rating_global: null,
      normalized_name: 'juicilicious',
      normalized_brewery: 'piwne podziemie beer underground',
    });
    // Orphan ontap-side row.
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Juicilicious',
      brewery: 'Piwne Podziemie Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'juicilicious',
      normalized_brewery: 'piwne podziemie',
    });
    upsertMatch(db, null, 'Juicilicious', bId, 1.0);

    // User check-in on canonical row.
    ensureProfile(db, 207079110);
    mergeCheckin(db, {
      checkin_id: 'ck-1',
      telegram_id: 207079110,
      beer_id: aId,
      user_rating: 4.25,
      checkin_at: '2026-04-01T00:00:00Z',
      venue: null,
    });

    const v = catalogVersion();
    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 1, beersDeleted: 1 });
    expect(catalogVersion()).toBeGreaterThan(v);

    // match_links now points to canonical row.
    const link = db.prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Juicilicious') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(aId);

    // Orphan row gone.
    const orphan = db.prepare('SELECT id FROM beers WHERE id = ?').get(bId);
    expect(orphan).toBeUndefined();

    // Canonical row intact, check-in intact.
    const canon = db.prepare('SELECT id, untappd_id FROM beers WHERE id = ?').get(aId) as { id: number; untappd_id: number };
    expect(canon.untappd_id).toBe(1905189);
    const ck = db.prepare('SELECT beer_id FROM checkins WHERE checkin_id = ?').get('ck-1') as { beer_id: number };
    expect(ck.beer_id).toBe(aId);
  });

  test('moves checkins from orphan onto canonical when both have check-ins', () => {
    const db = fresh();
    const aId = seedBeer(db, {
      untappd_id: 12345, name: 'Y', brewery: 'X / Y',
      style: null, abv: null, rating_global: null,
      normalized_name: 'y', normalized_brewery: 'x y',
    });
    const bId = seedBeer(db, {
      untappd_id: null, name: 'Y', brewery: 'X',
      style: null, abv: null, rating_global: null,
      normalized_name: 'y', normalized_brewery: 'x',
    });
    ensureProfile(db, 1);
    mergeCheckin(db, { checkin_id: 'a', telegram_id: 1, beer_id: aId, user_rating: 4.0, checkin_at: '2026-01-01T00:00:00Z', venue: null });
    mergeCheckin(db, { checkin_id: 'b', telegram_id: 1, beer_id: bId, user_rating: 3.5, checkin_at: '2026-01-02T00:00:00Z', venue: null });

    dedupeBreweryAliases(db, silentLog);

    const all = db.prepare('SELECT checkin_id, beer_id FROM checkins ORDER BY checkin_id').all() as { checkin_id: string; beer_id: number }[];
    expect(all).toEqual([
      { checkin_id: 'a', beer_id: aId },
      { checkin_id: 'b', beer_id: aId },
    ]);
  });

  test('handles collab orphan (right-side ontap brewery)', () => {
    const db = fresh();
    const aId = seedBeer(db, {
      untappd_id: 999, name: 'Son Of The Son', brewery: 'AleBrowar / Poppels Bryggeri',
      style: null, abv: 8.0, rating_global: null,
      normalized_name: 'son of son', normalized_brewery: 'alebrowar poppels bryggeri',
    });
    const bId = seedBeer(db, {
      untappd_id: null, name: 'Son Of The Son', brewery: 'Poppels Bryggeri Brewery',
      style: null, abv: null, rating_global: null,
      normalized_name: 'son of son', normalized_brewery: 'poppels bryggeri',
    });
    upsertMatch(db, null, 'Son Of The Son', bId, 1.0);

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result.pairsMerged).toBe(1);

    const link = db.prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Son Of The Son') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(aId);
  });

  test('does NOT merge when the orphan brewery is unrelated', () => {
    const db = fresh();
    const aId = seedBeer(db, {
      untappd_id: 111, name: 'Z', brewery: 'X / Y',
      style: null, abv: null, rating_global: null,
      normalized_name: 'z', normalized_brewery: 'x y',
    });
    const bId = seedBeer(db, {
      untappd_id: null, name: 'Z', brewery: 'Browar Stu Mostów',
      style: null, abv: null, rating_global: null,
      normalized_name: 'z', normalized_brewery: 'stu mostow',
    });

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 0, beersDeleted: 0 });
    // Both rows still present.
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(aId)).toBeDefined();
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(bId)).toBeDefined();
  });

  test('idempotent — second run is a no-op', () => {
    const db = fresh();
    const aId = seedBeer(db, {
      untappd_id: 1, name: 'N', brewery: 'X / Y',
      style: null, abv: null, rating_global: null,
      normalized_name: 'n', normalized_brewery: 'x y',
    });
    const bId = seedBeer(db, {
      untappd_id: null, name: 'N', brewery: 'X',
      style: null, abv: null, rating_global: null,
      normalized_name: 'n', normalized_brewery: 'x',
    });
    upsertMatch(db, null, 'N', bId, 1.0);

    const r1 = dedupeBreweryAliases(db, silentLog);
    expect(r1.pairsMerged).toBe(1);
    const r2 = dedupeBreweryAliases(db, silentLog);
    expect(r2).toEqual({ pairsMerged: 0, beersDeleted: 0 });
  });

  test('merges paren-form alias pair (Kemker Kultuur case)', () => {
    const db = fresh();
    // Canonical Untappd-side row — brewery in "X (Y)" form.
    const aId = seedBeer(db, {
      untappd_id: 2133795,
      name: 'Stadt Land Bier',
      brewery: 'Kemker Kultuur (Brauerei J. Kemker)',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'stadt land bier',
      normalized_brewery: 'kemker kultuur brauerei j kemker',
    });
    // Orphan ontap-side row — normalized brewery matches one alias half.
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Stadt Land Bier',
      brewery: 'Kemker Kultuur Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'stadt land bier',
      normalized_brewery: 'kemker kultuur',
    });
    upsertMatch(db, null, 'Stadt Land Bier', bId, 1.0);
    ensureProfile(db, 42);
    mergeCheckin(db, {
      checkin_id: 'kemker-1',
      telegram_id: 42,
      beer_id: bId,
      user_rating: 4.5,
      checkin_at: '2026-05-10T12:00:00Z',
      venue: null,
    });

    const result = dedupeBreweryAliases(db, silentLog);

    expect(result).toEqual({ pairsMerged: 1, beersDeleted: 1 });
    // Orphan deleted.
    const orphan = db.prepare('SELECT id FROM beers WHERE id = ?').get(bId);
    expect(orphan).toBeUndefined();
    // Canonical survives.
    const canonical = db.prepare('SELECT id FROM beers WHERE id = ?').get(aId);
    expect(canonical).toEqual({ id: aId });
    // match_link transferred to canonical.
    const link = db
      .prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Stadt Land Bier') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(aId);
    // Checkin re-pointed to canonical.
    const checkin = db
      .prepare('SELECT beer_id FROM checkins WHERE checkin_id = ?')
      .get('kemker-1') as { beer_id: number };
    expect(checkin.beer_id).toBe(aId);
  });

  test('merges bare-slash collab orphan (Sady/Beer Bacon Midnight Mass case)', () => {
    const db = fresh();
    // Canonical Untappd-side row — simple brewery name.
    const aId = seedBeer(db, {
      untappd_id: 6645648,
      name: 'Midnight Mass',
      brewery: 'Browar Sady',
      style: null,
      abv: 10.9,
      rating_global: 3.92,
      normalized_name: 'midnight mass',
      normalized_brewery: 'sady',
    });
    // Orphan ontap-side row — brewery is compound bare-slash form.
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Midnight Mass',
      brewery: 'Sady/Beer Bacon and Liberty Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'midnight mass',
      normalized_brewery: 'sady beer bacon and liberty',
    });
    upsertMatch(db, null, 'Midnight Mass', bId, 1.0);

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 1, beersDeleted: 1 });

    // Orphan gone; canonical survives.
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(bId)).toBeUndefined();
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(aId)).toEqual({ id: aId });

    // match_link transferred to canonical.
    const link = db
      .prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Midnight Mass') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(aId);
  });

  test('merges mixed-spacing slash orphan (Nieczajna/ Monsters style)', () => {
    const db = fresh();
    const aId = seedBeer(db, {
      untappd_id: 5712429,
      name: 'Mexican',
      brewery: 'Browar Monsters',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'mexican',
      normalized_brewery: 'monsters',
    });
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Mexican',
      brewery: 'Nieczajna/ Monsters Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'mexican',
      normalized_brewery: 'nieczajna monsters',
    });
    upsertMatch(db, null, 'Mexican', bId, 1.0);

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 1, beersDeleted: 1 });
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(bId)).toBeUndefined();
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(aId)).toEqual({ id: aId });
  });

  test('does NOT merge slash orphan when no alias overlaps with canonical', () => {
    const db = fresh();
    // Canonical: "Genys Brewing Co.", normalized 'genys brewing co'.
    const aId = seedBeer(db, {
      untappd_id: 5738553,
      name: 'Grodziskie',
      brewery: 'Genys Brewing Co.',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'grodziskie',
      normalized_brewery: 'genys brewing co',
    });
    // Orphan: "Miejski Stargard/Nieczajna Brewery" — aliases include
    // 'miejski stargard' and 'nieczajna' but NOT 'genys brewing co'.
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Grodziskie',
      brewery: 'Miejski Stargard/Nieczajna Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'grodziskie',
      normalized_brewery: 'miejski stargard nieczajna',
    });
    upsertMatch(db, null, 'Grodziskie', bId, 1.0);

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 0, beersDeleted: 0 });
    // Both rows still present.
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(aId)).toBeDefined();
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(bId)).toBeDefined();
  });

  // #202: the curated brewery-alias layer is shared via breweryAliases(), so the
  // dedupe job inherits it. This pair overlaps ONLY through the curated nepo↔nepomucen
  // equivalence — without it the alias sets are disjoint and no merge happens. Locks
  // in that broadening as intentional (same brewery, same beer → safe merge).
  test('merges via curated brewery alias (Nepo collab ↔ Nepomucen orphan)', () => {
    const db = fresh();
    // Canonical Untappd-side row — a Nepo collab (compound, trips the SQL pre-filter).
    const aId = seedBeer(db, {
      untappd_id: 7001,
      name: 'Milo',
      brewery: 'Nepo Brewing / Stu Mostów',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'milo',
      normalized_brewery: 'nepo stu mostow',
    });
    // Orphan ontap-side row — labelled with the brewery's other name.
    const bId = seedBeer(db, {
      untappd_id: null,
      name: 'Milo',
      brewery: 'Nepomucen Brewery',
      style: null,
      abv: null,
      rating_global: null,
      normalized_name: 'milo',
      normalized_brewery: 'nepomucen',
    });
    upsertMatch(db, null, 'Milo', bId, 1.0);

    const result = dedupeBreweryAliases(db, silentLog);
    expect(result).toEqual({ pairsMerged: 1, beersDeleted: 1 });

    // Orphan merged into canonical; link repointed.
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(bId)).toBeUndefined();
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(aId)).toEqual({ id: aId });
    const link = db
      .prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Milo') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(aId);
  });

  // #636 (final review): the pair is found by normalized_name, which carries no digits. Merging repoints the orphan's
  // tap links at the canonical row and deletes the orphan — for another number that is a permanent wrong link.
  test('does not merge an orphan of another number into the canonical row', () => {
    const db = fresh();
    const canonical = seedBeer(db, {
      untappd_id: 6625206, name: 'Juicy Trap #20', brewery: 'Piwne Podziemie / Beer Underground',
      style: 'NEIPA', abv: 6.5, rating_global: 3.9,
      normalized_name: 'juicy trap', normalized_brewery: 'piwne podziemie beer underground',
    });
    const orphan = seedBeer(db, {
      untappd_id: null, name: 'Juicy Trap #19', brewery: 'Piwne Podziemie Brewery',
      style: null, abv: null, rating_global: null,
      normalized_name: 'juicy trap', normalized_brewery: 'piwne podziemie',
    });
    upsertMatch(db, null, 'Juicy Trap #19', orphan, 1.0);

    expect(dedupeBreweryAliases(db, silentLog)).toEqual({ pairsMerged: 0, beersDeleted: 0 });
    const link = db.prepare('SELECT untappd_beer_id FROM match_links WHERE ontap_ref = ?')
      .get('Juicy Trap #19') as { untappd_beer_id: number };
    expect(link.untappd_beer_id).toBe(orphan);
    expect(canonical).not.toBe(orphan);
  });

  test('does not merge an unnumbered orphan into a numbered canonical row (PR #662 AI review)', () => {
    const db = fresh();
    seedBeer(db, {
      untappd_id: 6625206, name: 'Juicy Trap #20', brewery: 'Piwne Podziemie / Beer Underground',
      style: 'NEIPA', abv: 6.5, rating_global: 3.9,
      normalized_name: 'juicy trap', normalized_brewery: 'piwne podziemie beer underground',
    });
    const orphan = seedBeer(db, {
      untappd_id: null, name: 'Juicy Trap', brewery: 'Piwne Podziemie Brewery',
      style: null, abv: null, rating_global: null,
      normalized_name: 'juicy trap', normalized_brewery: 'piwne podziemie',
    });
    upsertMatch(db, null, 'Juicy Trap', orphan, 1.0);
    expect(dedupeBreweryAliases(db, silentLog)).toEqual({ pairsMerged: 0, beersDeleted: 0 });
  });
});


describe('#665 Czech grades in alias deduplication', () => {
  test.each([
    ['Konrad 10°', { pairsMerged: 0, beersDeleted: 0 }, 2, [{ name: 'Konrad 12°', untappd_id: null }]],
    ['Konrad 12°', { pairsMerged: 1, beersDeleted: 1 }, 1, []],
  ])('canonical %s determines whether twelve is merged', (canonicalName, expected, count, orphanRows) => {
    const db = fresh();
    try {
      const insert = db.prepare(`INSERT INTO beers
        (untappd_id, brewery, name, style, normalized_name, normalized_brewery) VALUES (?, ?, ?, ?, ?, ?)`);
      insert.run(158057, 'Konrad / Konrad Brewery', canonicalName, 'Czech Lager', 'konrad', 'konrad konrad');
      const orphan = Number(insert.run(null, 'KONRAD Brewery', 'Konrad 12°', null, 'konrad', 'konrad').lastInsertRowid);
      expect(dedupeBreweryAliases(db, silentLog)).toEqual(expected);
      expect(db.prepare('SELECT COUNT(*) AS n FROM beers').get()).toEqual({ n: count });
      expect(db.prepare('SELECT name, untappd_id FROM beers WHERE id = ?').all(orphan))
        .toEqual(orphanRows);
    } finally { db.close(); }
  });
});

test('#611 preserves active and archived observations through this merge path', () => {
  const db = fresh();
  const target = seedBeer(db, { untappd_id: 1905189, name: 'Juicilicious', brewery: 'Piwne Podziemie / Beer Underground', normalized_name: 'juicilicious', normalized_brewery: 'piwne podziemie beer underground' });
  const source = seedBeer(db, { name: 'Juicilicious', brewery: 'Piwne Podziemie Brewery', normalized_name: 'juicilicious', normalized_brewery: 'piwne podziemie' });
  seedMergeHistory(db, source, target);
  expect(dedupeBreweryAliases(db, silentLog)).toEqual({ pairsMerged: 1, beersDeleted: 1 });
  expect(mergedHistoryRows(db)).toEqual([
    { telegram_id: 1, account_key: 'a', beer_id: target, last_seen_at: '2026-09-02T00:00:00Z', user_rating: 3 },
    { telegram_id: 1, account_key: 'b', beer_id: target, last_seen_at: '2026-09-02T00:00:00Z', user_rating: 0 },
    { telegram_id: 2, account_key: 'a', beer_id: target, last_seen_at: '2026-09-02T00:00:00Z', user_rating: 2 },
  ]);
  expect(db.prepare('SELECT account_key, beer_id FROM checkins').all()).toEqual([{ account_key: 'b', beer_id: target }]);
  expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(source)).toBe(undefined);
  db.close();
});

test('#664 dedupe refuses candidate-only LAB8 and preserves the orphan link', () => {
  const db = fresh();
  const canonical = seedBeer(db, { untappd_id: 100, name: 'LAB 8 Porter', brewery: 'Pracownia Piwa / Moersleutel',
    style: 'Porter', abv: 6, rating_global: 3.5, normalized_name: 'lab', normalized_brewery: 'pracownia piwa moersleutel' });
  const orphan = seedBeer(db, { untappd_id: null, name: 'LAB Porter', brewery: 'Pracownia Piwa',
    style: 'Porter', abv: 6, rating_global: null, normalized_name: 'lab', normalized_brewery: 'pracownia piwa' });
  upsertMatch(db, null, 'LAB Porter', orphan, 1);
  expect(dedupeBreweryAliases(db, silentLog)).toEqual({ pairsMerged: 0, beersDeleted: 0 });
  expect(db.prepare('SELECT id, name, untappd_id FROM beers ORDER BY id').all()).toEqual([
    { id: canonical, name: 'LAB 8 Porter', untappd_id: 100 }, { id: orphan, name: 'LAB Porter', untappd_id: null },
  ]);
  expect(getMatch(db, null, 'LAB Porter')?.untappd_beer_id).toBe(orphan);
  db.close();
});

describe('#1064 style families in alias deduplication', () => {
  test.each([
    ['Uwaga Stout', { pairsMerged: 0, beersDeleted: 0 }, 2],
    ['Uwaga Pils', { pairsMerged: 1, beersDeleted: 1 }, 1],
  ])('canonical %s determines whether the Pils orphan is merged', (canonicalName, expected, count) => {
    const db = fresh();
    try {
      const insert = db.prepare(`INSERT INTO beers
        (untappd_id, brewery, name, style, normalized_name, normalized_brewery) VALUES (?, ?, ?, ?, ?, ?)`);
      insert.run(4242, 'Uwaga Piwo / Uwaga Brewery', canonicalName, null, 'uwaga', 'uwaga piwo uwaga');
      insert.run(null, 'Uwaga Piwo Brewery', 'Uwaga Pils', null, 'uwaga', 'uwaga piwo');
      expect(dedupeBreweryAliases(db, silentLog)).toEqual(expected);
      expect(db.prepare('SELECT COUNT(*) AS n FROM beers').get()).toEqual({ n: count });
    } finally { db.close(); }
  });
});
