import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { cardAbv, cardText } from '../../domain/card-text';
import { pinMatch } from '../../domain/pin-match';
import type { HydratedBeer } from '../../sources/untappd/search';
import { recordEnrichFailure } from '../../storage/enrich_failures';
import { insertLegacyDisposition } from '../../storage/legacy-orphan-dispositions';
import { upsertMatch } from '../../storage/match_links';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { databaseIdentity } from '../db-identity';
import type { MergeProof } from '../merge-proof';
import type { BudgetClass } from '../search-budget';
import { GateRefused, type UntappdGate } from '../untappd-gate';
import { openWritableDb } from '../write-db';
import { decideSkill } from './decide-skill';
import { createSkillRegistry } from './registry';

const silent = pino({ level: 'silent' });
const ctx = { log: silent };
const NOW = new Date('2026-12-05T15:00:00.000Z');
const REV = 'abcdef0123456789abcdef0123456789abcdef01';
const HEAD = '1111111111111111111111111111111111111111';
const FILE_COMMIT = '2222222222222222222222222222222222222222';
const MERGE_COMMIT = '3333333333333333333333333333333333333333';
const PR = 1100;
const BID = 5039134;
const BREWERY = 'Brokreacja Brewery';

type Writer = ReturnType<typeof openDb>;
type Ids = { orphan: number; canonical: number | null; other: number | null };

const TARGET: HydratedBeer = {
  bid: BID, beer_name: 'Test Drive', brewery_name: 'Brokreacja', style: 'IPA - Session', abv: 0.5,
  global_rating: 3.4, beer_slug: 'brokreacja-test-drive', brewery_alias: [],
};

// The decision of the spec's example, for the orphan this fixture seeds.
const setDecision = (ids: Ids) => ({
  kind: 'pin',
  id: `2026-12-05-pin-${ids.orphan}`,
  issue: 203,
  beer: { id: ids.orphan, brewery: BREWERY, name: 'TEST DRIVE', abv: 0.5 },
  links: [
    { ontapRef: 'TEST DRIVE', breweryRef: BREWERY },
    { ontapRef: 'TEST DRIVE ORANGE', breweryRef: BREWERY },
  ],
  target: { bid: BID, brewery: 'Brokreacja', name: 'Test Drive' },
  outcome: { kind: 'set' },
});
const mergedInto = (canonicalId: number) => (ids: Ids) => ({ ...setDecision(ids), outcome: { kind: 'merged', canonicalId } });

function seedRow(db: Writer, brewery: string, name: string, abv: number | null, untappdId: number | null): number {
  return seedBeer(db, {
    untappd_id: untappdId, name, brewery, style: null, abv, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
  });
}

const okProof = (content: unknown): MergeProof => ({
  ok: true, content, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: PR, mergeCommit: MERGE_COMMIT,
});

interface FixtureOpts {
  /** `canonical`: a row that already owns BID; `other`: a row that does not. */
  canonical?: 'owns-bid' | 'no-bid';
  other?: 'owns-bid';
  decision?: (ids: Ids) => unknown;
  /** The id the call names; by default the decision of the seeded orphan. */
  decisionId?: (ids: Ids) => string;
  proof?: (content: unknown) => MergeProof;
  hydrate?: (bids: number[], f: { path: string; ids: Ids }) => Promise<Map<number, HydratedBeer | null>>;
  openWritable?: (path: string) => DB;
  /** Wraps the service's read handle (to interleave another writer between its reads). */
  readDb?: (db: DB, f: { path: string; ids: Ids }) => DB;
  logStream?: Writable;
}

const handles: DB[] = [];
afterEach(() => { for (const h of handles.splice(0)) h.close(); });

// One orphan (Brokreacja Brewery / TEST DRIVE, 0.5 %) with two tap links and one enrich failure, as
// П4 of the spec found it before the manual pin; optionally a canonical and an unrelated row.
function fixture(opts: FixtureOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-decide-'));
  const path = join(dir, 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  const orphan = seedRow(writer, BREWERY, 'TEST DRIVE', 0.5, null);
  upsertMatch(writer, BREWERY, 'TEST DRIVE', orphan, 0.9);
  upsertMatch(writer, BREWERY, 'TEST DRIVE ORANGE', orphan, 0.9);
  recordEnrichFailure(writer, {
    beer_id: orphan, brewery: BREWERY, name: 'TEST DRIVE', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-12-04T08:00:00Z',
  });
  const canonical = opts.canonical === undefined ? null
    : seedRow(writer, 'Brokreacja', 'Test Drive', 0.5, opts.canonical === 'owns-bid' ? BID : null);
  const other = opts.other === undefined ? null : seedRow(writer, 'Somebody Else', 'Another Beer', 5.0, BID);
  writer.close();
  const ids: Ids = { orphan, canonical, other };
  const decision = (opts.decision ?? setDecision)(ids);
  const decisionId = (opts.decisionId ?? ((i: Ids) => `2026-12-05-pin-${i.orphan}`))(ids);

  const opened = openReadOnlyDb(path);
  handles.push(opened);
  const readDb = opts.readDb === undefined ? opened : opts.readDb(opened, { path, ids });
  const calls = { prove: [] as string[], hydrate: [] as { cls: BudgetClass; bids: number[] }[], opened: 0 };
  const hydrate = opts.hydrate ?? (async () => new Map([[BID, TARGET]]));
  const gate: UntappdGate = {
    forClass: (cls) => ({
      search: async () => { throw new Error('decide must not search'); },
      hydrateByBid: async (bids) => { calls.hydrate.push({ cls, bids }); return hydrate(bids, { path, ids }); },
    }),
    remaining: () => ({ search: 10, adjudicate: 10 }),
  };
  const open = opts.openWritable ?? openWritableDb;
  const skill = decideSkill({
    readDb,
    openWritable: () => { calls.opened += 1; return open(path); },
    sameDatabase: databaseIdentity(path),
    prove: async (id) => { calls.prove.push(id); return (opts.proof ?? okProof)(decision); },
    readIssue: async () => { throw new Error('a pin decision must not read an issue'); },
    gate, codeRevision: REV, log: opts.logStream ? pino({ level: 'info' }, opts.logStream) : silent, now: () => NOW,
  });
  const registry = createSkillRegistry([skill]);
  const dispatch = (request: Record<string, unknown> = { decisionId }) => registry.dispatch({ skill: 'decide', ...request }, ctx);
  const read = <T>(fn: (db: DB) => T): T => { const db = openReadOnlyDb(path); try { return fn(db); } finally { db.close(); } };
  // Everything decide or pinMatch could write.
  const state = () => read((db) => ({
    beers: db.prepare('SELECT * FROM beers ORDER BY id').all(),
    links: db.prepare('SELECT * FROM match_links ORDER BY id').all(),
    failures: db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all(),
  }));
  const write = (change: (db: Writer) => void) => { const w = openDb(path); try { change(w); } finally { w.close(); } };
  return { ids, path, decisionId, skill, dispatch, calls, read, state, write };
}

const data = (outcome: unknown) => (outcome as { parts: { content: { value: Record<string, unknown> } }[] }).parts[0].content.value;
const linksOf = (f: ReturnType<typeof fixture>) => f.read((db) => db.prepare(
  'SELECT ontap_ref, brewery_ref, untappd_beer_id, reviewed_by_user FROM match_links ORDER BY ontap_ref',
).all());
const rowOf = (f: ReturnType<typeof fixture>, id: number) => f.read((db) => db.prepare(
  'SELECT id, untappd_id, untappd_id_source, untappd_lookup_at FROM beers WHERE id = ?',
).get(id));
const failureCount = (f: ReturnType<typeof fixture>) => f.read((db) => db.prepare('SELECT COUNT(*) AS n FROM enrich_failures').get());

function capture() {
  const lines: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
  return { lines, logStream, parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('a set decision', () => {
  test('applied: the exact answer, the bid on the row as curated, both links pinned, the failure row gone', async () => {
    const f = fixture();
    const before = { row: rowOf(f, f.ids.orphan), links: linksOf(f), failures: failureCount(f) };
    const outcome = await f.dispatch();
    expect({
      before,
      outcome,
      row: rowOf(f, f.ids.orphan), links: linksOf(f), failures: failureCount(f),
      calls: f.calls,
    }).toEqual({
      before: {
        row: { id: f.ids.orphan, untappd_id: null, untappd_id_source: null, untappd_lookup_at: null },
        links: [
          { ontap_ref: 'TEST DRIVE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 0 },
          { ontap_ref: 'TEST DRIVE ORANGE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 0 },
        ],
        failures: { n: 1 },
      },
      outcome: {
        kind: 'completed',
        parts: [{
          content: {
            $case: 'data',
            value: {
              decisionId: f.decisionId, kind: 'pin', result: 'applied', pin: { kind: 'set', beerId: f.ids.orphan },
              pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
            },
          },
          metadata: undefined, filename: '', mediaType: 'application/json',
        }],
      },
      row: { id: f.ids.orphan, untappd_id: BID, untappd_id_source: 'curated', untappd_lookup_at: '2026-12-05T15:00:00.000Z' },
      links: [
        { ontap_ref: 'TEST DRIVE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 1 },
        { ontap_ref: 'TEST DRIVE ORANGE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 1 },
      ],
      failures: { n: 0 },
      calls: { prove: [f.decisionId], hydrate: [{ cls: 'search', bids: [BID] }], opened: 1 },
    });
  });

  test('sent again: already_applied, no writable handle, no Untappd call, nothing changed', async () => {
    const f = fixture();
    await f.dispatch();
    const afterFirst = f.state();
    const second = await f.dispatch();
    expect({ answer: data(second), calls: f.calls, unchanged: f.state() }).toEqual({
      answer: {
        decisionId: f.decisionId, kind: 'pin', result: 'already_applied', pin: null,
        pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
      },
      calls: { prove: [f.decisionId, f.decisionId], hydrate: [{ cls: 'search', bids: [BID] }], opened: 1 },
      unchanged: afterFirst,
    });
  });

  // refresh-ontap attaches a new spelling to the linked row unpinned (upsertMatch writes
  // reviewed_by_user = 0): this decision's own effect is still complete.
  test('applied, then the matcher attached a new unpinned spelling: sent again, already_applied, nothing written', async () => {
    const f = fixture();
    await f.dispatch();
    f.write((w) => { upsertMatch(w, BREWERY, 'TEST DRIVE IPA', f.ids.orphan, 0.9); });
    const before = f.state();
    const second = await f.dispatch();
    expect({ result: data(second).result, pin: data(second).pin, opened: f.calls.opened, hydrate: f.calls.hydrate.length, unchanged: f.state() })
      .toEqual({ result: 'already_applied', pin: null, opened: 1, hydrate: 1, unchanged: before });
  });

  test('applied, then a new spelling attached AND a spelling of the file unpinned: decision_stale (links), nothing written', async () => {
    const log = capture();
    const f = fixture({ logStream: log.logStream });
    await f.dispatch();
    f.write((w) => {
      upsertMatch(w, BREWERY, 'TEST DRIVE IPA', f.ids.orphan, 0.9);
      w.prepare("UPDATE match_links SET reviewed_by_user = 0 WHERE ontap_ref = 'TEST DRIVE ORANGE'").run();
    });
    const before = f.state();
    const second = await f.dispatch();
    expect({ outcome: second, opened: f.calls.opened, unchanged: f.state(), field: log.parsed().filter((l) => l.level === 40).map((l) => l.field) })
      .toEqual({ outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 1, unchanged: before, field: ['links'] });
  });

  test('the success log line names the decision, the PR and what pinMatch did', async () => {
    const log = capture();
    const f = fixture({ logStream: log.logStream });
    await f.dispatch();
    expect(log.parsed().map(({ level, msg, decisionId, pullRequest, pin }) => ({ level, msg, decisionId, pullRequest, pin }))).toEqual([{
      level: 30, msg: 'data-agent: decide pinned the decision', decisionId: f.decisionId, pullRequest: PR,
      pin: { kind: 'set', beerId: f.ids.orphan },
    }]);
  });

  test('a target whose brewery and name differ only in case, diacritics and punctuation is applied', async () => {
    const f = fixture({ hydrate: async () => new Map([[BID, { ...TARGET, brewery_name: 'BROKREACJA', beer_name: 'Tést-Drívé' }]]) });
    const outcome = await f.dispatch();
    expect({ result: data(outcome).result, row: rowOf(f, f.ids.orphan) }).toEqual({
      result: 'applied',
      row: { id: f.ids.orphan, untappd_id: BID, untappd_id_source: 'curated', untappd_lookup_at: '2026-12-05T15:00:00.000Z' },
    });
  });

  test('a link whose tap names no brewery is compared as the empty brewery_ref match_links stores', async () => {
    const f = fixture({
      decision: (ids) => ({ ...setDecision(ids), links: [...setDecision(ids).links, { ontapRef: 'TEST DRIVE (keg)', breweryRef: '' }] }),
    });
    f.write((w) => { upsertMatch(w, null, 'TEST DRIVE (keg)', f.ids.orphan, 0.9); });
    const outcome = await f.dispatch();
    expect({ result: data(outcome).result, keg: linksOf(f)[1] }).toEqual({
      result: 'applied',
      keg: { ontap_ref: 'TEST DRIVE (keg)', brewery_ref: '', untappd_beer_id: f.ids.orphan, reviewed_by_user: 1 },
    });
  });
});

describe('a merged decision', () => {
  test('applied: both links moved to the canonical row and pinned, the orphan gone, the canonical row curated', async () => {
    const f = fixture({ canonical: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) });
    const canonical = f.ids.canonical as number;
    const outcome = await f.dispatch();
    expect({
      answer: data(outcome),
      orphan: rowOf(f, f.ids.orphan), canonical: f.read((db) => db.prepare('SELECT untappd_id, untappd_id_source FROM beers WHERE id = ?').get(canonical)),
      links: linksOf(f), failures: failureCount(f), calls: f.calls,
    }).toEqual({
      answer: {
        decisionId: f.decisionId, kind: 'pin', result: 'applied', pin: { kind: 'merged', canonicalId: canonical, redirected: 2 },
        pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
      },
      orphan: undefined,
      canonical: { untappd_id: BID, untappd_id_source: 'curated' },
      links: [
        { ontap_ref: 'TEST DRIVE', brewery_ref: BREWERY, untappd_beer_id: canonical, reviewed_by_user: 1 },
        { ontap_ref: 'TEST DRIVE ORANGE', brewery_ref: BREWERY, untappd_beer_id: canonical, reviewed_by_user: 1 },
      ],
      failures: { n: 0 },
      calls: { prove: [f.decisionId], hydrate: [{ cls: 'search', bids: [BID] }], opened: 1 },
    });
  });

  test('sent again: already_applied from the canonical row and its pinned links, no writable handle, no Untappd call', async () => {
    const f = fixture({ canonical: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) });
    await f.dispatch();
    const afterFirst = f.state();
    const second = await f.dispatch();
    expect({ result: data(second).result, pin: data(second).pin, opened: f.calls.opened, hydrate: f.calls.hydrate.length, unchanged: f.state() })
      .toEqual({ result: 'already_applied', pin: null, opened: 1, hydrate: 1, unchanged: afterFirst });
  });

  // The orphan row is gone, so "applied" can only be read off the canonical row and the links.
  test.each([
    ['a link of the file was unpinned since', (w: Writer) => { w.prepare("UPDATE match_links SET reviewed_by_user = 0 WHERE ontap_ref = 'TEST DRIVE ORANGE'").run(); }, 'links'],
    ['a link of the file was moved to another row since', (w: Writer) => {
      const elsewhere = seedRow(w, 'Elsewhere', 'Elsewhere', null, null);
      w.prepare("UPDATE match_links SET untappd_beer_id = ? WHERE ontap_ref = 'TEST DRIVE ORANGE'").run(elsewhere);
    }, 'links'],
    ['the canonical row lost the bid since', (w: Writer) => { w.prepare('UPDATE beers SET untappd_id = NULL WHERE untappd_id = ?').run(BID); }, 'outcome'],
  ])('orphan gone after the merge, but %s: decision_stale, nothing written', async (_label, change, field) => {
    const log = capture();
    const f = fixture({ canonical: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids), logStream: log.logStream });
    await f.dispatch();
    f.write(change);
    const before = f.state();
    const outcome = await f.dispatch();
    expect({ outcome, opened: f.calls.opened, hydrate: f.calls.hydrate.length, unchanged: f.state(), warn: log.parsed().filter((l) => l.level === 40).map((l) => l.field) })
      .toEqual({ outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 1, hydrate: 1, unchanged: before, warn: [field] });
  });

  test('a merge for a row without tap links is refused as pin_would_not_hold before Untappd and the write', async () => {
    const f = fixture({ canonical: 'owns-bid', decision: (ids) => ({ ...mergedInto(ids.canonical as number)(ids), links: [] }) });
    f.write((w) => { w.prepare('DELETE FROM match_links WHERE untappd_beer_id = ?').run(f.ids.orphan); });
    const before = f.state();
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, hydrate: f.calls.hydrate.length, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'pin_would_not_hold' }, opened: 0, hydrate: 0, unchanged: before });
  });
});

describe('every difference between the file and the database is decision_stale, before Untappd and the write', () => {
  const noChange = () => undefined;
  test.each<[string, FixtureOpts, (w: Writer, ids: Ids) => void, string]>([
    ['the row was renamed', {}, (w, ids) => { w.prepare("UPDATE beers SET name = 'TEST DRIVE 2' WHERE id = ?").run(ids.orphan); }, 'beer.name'],
    ['the row has another brewery', {}, (w, ids) => { w.prepare("UPDATE beers SET brewery = 'Brokreacja' WHERE id = ?").run(ids.orphan); }, 'beer.brewery'],
    ['the row has another ABV', {}, (w, ids) => { w.prepare('UPDATE beers SET abv = 0.6 WHERE id = ?').run(ids.orphan); }, 'beer.abv'],
    ['the row lost its ABV', {}, (w, ids) => { w.prepare('UPDATE beers SET abv = NULL WHERE id = ?').run(ids.orphan); }, 'beer.abv'],
    ['the row has a link the file does not name', {}, (w, ids) => { upsertMatch(w, BREWERY, 'TEST DRIVE IPA', ids.orphan, 0.9); }, 'links'],
    ['the row lost a link the file names', {}, (w) => { w.prepare("DELETE FROM match_links WHERE ontap_ref = 'TEST DRIVE ORANGE'").run(); }, 'links'],
    ['a link of the file has another breweryRef', {
      decision: (ids) => ({ ...setDecision(ids), links: [{ ontapRef: 'TEST DRIVE', breweryRef: BREWERY }, { ontapRef: 'TEST DRIVE ORANGE', breweryRef: 'Brokreacja' }] }),
    }, noChange, 'links'],
    ['the row does not exist', {
      decision: (ids) => ({ ...setDecision(ids), id: '2026-12-05-pin-999', beer: { ...setDecision(ids).beer, id: 999 } }),
      decisionId: () => '2026-12-05-pin-999',
    }, noChange, 'beer.id'],
    ['the file says set, but the bid already has a row', { other: 'owns-bid' }, noChange, 'outcome'],
    ['the file says set and the row has the bid, but a link was unpinned since',
      {}, (w, ids) => {
        w.prepare("UPDATE beers SET untappd_id = ?, untappd_id_source = 'curated' WHERE id = ?").run(BID, ids.orphan);
        w.prepare("UPDATE match_links SET reviewed_by_user = 1 WHERE ontap_ref = 'TEST DRIVE'").run();
      }, 'outcome'],
    ['the file says set and the row has the bid with every link pinned, but not as curated',
      {}, (w, ids) => {
        w.prepare("UPDATE beers SET untappd_id = ?, untappd_id_source = 'search' WHERE id = ?").run(BID, ids.orphan);
        w.prepare('UPDATE match_links SET reviewed_by_user = 1').run();
      }, 'outcome'],
    ['the file says merged into A, but the bid has row B', { canonical: 'no-bid', other: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) },
      noChange, 'outcome'],
    ['the file says merged, but the bid is free', { canonical: 'no-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) }, noChange, 'outcome'],
    // The human approved "orphan → target", not "replace Untappd beer 111 by target".
    ['the file says set, but the row was linked to another Untappd beer since', {}, (w, ids) => {
      w.prepare("UPDATE beers SET untappd_id = 111, untappd_id_source = 'checkin', rating_global = 4.1 WHERE id = ?").run(ids.orphan);
    }, 'beer.untappd_id'],
    ['the file says merged, but the row was linked to another Untappd beer since', { canonical: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) }, (w, ids) => {
      w.prepare("UPDATE beers SET untappd_id = 111, untappd_id_source = 'checkin' WHERE id = ?").run(ids.orphan);
    }, 'beer.untappd_id'],
    ['the row has an active inactive-orphan disposition', {}, (w, ids) => {
      insertLegacyDisposition(w, {
        beerId: ids.orphan, issueNumber: 677, cardBrewery: BREWERY, cardName: 'TEST DRIVE', cardAbv: 0.5,
        breweryText: cardText(BREWERY), nameText: cardText('TEST DRIVE'), abvKey: cardAbv(0.5),
        failureSourceUrl: '', reason: 'Identity unknown', evidenceUrl: 'https://example.com/evidence',
        operator: 'test', inactiveAt: '2026-09-23T00:00:00Z',
      });
    }, 'disposition'],
  ])('%s', async (_label, opts, change, field) => {
    const log = capture();
    const f = fixture({ ...opts, logStream: log.logStream });
    f.write((w) => change(w, f.ids));
    const before = f.state();
    const outcome = await f.dispatch();
    expect({
      outcome, opened: f.calls.opened, hydrate: f.calls.hydrate.length, unchanged: f.state(),
      warn: log.parsed().map(({ level, msg, reason, field: logged }) => ({ level, msg, reason, field: logged })),
    }).toEqual({
      outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 0, hydrate: 0, unchanged: before,
      warn: [{ level: 40, msg: 'data-agent: decide refused', reason: 'decision_stale', field }],
    });
  });

  test('the stale log line names the field and the decision, and repeats no value of the file or the row', async () => {
    const log = capture();
    const f = fixture({ logStream: log.logStream });
    f.write((w) => { w.prepare("UPDATE beers SET name = 'Renamed Lager' WHERE id = ?").run(f.ids.orphan); });
    await f.dispatch();
    expect(log.parsed().map((l) => Object.keys(l).filter((k) => !['time', 'pid', 'hostname'].includes(k)).sort())).toEqual([
      ['decisionId', 'field', 'level', 'msg', 'reason'],
    ]);
    expect([BREWERY, 'TEST DRIVE', 'Renamed Lager', 'Brokreacja', String(BID)].filter((v) => log.lines.join('').includes(v))).toEqual([]);
  });
});

describe('the target as Untappd has it now', () => {
  // Not decision_stale: a temporary Untappd gap must not burn the human's approval. The decision is
  // not executed yet, and the next run asks again.
  test.each<[string, Map<number, HydratedBeer | null>]>([
    ['Untappd has no such bid (null)', new Map([[BID, null]])],
    ['no record that could be trusted (absent)', new Map()],
  ])('%s: target_unavailable, one search-class call, nothing written', async (_label, answer) => {
    const log = capture();
    const f = fixture({ hydrate: async () => answer, logStream: log.logStream });
    const before = f.state();
    expect({ outcome: await f.dispatch(), hydrate: f.calls.hydrate, opened: f.calls.opened, unchanged: f.state(), warn: log.parsed().map((l) => [l.reason, l.field]) })
      .toEqual({ outcome: { kind: 'refused', reason: 'target_unavailable' }, hydrate: [{ cls: 'search', bids: [BID] }], opened: 0, unchanged: before, warn: [['target_unavailable', undefined]] });
  });

  // parseHydratedBeer turns a missing beer_name/brewery_name into '': a record that cannot be trusted,
  // not proof that the target changed.
  test.each<[string, HydratedBeer]>([
    ['an empty name', { ...TARGET, beer_name: '' }],
    ['a whitespace name', { ...TARGET, beer_name: '  ' }],
    ['an empty brewery', { ...TARGET, brewery_name: '' }],
    ['a whitespace brewery', { ...TARGET, brewery_name: '\t' }],
  ])('a record with %s: target_unavailable, nothing written', async (_label, record) => {
    const f = fixture({ hydrate: async () => new Map([[BID, record]]) });
    const before = f.state();
    expect({ outcome: await f.dispatch(), hydrate: f.calls.hydrate.length, opened: f.calls.opened, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'target_unavailable' }, hydrate: 1, opened: 0, unchanged: before });
  });

  test.each<[string, Map<number, HydratedBeer | null>, string]>([
    ['another name', new Map([[BID, { ...TARGET, beer_name: 'Test Drive Orange' }]]), 'target.name'],
    ['another brewery', new Map([[BID, { ...TARGET, brewery_name: 'Brokreacja Brewing' }]]), 'target.brewery'],
  ])('%s: decision_stale, one search-class call, nothing written', async (_label, answer, field) => {
    const log = capture();
    const f = fixture({ hydrate: async () => answer, logStream: log.logStream });
    const before = f.state();
    expect({ outcome: await f.dispatch(), hydrate: f.calls.hydrate, opened: f.calls.opened, unchanged: f.state(), field: log.parsed().map((l) => l.field) })
      .toEqual({ outcome: { kind: 'refused', reason: 'decision_stale' }, hydrate: [{ cls: 'search', bids: [BID] }], opened: 0, unchanged: before, field: [field] });
  });

  test.each(['budget_exhausted', 'circuit_open'] as const)('the gate refuses as %s: that reason, nothing written', async (reason) => {
    const f = fixture({ hydrate: async () => { throw new GateRefused(reason); } });
    const before = f.state();
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason }, opened: 0, unchanged: before });
  });

  test('an Untappd error that is not a gate refusal fails the call, nothing written', async () => {
    const f = fixture({ hydrate: async () => { throw new Error('upstream 502'); } });
    const before = f.state();
    await expect(f.skill.run({ decisionId: f.decisionId }, ctx)).rejects.toThrow('upstream 502');
    expect({ opened: f.calls.opened, unchanged: f.state() }).toEqual({ opened: 0, unchanged: before });
  });
});

describe('the preliminary check reads one snapshot', () => {
  // Another process applies the same merge pin between the preliminary check's read of the orphan row
  // and its read of the row's links. Read outside one transaction, the check would see the orphan
  // still there and no links on it, and answer the final decision_stale; read in one snapshot it sees
  // the state before the merge, goes on, and the write transaction finds the pin applied.
  test('a merge pin committed between the reads of the row and of its links: already_applied, not decision_stale', async () => {
    const LINKS_OF_ROW = 'SELECT ontap_ref, brewery_ref, untappd_beer_id, reviewed_by_user FROM match_links WHERE untappd_beer_id = ?';
    let interleaved = 0;
    const f = fixture({
      canonical: 'owns-bid',
      decision: (ids) => mergedInto(ids.canonical as number)(ids),
      readDb: (db, { path, ids }) => {
        // Once, on the first read of the links, before it runs: then the hook removes itself.
        const before = new Map<string, () => void>([[LINKS_OF_ROW, () => {
          before.delete(LINKS_OF_ROW);
          interleaved += 1;
          const w = openDb(path);
          try { w.transaction(() => pinMatch(w, ids.orphan, BID, '2026-12-05T14:59:00.000Z'))(); } finally { w.close(); }
        }]]);
        const prepare = (sql: string) => { before.get(sql)?.(); return db.prepare(sql); };
        // Everything but prepare is the handle's own, bound to it (better-sqlite3 checks `this`).
        return new Proxy(db, {
          get: (target, prop) => (prop === 'prepare' ? prepare : Reflect.get(target, prop, target).bind(target)),
        });
      },
    });
    const outcome = await f.dispatch();
    expect({ interleaved, outcome, opened: f.calls.opened, hydrate: f.calls.hydrate.length, orphan: rowOf(f, f.ids.orphan) }).toEqual({
      interleaved: 1,
      outcome: {
        kind: 'completed',
        parts: [{
          content: { $case: 'data', value: {
            decisionId: f.decisionId, kind: 'pin', result: 'already_applied', pin: null, pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
          } },
          metadata: undefined, filename: '', mediaType: 'application/json',
        }],
      },
      opened: 1, hydrate: 1, orphan: undefined,
    });
  });
});

describe('the state is checked again inside the write transaction', () => {
  // The bot attaches another tap spelling to the row while decide waits for Untappd: pinMatch would
  // pin it too, and the human never saw it.
  test('a link added during the Untappd call: decision_stale, the new link not pinned, the bid not set', async () => {
    const f = fixture({
      hydrate: async (_bids, { path, ids }) => {
        const w = openDb(path);
        upsertMatch(w, BREWERY, 'TEST DRIVE IPA', ids.orphan, 0.9);
        w.close();
        return new Map([[BID, TARGET]]);
      },
    });
    const outcome = await f.dispatch();
    expect({ outcome, opened: f.calls.opened, row: rowOf(f, f.ids.orphan), links: linksOf(f), failures: failureCount(f) }).toEqual({
      outcome: { kind: 'refused', reason: 'decision_stale' },
      opened: 1,
      row: { id: f.ids.orphan, untappd_id: null, untappd_id_source: null, untappd_lookup_at: null },
      links: [
        { ontap_ref: 'TEST DRIVE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 0 },
        { ontap_ref: 'TEST DRIVE IPA', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 0 },
        { ontap_ref: 'TEST DRIVE ORANGE', brewery_ref: BREWERY, untappd_beer_id: f.ids.orphan, reviewed_by_user: 0 },
      ],
      failures: { n: 1 },
    });
  });

  test('the bid taken by another row during the Untappd call: decision_stale, nothing written', async () => {
    const f = fixture({
      hydrate: async (_bids, { path }) => {
        const w = openDb(path);
        seedRow(w, 'Somebody Else', 'Another Beer', 5.0, BID);
        w.close();
        return new Map([[BID, TARGET]]);
      },
    });
    const outcome = await f.dispatch();
    expect({ outcome, opened: f.calls.opened, row: rowOf(f, f.ids.orphan) }).toEqual({
      outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 1,
      row: { id: f.ids.orphan, untappd_id: null, untappd_id_source: null, untappd_lookup_at: null },
    });
  });

  test.each<[string, FixtureOpts]>([
    ['set', {}],
    ['merged', { canonical: 'owns-bid', decision: (ids) => mergedInto(ids.canonical as number)(ids) }],
  ])('%s: the row linked to another Untappd beer during the Untappd call: decision_stale, nothing written', async (_label, opts) => {
    const log = capture();
    let afterChange: unknown;
    const f = fixture({
      ...opts,
      logStream: log.logStream,
      hydrate: async (_bids, { path, ids }) => {
        const w = openDb(path);
        w.prepare("UPDATE beers SET untappd_id = 111, untappd_id_source = 'checkin' WHERE id = ?").run(ids.orphan);
        w.close();
        afterChange = f.state();
        return new Map([[BID, TARGET]]);
      },
    });
    const outcome = await f.dispatch();
    expect({ outcome, opened: f.calls.opened, unchanged: f.state(), field: log.parsed().map((l) => l.field) }).toEqual({
      outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 1, unchanged: afterChange, field: ['beer.untappd_id'],
    });
  });

  test('pinned by hand during the Untappd call: already_applied, pinMatch not run again', async () => {
    const f = fixture({
      hydrate: async (_bids, { path, ids }) => {
        const w = openDb(path);
        pinMatch(w, ids.orphan, BID, '2026-12-05T14:59:00.000Z');
        w.close();
        return new Map([[BID, TARGET]]);
      },
    });
    const outcome = await f.dispatch();
    expect({ result: data(outcome).result, pin: data(outcome).pin, opened: f.calls.opened, row: rowOf(f, f.ids.orphan) }).toEqual({
      result: 'already_applied', pin: null, opened: 1,
      row: { id: f.ids.orphan, untappd_id: BID, untappd_id_source: 'curated', untappd_lookup_at: '2026-12-05T14:59:00.000Z' },
    });
  });

  // IMMEDIATE takes the write lock before the first read of the recheck. Another process holds the
  // lock with a new link of the row not yet committed, and commits it 200 ms after decide's Untappd
  // call returns: decide's transaction waits for the lock (busy timeout 1000 ms) and then reads the
  // committed link. A deferred transaction would read without the link, and its first write would
  // fail at once with SQLITE_BUSY.
  test('a writer holding the lock with a new link: decide waits for it, sees the link, decision_stale', async () => {
    const f = fixture({
      hydrate: async () => { child.stdin.write('commit\n'); return new Map([[BID, TARGET]]); },
    });
    const script = [
      "const Database = require('better-sqlite3');",
      'const db = new Database(process.argv[1], { timeout: 1000 });',
      "db.prepare('BEGIN IMMEDIATE').run();",
      "db.prepare(\"INSERT INTO match_links (ontap_ref, brewery_ref, untappd_beer_id, confidence) VALUES ('TEST DRIVE IPA', ?, ?, 0.9)\").run(process.argv[2], Number(process.argv[3]));",
      "process.stdout.write('locked\\n');",
      "process.stdin.once('data', () => setTimeout(() => { db.prepare('COMMIT').run(); db.close(); process.exit(0); }, 200));",
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script, f.path, BREWERY, String(f.ids.orphan)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const [locked] = await once(child.stdout, 'data') as [Buffer];
    const outcome = await f.dispatch();
    const [code] = await once(child, 'exit') as [number];
    expect({ locked: String(locked), code, outcome, opened: f.calls.opened, row: rowOf(f, f.ids.orphan), links: linksOf(f).map((l) => (l as { reviewed_by_user: number }).reviewed_by_user) })
      .toEqual({
        locked: 'locked\n', code: 0, outcome: { kind: 'refused', reason: 'decision_stale' }, opened: 1,
        row: { id: f.ids.orphan, untappd_id: null, untappd_id_source: null, untappd_lookup_at: null },
        links: [0, 0, 0],
      });
  });

  // IMMEDIATE takes the write lock before the first read: with another writer holding it, the
  // transaction does not start, and the busy timeout of the write opener ends it as busy.
  test('another writer holding the lock: busy, nothing written', async () => {
    const f = fixture();
    const before = f.state();
    const holder = openDb(f.path);
    holder.prepare('BEGIN IMMEDIATE').run();
    const outcome = await f.dispatch();
    holder.prepare('ROLLBACK').run();
    holder.close();
    expect({ outcome, opened: f.calls.opened, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'busy' }, opened: 1, unchanged: before });
  });
});

describe('the consent and the file', () => {
  test.each(['decision_not_merged', 'github_unavailable'] as const)('the proof answers %s: that reason, no Untappd call, no writable handle', async (reason) => {
    const f = fixture({ proof: () => ({ ok: false, reason }) });
    expect({ outcome: await f.dispatch(), hydrate: f.calls.hydrate.length, opened: f.calls.opened })
      .toEqual({ outcome: { kind: 'refused', reason }, hydrate: 0, opened: 0 });
  });

  test.each<[string, (ids: Ids) => unknown]>([
    ['a file missing its target', (ids) => { const { target: _t, ...rest } = setDecision(ids); return rest; }],
    ['a file with a field beyond the schema', (ids) => ({ ...setDecision(ids), force: true })],
    ['a file whose id is another decision', (ids) => ({ ...setDecision(ids), id: `2026-12-06-pin-${ids.orphan}` })],
    ['a file that is not JSON (the proof hands it over as a string)', () => '{"kind": "pin",'],
  ])('%s: decision_invalid, no Untappd call, no writable handle', async (_label, decision) => {
    const f = fixture({ decision });
    expect({ outcome: await f.dispatch(), hydrate: f.calls.hydrate.length, opened: f.calls.opened })
      .toEqual({ outcome: { kind: 'refused', reason: 'decision_invalid' }, hydrate: 0, opened: 0 });
  });
});

describe('a database the service cannot write', () => {
  test('a database file replaced since start: db_not_writable before Untappd, nothing opened, nothing written to either file', async () => {
    const f = fixture();
    const before = f.state();
    copyFileSync(f.path, `${f.path}.restored`);
    renameSync(`${f.path}.restored`, f.path);
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, hydrate: f.calls.hydrate.length, replaced: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 0, hydrate: 0, replaced: before });
  });

  // The read handle still sees the old inode, where the pin is in place; the restored file has none.
  test('a database file replaced by a copy without the pin: db_not_writable, not already_applied from the old file', async () => {
    const f = fixture();
    copyFileSync(f.path, `${f.path}.restored`);
    await f.dispatch();
    renameSync(`${f.path}.restored`, f.path);
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, hydrate: f.calls.hydrate.length })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 1, hydrate: 1 });
  });

  test('a database file replaced just before the writable open: db_not_writable after the open, the handle closed', async () => {
    const opened: DB[] = [];
    const f = fixture({
      openWritable: (path) => {
        copyFileSync(path, `${path}.restored`);
        renameSync(`${path}.restored`, path);
        const db = openWritableDb(path);
        opened.push(db);
        return db;
      },
    });
    const before = f.state();
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, open: opened.map((d) => d.open), replaced: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 1, open: [false], replaced: before });
  });

  test('a database file with mode 0444: db_not_writable, nothing changed', async () => {
    const f = fixture();
    chmodSync(f.path, 0o444);
    const before = f.state();
    expect({ outcome: await f.dispatch(), opened: f.calls.opened, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 1, unchanged: before });
  });

  // A stand-in handle whose IMMEDIATE transaction fails with `err` before any statement.
  const failingHandle = (err: Error, closed: { count: number }) => () => ({
    prepare: () => ({}),
    transaction: () => Object.assign(() => { throw err; }, { immediate: () => { throw err; } }),
    close: () => { closed.count += 1; },
  }) as unknown as DB;

  test.each([
    ['SQLITE_BUSY', 'busy'],
    ['SQLITE_READONLY', 'db_not_writable'],
    ['SQLITE_READONLY_DBMOVED', 'db_not_writable'],
  ])('a write that fails with %s is refused as %s, and the handle is closed', async (code, reason) => {
    const closed = { count: 0 };
    const f = fixture({ openWritable: failingHandle(Object.assign(new Error('write failed'), { code }), closed) });
    expect({ outcome: await f.dispatch(), closed: closed.count }).toEqual({ outcome: { kind: 'refused', reason }, closed: 1 });
  });

  test('any other error fails the call, and the handle is closed', async () => {
    const closed = { count: 0 };
    const f = fixture({ openWritable: failingHandle(Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }), closed) });
    await expect(f.skill.run({ decisionId: f.decisionId }, ctx)).rejects.toThrow('database disk image is malformed');
    expect(closed.count).toBe(1);
  });
});

describe('the skill definition', () => {
  test('one call at a time', () => {
    expect(fixture().skill.maxConcurrent).toBe(1);
  });

  test.each([
    ['a path', { decisionId: '../x' }],
    ['an id of another shape', { decisionId: '2026-12-05-remap-1' }],
    ['an id with a trailing newline', { decisionId: '2026-12-05-pin-1\n' }],
    ['an extra field', { decisionId: '2026-12-05-pin-1', force: true }],
    ['no id', {}],
  ])('%s is refused as invalid_input before GitHub', async (_label, request) => {
    const f = fixture();
    expect({ outcome: await f.dispatch(request), prove: f.calls.prove }).toEqual({ outcome: { kind: 'refused', reason: 'invalid_input' }, prove: [] });
  });
});
