import { Hono } from 'hono';
import pino from 'pino';
import { openDb } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { findBeerByNormalized, getBeer, mergeIntoCanonical } from '../../storage/beers';
import { seedBeer } from '../../storage/seed-beer.testing';
import { recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { normalizeName, normalizeBrewery, cleanSearchQuery } from '../../domain/normalize';
import { cardAbv, cardText } from '../../domain/card-text';
import { insertLegacyDisposition, closeLegacyDisposition } from '../../storage/legacy-orphan-dispositions';
import { enrichRoute } from './enrich';
import { setJobState } from '../../storage/job_state';
import { warsawDateAndHour } from '../../domain/warsaw-time';
import type { HydratedBeer } from '../../sources/untappd/search';
import { buildSearchUrl } from '../../sources/untappd/search';
import type { ApiDeps, ApiEnv, Principal } from '../types';
import {
  BEER_TEXT_LIMIT_CHARS,
  ENRICH_CANDIDATES_BODY_LIMIT_BYTES,
  ENRICH_HTML_LIMIT_CHARS,
  ENRICH_RESULT_BODY_LIMIT_BYTES,
  PAGE_URL_LIMIT_CHARS,
} from '../middleware/payload-limit';

function setup(depsOverride?: Partial<ApiDeps>) {
  const db = openDb(':memory:');
  migrate(db);
  const warn = vi.fn();
  const info = vi.fn();
  const log = { ...pino({ level: 'silent' }), warn, info } as never;
  const app = new Hono<ApiEnv>();
  enrichRoute(app, { db, env: {} as never, log, ...depsOverride });
  return { db, app, warn, info };
}

// #923: the same route with a principal set, as authMiddleware({ allowInstall }) leaves it.
function setupAs(principal: Principal, depsOverride?: Partial<ApiDeps>) {
  const db = openDb(':memory:');
  migrate(db);
  const warn = vi.fn();
  const log = { ...pino({ level: 'silent' }), warn, info: vi.fn() } as never;
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    if (principal.kind === 'user') c.set('telegramId', principal.telegramId);
    await next();
  });
  enrichRoute(app, { db, env: {} as never, log, ...depsOverride });
  if (principal.kind === 'install') {
    db.prepare(`INSERT INTO extension_installs (install_id, token_hash, created_at, last_seen_date)
                VALUES (?, 'h', '2026-10-30T00:00:00.000Z', '2026-10-30')`).run(principal.installId);
  }
  return { db, app, warn };
}

const INSTALL: Principal = { kind: 'install', installId: 'i-1', lastSeenDate: '2026-10-30', extVersion: '1' };
const USER: Principal = { kind: 'user', telegramId: 1 };
const beersSnapshot = (db: ReturnType<typeof setup>['db']) => db.prepare('SELECT * FROM beers ORDER BY id').all();

function post(app: Hono<ApiEnv>, path: string, body: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// #614: картка Flasker з аліасом на канонічний рядок — стан після першого злиття петлі.
const BLACK_BEAN_CARD = { brewery: 'VARVAR', name: 'BLACK BEAN IS', abv: 11 };
const FLASKER_PAGE = 'https://flasker.pl/pl/p/VARVAR-BLACK-BEAN-IS-11-0.33l/1234';

function aliasedBlackBean(db: ReturnType<typeof setup>['db'], source: 'search' | 'checkin' = 'checkin') {
  const canonical = seedBeer(db, {
    untappd_id: 3548624, untappd_id_source: source, name: 'Black Bean', brewery: 'Varvar Brew',
    style: 'Stout', abv: 11, rating_global: 4.14,
    normalized_name: normalizeName('Black Bean'), normalized_brewery: normalizeBrewery('Varvar Brew'),
  });
  const orphan = seedBeer(db, {
    name: BLACK_BEAN_CARD.name, brewery: BLACK_BEAN_CARD.brewery, style: null, abv: 11, rating_global: null,
    normalized_name: normalizeName(BLACK_BEAN_CARD.name), normalized_brewery: normalizeBrewery(BLACK_BEAN_CARD.brewery),
  });
  mergeIntoCanonical(db, orphan, canonical, '2026-09-14T12:00:00Z', BLACK_BEAN_CARD);
  // Передумова: аліас записано — інакше тести нижче нічого не доводять.
  expect(db.prepare('SELECT COUNT(*) AS n FROM beer_aliases').get()).toEqual({ n: 1 });
  return canonical;
}

const beerCount = (db: ReturnType<typeof setup>['db']) =>
  (db.prepare('SELECT COUNT(*) AS n FROM beers').get() as { n: number }).n;

test('sealed old card never writes through either enrich route; ABV-corrected card remains eligible', async () => {
  const { db, app } = setup();
  const card = { brewery: 'De Cam', name: 'Abrikoos 2018', abv: 6 };
  const old = seedBeer(db, {
    untappd_id: null, ...card, style: null, rating_global: null,
    normalized_brewery: normalizeBrewery(card.brewery), normalized_name: normalizeName(card.name),
  });
  recordEnrichFailure(db, {
    beer_id: old, brewery: card.brewery, name: card.name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-09-23T00:00:00Z',
  });
  db.prepare(`UPDATE enrich_failures SET issue_number = 677 WHERE beer_id = ?`).run(old);
  const episode = insertLegacyDisposition(db, {
    beerId: old, issueNumber: 677, cardBrewery: card.brewery, cardName: card.name, cardAbv: card.abv,
    breweryText: cardText(card.brewery), nameText: cardText(card.name), abvKey: cardAbv(card.abv),
    failureSourceUrl: '', reason: 'Identity unknown', evidenceUrl: 'https://example.com/evidence',
    operator: 'test', inactiveAt: '2026-09-23T00:00:00Z',
  });
  const before = {
    beerCount: beerCount(db),
    beer: getBeer(db, old),
    failure: db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(old),
  };
  expect((await (await post(app, '/enrich/candidates', { beers: [card] })).json()).candidates[0])
    .toMatchObject({ brewery: card.brewery, name: card.name, eligible: false });
  expect((await (await post(app, '/enrich/candidates', { beers: [card] })).json()).candidates[0].linked)
    .toBeUndefined();
  expect(await (await post(app, '/enrich/result', {
    ...card, bid: 3615616, algolia: { hits: [] }, pageUrl: 'https://flasker.com.ua/',
  })).json()).toEqual({ status: 'not_found' });
  expect(beerCount(db)).toBe(before.beerCount);
  expect(getBeer(db, old)).toEqual(before.beer);
  expect(db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(old)).toEqual(before.failure);
  db.prepare('UPDATE enrich_failures SET review_class = NULL WHERE beer_id = ?').run(old);
  expect((await (await post(app, '/enrich/candidates', { beers: [card] })).json()).candidates[0].eligible)
    .toBe(false);
  const corrected = { ...card, abv: 7 };
  expect((await (await post(app, '/enrich/candidates', { beers: [corrected] })).json()).candidates[0].eligible)
    .toBe(true);
  expect(beerCount(db)).toBe(before.beerCount + 1);
  const correctedId = (db.prepare('SELECT id FROM beers WHERE id != ?').get(old) as { id: number }).id;
  expect(await (await post(app, '/enrich/result', {
    ...corrected, algolia: { hits: [] }, pageUrl: 'https://flasker.com.ua/corrected',
  })).json()).toEqual({ status: 'not_found' });
  expect(db.prepare('SELECT source_url FROM enrich_failures WHERE beer_id = ?').get(correctedId))
    .toEqual({ source_url: 'https://flasker.com.ua/corrected' });
  expect(getBeer(db, old)).toEqual(before.beer);
  closeLegacyDisposition(db, episode, {
    reopenedAt: '2026-09-24T00:00:00Z', reopeningReason: 'New evidence',
    reopeningEvidenceUrl: 'https://example.com/new', reopeningOperator: 'test',
  });
  expect((await (await post(app, '/enrich/candidates', { beers: [card] })).json()).candidates[0].eligible)
    .toBe(true);
  db.close();
});

describe('POST /enrich/candidates', () => {
  it('rejects a raw body over the route byte limit', async () => {
    const { app, warn } = setup();
    const body = `{"padding":"${'x'.repeat(ENRICH_CANDIDATES_BODY_LIMIT_BYTES)}"}`;
    const res = await app.request('/enrich/candidates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      body,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(warn.mock.calls[0]?.[0]).toEqual({
      method: 'POST', path: '/enrich/candidates', rejectionLayer: 'route',
      limit: ENRICH_CANDIDATES_BODY_LIMIT_BYTES, limitUnit: 'bytes',
      contentLength: body.length, auth: 'anonymous',
    });
  });

  it('rejects a brewery over the per-field character limit', async () => {
    const { app, warn } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'b'.repeat(BEER_TEXT_LIMIT_CHARS + 1), name: 'Beer' }],
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      rejectionLayer: 'schema', limit: BEER_TEXT_LIMIT_CHARS,
      limitUnit: 'characters', fieldPath: 'beers.0.brewery', auth: 'anonymous',
    });
  });

  it('registers a new beer as an orphan and marks it eligible', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'PINTA', name: 'Atak Chmielu' }],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates[0]).toMatchObject({ brewery: 'PINTA', name: 'Atak Chmielu', eligible: true });
    expect(body.candidates[0].algolia).toMatchObject({
      appId: '9WBO4RQ3HO',
      searchKey: '1d347324d67ec472bb7132c66aead485',
      indexName: 'beer',
      query: 'PINTA Atak Chmielu',
      hitsPerPage: 15,
    });

    const row = findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Atak Chmielu'));
    expect(row).not.toBeNull();
    expect(row!.untappd_id).toBeNull();
  });

  it('is not eligible when the beer already has an untappd_id', async () => {
    const { db, app } = setup();
    seedBeer(db, {
      untappd_id: 42, name: 'Atak Chmielu', brewery: 'PINTA', style: null, abv: null, rating_global: 3.9,
      normalized_name: normalizeName('Atak Chmielu'), normalized_brewery: normalizeBrewery('PINTA'),
    });
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'PINTA', name: 'Atak Chmielu' }] });
    const body = await res.json();
    expect(body.candidates[0].eligible).toBe(false);
    expect(body.candidates[0].linked).toBe(true);
  });

  it('is not eligible when recently searched (backoff active)', async () => {
    const { db, app } = setup();
    const id = seedBeer(db, {
      untappd_id: null, name: 'Foo', brewery: 'Bar', style: null, abv: null, rating_global: null,
      normalized_name: normalizeName('Foo'), normalized_brewery: normalizeBrewery('Bar'),
    });
    const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
    db.prepare('UPDATE beers SET untappd_lookup_at = ?, untappd_lookup_count = 1 WHERE id = ?').run(oneHourAgo, id);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'Bar', name: 'Foo' }] });
    const body = await res.json();
    expect(body.candidates[0].eligible).toBe(false);
    expect(body.candidates[0].linked).toBeUndefined();
  });

  // #421. Red if someone adds the fix-keyed lock here for symmetry with the enrich pools.
  // This search runs in the USER's Untappd session (#89) and costs none of the quota the
  // lock protects; a locked row may still be found by a client the matcher cannot reach.
  // The asymmetry is deliberate, so it needs an assertion or it will be "fixed" later.
  it('stays eligible for the extension while locked out of the server pools', async () => {
    const { db, app } = setup();
    const id = seedBeer(db, {
      untappd_id: null, name: 'Bitter Cost', brewery: 'Mad Brew',
      style: null, abv: null, rating_global: null,
      normalized_name: normalizeName('Bitter Cost'),
      normalized_brewery: normalizeBrewery('Mad Brew'),
    });
    recordEnrichFailure(db, {
      beer_id: id, brewery: 'Mad Brew', name: 'Bitter Cost',
      search_url: '', source_url: '', outcome: 'not_found',
      candidates_count: 3, candidates_summary: '', at: '2026-08-01T00:00:00Z',
    });
    expect(setEnrichFailureReview(db, id, 'matcher_bug', 'alias gap', '2026-08-01T01:00:00Z', 347))
      .toBe('written');

    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'Mad Brew', name: 'Bitter Cost' }] });
    const body = await res.json();
    expect(body.candidates[0].eligible).toBe(true);
  });

  it('is not eligible when triaged as not_a_beer', async () => {
    const { db, app } = setup();
    const id = seedBeer(db, {
      untappd_id: null, name: 'Never', brewery: 'Hopeless', style: null, abv: null, rating_global: null,
      normalized_name: normalizeName('Never'), normalized_brewery: normalizeBrewery('Hopeless'),
    });
    recordEnrichFailure(db, {
      beer_id: id, brewery: 'Hopeless', name: 'Never',
      search_url: '', source_url: '', outcome: 'not_found',
      candidates_count: 0, candidates_summary: '', at: new Date().toISOString(),
    });
    setEnrichFailureReview(db, id, 'not_a_beer', null, new Date().toISOString());
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'Hopeless', name: 'Never' }] });
    const body = await res.json();
    expect(body.candidates[0].eligible).toBe(false);
  });

  it('candidate Algolia query strips collab junk and both collab breweries (#117)', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'Omnipollo collab/ Trillium Brewing Company', name: 'Kanelbullar' }],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const query = body.candidates[0].algolia.query as string;
    expect(query).toBe('Omnipollo Trillium Kanelbullar');
    expect(query.toLowerCase()).not.toContain('collab');
  });

  it('400 on an empty beer list', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', { beers: [] });
    expect(res.status).toBe(400);
  });

  // --- #369: relayed shop facts ---------------------------------------------

  it('persists a relayed abv and style on a newly created orphan', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'AleBrowar', name: 'KWAS CHLEBOWY JASNY', abv: 0, style: 'Kwas Chlebowy' }],
    });
    expect(res.status).toBe(200);
    const row = findBeerByNormalized(db, normalizeBrewery('AleBrowar'), normalizeName('KWAS CHLEBOWY JASNY'))!;
    expect(row.abv).toBe(0); // 0.0% must survive — it is the #322 disambiguator
    expect(row.style).toBe('Kwas Chlebowy');
  });

  it('backfills an existing orphan that had no abv, and re-arms its backoff', async () => {
    const { db, app } = setup();
    await post(app, '/enrich/candidates', { beers: [{ brewery: 'AleBrowar', name: 'KWAS CHLEBOWY JASNY' }] });
    const before = findBeerByNormalized(db, normalizeBrewery('AleBrowar'), normalizeName('KWAS CHLEBOWY JASNY'))!;
    db.prepare('UPDATE beers SET untappd_lookup_at = ?, untappd_lookup_count = 3 WHERE id = ?')
      .run(new Date().toISOString(), before.id);

    await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'AleBrowar', name: 'KWAS CHLEBOWY JASNY', abv: 0 }],
    });

    const after = getBeer(db, before.id)!;
    expect(after.abv).toBe(0);
    expect(after.untappd_lookup_count).toBe(0);
    expect(after.untappd_lookup_at).toBeNull();
  });

  it('does not re-arm on a style-only gain', async () => {
    const { db, app } = setup();
    await post(app, '/enrich/candidates', { beers: [{ brewery: 'PINTA', name: 'Atak Chmielu', abv: 6.1 }] });
    const before = findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Atak Chmielu'))!;
    db.prepare('UPDATE beers SET untappd_lookup_count = 2 WHERE id = ?').run(before.id);

    await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'PINTA', name: 'Atak Chmielu', abv: 6.1, style: 'IPA' }],
    });

    const after = getBeer(db, before.id)!;
    expect(after.style).toBe('IPA');
    expect(after.untappd_lookup_count).toBe(2);
  });

  it('drops an out-of-range abv instead of rejecting the whole batch', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [
        { brewery: 'PINTA', name: 'Bad Abv', abv: 9999 },
        { brewery: 'PINTA', name: 'Good Abv', abv: 5.2 },
      ],
    });
    expect(res.status).toBe(200);
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Bad Abv'))!.abv).toBeNull();
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Good Abv'))!.abv).toBe(5.2);
  });

  it('still accepts an old-shape body with no abv or style', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'PINTA', name: 'Atak Chmielu' }] });
    expect(res.status).toBe(200);
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Atak Chmielu'))!.abv).toBeNull();
  });

  it('rejects a style over the per-field character limit', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'PINTA', name: 'Atak Chmielu', style: 's'.repeat(BEER_TEXT_LIMIT_CHARS + 1) }],
    });
    expect(res.status).toBe(413);
  });

  // --- #384: a shop-published bid that contradicts the stored link ----------------
  //
  // Without this, a wrongly-linked row is never offered as a candidate and the repair
  // path in /enrich/result is unreachable. The gate here must agree exactly with the
  // one there — same refusesBidOverride helper — so a link that would be refused is
  // never offered in the first place.

  function linkedRow(db: ReturnType<typeof setup>['db'], untappd_id: number, source?: string) {
    return seedBeer(db, {
      untappd_id, name: 'Tomatol Bulgogi', brewery: 'Mad Brew',
      style: null, abv: null, rating_global: 3.7,
      normalized_name: normalizeName('Tomatol Bulgogi'),
      normalized_brewery: normalizeBrewery('Mad Brew'),
      ...(source ? { untappd_id_source: source as 'search' } : {}),
    });
  }

  const candidatesForMadBrew = (app: Hono<ApiEnv>, bid?: number) =>
    post(app, '/enrich/candidates', {
      beers: [{ brewery: 'Mad Brew', name: 'Tomatol Bulgogi', ...(bid !== undefined ? { bid } : {}) }],
    });

  it('is eligible when a published bid contradicts a link we guessed ourselves', async () => {
    const { db, app } = setup();
    linkedRow(db, 6708599, 'search');
    const body = await (await candidatesForMadBrew(app, 6648348)).json();
    expect(body.candidates[0].eligible).toBe(true);
  });

  it.each(['curated', 'checkin'])(
    'is not eligible when the stored link is %s — the same links /enrich/result refuses',
    async (source) => {
      const { db, app } = setup();
      linkedRow(db, 6708599, source);
      const body = await (await candidatesForMadBrew(app, 6648348)).json();
      expect(body.candidates[0].eligible).toBe(false);
      expect(body.candidates[0].linked).toBeUndefined();
    },
  );

  it('is eligible when the stored link predates provenance stamping (NULL source)', async () => {
    const { db, app } = setup();
    linkedRow(db, 6708599);
    const body = await (await candidatesForMadBrew(app, 6648348)).json();
    expect(body.candidates[0].eligible).toBe(true);
  });

  it('is not eligible when the published bid agrees with the stored link', async () => {
    const { db, app } = setup();
    linkedRow(db, 6708599, 'search');
    const body = await (await candidatesForMadBrew(app, 6708599)).json();
    expect(body.candidates[0].eligible).toBe(false);
    expect(body.candidates[0].linked).toBe(true);
  });

  it('is not eligible for a linked row when the shop publishes no bid', async () => {
    const { db, app } = setup();
    linkedRow(db, 6708599, 'search');
    const body = await (await candidatesForMadBrew(app)).json();
    expect(body.candidates[0].eligible).toBe(false);
    expect(body.candidates[0].linked).toBe(true);
  });

  it('#614 answers a card with an alias with its canonical row and mints no orphan', async () => {
    const { db, app } = setup();
    aliasedBlackBean(db);
    const body = await (await post(app, '/enrich/candidates', { beers: [BLACK_BEAN_CARD] })).json();
    expect(body.candidates[0].eligible).toBe(false);
    // Сирота з текстом картки підмінила б аліас у /match (проба periph-e2e, кроки 5–6).
    expect(beerCount(db)).toBe(1);
  });

  it('#614 a card whose ABV differs from the alias key still gets its own orphan', async () => {
    const { db, app } = setup();
    aliasedBlackBean(db);
    const body = await (await post(app, '/enrich/candidates', { beers: [{ ...BLACK_BEAN_CARD, abv: 9.5 }] })).json();
    expect(body.candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it('#614 a card with an alias is answered by the alias even when an orphan of its pair is spelled differently', async () => {
    const { db, app } = setup();
    aliasedBlackBean(db);
    seedBeer(db, {
      name: 'Black Bean IS', brewery: 'Browar Varvar', style: null, abv: 11, rating_global: null,
      normalized_name: normalizeName('Black Bean IS'), normalized_brewery: normalizeBrewery('Browar Varvar'),
    });
    const body = await (await post(app, '/enrich/candidates', { beers: [BLACK_BEAN_CARD] })).json();
    // Рев'ю 11, R3: /match відповідає аліасом першим, тож і /enrich/* бере аліас раніше за пару; сирота пари — крону.
    expect(body.candidates[0].eligible).toBe(false);
    expect(beerCount(db)).toBe(2);
  });

  it('#614 a contradicting bid on an alias is eligible even when the canonical link is a check-in', async () => {
    const { db, app } = setup();
    aliasedBlackBean(db, 'checkin');
    const body = await (await post(app, '/enrich/candidates', { beers: [{ ...BLACK_BEAN_CARD, bid: 5555 }] })).json();
    // Суперечність стосується аліасу, а не провенансу канонічного рядка; сироти все одно немає.
    expect(body.candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(1);
  });

  // The backoff still gates a contradicted link — for rows that have a recorded lookup
  // attempt. A bid /enrich/result rejects records nothing, so that path is bounded by the
  // extension's badge cache instead; see the route comment.
  it('still applies the lookup backoff to a contradicted link', async () => {
    const { db, app } = setup();
    const id = linkedRow(db, 6708599, 'search');
    db.prepare('UPDATE beers SET untappd_lookup_at = ?, untappd_lookup_count = 1 WHERE id = ?')
      .run(new Date(Date.now() - 3600_000).toISOString(), id);
    const body = await (await candidatesForMadBrew(app, 6648348)).json();
    expect(body.candidates[0].eligible).toBe(false);
    expect(body.candidates[0].linked).toBeUndefined();
  });

  it('still applies the not_a_beer triage veto to a contradicted link', async () => {
    const { db, app } = setup();
    const id = linkedRow(db, 6708599, 'search');
    recordEnrichFailure(db, {
      beer_id: id, brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      search_url: '', source_url: '', outcome: 'not_found',
      candidates_count: 0, candidates_summary: '', at: new Date().toISOString(),
    });
    setEnrichFailureReview(db, id, 'not_a_beer', null, new Date().toISOString());
    const body = await (await candidatesForMadBrew(app, 6648348)).json();
    expect(body.candidates[0].eligible).toBe(false);
  });

  it('rejects a non-positive bid rather than treating it as a contradiction', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'Mad Brew', name: 'Tomatol Bulgogi', bid: 0 }],
    });
    expect(res.status).toBe(400);
  });

  // #391: the relay half of the #382 ladder. `algolia` must keep carrying today's
  // (wide) query — a published 0.13.0 client executes that field and nothing else.
  it('carries the narrow rung as algoliaNarrow for a two-rung (Cyrillic) pair', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'CITADEL', name: 'Томатка' }],
    });
    const body = await res.json();
    expect(body.candidates[0].algolia.query).toBe('CITADEL');
    expect(body.candidates[0].algoliaNarrow).toMatchObject({
      appId: '9WBO4RQ3HO',
      searchKey: '1d347324d67ec472bb7132c66aead485',
      indexName: 'beer',
      query: 'CITADEL Томатка',
      hitsPerPage: 15,
    });
  });

  it('omits algoliaNarrow when both rungs agree (all-Latin pair)', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'PINTA', name: 'Atak Chmielu' }],
    });
    const body = await res.json();
    expect(body.candidates[0].algolia.query).toBe('PINTA Atak Chmielu');
    expect(Object.keys(body.candidates[0])).not.toContain('algoliaNarrow');
  });

  it('keeps algolia byte-identical to cleanSearchQuery for a two-rung pair', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'Гонір', name: 'Квас / Kvass' }],
    });
    const body = await res.json();
    expect(body.candidates[0].algolia.query).toBe(cleanSearchQuery('Гонір', 'Квас / Kvass'));
  });

  it('keeps a 200-beer payload with abv and style inside the route byte limit', () => {
    const beers = Array.from({ length: 200 }, (_, i) => ({
      brewery: 'Browar Stu Mostow Wroclaw',
      name: `Salamander Imperial Baltic Porter Batch ${i}`,
      abv: 12.5,
      style: 'Baltic Porter - Imperial',
    }));
    const bytes = Buffer.byteLength(JSON.stringify({ beers }), 'utf8');
    expect(bytes).toBeLessThan(ENRICH_CANDIDATES_BODY_LIMIT_BYTES);
  });
});

// Minimal Untappd search markup parseSearchPage understands (mirrors untappd-lookup.test).
function searchHtml(
  items: Array<{ bid: number; name: string; brewery: string; rating?: string }>,
): string {
  const cards = items
    .map(
      (it) => `
      <div class="beer-item"><div class="beer-details">
        <p class="name"><a href="/b/x/${it.bid}">${it.name}</a></p>
        <p class="brewery"><a>${it.brewery}</a></p>
        <p class="style">IPA</p>
      </div><div class="details beer">
        <p class="abv">5% ABV</p>
        <div class="rating"><div class="caps" data-rating="${it.rating ?? '3.5'}"></div></div>
      </div></div>`,
    )
    .join('');
  return `<html><body>${cards}</body></html>`;
}

describe('POST /enrich/result', () => {
  it('rejects a raw body over the route byte limit', async () => {
    const { app, warn } = setup();
    const body = `{"padding":"${'x'.repeat(ENRICH_RESULT_BODY_LIMIT_BYTES)}"}`;
    const res = await app.request('/enrich/result', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      path: '/enrich/result', rejectionLayer: 'route',
      limit: ENRICH_RESULT_BODY_LIMIT_BYTES, limitUnit: 'bytes', auth: 'anonymous',
    });
  });

  it.each([
    ['html', ENRICH_HTML_LIMIT_CHARS, { brewery: 'B', name: 'N', html: 'x'.repeat(ENRICH_HTML_LIMIT_CHARS + 1) }],
    ['pageUrl', PAGE_URL_LIMIT_CHARS, { brewery: 'B', name: 'N', algolia: {}, pageUrl: 'x'.repeat(PAGE_URL_LIMIT_CHARS + 1) }],
  ])('rejects oversized %s at schema validation', async (fieldPath, limit, body) => {
    const { app, warn } = setup();
    const res = await post(app, '/enrich/result', body);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      path: '/enrich/result', rejectionLayer: 'schema', limit,
      limitUnit: 'characters', fieldPath, auth: 'anonymous',
    });
  });

  it('enriches the orphan from relayed Algolia JSON', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA Barrel Brewing',
      name: 'After Hours: Rose Wild Ale',
      algolia: {
        hits: [{
          bid: 5469263,
          beer_name: 'After Hours: Rose Wild Ale',
          brewery_name: 'PINTA Barrel Brewing',
          type_name: 'Wild Ale - Other',
          beer_abv: 5.7,
          rating_score: 3.89,
        }],
        nbHits: 1,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'matched', untappd_id: 5469263, rating_global: 3.89 });

    const row = findBeerByNormalized(
      db, normalizeBrewery('PINTA Barrel Brewing'), normalizeName('After Hours: Rose Wild Ale'),
    )!;
    expect(getBeer(db, row.id)!.untappd_id).toBe(5469263);
  });

  it('enriches the orphan on a matched search result', async () => {
    const { db, app } = setup();
    const html = searchHtml([
      { bid: 5001, name: 'Fifty/Fifty Clementine & Passionfruit', brewery: 'Magic Road', rating: '3.98' },
    ]);
    const res = await post(app, '/enrich/result', {
      brewery: 'Magic Road Brewery',
      name: 'Fifty/Fifty Clementine & Passionfruit',
      html,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'matched', untappd_id: 5001 });

    const row = findBeerByNormalized(
      db, normalizeBrewery('Magic Road Brewery'), normalizeName('Fifty/Fifty Clementine & Passionfruit'),
    )!;
    expect(getBeer(db, row.id)!.untappd_id).toBe(5001);
    expect(getBeer(db, row.id)!.rating_global).toBeCloseTo(3.98);
  });

  it('reports an already-matched beer without overwriting it', async () => {
    const { db, app } = setup();
    seedBeer(db, {
      untappd_id: 111, name: 'Atak Chmielu', brewery: 'PINTA', style: null, abv: null, rating_global: 4.0,
      normalized_name: normalizeName('Atak Chmielu'), normalized_brewery: normalizeBrewery('PINTA'),
    });
    // Algolia JSON that would otherwise match a DIFFERENT bid:
    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA',
      name: 'Atak Chmielu',
      algolia: {
        hits: [{
          bid: 999,
          beer_name: 'Atak Chmielu',
          brewery_name: 'PINTA',
          rating_score: 2.0,
        }],
      },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 111, rating_global: 4.0 });

    const row = findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Atak Chmielu'))!;
    expect(getBeer(db, row.id)!.untappd_id).toBe(111);          // unchanged
    expect(getBeer(db, row.id)!.rating_global).toBeCloseTo(4.0); // unchanged
  });

  it('records not_found and bumps the backoff when nothing matches', async () => {
    const { db, app } = setup();
    const html = searchHtml([{ bid: 9000, name: 'Totally Different', brewery: 'Other Brewery' }]);
    const res = await post(app, '/enrich/result', {
      brewery: 'Magic Road Brewery', name: 'Fifty/Fifty Clementine & Passionfruit', html,
    });
    const body = await res.json();
    expect(body.status).toBe('not_found');

    const row = findBeerByNormalized(
      db, normalizeBrewery('Magic Road Brewery'), normalizeName('Fifty/Fifty Clementine & Passionfruit'),
    )!;
    expect(getBeer(db, row.id)!.untappd_lookup_count).toBe(1);
  });

  it('stores the supplied pageUrl as the failure source_url', async () => {
    const { db, app } = setup();
    const html = searchHtml([{ bid: 9000, name: 'Totally Different', brewery: 'Other Brewery' }]);
    await post(app, '/enrich/result', {
      brewery: 'Magic Road Brewery',
      name: 'Fifty/Fifty Clementine & Passionfruit',
      html,
      pageUrl: 'https://beerfreak.org/p/abc',
    });
    const row = findBeerByNormalized(
      db, normalizeBrewery('Magic Road Brewery'), normalizeName('Fifty/Fifty Clementine & Passionfruit'),
    )!;
    const fail = db.prepare('SELECT source_url FROM enrich_failures WHERE beer_id = ?').get(row.id) as any;
    expect(fail.source_url).toBe('https://beerfreak.org/p/abc');
  });

  it('applies web fallback on /enrich/result when the relayed search is empty', async () => {
    const webFallback = async () => ({
      bid: 5158585,
      beer_name: 'Barrel Aged Project: Ice Imperial Brett Baltic Porter Double Barrel Aged Dry Plum & Cinnamon',
      brewery_name: 'Maryensztadt',
      style: null, abv: 11.5, global_rating: null,
    });
    const { db, app } = setup({ webFallback });
    const res = await post(app, '/enrich/result', {
      brewery: 'Maryensztadt',
      name: 'Ice Brett Porter Double BA Suszona Śliwka i Cynamon',
      algolia: { hits: [] }, // relayed 0 candidates
      pageUrl: 'https://shop.example/x',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'matched', untappd_id: 5158585 });

    const row = findBeerByNormalized(
      db, normalizeBrewery('Maryensztadt'), normalizeName('Ice Brett Porter Double BA Suszona Śliwka i Cynamon'),
    )!;
    expect(getBeer(db, row.id)!.untappd_id).toBe(5158585);
  });

  it('#614 writes no alias when the web fallback searched with the text of an orphan another card created', async () => {
    const seed = (bid: number, name: string) => seedBeer(db, {
      untappd_id: bid, name, brewery: 'Browar PINTA', style: 'IPA', abv: 6, rating_global: 3.5,
      normalized_name: `untappd-${bid}`, normalized_brewery: normalizeBrewery('Browar PINTA'),
    });
    // Справжній веб-фолбек (src/index.ts) шукає текстом рядка: для сироти «Gwara #6» він знаходить #6.
    const webFallback = vi.fn(async (beerId: number) => (getBeer(db, beerId)!.name === 'Gwara #6'
      ? { bid: 106, beer_name: 'Gwara #6', brewery_name: 'PINTA', style: null, abv: 6, global_rating: null }
      : null));
    const { db, app } = setup({ webFallback });
    seed(106, 'Gwara #6');
    seed(107, 'Gwara #7');
    // Сирота картки «Gwara #6». Картка «Gwara #6 IPA» (інший текст картки, та сама нормалізована пара й ті самі цифри) отримує від ensureBeerRow цю сироту:
    // #636 розводить лише інші цифри (картка «#7» отримала б власну сироту, і сценарій був би недосяжний).
    const orphan = seedBeer(db, {
      name: 'Gwara #6', brewery: 'PINTA', style: null, abv: 6, rating_global: null,
      normalized_name: normalizeName('Gwara #6'), normalized_brewery: normalizeBrewery('PINTA'),
    });
    expect(normalizeName('Gwara #6 IPA')).toBe(normalizeName('Gwara #6'));

    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA', name: 'Gwara #6 IPA', abv: 6, algolia: { hits: [], nbHits: 0 },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 106 });
    expect(webFallback).toHaveBeenCalledWith(orphan);
    expect(getBeer(db, orphan)).toBeNull();
    // Фолбек шукав текстом сироти іншої картки, а не «PINTA / Gwara #6 IPA» — доказу для аліасу цієї картки він не дає.
    expect(db.prepare('SELECT beer_id FROM beer_aliases').all()).toEqual([]);
  });

  it('reports matched with the canonical bid when the relay result merges a duplicate', async () => {
    const { db, app } = setup();
    // A different row already owns bid 5469263 → recordLookupSuccess will hit the
    // UNIQUE constraint and merge the freshly created orphan into it.
    seedBeer(db, {
      untappd_id: 5469263, name: 'Legacy Row', brewery: 'Legacy Brewery',
      style: null, abv: null, rating_global: 3.5,
      normalized_name: normalizeName('Legacy Row'),
      normalized_brewery: normalizeBrewery('Legacy Brewery'),
    });

    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA Barrel Brewing',
      name: 'After Hours: Rose Wild Ale',
      abv: 5.7,
      algolia: {
        hits: [{
          bid: 5469263,
          beer_name: 'After Hours: Rose Wild Ale',
          brewery_name: 'PINTA Barrel Brewing',
          type_name: 'Wild Ale - Other',
          beer_abv: 5.7,
          rating_score: 3.89,
        }],
        nbHits: 1,
      },
    });

    expect(res.status).toBe(200);
    // Before #351 this answered {status:'not_found'} and the extension showed no
    // badge for a beer that IS on Untappd.
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 5469263 });
    // The orphan row is gone; the canonical keeps the bid.
    expect(findBeerByNormalized(
      db, normalizeBrewery('PINTA Barrel Brewing'), normalizeName('After Hours: Rose Wild Ale'),
    )).toBeNull();
    expect(db.prepare('SELECT brewery_text, name_text, abv_key FROM beer_aliases').all()).toEqual([{ brewery_text: 'pinta barrel brewing', name_text: 'after hours: rose wild ale', abv_key: '5.7' }]);
  });

  it('#614 keys a search-path alias by the ABV the search ran with, not a later card ABV for the same text', async () => {
    const { db, app } = setup();
    const alco = seedBeer(db, {
      untappd_id: 1, name: 'Atak Chmielu Original', brewery: 'Browar PINTA', style: 'IPA', abv: 6.1, rating_global: 3.5,
      normalized_name: normalizeName('Atak Chmielu Original'), normalized_brewery: normalizeBrewery('Browar PINTA'),
    });
    seedBeer(db, {
      untappd_id: 2, name: 'Atak Chmielu Light', brewery: 'Browar PINTA', style: 'IPA', abv: 0.5, rating_global: 3.5,
      normalized_name: normalizeName('Atak Chmielu Light'), normalized_brewery: normalizeBrewery('Browar PINTA'),
    });
    // Сирота з ABV першої картки з цим текстом (6.1%); результат приходить з карткою-близнюком 0.5%.
    seedBeer(db, {
      name: 'Atak Chmielu', brewery: 'PINTA', style: null, abv: 6.1, rating_global: null,
      normalized_name: normalizeName('Atak Chmielu'), normalized_brewery: normalizeBrewery('PINTA'),
    });
    const hit = (bid: number, abv: number) =>
      ({ bid, beer_name: 'Atak Chmielu', brewery_name: 'PINTA', type_name: 'IPA', beer_abv: abv, rating_score: 3.5 });

    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA', name: 'Atak Chmielu', abv: 0.5,
      algolia: { hits: [hit(1, 6.1), hit(2, 0.5)], nbHits: 2 },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 1 });
    // Пошук ішов з ABV сироти (6.1) і довів алкогольне пиво; аліас «PINTA / Atak Chmielu, 0.5» → алкогольний
    // рядок дав би ✅ картці 0.5% на пиво, якого вона не стосується.
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: alco, abv_key: '6.1' }]);
  });

  it('reports blocked without mutating backoff when Untappd serves a block page', async () => {
    const { db, app } = setup();
    // Cloudflare "Just a moment..." interstitial — isBlockPage flags this.
    const html = '<html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>';
    const res = await post(app, '/enrich/result', {
      brewery: 'Magic Road Brewery', name: 'Fifty/Fifty Clementine & Passionfruit', html,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('blocked');

    const row = findBeerByNormalized(
      db, normalizeBrewery('Magic Road Brewery'), normalizeName('Fifty/Fifty Clementine & Passionfruit'),
    )!;
    const after = getBeer(db, row.id)!;
    // A block must NOT mutate backoff state.
    expect(after.untappd_lookup_at).toBeNull();
    expect(after.untappd_lookup_count).toBe(0);
  });

  // --- #369: relayed shop facts ---------------------------------------------

  it('passes a relayed abv of 0 into the lookup rather than NULL', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/result', {
      brewery: 'AleBrowar',
      name: 'KWAS CHLEBOWY JASNY',
      abv: 0,
      style: 'Kwas Chlebowy',
      algolia: { hits: [], nbHits: 0 },
    });
    expect(res.status).toBe(200);
    const row = findBeerByNormalized(db, normalizeBrewery('AleBrowar'), normalizeName('KWAS CHLEBOWY JASNY'))!;
    expect(row.abv).toBe(0);
    expect(row.style).toBe('Kwas Chlebowy');
  });

  it('still accepts an old-shape result body with no abv or style', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA', name: 'Atak Chmielu', algolia: { hits: [], nbHits: 0 },
    });
    expect(res.status).toBe(200);
  });

  // #391: the client widened after a zero-hit narrow rung, so the relayed hits answer the
  // WIDE query — while lookupBeer's own ladder still records the narrow rung first. Without
  // the override the failure row cites the search the client did not run.
  it('records the client-reported rung as the failure search_url', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/result', {
      brewery: 'CITADEL',
      name: 'Томатка',
      query: 'CITADEL',
      algolia: { hits: [{ bid: 9000, beer_name: 'Totally Different', brewery_name: 'Other' }] },
    });
    expect((await res.json()).status).toBe('not_found');

    const row = findBeerByNormalized(db, normalizeBrewery('CITADEL'), normalizeName('Томатка'))!;
    const fail = db.prepare('SELECT search_url FROM enrich_failures WHERE beer_id = ?').get(row.id) as any;
    expect(fail.search_url).toBe(buildSearchUrl('CITADEL'));
    expect(fail.search_url).not.toBe(buildSearchUrl('CITADEL Томатка')); // not lookupBeer's own first rung
  });

  it('ignores a query that is not one of the rungs it would have offered', async () => {
    const { db, app } = setup();
    await post(app, '/enrich/result', {
      brewery: 'CITADEL',
      name: 'Томатка',
      query: 'drop table beers',
      algolia: { hits: [{ bid: 9000, beer_name: 'Totally Different', brewery_name: 'Other' }] },
    });
    const row = findBeerByNormalized(db, normalizeBrewery('CITADEL'), normalizeName('Томатка'))!;
    const fail = db.prepare('SELECT search_url FROM enrich_failures WHERE beer_id = ?').get(row.id) as any;
    expect(fail.search_url).not.toContain('drop');
    expect(fail.search_url).toContain('untappd.com');
  });

  it('leaves the search_url alone when the client reports no query (old build)', async () => {
    const { db, app } = setup();
    await post(app, '/enrich/result', {
      brewery: 'CITADEL',
      name: 'Томатка',
      algolia: { hits: [{ bid: 9000, beer_name: 'Totally Different', brewery_name: 'Other' }] },
    });
    const row = findBeerByNormalized(db, normalizeBrewery('CITADEL'), normalizeName('Томатка'))!;
    const fail = db.prepare('SELECT search_url FROM enrich_failures WHERE beer_id = ?').get(row.id) as any;
    expect(fail.search_url).toBe(buildSearchUrl('CITADEL Томатка'));
  });

  // #391 (AI review): a rung is built from brewery AND name, so the longest query this
  // server can itself offer is ~2×BEER_TEXT_LIMIT_CHARS. Bounding the field by the
  // single-field limit made the endpoint 413 a payload it had just asked for, and a 413
  // loses the whole enrichment — for a field whose worst case is being ignored.
  it('accepts a rung built from a maximal brewery and name', async () => {
    const { app } = setup();
    const brewery = 'B'.repeat(BEER_TEXT_LIMIT_CHARS);
    const name = 'N'.repeat(BEER_TEXT_LIMIT_CHARS);
    const query = `${brewery} ${name}`;
    expect(query.length).toBeGreaterThan(BEER_TEXT_LIMIT_CHARS); // the case the old bound rejected

    const res = await post(app, '/enrich/result', {
      brewery, name, query,
      algolia: { hits: [{ bid: 9000, beer_name: 'Totally Different', brewery_name: 'Other' }] },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('not_found');
  });
});

// --- #384: the shop-published Untappd bid ------------------------------------
//
// flasker publishes untappd.com/b/<slug>/<bid> on its product pages. When the shop
// tells us the identity, that beats guessing — but only over a link WE guessed.
const BULGOGI = {
  bid: 6648348,
  beer_name: 'Tomatøl:BULDAK BULGOGI',
  brewery_name: 'Mad Brew',
  brewery_alias: ['madbrew'],
  beer_slug: 'mad-brew-tomatol-buldak-bulgogi',
  style: 'Sour - Tomato / Vegetable Gose',
  abv: 4.2,
  global_rating: 4.06,
};
const hydrateBulgogi = () => vi.fn(async () => new Map([[BULGOGI.bid, BULGOGI]]));

test('an in-flight published-bid result keeps the old public status after disposition', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const { db, app } = setup({ hydrateByBid: async () => {
    entered();
    await waiting;
    return new Map([[BULGOGI.bid, BULGOGI]]);
  } });
  const card = { brewery: 'Mad Brew', name: 'Tomatol Bulgogi', abv: 4.2 };
  const id = seedBeer(db, {
    untappd_id: null, ...card, style: null, rating_global: null,
    normalized_name: normalizeName(card.name), normalized_brewery: normalizeBrewery(card.brewery),
  });
  const response = post(app, '/enrich/result', {
    ...card, bid: BULGOGI.bid, brand: 'Mad Brew', algolia: { hits: [] },
  });
  await started;
  insertLegacyDisposition(db, {
    beerId: id, issueNumber: 677, cardBrewery: card.brewery, cardName: card.name, cardAbv: card.abv,
    breweryText: cardText(card.brewery), nameText: cardText(card.name), abvKey: cardAbv(card.abv),
    failureSourceUrl: '', reason: 'Identity unknown', evidenceUrl: 'https://example.com/evidence',
    operator: 'test', inactiveAt: '2026-09-23T00:00:00Z',
  });
  release();
  expect(await (await response).json()).toEqual({ status: 'not_found' });
  expect(getBeer(db, id)?.untappd_id).toBeNull();
  expect(db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(id)).toBeUndefined();
  db.close();
});

const shopRowInput = (over: Record<string, unknown> = {}) => ({
  name: 'Tomatol Bulgogi', brewery: 'Mad Brew',
  normalized_name: normalizeName('Tomatol Bulgogi'),
  normalized_brewery: normalizeBrewery('Mad Brew'),
  ...over,
});
const sourceOf = (db: ReturnType<typeof openDb>, id: number) =>
  (db.prepare('SELECT untappd_id, untappd_id_source FROM beers WHERE id = ?').get(id) as
    | { untappd_id: number | null; untappd_id_source: string | null }
    | undefined);

describe('POST /enrich/result — published bid (#384)', () => {
  it('overrides a machine-derived link and merges into the canonical row', async () => {
    const { app, db, info } = setup({ hydrateByBid: hydrateBulgogi() });
    // The canonical row, as created by the check-ins sync.
    const canonical = seedBeer(db, {
      untappd_id: 6648348, name: 'Tomatøl:BULDAK BULGOGI', brewery: 'Mad Brew',
      normalized_name: normalizeName('Tomatøl:BULDAK BULGOGI'),
      normalized_brewery: normalizeBrewery('Mad Brew'),
    });
    // The shop-identity row, wrongly matched by search.
    const shopRow = seedBeer(db, shopRowInput({ untappd_id: 6708599, untappd_id_source: 'search' }));

    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi', abv: 3.8,
      bid: 6648348, bidSlug: 'mad-brew-tomatol-buldak-bulgogi', brand: 'Mad Brew',
      algolia: { hits: [] },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 6648348 });
    expect(db.prepare('SELECT id FROM beers WHERE id = ?').get(shopRow)).toBeUndefined();
    expect(sourceOf(db, canonical)!.untappd_id).toBe(6648348);
    // The accepted line names what it replaced — the only trace of a repaired link.
    expect(info.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({ bid: 6648348, source: 'local', replaced: 6708599 }),
    );
    expect(db.prepare('SELECT beer_id, name_text, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: canonical, name_text: 'tomatol bulgogi', abv_key: '3.8' }]);
  });

  it.each(['curated', 'checkin'] as const)('refuses to override a %s link', async (source) => {
    const { app, db } = setup({ hydrateByBid: hydrateBulgogi() });
    const protectedRow = seedBeer(db, shopRowInput({ untappd_id: 6708599, untappd_id_source: source }));
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew', algolia: { hits: [] },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 6708599 });
    expect(sourceOf(db, protectedRow)).toEqual({ untappd_id: 6708599, untappd_id_source: source });
  });

  // Regression guard for the relaxed early return: every client in production today
  // sends no bid, and must see byte-for-byte the old behaviour.
  it('is unchanged for a client that sends no bid', async () => {
    const { app, db } = setup({ hydrateByBid: hydrateBulgogi() });
    const row = seedBeer(db, shopRowInput({
      untappd_id: 6708599, untappd_id_source: 'search', rating_global: 3.1,
    }));
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi', algolia: { hits: [] },
    });
    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 6708599, rating_global: 3.1 });
    expect(sourceOf(db, row)).toEqual({ untappd_id: 6708599, untappd_id_source: 'search' });
  });

  // A request that carries the SAME bid as the stored link is not an override —
  // it must take the cheap early return, not re-resolve and re-write.
  it('takes the early return when the bid agrees with the stored link', async () => {
    const hydrate = hydrateBulgogi();
    const { app, db } = setup({ hydrateByBid: hydrate });
    const row = seedBeer(db, shopRowInput({ untappd_id: 6648348, untappd_id_source: 'search' }));
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew', algolia: { hits: [] },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 6648348 });
    expect(hydrate).not.toHaveBeenCalled();
    expect(sourceOf(db, row)).toEqual({ untappd_id: 6648348, untappd_id_source: 'search' });
  });

  // The spec claims search cannot clobber a bid-sourced link "by construction",
  // because the early return fires for any request that carries no bid. Assert it
  // rather than trusting the prose.
  it('a later search cannot clobber a bid-sourced link', async () => {
    const { app, db } = setup({ hydrateByBid: hydrateBulgogi() });
    const row = seedBeer(db, shopRowInput({ untappd_id: 6648348, untappd_id_source: 'bid' }));
    // A relay carrying search candidates but no bid — the pre-0.14 shape.
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      algolia: { hits: [{ bid: 6708599, beer_name: 'Tomatol: Bulgogi Sriracha', brewery_name: 'Mad Brew' }] },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 6648348 });
    expect(sourceOf(db, row)).toEqual({ untappd_id: 6648348, untappd_id_source: 'bid' });
  });

  it('links an orphan straight from the bid, stamps provenance, and logs the divergences', async () => {
    const hydrate = hydrateBulgogi();
    const { app, db, info } = setup({ hydrateByBid: hydrate });
    const orphan = seedBeer(db, shopRowInput({ untappd_id: null }));

    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi', abv: 3.8,
      bid: 6648348, bidSlug: 'mad-brew-tomatol-bulgogi', brand: 'Mad Brew',
      algolia: { hits: [] },
    });

    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 6648348, rating_global: 4.06 });
    expect(hydrate).toHaveBeenCalledWith([6648348]);
    expect(sourceOf(db, orphan)).toEqual({ untappd_id: 6648348, untappd_id_source: 'bid' });
    // notes are the ONLY signal that would ever surface a same-brewery wrong bid.
    expect(info.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({
        bid: 6648348, source: 'hydrated',
        notes: ['slug-divergence', 'name-divergence', 'abv-divergence'],
      }),
    );
  });

  it('links a Flasker imported beer through its published bid (#307)', async () => {
    const rochefort = {
      bid: 6134078,
      beer_name: 'Trappistes Rochefort 8 (2025)',
      brewery_name: 'Abbaye Notre-Dame de Saint-Rémy',
      brewery_alias: [],
      beer_slug: 'abbaye-notre-dame-de-saint-remy-trappistes-rochefort-8-2025',
      style: 'Belgian Strong Dark Ale',
      abv: 9.2,
      global_rating: 4.01,
    };
    const hydrate = vi.fn(async () => new Map([[rochefort.bid, rochefort]]));
    const { app } = setup({ hydrateByBid: hydrate });

    const res = await post(app, '/enrich/result', {
      brewery: 'Trappistes', name: 'Rochefort 8 (2025)', abv: 9.2,
      bid: rochefort.bid, bidSlug: rochefort.beer_slug, brand: 'Імпортне пиво',
      pageUrl: 'https://flasker.com.ua/product/trappistes-rochefort-8-2025-330-ml/',
      algolia: { hits: [] },
    });

    expect(await res.json()).toEqual({
      status: 'matched', untappd_id: rochefort.bid, rating_global: 4.01,
    });
  });

  // Provenance may be raised by a bid, never lowered: merging into a check-in-sourced
  // canonical row must not restamp it 'bid' and thereby make it overridable.
  it('does not weaken the canonical row\'s stamp when merging into it', async () => {
    const { app, db } = setup({ hydrateByBid: hydrateBulgogi() });
    const canonical = seedBeer(db, {
      untappd_id: 6648348, name: 'Tomatøl:BULDAK BULGOGI', brewery: 'Mad Brew',
      normalized_name: normalizeName('Tomatøl:BULDAK BULGOGI'),
      normalized_brewery: normalizeBrewery('Mad Brew'),
      untappd_id_source: 'checkin',
    });
    seedBeer(db, shopRowInput({ untappd_id: 6708599, untappd_id_source: 'search' }));

    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew', algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 6648348 });
    expect(sourceOf(db, canonical)).toEqual({ untappd_id: 6648348, untappd_id_source: 'checkin' });
  });

  it('falls through to the normal pipeline when the guard vetoes', async () => {
    const { app, db, warn } = setup({ hydrateByBid: hydrateBulgogi() });
    const orphan = seedBeer(db, {
      untappd_id: null, name: 'Tomatol Bulgogi', brewery: 'Browar Stu Mostów',
      normalized_name: normalizeName('Tomatol Bulgogi'),
      normalized_brewery: normalizeBrewery('Browar Stu Mostów'),
    });
    const res = await post(app, '/enrich/result', {
      brewery: 'Browar Stu Mostów', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Browar Stu Mostów', algolia: { hits: [] },
    });
    // Guard vetoes on brewery, normal pipeline finds nothing → orphan, not a wrong link.
    expect(await res.json()).toMatchObject({ status: 'not_found' });
    expect(sourceOf(db, orphan)).toEqual({ untappd_id: null, untappd_id_source: null });
    // Logged with both breweries: this is the alias blind spot, and it has to be
    // measurable in production rather than invisible.
    expect(warn.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({
        bid: 6648348, reason: 'brewery-mismatch',
        brand: 'Browar Stu Mostów', recordBrewery: 'Mad Brew',
      }),
    );
  });

  it('falls through and logs the underlying error when hydration fails', async () => {
    const err = new Error('403 blocked');
    const { app, db, warn } = setup({ hydrateByBid: vi.fn(async () => { throw err; }) });
    const orphan = seedBeer(db, shopRowInput({ untappd_id: null }));

    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew',
      algolia: {
        hits: [{ bid: 4242, beer_name: 'Tomatol Bulgogi', brewery_name: 'Mad Brew', rating_score: 3.2 }],
      },
    });

    // Never a request error, and never worse than today: the search pipeline still runs.
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 4242 });
    expect(sourceOf(db, orphan)).toEqual({ untappd_id: 4242, untappd_id_source: 'search' });
    expect(warn.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({ bid: 6648348, reason: 'hydrate-failed', err }),
    );
  });

  // Falling through to search would let a transient Untappd block turn "keep the
  // stored link" into "re-guess it" — strictly worse than before this feature.
  it('keeps an existing link when the bid fails to resolve, instead of re-guessing', async () => {
    const { app, db } = setup({ hydrateByBid: vi.fn(async () => { throw new Error('403 blocked'); }) });
    const row = seedBeer(db, shopRowInput({
      untappd_id: 6708599, untappd_id_source: 'search', rating_global: 3.1,
    }));
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew',
      algolia: {
        hits: [{ bid: 4242, beer_name: 'Tomatol Bulgogi', brewery_name: 'Mad Brew', rating_score: 3.2 }],
      },
    });
    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 6708599, rating_global: 3.1 });
    expect(sourceOf(db, row)).toEqual({ untappd_id: 6708599, untappd_id_source: 'search' });
  });

  it('falls through when no hydrate function is wired and the bid is unknown locally', async () => {
    const { app, db } = setup(); // no hydrateByBid dep at all
    const orphan = seedBeer(db, shopRowInput({ untappd_id: null }));
    const res = await post(app, '/enrich/result', {
      brewery: 'Mad Brew', name: 'Tomatol Bulgogi',
      bid: 6648348, brand: 'Mad Brew', algolia: { hits: [] },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'not_found' });
    expect(sourceOf(db, orphan)).toEqual({ untappd_id: null, untappd_id_source: null });
  });

  it('rejects a non-positive or non-integer bid at schema validation', async () => {
    const { app } = setup({ hydrateByBid: hydrateBulgogi() });
    for (const bid of [0, -1, 1.5]) {
      const res = await post(app, '/enrich/result', {
        brewery: 'Mad Brew', name: 'Tomatol Bulgogi', bid, algolia: { hits: [] },
      });
      expect(res.status).toBe(400);
    }
  });

  it('#614 an accepted contradicting bid on an alias moves the card, not the canonical row', async () => {
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map()) });
    const blackBean = aliasedBlackBean(db, 'checkin');
    const coffee = seedBeer(db, {
      untappd_id: 5555, name: 'Black Bean Coffee', brewery: 'Varvar Brew', style: 'Stout', abv: 11, rating_global: 4.0,
      normalized_name: normalizeName('Black Bean Coffee'), normalized_brewery: normalizeBrewery('Varvar Brew'),
    });

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 5555, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 5555 });
    // Канонічний рядок і його лінк не змінились; картка тепер пам'ятає власника опублікованого bid.
    expect(sourceOf(db, blackBean)!.untappd_id).toBe(3548624);
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: coffee, abv_key: '11' }]);
    expect(beerCount(db)).toBe(2);
  });

  it('#614 an accepted bid nobody owns links a fresh row for the card and moves the alias onto it', async () => {
    const hydrated = {
      bid: 7777, beer_name: 'Black Bean IS', brewery_name: 'Varvar Brew', brewery_alias: ['varvar'],
      beer_slug: 'varvar-black-bean-is', style: 'Stout', abv: 11, global_rating: 4.2,
    };
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map([[hydrated.bid, hydrated]])) });
    const blackBean = aliasedBlackBean(db);

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 7777, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 7777 });
    expect(sourceOf(db, blackBean)!.untappd_id).toBe(3548624);
    expect(db.prepare('SELECT untappd_id, brewery, name FROM beers WHERE id != ?').all(blackBean))
      .toEqual([{ untappd_id: 7777, brewery: 'VARVAR', name: 'BLACK BEAN IS' }]);
    const cardRow = (db.prepare('SELECT id FROM beers WHERE untappd_id = 7777').get() as { id: number }).id;
    // Аліас переходить разом із прийнятим доказом: картку відповідає новий рядок, а не матчер з exacts[0].
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: cardRow, abv_key: '11' }]);
  });

  // Рев'ю 11, R1: сирота тієї самої нормалізованої пари з іншим написанням (кран чи інша крамниця).
  const spelledOrphan = (db: ReturnType<typeof setup>['db']) => seedBeer(db, {
    name: 'Black Bean IS', brewery: 'Browar Varvar', style: null, abv: 11, rating_global: null,
    normalized_name: normalizeName('Black Bean IS'), normalized_brewery: normalizeBrewery('Browar Varvar'),
  });

  it('#614 an accepted bid nobody owns moves the card alias onto a same-pair orphan spelled differently', async () => {
    const hydrated = {
      bid: 2002, beer_name: 'Black Bean IS', brewery_name: 'Varvar Brew', brewery_alias: ['varvar'],
      beer_slug: 'varvar-black-bean-is', style: 'Stout', abv: 10.8, global_rating: 4.3,
    };
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map([[hydrated.bid, hydrated]])) });
    const blackBean = aliasedBlackBean(db);
    const spelled = spelledOrphan(db);
    expect(spelled).not.toBe(blackBean);

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 2002, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 2002 });
    expect(sourceOf(db, spelled)!.untappd_id).toBe(2002);
    expect(sourceOf(db, blackBean)!.untappd_id).toBe(3548624);
    // Без перенесення аліас лишався на 3548624, а bid картки — на сироті: назавжди хибний ✅.
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: spelled, abv_key: '11' }]);
  });

  it('#614 an accepted bid someone owns, landing on a same-pair orphan spelled differently, moves the alias to the owner', async () => {
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map()) });
    aliasedBlackBean(db);
    const coffee = seedBeer(db, {
      untappd_id: 5555, name: 'Black Bean Coffee', brewery: 'Varvar Brew', style: 'Stout', abv: 11, rating_global: 4.0,
      normalized_name: normalizeName('Black Bean Coffee'), normalized_brewery: normalizeBrewery('Varvar Brew'),
    });
    const spelled = spelledOrphan(db);

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 5555, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 5555 });
    expect(getBeer(db, spelled)).toBeNull();
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: coffee, abv_key: '11' }]);
  });

  it('#614 an accepted contradicting bid on an alias never relinks a linked ABV twin of the card pair', async () => {
    const hydrated = {
      bid: 7777, beer_name: 'Black Bean IS', brewery_name: 'Varvar Brew', brewery_alias: ['varvar'],
      beer_slug: 'varvar-black-bean-is', style: 'Stout', abv: 10.8, global_rating: 4.2,
    };
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map([[hydrated.bid, hydrated]])) });
    aliasedBlackBean(db);
    const twin = seedBeer(db, {
      untappd_id: 777, untappd_id_source: 'bid', name: BLACK_BEAN_CARD.name, brewery: BLACK_BEAN_CARD.brewery,
      style: 'Stout', abv: 9.5, rating_global: 4.0,
      normalized_name: normalizeName(BLACK_BEAN_CARD.name), normalized_brewery: normalizeBrewery(BLACK_BEAN_CARD.brewery),
    });

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 7777, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 7777 });
    // Рев'ю 11, R3: пара раніше за аліас віддавала картці рядок близнюка, і bid картки його перелінковував.
    expect(sourceOf(db, twin)!.untappd_id).toBe(777);
    const cardRow = (db.prepare('SELECT id FROM beers WHERE untappd_id = 7777').get() as { id: number }).id;
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: cardRow, abv_key: '11' }]);
  });

  it('#614 a rejected contradicting bid on an alias keeps the alias and mints no orphan', async () => {
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map()) });
    const blackBean = aliasedBlackBean(db);

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 9999, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 3548624 });
    expect(beerCount(db)).toBe(1);
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: blackBean, abv_key: '11' }]);
  });

  it('#614 the alias repair is one transaction: a failure after ensureOrphan keeps the alias and leaves no orphan', async () => {
    const hydrated = {
      bid: 4444, beer_name: 'Black Bean IS', brewery_name: 'Varvar Brew', brewery_alias: ['varvar'],
      beer_slug: 'varvar-black-bean-is', style: 'Stout', abv: 11, global_rating: 4.2,
    };
    const { db, app } = setup({ hydrateByBid: vi.fn(async () => new Map([[hydrated.bid, hydrated]])) });
    const blackBean = aliasedBlackBean(db);
    // Збій уже після ensureOrphan: запис лінка на сироту картки падає не-UNIQUE помилкою.
    db.exec(`CREATE TRIGGER boom BEFORE UPDATE OF untappd_id ON beers WHEN NEW.untappd_id = 4444
             BEGIN SELECT RAISE(ABORT, 'boom'); END;`);

    const res = await post(app, '/enrich/result', {
      ...BLACK_BEAN_CARD, bid: 4444, brand: 'VARVAR', pageUrl: FLASKER_PAGE, algolia: { hits: [] },
    });

    expect(res.status).toBe(500);
    // Без транзакції лишився б напівстан: аліасу немає, а сирота з текстом картки перебирає /match без ✅.
    expect(beerCount(db)).toBe(1);
    expect(db.prepare('SELECT beer_id, abv_key FROM beer_aliases').all()).toEqual([{ beer_id: blackBean, abv_key: '11' }]);
  });
});

// #369 review follow-up: one malformed card must never 400 a 200-beer batch. JSON
// serializes NaN/Infinity as null, so null has to be tolerated and dropped, not rejected.
describe('enrich payload tolerance', () => {
  it('accepts a null abv on /enrich/candidates and drops it instead of rejecting the batch', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [
        { brewery: 'PINTA', name: 'Null Abv', abv: null },
        { brewery: 'PINTA', name: 'Good Abv', abv: 5.2 },
      ],
    });
    expect(res.status).toBe(200);
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Null Abv'))!.abv).toBeNull();
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Good Abv'))!.abv).toBe(5.2);
  });

  it('accepts a null style without rejecting the batch', async () => {
    const { db, app } = setup();
    const res = await post(app, '/enrich/candidates', {
      beers: [{ brewery: 'PINTA', name: 'Null Style', style: null }],
    });
    expect(res.status).toBe(200);
    expect(findBeerByNormalized(db, normalizeBrewery('PINTA'), normalizeName('Null Style'))!.style).toBeNull();
  });

  it('accepts a null abv on /enrich/result', async () => {
    const { app } = setup();
    const res = await post(app, '/enrich/result', {
      brewery: 'PINTA', name: 'Null Abv', abv: null, style: null, algolia: { hits: [], nbHits: 0 },
    });
    expect(res.status).toBe(200);
  });
});

describe('#636 ensureBeerRow picks the row of the pair by the digits of the card', () => {
  const ROCHEFORT = 'Abbaye Notre-Dame de Saint-Rémy';
  const PP = 'Piwne Podziemie';
  // Raw insert, not seedBeer: seedBeer falls back to the normalized pair and would OVERWRITE the first row of the
  // pair with the second — every test below needs both rows of one pair to exist.
  const linked = (db: ReturnType<typeof setup>['db'], untappd_id: number, name: string, brewery: string) => {
    const res = db.prepare(
      `INSERT INTO beers (untappd_id, name, brewery, style, abv, rating_global, normalized_name, normalized_brewery, untappd_id_source)
       VALUES (?, ?, ?, NULL, NULL, 3.9, ?, ?, 'checkin')`,
    ).run(untappd_id, name, brewery, normalizeName(name), normalizeBrewery(brewery));
    return Number(res.lastInsertRowid);
  };

  it('a card of one number gets its own row, not the older row of another number', async () => {
    // Before #636: findBeerByNormalized(...).get() returned the older row — untappd_id 10722.
    const { db, app } = setup();
    linked(db, 10722, 'Trappistes Rochefort 6', ROCHEFORT);
    linked(db, 2002, 'Trappistes Rochefort 10', ROCHEFORT);
    const res = await post(app, '/enrich/result', { brewery: ROCHEFORT, name: 'Trappistes Rochefort 10', algolia: { hits: [], nbHits: 0 } });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 2002 });
  });

  it('a card whose number has no row gets a new orphan and is searched', async () => {
    // Before #636: the card took the linked Rochefort 6 row and was not eligible.
    const { db, app } = setup();
    linked(db, 10722, 'Trappistes Rochefort 6', ROCHEFORT);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: ROCHEFORT, name: 'Trappistes Rochefort 10' }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it('an unnumbered card prefers the unnumbered row over an older numbered one', async () => {
    // Before #636: the older #20 row — untappd_id 6625206.
    const { db, app } = setup();
    linked(db, 6625206, 'Juicy Trap #20', PP);
    linked(db, 999, 'Juicy Trap', PP);
    const res = await post(app, '/enrich/result', { brewery: PP, name: 'Juicy Trap', algolia: { hits: [], nbHits: 0 } });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 999 });
  });

  // Final review: a row of the pair is where this endpoint WRITES the card's bid (and #384 lets a shop bid repair a
  // search link), and the row keeps its own text (#618). A number only the row carries is a guess, so it never
  // becomes the card's row — the card gets its own orphan; the lookup + merge still reach a numbered canonical row.
  it('an unnumbered card does not take a numbered linked row: it gets its own orphan and is searched', async () => {
    const { db, app } = setup();
    linked(db, 6625206, 'Juicy Trap #20', PP);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: PP, name: 'Juicy Trap' }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it("an unnumbered card's bid is never written onto a numbered orphan of the pair", async () => {
    const { db, app } = setup();
    const numbered = db.prepare(
      `INSERT INTO beers (untappd_id, name, brewery, style, abv, rating_global, normalized_name, normalized_brewery)
       VALUES (NULL, 'Juicy Trap #20', ?, NULL, 6, NULL, ?, ?)`,
    ).run(PP, normalizeName('Juicy Trap #20'), normalizeBrewery(PP)).lastInsertRowid;
    const res = await post(app, '/enrich/result', {
      brewery: PP, name: 'Juicy Trap', abv: 6,
      algolia: {
        hits: [{ bid: 111, beer_name: 'Juicy Trap', brewery_name: PP, type_name: 'IPA', beer_abv: 6, rating_score: 3.8 }],
        nbHits: 1,
      },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 111 });
    // Before the fix: the #20 orphan itself took bid 111, and the next ingest would read tap `Juicy Trap #20` → `same`.
    expect(getBeer(db, Number(numbered))!.untappd_id).toBeNull();
  });
});

describe('#1064 ensureBeerRow does not pick a row of another style family', () => {
  const UWAGA = 'Uwaga Piwo Brewery';
  const row = (db: ReturnType<typeof setup>['db'], untappd_id: number | null, name: string) => Number(db.prepare(
    `INSERT INTO beers (untappd_id, name, brewery, style, abv, rating_global, normalized_name, normalized_brewery)
     VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?)`,
  ).run(untappd_id, name, UWAGA, normalizeName(name), normalizeBrewery(UWAGA)).lastInsertRowid);

  it('an APA card does not take the linked IPA row of its pair: it gets its own orphan and is searched', async () => {
    const { db, app } = setup();
    row(db, 4242, 'Uwaga IPA');
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: UWAGA, name: 'Uwaga APA' }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it("an APA card's bid is never written onto the IPA orphan of its pair", async () => {
    const { db, app } = setup();
    const ipa = row(db, null, 'Uwaga IPA');
    const res = await post(app, '/enrich/result', {
      brewery: UWAGA, name: 'Uwaga APA',
      algolia: {
        hits: [{ bid: 111, beer_name: 'Uwaga APA', brewery_name: UWAGA, type_name: 'Pale Ale - American', beer_abv: 5, rating_score: 3.6 }],
        nbHits: 1,
      },
    });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 111 });
    expect(getBeer(db, ipa)!.untappd_id).toBeNull();
  });

  it('the same family written differently takes the row', async () => {
    const { db, app } = setup();
    row(db, 4242, 'Uwaga IPA');
    const res = await post(app, '/enrich/result', { brewery: UWAGA, name: 'UWAGA IPA', algolia: { hits: [], nbHits: 0 } });
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 4242 });
  });
});

describe('#663 ensureBeerRow isolates style-only cards by styleNameIdentity', () => {
  const ROAD = 'Magic Road Brewery';
  const linked = (db: ReturnType<typeof setup>['db'], untappd_id: number, name: string, brewery: string, abv: number | null = null) => {
    const res = db.prepare(
      `INSERT INTO beers (untappd_id, name, brewery, style, abv, rating_global, normalized_name, normalized_brewery, untappd_id_source)
       VALUES (?, ?, ?, NULL, ?, 3.9, ?, ?, 'checkin')`,
    ).run(untappd_id, name, brewery, abv, normalizeName(name), normalizeBrewery(brewery));
    return Number(res.lastInsertRowid);
  };

  it('a style-only card does not take a linked row of another style even though both normalized_name are empty', async () => {
    const { db, app } = setup();
    linked(db, 35687, 'LAGER', ROAD);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: ROAD, name: 'Stout' }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it('a style-only card matches the linked row of the same style', async () => {
    const { db, app } = setup();
    linked(db, 35687, 'LAGER', ROAD);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: ROAD, name: 'Lager 12°' }] });
    expect((await res.json()).candidates[0].eligible).toBe(false);
    expect(beerCount(db)).toBe(1);
  });

  it('a style-only card does not take a linked row of incompatible ABV', async () => {
    const { db, app } = setup();
    linked(db, 35687, 'LAGER', ROAD, 4.0);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: ROAD, name: 'Lager 12°', abv: 7.5 }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });

  it('a degree-only card does not take a linked row of another degree when styleNameIdentity is empty', async () => {
    const { db, app } = setup();
    linked(db, 35687, '10°', ROAD);
    const res = await post(app, '/enrich/candidates', { beers: [{ brewery: ROAD, name: '12°' }] });
    expect((await res.json()).candidates[0].eligible).toBe(true);
    expect(beerCount(db)).toBe(2);
  });
});


describe('#1164 linked rows that differ only by the container', () => {
  const BREWERY = 'Nepo Brewing';
  const row = (db: ReturnType<typeof setup>['db'], untappd_id: number | null, name: string) =>
    db.prepare(
      `INSERT INTO beers (untappd_id, name, brewery, rating_global, normalized_name, normalized_brewery)
       VALUES (?, ?, ?, 3.9, ?, ?)`,
    ).run(untappd_id, name, BREWERY, normalizeName(name), normalizeBrewery(BREWERY));
  const answer = async (app: Hono<ApiEnv>, name: string) =>
    (await post(app, '/enrich/result', {
      brewery: BREWERY, name, algolia: { hits: [] }, pageUrl: 'https://piwnemosty.pl/',
    })).json();

  it.each(['Oak Origo', 'Oak Origo - 500 ml can'])('%s takes the plain row, not the older one', async (name) => {
    const { db, app } = setup();
    row(db, 1, 'Oak Origo - 500ml Bottle');
    row(db, 2, 'Oak Origo');
    expect(await answer(app, name)).toEqual({ status: 'matched', untappd_id: 2, rating_global: 3.9 });
  });

  it('a card takes the row of its own volume, not the older one', async () => {
    const { db, app } = setup();
    row(db, 1, 'Oak Origo - 330 Ml');
    row(db, 2, 'Oak Origo - 750 Ml');
    expect(await answer(app, 'Oak Origo - 750 ml bottle')).toEqual({ status: 'matched', untappd_id: 2, rating_global: 3.9 });
  });

  it('a plain row that matches weaker does not displace the row with a container', async () => {
    const { db, app } = setup();
    row(db, 1, 'Oak Origo 2024 - 500 ml can');
    row(db, 2, 'Oak Origo #2024');
    expect(await answer(app, 'Oak Origo 2024 - 500 ml can')).toEqual({ status: 'matched', untappd_id: 1, rating_global: 3.9 });
  });

  it('an unlinked plain row does not hide the linked row of the card', async () => {
    const { db, app } = setup();
    row(db, 1, 'Oak Origo - 500 ml can');
    row(db, null, 'Oak Origo');
    expect(await answer(app, 'Oak Origo - 500 ml can')).toEqual({ status: 'matched', untappd_id: 1, rating_global: 3.9 });
  });
});

describe('#665 card row identity with Czech grades', () => {
  test.each([['Czech Lager', undefined], [null, 'Czech Lager']])(
    'candidates create a ten orphan rather than reuse twelve, styles %s / %s', async (rowStyle, cardStyle) => {
      const { db, app } = setup();
      try {
        seedBeer(db, { brewery: 'KONRAD Brewery', name: 'Konrad 12°', style: rowStyle,
          normalized_brewery: 'konrad', normalized_name: 'konrad' });
        const res = await post(app, '/enrich/candidates', {
          beers: [{ brewery: 'KONRAD Brewery', name: 'Konrad 10°', style: cardStyle }],
        });
        expect(res.status).toBe(200);
        expect((await res.json()).candidates[0].eligible).toBe(true);
        expect(db.prepare('SELECT name, untappd_id FROM beers ORDER BY id').all()).toEqual([
          { name: 'Konrad 12°', untappd_id: null }, { name: 'Konrad 10°', untappd_id: null },
        ]);
      } finally { db.close(); }
    },
  );

  test('a ten result never writes its bid into the twelve row', async () => {
    const { db, app } = setup();
    try {
      const twelve = seedBeer(db, { brewery: 'KONRAD Brewery', name: 'Konrad 12°', style: 'Czech Lager',
        normalized_brewery: 'konrad', normalized_name: 'konrad' });
      const res = await post(app, '/enrich/result', { brewery: 'KONRAD Brewery', name: 'Konrad 10°',
        algolia: { hits: [{ bid: 227734, beer_name: 'Konrad 10°', brewery_name: 'KONRAD Brewery',
          type_name: 'Czech Lager', beer_abv: 4, rating_score: 3.5 }], nbHits: 1 } });
      expect(res.status).toBe(200);
      const result = await res.json();
      expect(result.status).toBe('matched');
      expect(result.untappd_id).toBe(227734);
      expect(getBeer(db, twelve)!.untappd_id).toBeNull();
      expect(db.prepare('SELECT name FROM beers WHERE untappd_id = 227734').get())
        .toEqual({ name: 'Konrad 10°' });
    } finally { db.close(); }
  });
});


test('#665 relay forwards stored input style into candidate lookup', async () => {
  const { db, app } = setup();
  try {
    const res = await post(app, '/enrich/result', { brewery: 'KONRAD Brewery', name: 'Alpha 10°', style: 'Czech Lager',
      algolia: { hits: [{ bid: 158057, beer_name: 'Alpha 12°', brewery_name: 'KONRAD Brewery',
        beer_abv: 5.2, rating_score: 3.5 }], nbHits: 1 } });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('not_found');
    expect(db.prepare('SELECT name, untappd_id FROM beers').all())
      .toEqual([{ name: 'Alpha 10°', untappd_id: null }]);
  } finally { db.close(); }
});


test('#664 unnumbered LAB card does not take a linked LAB8 row', async () => {
  const { db, app } = setup();
  db.prepare(`INSERT INTO beers (untappd_id, name, brewery, normalized_name, normalized_brewery, untappd_id_source)
    VALUES (100, 'LAB 8 Porter', 'Pracownia Piwa', 'lab', 'pracownia piwa', 'checkin')`).run();
  const res = await post(app, '/enrich/candidates', { beers: [{ brewery: 'Pracownia Piwa', name: 'LAB Porter' }] });
  expect((await res.json()).candidates[0].eligible).toBe(true);
  expect(db.prepare('SELECT name, untappd_id, untappd_id_source FROM beers ORDER BY id').all()).toEqual([
    { name: 'LAB 8 Porter', untappd_id: 100, untappd_id_source: 'checkin' },
    { name: 'LAB Porter', untappd_id: null, untappd_id_source: null },
  ]);
  db.close();
});

describe('POST /enrich/candidates — install token (#923 §2.5)', () => {
  const madBrew = (db: ReturnType<typeof setup>['db'], over: Record<string, unknown> = {}) => seedBeer(db, {
    untappd_id: null, name: 'Tomatol Bulgogi', brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: normalizeName('Tomatol Bulgogi'), normalized_brewery: normalizeBrewery('Mad Brew'),
    ...over,
  } as never);

  it('200 invented cards leave beers and enrich_failures exactly as they were', async () => {
    const { app, db } = setupAs(INSTALL);
    madBrew(db);
    const before = beersSnapshot(db);
    const beers = Array.from({ length: 200 }, (_, i) => ({ brewery: `Forger ${'z'.repeat(i + 1)}`, name: `Fake ${'q'.repeat(i + 1)}`, abv: 5 }));
    const res = await post(app, '/enrich/candidates', { beers });
    expect(res.status).toBe(200);
    expect((await res.json()).candidates).toHaveLength(200);
    expect(beersSnapshot(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS c FROM enrich_failures').get()).toEqual({ c: 0 });
  });

  it('an existing orphan keeps its facts and its backoff — the card ABV is not written, nothing re-armed', async () => {
    const { app, db } = setupAs(INSTALL);
    const id = madBrew(db);
    db.prepare(`UPDATE beers SET untappd_lookup_at = '2026-10-29T00:00:00.000Z', untappd_lookup_count = 3 WHERE id = ?`).run(id);
    await post(app, '/enrich/candidates', { beers: [{ brewery: 'Mad Brew', name: 'Tomatol Bulgogi', abv: 4.2, style: 'Gose' }] });
    expect(db.prepare('SELECT abv, style, untappd_lookup_at, untappd_lookup_count FROM beers WHERE id = ?').get(id)).toEqual({
      abv: null, style: null, untappd_lookup_at: '2026-10-29T00:00:00.000Z', untappd_lookup_count: 3,
    });
  });

  it('a card with no row is eligible, without `linked`; a linked row answers linked', async () => {
    const { app, db } = setupAs(INSTALL);
    madBrew(db, { untappd_id: 6648348, untappd_id_source: 'search', rating_global: 4.06 });
    const res = await post(app, '/enrich/candidates', { beers: [
      { brewery: 'Nowhere Brewing', name: 'Unknown Lager' },
      { brewery: 'Mad Brew', name: 'Tomatol Bulgogi' },
    ] });
    const [none, linked] = (await res.json()).candidates;
    expect(none).toMatchObject({ eligible: true });
    expect(none).not.toHaveProperty('linked');
    expect(linked).toMatchObject({ eligible: false, linked: true });
  });

  it('a card bid that contradicts the stored link is ignored for an install, honoured for a Telegram user', async () => {
    const asInstall = setupAs(INSTALL);
    madBrew(asInstall.db, { untappd_id: 6648348, untappd_id_source: 'search', rating_global: 4.06 });
    const asUser = setupAs(USER);
    madBrew(asUser.db, { untappd_id: 6648348, untappd_id_source: 'search', rating_global: 4.06 });
    const card = { beers: [{ brewery: 'Mad Brew', name: 'Tomatol Bulgogi', bid: 111 }] };
    expect((await (await post(asInstall.app, '/enrich/candidates', card)).json()).candidates[0])
      .toMatchObject({ eligible: false, linked: true });
    expect((await (await post(asUser.app, '/enrich/candidates', card)).json()).candidates[0])
      .toMatchObject({ eligible: true });
  });

  it('a Telegram user still gets an orphan for an unknown card (regression)', async () => {
    const { app, db } = setupAs(USER);
    await post(app, '/enrich/candidates', { beers: [{ brewery: 'Nowhere Brewing', name: 'Unknown Lager' }] });
    expect(db.prepare('SELECT brewery, name, untappd_id FROM beers').all()).toEqual([
      { brewery: 'Nowhere Brewing', name: 'Unknown Lager', untappd_id: null },
    ]);
  });
});

describe('POST /enrich/result — install token: verified, positive-only (#923 §2.5)', () => {
  const PINTA = { brewery: 'Browar Pinta', name: 'Atak Chmielu', abv: 6.1 };
  const pintaRecord: HydratedBeer = {
    bid: 70951, beer_name: 'Atak Chmielu', brewery_name: 'Browar Pinta', style: 'IPA - American', abv: 6.1,
    global_rating: 3.71, beer_slug: 'pinta-atak-chmielu', brewery_alias: [], alias_alt: [], rating_count: 15873,
  };
  // Probe 2 of the spec: a real bid relayed under a name rewritten to fit the card.
  // The card's brewery must have no curated alias to Bergquell: the probe used the
  // Berquell typo card until #918 made that pairing legitimate.
  const FORGED_CARD = { brewery: 'Browar Pinta', name: 'Erdbeer', abv: 4.2 };
  const forgedHit = { bid: 46157, beer_name: 'Erdbeer', brewery_name: 'Browar Pinta', type_name: 'Fruit Beer', beer_abv: 4.2, rating_score: 3.6 };
  const bergquellRecord: HydratedBeer = {
    bid: 46157, beer_name: 'Erdbeer Porter', brewery_name: 'Bergquell Brauerei Löbau', style: 'Porter - Other',
    abv: 4.8, global_rating: 3.6, beer_slug: 'bergquell-erdbeer-porter', brewery_alias: [], alias_alt: [],
  };
  const hydrateWith = (...records: HydratedBeer[]) =>
    vi.fn(async (bids: number[]) => new Map(bids.map((b) => [b, records.find((r) => r.bid === b) ?? null] as const)));
  const relay = (card: object, ...hits: object[]) => ({ ...card, algolia: { hits }, pageUrl: 'https://beerfreak.pl/p/1' });
  const usage = (db: ReturnType<typeof setup>['db']) =>
    db.prepare('SELECT shop, enrich_results, enrich_links, enrich_rejected FROM install_usage_daily').all();

  afterEach(() => { vi.useRealTimers(); });

  it('400 for the legacy html relay — there is nothing to re-fetch it with', async () => {
    const { app } = setupAs(INSTALL, { hydrateByBid: hydrateWith(pintaRecord) });
    const res = await post(app, '/enrich/result', { ...PINTA, html: '<html></html>' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'algolia_required' });
  });

  it('a forged hit is judged by the hydrated record: not_found and beers untouched', async () => {
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrateWith(bergquellRecord) });
    const res = await post(app, '/enrich/result', relay(FORGED_CARD, forgedHit));
    expect(await res.json()).toEqual({ status: 'not_found' });
    expect(beersSnapshot(db)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS c FROM enrich_failures').get()).toEqual({ c: 0 });
  });

  it('the same forged hit from a Telegram user is still trusted, as before (regression)', async () => {
    const { app } = setupAs(USER, { hydrateByBid: hydrateWith(bergquellRecord) });
    const res = await post(app, '/enrich/result', relay(FORGED_CARD, forgedHit));
    expect(await res.json()).toMatchObject({ status: 'matched', untappd_id: 46157 });
  });

  it('an honest hit links a new row, from search, and counts one result and one link under the shop', async () => {
    const hydrate = hydrateWith(pintaRecord);
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrate });
    const res = await post(app, '/enrich/result', relay(PINTA, { bid: 70951, beer_name: 'whatever', brewery_name: 'whoever' }));
    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 70951, rating_global: 3.71 });
    expect(db.prepare('SELECT brewery, name, untappd_id, untappd_id_source FROM beers').all()).toEqual([
      { brewery: 'Browar Pinta', name: 'Atak Chmielu', untappd_id: 70951, untappd_id_source: 'search' },
    ]);
    expect(usage(db)).toEqual([{ shop: 'beerfreak.pl', enrich_results: 1, enrich_links: 1, enrich_rejected: 0 }]);
    expect(hydrate).toHaveBeenCalledTimes(1);
  });

  it('not_found leaves an existing orphan exactly as it was — no failure row, no backoff move', async () => {
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrateWith() });
    const id = seedBeer(db, {
      untappd_id: null, name: PINTA.name, brewery: PINTA.brewery, style: null, abv: null, rating_global: null,
      normalized_name: normalizeName(PINTA.name), normalized_brewery: normalizeBrewery(PINTA.brewery),
    });
    db.prepare(`UPDATE beers SET untappd_lookup_at = '2026-10-29T00:00:00.000Z', untappd_lookup_count = 2 WHERE id = ?`).run(id);
    const before = beersSnapshot(db);
    const res = await post(app, '/enrich/result', relay(PINTA, { bid: 999 }));
    expect(await res.json()).toEqual({ status: 'not_found' });
    expect(beersSnapshot(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS c FROM enrich_failures').get()).toEqual({ c: 0 });
    expect(usage(db)).toEqual([{ shop: 'beerfreak.pl', enrich_results: 1, enrich_links: 0, enrich_rejected: 0 }]);
  });

  it('a row linked while hydration was pending keeps its link and is answered with it, counting no new link', async () => {
    let db!: ReturnType<typeof setup>['db'];
    const hydrate = vi.fn(async (bids: number[]) => {
      seedBeer(db, {
        untappd_id: 1234, name: PINTA.name, brewery: PINTA.brewery, style: null, abv: 6.1, rating_global: 3.5,
        normalized_name: normalizeName(PINTA.name), normalized_brewery: normalizeBrewery(PINTA.brewery),
      });
      return new Map(bids.map((b) => [b, b === 70951 ? pintaRecord : null] as const));
    });
    const ctx = setupAs(INSTALL, { hydrateByBid: hydrate });
    db = ctx.db;
    const res = await post(ctx.app, '/enrich/result', relay(PINTA, { bid: 70951 }));
    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 1234, rating_global: 3.5 });
    expect(db.prepare('SELECT untappd_id FROM beers').all()).toEqual([{ untappd_id: 1234 }]);
    expect(usage(db)).toEqual([{ shop: 'beerfreak.pl', enrich_results: 1, enrich_links: 0, enrich_rejected: 0 }]);
  });

  it('a hydration failure is not_found with no write, and is tried exactly once', async () => {
    const hydrate = vi.fn(async () => { throw new Error('algolia 503'); });
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrate });
    const res = await post(app, '/enrich/result', relay(PINTA, { bid: 70951 }));
    expect(await res.json()).toEqual({ status: 'not_found' });
    expect(beersSnapshot(db)).toEqual([]);
    expect(hydrate).toHaveBeenCalledTimes(1);
  });

  it('an open Algolia circuit answers not_found without hydrating', async () => {
    const hydrate = hydrateWith(pintaRecord);
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrate });
    setJobState(db, 'untappd_circuit_open_until', new Date(Date.now() + 3_600_000).toISOString());
    expect(await (await post(app, '/enrich/result', relay(PINTA, { bid: 70951 }))).json()).toEqual({ status: 'not_found' });
    expect(hydrate).toHaveBeenCalledTimes(0);
    expect(beersSnapshot(db)).toEqual([]);
  });

  it('UNTAPPD_LOOKUP_ENABLED=false answers not_found without hydrating', async () => {
    const hydrate = hydrateWith(pintaRecord);
    const { app } = setupAs(INSTALL, { hydrateByBid: hydrate, env: { UNTAPPD_LOOKUP_ENABLED: false } as never });
    expect(await (await post(app, '/enrich/result', relay(PINTA, { bid: 70951 }))).json()).toEqual({ status: 'not_found' });
    expect(hydrate).toHaveBeenCalledTimes(0);
  });

  it('never runs the paid web fallback for an install, even on zero candidates', async () => {
    const webFallback = vi.fn(async () => null);
    const { app } = setupAs(INSTALL, { hydrateByBid: hydrateWith(), webFallback });
    await post(app, '/enrich/result', relay(PINTA));
    expect(webFallback).toHaveBeenCalledTimes(0);
  });

  it('ignores a shop-published bid: an existing search link is answered, never replaced', async () => {
    const hydrate = hydrateWith(pintaRecord);
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrate });
    seedBeer(db, {
      untappd_id: 70951, untappd_id_source: 'search', name: PINTA.name, brewery: PINTA.brewery, style: null, abv: 6.1,
      rating_global: 3.71, normalized_name: normalizeName(PINTA.name), normalized_brewery: normalizeBrewery(PINTA.brewery),
    });
    const res = await post(app, '/enrich/result', { ...relay(PINTA, { bid: 12345 }), bid: 12345, brand: 'Browar Pinta' });
    expect(await res.json()).toEqual({ status: 'matched', untappd_id: 70951, rating_global: 3.71 });
    expect(db.prepare('SELECT untappd_id FROM beers').all()).toEqual([{ untappd_id: 70951 }]);
    expect(hydrate).toHaveBeenCalledTimes(0);
  });

  it('the 201st call of a Warsaw day is 429 and counted; the next day the install may enrich again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-30T12:00:00.000Z'));
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrateWith() });
    db.prepare(`INSERT INTO install_usage_daily (date, install_id, shop, enrich_results) VALUES ('2026-10-30', ?, 'a.pl', 150), ('2026-10-30', ?, 'b.pl', 50)`)
      .run(INSTALL.installId, INSTALL.installId);
    const res = await post(app, '/enrich/result', relay(PINTA));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'enrich_limit' });
    expect(db.prepare(`SELECT enrich_rejected FROM install_usage_daily WHERE shop = 'beerfreak.pl'`).get()).toEqual({ enrich_rejected: 1 });
    // 23:30 UTC on 30 October is already the 31st in Warsaw.
    vi.setSystemTime(new Date('2026-10-30T23:30:00.000Z'));
    expect(warsawDateAndHour(new Date()).date).toBe('2026-10-31');
    expect((await post(app, '/enrich/result', relay(PINTA))).status).toBe(200);
  });

  it('199 accepted calls leave one slot (the boundary)', async () => {
    const { app, db } = setupAs(INSTALL, { hydrateByBid: hydrateWith() });
    db.prepare(`INSERT INTO install_usage_daily (date, install_id, shop, enrich_results) VALUES (?, ?, 'a.pl', 199)`)
      .run(warsawDateAndHour(new Date()).date, INSTALL.installId);
    expect((await post(app, '/enrich/result', relay(PINTA))).status).toBe(200);
    expect((await post(app, '/enrich/result', relay(PINTA))).status).toBe(429);
  });
});
