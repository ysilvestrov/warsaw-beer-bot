import { mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { isEligible, RECURRING_CLASSES } from '../../domain/lookup-backoff';
import { inspectOrphanIssue } from '../../jobs/orphan-closeout';
import { openDb, type DB } from '../../storage/db';
import { listUntriagedFailures, markRescued, recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { databaseIdentity } from '../db-identity';
import { openWritableDb } from '../write-db';
import { decideSkill } from './decide-skill';
import { createSkillRegistry } from './registry';

const silent = pino({ level: 'silent' });
const REV = 'abcdef0123456789abcdef0123456789abcdef01';
const MERGE_COMMIT = '3333333333333333333333333333333333333333';
const PR = 1201;
const FROM = 831;
const MARKER = { issue: FROM, at: '2026-12-24T05:05:26.215Z' };
const NOW = '2026-12-29T07:00:00.000Z';
const LOOKED_UP = '2026-12-10T00:00:00.000Z';

const BREWERY = 'Cydrownia Smykan';
const NAMES = ['Renety 2025', 'Kwaśne 2025', 'Antonówka 2024'];

const handles: DB[] = [];
afterEach(() => { for (const h of handles.splice(0)) h.close(); });

const fail = (db: DB, id: number, name: string, candidates: number, at = '2026-12-10T00:00:00Z') => recordEnrichFailure(db, {
  beer_id: id, brewery: BREWERY, name, search_url: '', source_url: 'https://shop.example/b',
  outcome: 'not_found', candidates_count: candidates, candidates_summary: '', at,
});

/** Three rows of `issue` with four spent lookups; the first carries a marker when the rows have an issue. */
function fixture(issue: number | null = FROM) {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-decide-release-')), 'bot.db');
  const setup = openDb(path);
  migrate(setup);
  const ids = NAMES.map((name) => {
    const id = seedBeer(setup, {
      untappd_id: null, name, brewery: BREWERY, style: null, abv: 6, rating_global: null,
      normalized_name: name.toLowerCase(), normalized_brewery: BREWERY.toLowerCase(),
    });
    fail(setup, id, name, 3);
    expect(setEnrichFailureReview(setup, id, 'matcher_bug', 'нотатка тріажу', '2026-12-10T01:00:00Z', issue)).toBe('written');
    setup.prepare('UPDATE beers SET untappd_lookup_count = 4, untappd_lookup_at = ? WHERE id = ?').run(LOOKED_UP, id);
    return id;
  });
  const marker = issue === null ? null : MARKER;
  setup.prepare('UPDATE enrich_failures SET unrescued_issue = ?, unrescued_at = ? WHERE beer_id = ?')
    .run(marker?.issue ?? null, marker?.at ?? null, ids[0]);
  setup.close();

  const from = issue ?? 0;
  const id = `2026-12-28-release-${from}`;
  const file = (to: string, extra: object = {}) => ({
    kind: 'release', id, from,
    rows: ids.map((beerId, i) => ({
      beerId, brewery: BREWERY, name: NAMES[i], reviewClass: 'matcher_bug', unrescued: i === 0 ? marker : null, to, ...extra,
    })),
  });
  const readDb = openReadOnlyDb(path);
  handles.push(readDb);
  const calls = { opened: 0 };
  const decide = (content: unknown, beforeOpen: () => void = () => {}) => createSkillRegistry([decideSkill({
    readDb,
    openWritable: () => { calls.opened += 1; beforeOpen(); return openWritableDb(path); },
    sameDatabase: databaseIdentity(path),
    prove: async () => ({
      ok: true, content, head: '1'.repeat(40), fileCommit: '2'.repeat(40), pullRequest: PR, mergeCommit: MERGE_COMMIT,
    }),
    readIssue: async () => { throw new Error('a release must not read an issue'); },
    gate: {
      forClass: () => ({
        search: async () => { throw new Error('a release must not search'); },
        hydrateByBid: async () => { throw new Error('a release must not hydrate'); },
      }),
      remaining: () => ({ search: 10, adjudicate: 10 }),
    },
    codeRevision: REV, log: silent, now: () => new Date(NOW),
  })]).dispatch({ skill: 'decide', decisionId: id }, { log: silent });
  const write = <T>(fn: (db: DB) => T): T => { const db = openDb(path); try { return fn(db); } finally { db.close(); } };
  const rows = () => write((db) => db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all() as Record<string, unknown>[]);
  const lookup = (beerId: number) => write((db) => db.prepare(
    'SELECT untappd_lookup_count AS count, untappd_lookup_at AS at, rearm_count AS rearms FROM beers WHERE id = ?',
  ).get(beerId) as { count: number; at: string | null; rearms: number });
  const answer = (result: string, released: number[]) => ({
    kind: 'completed',
    parts: [{
      content: { $case: 'data', value: { decisionId: id, kind: 'release', result, from, released, pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV } },
      metadata: undefined, filename: '', mediaType: 'application/json',
    }],
  });
  return { path, ids, id, file, decide, write, rows, lookup, answer, calls };
}

const STALE = { kind: 'refused', reason: 'decision_stale' };
type F = ReturnType<typeof fixture>;
const pick = (f: F) => f.rows().map((r) => [r.issue_number, r.review_class, r.unrescued_issue, r.unrescued_at, r.review_note, r.reviewed_at, r.decision_id]);

describe('«ні» and «відкласти»', () => {
  test.each([
    ['not_on_untappd', 'not_on_untappd', 'ні'],
    ['keep', 'matcher_bug', 'відкладено'],
  ])('%s: the rows leave the issue with class %s, their marker and issue gone, the lookup counter kept', async (to, reviewClass, word) => {
    const f = fixture();
    const outcome = await f.decide(f.file(to));
    const row = [null, reviewClass, null, null, `рішення ${f.id}: ${word} | нотатка тріажу`, NOW, f.id];
    expect({ outcome, rows: pick(f), lookup: f.lookup(f.ids[0]) }).toEqual({
      outcome: f.answer('applied', f.ids), rows: [row, row, row], lookup: { count: 4, at: LOOKED_UP, rearms: 0 },
    });
  });

  test('the emptied issue is ready to close', async () => {
    const f = fixture();
    await f.decide(f.file('not_on_untappd'));
    expect(f.write((db) => inspectOrphanIssue(db, FROM))).toEqual({ issueNumber: FROM, rows: [], repairs: [], ready: true });
  });

  test('a second decide writes nothing', async () => {
    const f = fixture();
    await f.decide(f.file('not_on_untappd'));
    const before = f.rows();
    expect({ outcome: await f.decide(f.file('not_on_untappd')), rows: f.rows(), opened: f.calls.opened })
      .toEqual({ outcome: f.answer('already_applied', []), rows: before, opened: 1 });
  });

  test.each([
    ['not_on_untappd', '2027-01-09T07:59:59.000Z', false],
    ['not_on_untappd', '2027-01-09T08:00:00.000Z', true],
    ['keep', '2027-01-09T08:00:00.000Z', false],
  ])('after four lookups a row released as %s is due at %s: %s', async (to, at, due) => {
    const f = fixture();
    await f.decide(f.file(to));
    const { count, at: lookupAt } = f.lookup(f.ids[0]);
    const reviewClass = String(f.rows()[0].review_class);
    expect(isEligible(new Date(at), lookupAt, count, RECURRING_CLASSES.includes(reviewClass))).toBe(due);
  });

  test('candidates that vanished clear the verdict of an ordinary row, never the owner\'s answer', async () => {
    const f = fixture();
    const file = f.file('not_on_untappd');
    await f.decide({ ...file, rows: file.rows.slice(0, 1) });
    f.write((db) => { fail(db, f.ids[0], NAMES[0], 0); fail(db, f.ids[1], NAMES[1], 0); });
    expect({
      classes: f.rows().map((r) => r.review_class),
      untriaged: f.write((db) => listUntriagedFailures(db, 10).map((r) => r.beer_id)),
    }).toEqual({ classes: ['not_on_untappd', null, 'matcher_bug'], untriaged: [f.ids[1]] });
  });

  test('a new verdict ends the decision', async () => {
    const f = fixture();
    await f.decide(f.file('keep'));
    f.write((db) => setEnrichFailureReview(db, f.ids[0], 'parser_bug', 'x', NOW, 900));
    expect(f.rows().map((r) => r.decision_id)).toEqual([null, f.id, f.id]);
  });
});

const prove = (f: F) => f.write((db) => markRescued(db, {
  beerId: f.ids[2], issueNumber: FROM, bid: 77, brewery: BREWERY, name: NAMES[2], abv: 6, lookupCount: 4, lookupAt: LOOKED_UP,
  rearmCount: 0, realFailureCount: 1, probedAt: '2026-12-20T00:00:00Z', appliedAt: '2026-12-20T00:01:00Z',
}));
const set = (sql: string) => (f: F) => f.write((db) => { db.prepare(sql).run(f.ids[2]); });

describe('a row that moved since the file', () => {
  test.each<[string, (f: F) => unknown]>([
    ['another issue', set('UPDATE enrich_failures SET issue_number = 900 WHERE beer_id = ?')],
    ['no issue any more', set('UPDATE enrich_failures SET issue_number = NULL WHERE beer_id = ?')],
    ['another brewery', set("UPDATE beers SET brewery = 'x' WHERE id = ?")],
    ['another name', set("UPDATE beers SET name = 'x' WHERE id = ?")],
    ['another class', set("UPDATE enrich_failures SET review_class = 'parser_bug' WHERE beer_id = ?")],
    ['a new marker', set(`UPDATE enrich_failures SET unrescued_issue = ${FROM}, unrescued_at = '2026-12-28T00:00:00Z' WHERE beer_id = ?`)],
    ['retired', set("UPDATE enrich_failures SET retired_at = '2026-12-28T00:00:00Z' WHERE beer_id = ?")],
    ['linked', set('UPDATE beers SET untappd_id = 555 WHERE id = ?')],
    ['no failure record', set('DELETE FROM enrich_failures WHERE beer_id = ?')],
    ['a current rescue proof', prove],
  ])('%s: decision_stale, and the two rows before it stay where they are', async (_name, change) => {
    const f = fixture();
    change(f);
    const before = f.rows();
    expect({ outcome: await f.decide(f.file('keep')), rows: f.rows(), opened: f.calls.opened }).toEqual({ outcome: STALE, rows: before, opened: 0 });
  });

  test('a proof a changed ABV made stale does not stop the release', async () => {
    const f = fixture();
    prove(f);
    set('UPDATE beers SET abv = 6.5 WHERE id = ?')(f);
    expect(await f.decide(f.file('keep'))).toEqual(f.answer('applied', f.ids));
  });

  test('a change between the read and the write rolls every row back', async () => {
    const f = fixture();
    const change = set('UPDATE enrich_failures SET issue_number = 900 WHERE beer_id = ?');
    const outcome = await f.decide(f.file('keep'), () => change(f));
    expect({ outcome, issues: f.rows().map((r) => r.issue_number) }).toEqual({ outcome: STALE, issues: [FROM, FROM, 900] });
  });

  test('a database file replaced before the write is refused', async () => {
    const f = fixture();
    const other = fixture();
    const outcome = await f.decide(f.file('keep'), () => renameSync(other.path, f.path));
    expect(outcome).toEqual({ kind: 'refused', reason: 'db_not_writable' });
  });
});

describe('«повторити»', () => {
  test('a row without an issue gets one free lookup, its verdict kept and an older decision cleared', async () => {
    const f = fixture(null);
    f.write((db) => { db.prepare("UPDATE enrich_failures SET decision_id = '2026-10-05-release-0'").run(); });
    const outcome = await f.decide(f.file('retry', { rearmCount: 0 }));
    expect({ outcome, lookup: f.lookup(f.ids[0]), rows: f.rows().map((r) => [r.review_class, r.decision_id]) }).toEqual({
      outcome: f.answer('applied', f.ids), lookup: { count: 0, at: null, rearms: 1 },
      rows: [['matcher_bug', null], ['matcher_bug', null], ['matcher_bug', null]],
    });
  });

  test('decided again after the lookup failed: applied already, the counter not reset', async () => {
    const f = fixture(null);
    await f.decide(f.file('retry', { rearmCount: 0 }));
    f.write((db) => { db.prepare("UPDATE beers SET untappd_lookup_count = 1, untappd_lookup_at = '2026-12-29T08:00:00Z'").run(); });
    expect({ outcome: await f.decide(f.file('retry', { rearmCount: 0 })), lookup: f.lookup(f.ids[0]) })
      .toEqual({ outcome: f.answer('already_applied', []), lookup: { count: 1, at: '2026-12-29T08:00:00Z', rearms: 1 } });
  });

  test('a row the lookup linked counts as done', async () => {
    const f = fixture(null);
    f.write((db) => {
      db.prepare('UPDATE beers SET untappd_id = 555 WHERE id = ?').run(f.ids[0]);
      db.prepare('DELETE FROM enrich_failures WHERE beer_id = ?').run(f.ids[0]);
    });
    expect(await f.decide(f.file('retry', { rearmCount: 0 }))).toEqual(f.answer('applied', f.ids.slice(1)));
  });

  test('a counter behind the file is stale', async () => {
    const f = fixture(null);
    expect(await f.decide(f.file('retry', { rearmCount: 1 }))).toEqual(STALE);
  });
});
