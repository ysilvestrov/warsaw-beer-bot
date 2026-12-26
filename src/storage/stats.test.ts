import { openDb } from './db';
import { migrate } from './schema';
import { upsertPub } from './pubs';
import { seedBeer } from './seed-beer.testing';
import { createSnapshot, insertTaps } from './snapshots';
import { collectStatus } from './stats';
import { setJobState } from './job_state';
import { recordMatchUsage } from './api_usage';
import { upsertMatch } from './match_links';
import {
  recordEnrichFailure, setEnrichFailureReview, retireEnrichFailure, markUnrescued,
} from './enrich_failures';
import { previousDate, warsawDateAndHour } from '../domain/warsaw-time';
import { cardAbv, cardText } from '../domain/card-text';
import { insertLegacyDisposition, closeLegacyDisposition } from './legacy-orphan-dispositions';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('active disposition is absent from live pending, relay and lock counts', () => {
  const db = fresh();
  const inactive = seedBeer(db, { untappd_id: null, name: 'Old Card', brewery: 'Old Brewery',
    style: null, abv: null, rating_global: null, normalized_name: 'old card', normalized_brewery: 'old brewery' });
  seedBeer(db, { untappd_id: null, name: 'Live Card', brewery: 'Live Brewery',
    style: null, abv: null, rating_global: null, normalized_name: 'live card', normalized_brewery: 'live brewery' });
  db.prepare(`INSERT INTO enrich_failures
    (beer_id, brewery, name, search_url, source_url, outcome, candidates_count,
     candidates_summary, fail_count, last_at, review_class, issue_number)
    VALUES (?, 'Old Brewery', 'Old Card', '', '', 'not_found', 0, '', 1,
      '2026-09-23T00:00:00Z', 'matcher_bug', 677)`).run(inactive);
  const episode = insertLegacyDisposition(db, {
    beerId: inactive, issueNumber: 677, cardBrewery: 'Old Brewery', cardName: 'Old Card', cardAbv: null,
    breweryText: cardText('Old Brewery'), nameText: cardText('Old Card'), abvKey: cardAbv(null),
    failureSourceUrl: '', reason: 'Identity unknown', evidenceUrl: 'https://example.com/evidence',
    operator: 'test', inactiveAt: '2026-09-23T00:00:00Z',
  });
  const now = new Date('2026-09-23T12:00:00Z');
  expect(collectStatus(db, now)).toMatchObject({ orphansPending: 1, orphansRelayQueue: 1, lockedRows: 0 });
  closeLegacyDisposition(db, episode, {
    reopenedAt: '2026-09-24T00:00:00Z', reopeningReason: 'New evidence',
    reopeningEvidenceUrl: 'https://example.com/new', reopeningOperator: 'test',
  });
  expect(collectStatus(db, now)).toMatchObject({ orphansPending: 2, orphansRelayQueue: 2, lockedRows: 1 });
  db.close();
});

function tap(beerRef: string) {
  return { tap_number: 1, beer_ref: beerRef, brewery_ref: null, abv: null, ibu: null, style: null, u_rating: null };
}

function seed() {
  const db = fresh();
  // beers: matched+rated, matched+no-rating, orphan
  seedBeer(db, { untappd_id: 100, name: 'A', brewery: 'X', style: null, abv: null, rating_global: 4.0, normalized_name: 'a', normalized_brewery: 'x' });
  seedBeer(db, { untappd_id: 101, name: 'B', brewery: 'X', style: null, abv: null, rating_global: null, normalized_name: 'b', normalized_brewery: 'x' });
  seedBeer(db, { untappd_id: null, name: 'C', brewery: 'X', style: null, abv: null, rating_global: null, normalized_name: 'c', normalized_brewery: 'x' });
  // #616: штампи звірки рейтингу — у вікні (20 днів), поза вікном (34 дні) і на сироті (не рахується).
  // 20 і 34 дні фіксують саме 30-денне вікно: і 7-денне, і 40-денне дадуть інше число.
  db.prepare("UPDATE beers SET rating_checked_at = '2026-05-15T00:00:00.000Z' WHERE untappd_id = 100").run();
  db.prepare("UPDATE beers SET rating_checked_at = '2026-05-01T00:00:00.000Z' WHERE untappd_id = 101").run();
  db.prepare("UPDATE beers SET rating_checked_at = '2026-06-03T00:00:00.000Z' WHERE name = 'C'").run();
  // users: one linked, one not
  db.prepare('INSERT INTO user_profiles (telegram_id, untappd_username) VALUES (?, ?)').run(1, 'bob');
  db.prepare('INSERT INTO user_profiles (telegram_id, untappd_username) VALUES (?, ?)').run(2, null);
  // pubs + snapshots
  const a = upsertPub(db, { slug: 'a', name: 'a', address: null, lat: null, lon: null, city: 'warszawa' });
  const b = upsertPub(db, { slug: 'b', name: 'b', address: null, lat: null, lon: null, city: 'warszawa' });
  const aOld = createSnapshot(db, a, '2026-06-01T12:00:00Z'); // >24h ago
  insertTaps(db, aOld, [tap('B1')]);                          // B1 seen in the past
  const aNew = createSnapshot(db, a, '2026-06-04T06:00:00Z'); // 6h ago, latest for a
  insertTaps(db, aNew, [tap('A1'), tap('A2')]);
  const bNew = createSnapshot(db, b, '2026-06-04T09:00:00Z'); // 3h ago, latest for b
  insertTaps(db, bNew, [tap('B1')]);                          // B1 again → NOT new
  return db;
}

test('collectStatus computes all metrics', () => {
  const db = seed();
  const m = collectStatus(db, new Date('2026-06-04T12:00:00Z'));
  expect(m).toEqual({
    lastScrapeHoursAgo: 3,
    pubsScraped24h: 2,
    beersTotal: 3,
    beersMatched: 2,
    orphansPending: 1,
    orphansRelayQueue: 1,   // orphan 'C' із seed() не має рядка в match_links
    // #421: seed() has no locked or unlocked rows, so all three read 0 here. The audit's
    // own behaviour is pinned by the dedicated test below, not by this shape assertion.
    lockedRows: 0,
    unlocked7d: 0,
    verdictsOutlived7d: 0,
    ratingsMissing: 1,
    ratingsChecked30d: 1,   // #616: лише злінкований рядок зі штампом, свіжішим за 30 днів
    snapshots: 3,
    taps: 4,
    dbSizeMb: null,
    usersTotal: 2,
    usersLinked: 1,
    onTapDistinct: 3, // A1, A2, B1 (latest snapshots of a and b)
    onTapPubs: 2,
    newOnTap24h: 2,   // A1, A2 (B1 also appears in the old snapshot → excluded)
    enrichMatched24h: 0,
    enrichFailures24h: 0,
    untappdSearchHealthy: true,
    extMatchRequests: 0,
    extMatchAnon: 0,
    extMatchBeers: 0,
    mcpMatchRequests: 0,
    mcpMatchBeers: 0,
    installsActive: 0,
    installMisses: 0,
    installEnrichLinks: 0,
    installRegistrations: 0,
    installRegistrationsRejected: 0,
    installsEnrichCapped: 0,
    // The factory's numbers have their own test (stats.factory.test.ts); no tap here has a link row.
    onTapBeers: 0, onTapOrphans: 0, freshPubs: 2, rowsLinked24h: null, rowsLinked7d: null,
    sealUnidentifiable: 0,
    sealUnidentifiableReobserved: 0,
    sealNotABeer: 0,
    sealNotABeer7d: 0,
    sealRetiredFalsified: 0,
    unrescuedRows: 0,
    unlockedUnadjudicated7d: 0,
  });
});

test('collectStatus with empty DB: null scrape, zero counts', () => {
  const db = fresh();
  const m = collectStatus(db, new Date('2026-06-04T12:00:00Z'));
  expect(m.lastScrapeHoursAgo).toBeNull();
  expect(m.snapshots).toBe(0);
  expect(m.onTapDistinct).toBe(0);
  expect(m.newOnTap24h).toBe(0);
  expect(m.dbSizeMb).toBeNull();
});

it('reports enrich health metrics', () => {
  const db = fresh();
  const { lastInsertRowid: beerId } = db.prepare(
    `INSERT INTO beers (untappd_id,name,brewery,normalized_name,normalized_brewery,untappd_lookup_at) VALUES (10,'A','B','a','b',?)`,
  ).run(new Date().toISOString());
  db.prepare(
    `INSERT INTO enrich_failures (beer_id,brewery,name,search_url,outcome,candidates_count,candidates_summary,fail_count,last_at) VALUES (?,'B','A','u','not_found',0,'',1,?)`,
  ).run(beerId, new Date().toISOString());
  setJobState(db, 'untappd_search_canary', JSON.stringify({ ok: true, at: new Date().toISOString() }));
  const m = collectStatus(db, new Date());
  expect(m.enrichMatched24h).toBe(1);
  expect(m.enrichFailures24h).toBe(1);
  expect(m.untappdSearchHealthy).toBe(true);
});

it.each(['garbage', 'null'])('a malformed canary %s reads as unhealthy and does not throw', (raw) => {
  const db = fresh();
  setJobState(db, 'untappd_search_canary', raw);
  expect(collectStatus(db, new Date()).untappdSearchHealthy).toBe(false);
});

it('orphansPending excludes retired orphans', () => {
  const db = fresh();
  const { lastInsertRowid: a } = db.prepare(
    `INSERT INTO beers (untappd_id,name,brewery,normalized_name,normalized_brewery) VALUES (NULL,'Alpha','Brew A','alpha','brew a')`,
  ).run();
  db.prepare(
    `INSERT INTO beers (untappd_id,name,brewery,normalized_name,normalized_brewery) VALUES (NULL,'Beta','Brew B','beta','brew b')`,
  ).run();
  db.prepare(
    `INSERT INTO enrich_failures
       (beer_id,brewery,name,search_url,outcome,candidates_count,candidates_summary,
        fail_count,last_at,source_url,review_class,retired_at)
     VALUES (?,'Brew A','Alpha','u','not_found',0,'',1,'2026-07-01T00:00:00Z','','parser_bug','2026-07-19T00:00:00Z')`,
  ).run(a);
  const m = collectStatus(db, new Date('2026-07-19T10:00:00Z'));
  expect(m.orphansPending).toBe(1);
});

test('collectStatus: extension /match metrics come from the previous Warsaw day', () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = new Date('2026-06-05T09:30:00Z');
  const yesterday = previousDate(warsawDateAndHour(now).date);
  recordMatchUsage(db, { date: yesterday, authed: false, beers: 3, channel: 'extension' });
  recordMatchUsage(db, { date: yesterday, authed: true, beers: 2, channel: 'extension' });
  // Same-day (today) row must NOT be counted.
  recordMatchUsage(db, { date: warsawDateAndHour(now).date, authed: false, beers: 99, channel: 'extension' });
  const m = collectStatus(db, now);
  expect(m.extMatchRequests).toBe(2);
  expect(m.extMatchAnon).toBe(1);
  expect(m.extMatchBeers).toBe(5);
});

test('collectStatus: MCP /match metrics are counted apart from the extension', () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = new Date('2026-06-05T09:30:00Z');
  const yesterday = previousDate(warsawDateAndHour(now).date);
  // Distinct, non-equal values everywhere: equal seeds would let the two channels' fields
  // be swapped without any test noticing.
  recordMatchUsage(db, { date: yesterday, authed: true, beers: 11, channel: 'extension' });
  recordMatchUsage(db, { date: yesterday, authed: true, beers: 23, channel: 'mcp' });
  recordMatchUsage(db, { date: yesterday, authed: true, beers: 23, channel: 'mcp' });
  // Today's row must NOT be counted, same as for the extension line.
  recordMatchUsage(db, { date: warsawDateAndHour(now).date, authed: true, beers: 99, channel: 'mcp' });

  const m = collectStatus(db, now);
  expect(m.extMatchRequests).toBe(1);
  expect(m.extMatchBeers).toBe(11);
  expect(m.mcpMatchRequests).toBe(2);
  expect(m.mcpMatchBeers).toBe(46);
});

it('orphansRelayQueue includes orphans not on a tap right now (with or without a match_links row), minus not_a_beer/retired', () => {
  const db = fresh();
  // 1) relay-orphan без лінка → рахується
  seedBeer(db, {
    name: 'Barrel Pie', brewery: 'The Bruery', style: null, abv: null, rating_global: null,
    normalized_name: 'barrel pie', normalized_brewery: 'the bruery',
  });
  // 1b) relay-orphan З лінком у match_links, який не досягає жодного крана ніде (retention
  // прибрала їх, або кран так і не з'явився) → теж рахується. Це саме та відмінність, яка
  // на проді підняла лічильник з 285 до 713 — без цього case тест лишається зеленим, навіть
  // якщо цей включний шлях зламано.
  const danglingLink = seedBeer(db, {
    name: 'Old Growler', brewery: 'Departed', style: null, abv: null, rating_global: null,
    normalized_name: 'old growler', normalized_brewery: 'departed',
  });
  upsertMatch(db, null, 'ref-no-tap-anywhere', danglingLink, 1.0);
  // 2) relay-orphan, протриажений як not_a_beer → НЕ рахується
  const notABeer = seedBeer(db, {
    name: 'Kelih Fino 545', brewery: 'Stoelzle', style: null, abv: null, rating_global: null,
    normalized_name: 'kelih fino 545', normalized_brewery: 'stoelzle',
  });
  recordEnrichFailure(db, {
    beer_id: notABeer, brewery: 'Stoelzle', name: 'Kelih Fino 545',
    search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 0, candidates_summary: '', at: '2026-06-04T11:00:00Z',
  });
  setEnrichFailureReview(db, notABeer, 'not_a_beer', null, '2026-06-04T11:30:00Z');
  // 3) orphan on a latest-snapshot tap (on-tap пул) → НЕ рахується в relay-пулі:
  // #486 зробив relay-предикат буквальним запереченням on-tap предиката, тож
  // рядок з лінком, що досягає крана на ОСТАННЬОМУ снапшоті паба, тепер належить
  // on-tap пулу, а не «нікому» — крон його й так бачить.
  const linked = seedBeer(db, {
    name: 'Clementine', brewery: 'Magic Road', style: null, abv: null, rating_global: null,
    normalized_name: 'clementine', normalized_brewery: 'magic road',
  });
  const ref = 'Magic Road Clementine';
  upsertMatch(db, null, ref, linked, 1.0);
  const linkedPub = upsertPub(db, {
    slug: 'linked-pub', name: 'Linked Pub', address: null, lat: null, lon: null, city: 'warszawa',
  });
  const linkedSnap = createSnapshot(db, linkedPub, '2026-06-04T10:00:00Z');
  insertTaps(db, linkedSnap, [tap(ref)]);

  const m = collectStatus(db, new Date('2026-06-04T12:00:00Z'));
  expect(m.orphansRelayQueue).toBe(2);
});

// #421. Red if the lock clause is folded into `orphanNotOnTapPredicate` itself
// instead of being appended at the two pool call sites. This metric counts the whole drain
// QUEUE, not the slice eligible to run right now — which is exactly why it already skips
// the backoff filter. Hiding locked rows here would make the backlog look like it shrank
// when it only went quiet, and the lock's own audit counter is what reports that number.
it('orphansRelayQueue still counts a row that is locked out of the pools', () => {
  const db = fresh();
  const locked = seedBeer(db, {
    name: 'Bitter Cost', brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: 'bitter cost', normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: locked, brewery: 'Mad Brew', name: 'Bitter Cost',
    search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 3, candidates_summary: '', at: '2026-06-04T11:00:00Z',
  });
  setEnrichFailureReview(db, locked, 'matcher_bug', 'alias gap', '2026-06-04T11:30:00Z', 347);

  const m = collectStatus(db, new Date('2026-06-04T12:00:00Z'));
  expect(m.orphansRelayQueue).toBe(1);
});

// #377 part B: the seal audit. Each number falsifies a different premise — see the
// StatusMetrics comment. Dropping the `b.untappd_lookup_at > ef.reviewed_at` clause
// makes the re-observed count equal the total and turns this red.
it('counts the seals, the re-observed subset and the falsified retirements', () => {
  const db = fresh();
  const seedOrphan = (name: string): number => seedBeer(db, {
    name, brewery: 'B', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'b',
  });
  const seedFailure = (id: number, at: string): void => recordEnrichFailure(db, {
    beer_id: id, brewery: 'B', name: 'n', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at,
  });

  // unidentifiable, looked up AFTER its verdict → re-observed
  const seen = seedOrphan('Seen');
  seedFailure(seen, '2026-08-01T00:00:00.000Z');
  setEnrichFailureReview(db, seen, 'unidentifiable', null, '2026-08-01T00:00:00.000Z');
  db.prepare('UPDATE beers SET untappd_lookup_at = ? WHERE id = ?')
    .run('2026-08-10T00:00:00.000Z', seen);

  // unidentifiable, last looked up BEFORE its verdict → counted in the total only
  const unseen = seedOrphan('Unseen');
  seedFailure(unseen, '2026-08-01T00:00:00.000Z');
  setEnrichFailureReview(db, unseen, 'unidentifiable', null, '2026-08-01T00:00:00.000Z');
  db.prepare('UPDATE beers SET untappd_lookup_at = ? WHERE id = ?')
    .run('2026-07-01T00:00:00.000Z', unseen);

  const freshMerch = seedOrphan('Surprise Box');
  seedFailure(freshMerch, '2026-08-14T00:00:00.000Z');
  setEnrichFailureReview(db, freshMerch, 'not_a_beer', null, '2026-08-14T00:00:00.000Z');

  const oldMerch = seedOrphan('T-shirt');
  seedFailure(oldMerch, '2026-06-01T00:00:00.000Z');
  setEnrichFailureReview(db, oldMerch, 'not_a_beer', null, '2026-06-01T00:00:00.000Z');

  // retired, yet the beer is still an orphan — falsified by its own existence
  const retired = seedOrphan('Retired');
  seedFailure(retired, '2026-07-01T00:00:00.000Z');
  setEnrichFailureReview(db, retired, 'matcher_bug', null, '2026-07-01T00:00:00.000Z');
  retireEnrichFailure(db, retired, 'fix shipped', '2026-07-02T00:00:00.000Z');

  const m = collectStatus(db, new Date('2026-08-15T12:00:00.000Z'));
  expect(m.sealUnidentifiable).toBe(2);
  expect(m.sealUnidentifiableReobserved).toBe(1);
  expect(m.sealNotABeer).toBe(2);
  expect(m.sealNotABeer7d).toBe(1);
  expect(m.sealRetiredFalsified).toBe(1);
});

// #421 audit. Red if any of the three counters is dropped or mis-scoped. Each falsifies a
// different premise: lockedRows is the quota the lock saves; unlocked7d at zero across a
// week in which issues closed means the mechanism is dead; verdictsOutlived7d near the
// unlock count means our fixes never cover the rows that motivated them.
it('counts locked rows, in-flight unlocks and verdicts outlived by their fix', () => {
  const db = fresh();
  const mk = (name: string) => seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  const fail = (id: number, name: string, at: string) => recordEnrichFailure(db, {
    beer_id: id, brewery: 'Mad Brew', name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 3, candidates_summary: '', at,
  });

  // 1) locked: actionable verdict, an issue, free retry not yet spent.
  const locked = mk('Bitter Cost');
  fail(locked, 'Bitter Cost', '2026-08-10T00:00:00Z');
  setEnrichFailureReview(db, locked, 'matcher_bug', 'alias gap', '2026-08-10T01:00:00Z', 347);

  // 2) unlocked and still in flight: beat 1 fired, beat 2 has not.
  const inFlight = mk('Charred Memory');
  fail(inFlight, 'Charred Memory', '2026-08-14T00:00:00Z');
  setEnrichFailureReview(db, inFlight, 'parser_bug', 'split', '2026-08-14T01:00:00Z', 376);
  db.prepare('UPDATE enrich_failures SET unlocked_at = ? WHERE beer_id = ?')
    .run('2026-08-14T02:00:00Z', inFlight);

  // 3) verdict outlived its fix: beat 2 cleared the class, issue_number is the residue.
  const outlived = mk('Siesta');
  fail(outlived, 'Siesta', '2026-08-15T00:00:00Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 254 WHERE beer_id = ?').run(outlived);

  // 4) a verdict with no issue is not locked — nothing could ever unlock it.
  const legacy = mk('Legacy Row');
  fail(legacy, 'Legacy Row', '2026-08-10T00:00:00Z');
  setEnrichFailureReview(db, legacy, 'matcher_bug', 'no issue', '2026-08-10T01:00:00Z', null);

  const m = collectStatus(db, new Date('2026-08-16T12:00:00Z'));
  expect(m.lockedRows).toBe(1);
  expect(m.unlocked7d).toBe(1);
  expect(m.verdictsOutlived7d).toBe(1);
});

// #421. Red if `retired_at IS NULL` is dropped from the lockedRows metric. A retired row
// keeps its review_class for audit, but it is held out of the pools by retired_at, not by
// the lock — counting it as lock-saved quota overstates what the lock buys and hides the
// retired-orphan debt that sealRetiredFalsified exists to report.
it('lockedRows does not count a retired row that kept its actionable verdict', () => {
  const db = fresh();
  const id = seedBeer(db, {
    untappd_id: null, name: 'Bitter Cost', brewery: 'Mad Brew',
    style: null, abv: null, rating_global: null,
    normalized_name: 'bitter cost', normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: id, brewery: 'Mad Brew', name: 'Bitter Cost', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 3, candidates_summary: '', at: '2026-08-10T00:00:00Z',
  });
  setEnrichFailureReview(db, id, 'matcher_bug', 'alias gap', '2026-08-10T01:00:00Z', 347);
  expect(retireEnrichFailure(db, id, 'resolved by a shipped fix', '2026-08-11T00:00:00Z')).toBe(true);

  expect(collectStatus(db, new Date('2026-08-16T12:00:00Z')).lockedRows).toBe(0);
});

// #558. `unrescuedRows` makes the marker visible.
//
// Review finding #2 (2026-09-02): `unlockedUnadjudicated7d` was replaced — the
// `unlocked_at`-keyed version read ~0 by construction (beat 2 nulls `unlocked_at` on the
// row's very next failure, hours before the digest ever reads it). The new query reuses
// `verdictsOutlived7d`'s residue (beat 2 clears `review_class` but leaves `issue_number`,
// which survives the full week) restricted to rows nobody has since adjudicated
// (`unrescued_at IS NULL`). Row 1: beat 2 already fired, still unadjudicated, recent — the
// rule being skipped, counts as debt. Row 2: same beat-2 shape, but adjudicated
// (`unrescued_at` set) — debt paid, excluded. Row 3 is still locked (a live verdict, not
// beat-2 residue) — excluded regardless of `unrescued_at`, same exclusion `verdictsOutlived7d`
// itself relies on.
it('counts unrescued rows, and settled verdicts nobody adjudicated', () => {
  const db = fresh();
  const mk = (name: string) => seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  const fail = (id: number, name: string, at: string) => recordEnrichFailure(db, {
    beer_id: id, brewery: 'Mad Brew', name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 3, candidates_summary: '', at,
  });

  // 1) beat-2 residue, unadjudicated, recent -> debt.
  const debt = mk('Debt Row');
  fail(debt, 'Debt Row', '2026-08-15T00:00:00Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 558 WHERE beer_id = ?').run(debt);

  // 2) same shape, but adjudicated -> debt paid.
  const paid = mk('Paid Row');
  fail(paid, 'Paid Row', '2026-08-15T00:00:00Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 558 WHERE beer_id = ?').run(paid);
  markUnrescued(db, paid, 558, '2026-08-15T01:00:00Z');

  // 3) still locked (a live verdict) -> not beat-2 residue at all.
  const locked = mk('Locked Row');
  fail(locked, 'Locked Row', '2026-08-10T00:00:00Z');
  setEnrichFailureReview(db, locked, 'matcher_bug', 'note', '2026-08-10T01:00:00Z', 558);

  // 4) beat-2 residue with NO owning issue — a plain untriaged orphan, not a skipped
  // adjudication. Covers `issue_number IS NOT NULL`, which every other row here satisfies.
  const ownerless = mk('Ownerless Row');
  fail(ownerless, 'Ownerless Row', '2026-08-15T00:00:00Z');

  // 5) beat-2 residue, unadjudicated, recent — but already retired. Covers `retired_at IS NULL`
  // (AI review finding 2, PR #575). The state is unreachable through the normal flow, since
  // retireEnrichFailure preserves review_class and both pools exclude retired rows; the clause
  // and this row exist so a future path that did clear a retired row's verdict cannot silently
  // report it as unpaid debt.
  const retired = mk('Retired Row');
  fail(retired, 'Retired Row', '2026-08-15T00:00:00Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 558 WHERE beer_id = ?').run(retired);
  expect(retireEnrichFailure(db, retired, 'fix shipped', '2026-08-15T02:00:00Z')).toBe(true);
  db.prepare('UPDATE enrich_failures SET review_class = NULL WHERE beer_id = ?').run(retired);
  // The beer is matched, so this row does not also register as retire-debt in
  // sealRetiredFalsified (which counts retired rows that are STILL orphans). The
  // unlockedUnadjudicated7d query never joins `beers`, so the retired clause is exercised
  // either way — this only keeps the two watchdogs' assertions independent.
  db.prepare('UPDATE beers SET untappd_id = 999558 WHERE id = ?').run(retired);

  const m = collectStatus(db, new Date('2026-08-16T12:00:00Z'));
  expect(m.unrescuedRows).toBe(1);
  expect(m.unlockedUnadjudicated7d).toBe(1);
  expect(m.sealRetiredFalsified).toBe(0);        // новий стан НЕ протікає в сторожа retire
});

// 7-day boundary test (review finding #2): the query is `last_at >= cutoff7d`, inclusive.
// A row exactly ON the cutoff instant must still count; one second earlier must not.
it('unlockedUnadjudicated7d respects the 7-day boundary (>=, not >)', () => {
  const db = fresh();
  const mk = (name: string) => seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  const fail = (id: number, name: string, at: string) => recordEnrichFailure(db, {
    beer_id: id, brewery: 'Mad Brew', name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 3, candidates_summary: '', at,
  });

  const onCutoff = mk('On Cutoff');
  fail(onCutoff, 'On Cutoff', '2026-08-09T12:00:00.000Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 558 WHERE beer_id = ?').run(onCutoff);

  const justBefore = mk('Just Before');
  fail(justBefore, 'Just Before', '2026-08-09T11:59:59.000Z');
  db.prepare('UPDATE enrich_failures SET issue_number = 558 WHERE beer_id = ?').run(justBefore);

  // now = 2026-08-16T12:00:00.000Z -> cutoff7d = 2026-08-09T12:00:00.000Z exactly.
  const m = collectStatus(db, new Date('2026-08-16T12:00:00.000Z'));
  expect(m.unlockedUnadjudicated7d).toBe(1);
});
