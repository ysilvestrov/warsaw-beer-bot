import { copyFileSync, mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { recordEnrichFailure } from '../../storage/enrich_failures';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { databaseIdentity } from '../db-identity';
import type { IssueRead } from '../github-issue';
import type { MergeProof } from '../merge-proof';
import type { UntappdGate } from '../untappd-gate';
import { openWritableDb } from '../write-db';
import { decideSkill } from './decide-skill';
import { createSkillRegistry } from './registry';

const silent = pino({ level: 'silent' });
const ctx = { log: silent };
const REV = 'abcdef0123456789abcdef0123456789abcdef01';
const HEAD = '1111111111111111111111111111111111111111';
const FILE_COMMIT = '2222222222222222222222222222222222222222';
const MERGE_COMMIT = '3333333333333333333333333333333333333333';
const PR = 1101;
const FROM = 511;
const TO = 1061;
const ID = `2026-12-09-remap-${FROM}-${TO}`;
const MARKER_AT = '2026-10-08T07:13:21.796Z';

type Writer = ReturnType<typeof openDb>;

/** A row as the fixture seeds it: on `issue` with `review_class`, an optional marker, the candidates count. */
interface Seed { brewery: string; name: string; issue: number | null; marker?: { issue: number; at: string } | null; candidates?: number }

const scopeBody = (scope: unknown) => `Механізм.\n\nScope: …\n\n\`\`\`triage-scope\n${JSON.stringify(scope)}\n\`\`\``;
const openIssue = (scope: unknown): IssueRead => ({ ok: true, state: 'open', isPull: false, labels: ['orphan-triage', 'matcher-bug'], body: scopeBody(scope) });

function seedRow(db: Writer, s: Seed): number {
  const id = seedBeer(db, {
    untappd_id: null, name: s.name, brewery: s.brewery, style: null, abv: 7, rating_global: null,
    normalized_name: s.name.toLowerCase(), normalized_brewery: s.brewery.toLowerCase(),
  });
  recordEnrichFailure(db, {
    beer_id: id, brewery: s.brewery, name: s.name, search_url: '', source_url: 'https://shop.example/b',
    outcome: 'not_found', candidates_count: s.candidates ?? 3, candidates_summary: '', at: '2026-12-04T08:00:00Z',
  });
  db.prepare('UPDATE enrich_failures SET issue_number = ?, review_class = ?, unrescued_issue = ?, unrescued_at = ? WHERE beer_id = ?')
    .run(s.issue, 'matcher_bug', s.marker?.issue ?? null, s.marker?.at ?? null, id);
  return id;
}

interface FixtureOpts {
  /** The rows to seed, in order; their ids are 1.. in that order in the file of `decision`. */
  rows?: Seed[];
  /** The file; by default every seeded row with the marker it was seeded with. */
  decision?: (ids: number[], rows: Seed[]) => unknown;
  /** GitHub's answer for `to`; by default open, labelled, scoped to every seeded row. */
  issue?: (ids: number[], f: { path: string }) => Promise<IssueRead>;
  proof?: (content: unknown) => MergeProof;
  logStream?: Writable;
}

const OLD_NATION: Seed = { brewery: 'Old Nation', name: 'B-43', issue: FROM, marker: { issue: 334, at: MARKER_AT } };
const MOCZYBRODA: Seed = { brewery: 'Moczybroda Brewery', name: 'LSD', issue: FROM };

const fileOf = (ids: number[], rows: Seed[]) => ({
  kind: 'remap', id: ID, from: FROM, to: TO,
  rows: rows.map((r, i) => ({ beerId: ids[i], brewery: r.brewery, name: r.name, unrescued: r.marker ?? null })),
});

const handles: DB[] = [];
afterEach(() => { for (const h of handles.splice(0)) h.close(); });

function fixture(opts: FixtureOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-decide-remap-'));
  const path = join(dir, 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  const rows = opts.rows ?? [OLD_NATION, MOCZYBRODA];
  const ids = rows.map((r) => seedRow(writer, r));
  // A row of the same issue that the file does not name: it must stay where it is.
  const bystander = seedRow(writer, { brewery: 'De facto Brewery', name: 'Ipa', issue: FROM });
  writer.close();
  const decision = (opts.decision ?? fileOf)(ids, rows);

  const readDb = openReadOnlyDb(path);
  handles.push(readDb);
  const calls = { readIssue: [] as number[], opened: 0 };
  const issue = opts.issue ?? (async (i: number[]) => openIssue({ beer_ids: i, where: [] }));
  const gate: UntappdGate = {
    forClass: () => ({
      search: async () => { throw new Error('a remap must not search'); },
      hydrateByBid: async () => { throw new Error('a remap must not hydrate'); },
    }),
    remaining: () => ({ search: 10, adjudicate: 10 }),
  };
  const skill = decideSkill({
    readDb,
    openWritable: () => { calls.opened += 1; return openWritableDb(path); },
    sameDatabase: databaseIdentity(path),
    prove: async () => (opts.proof ?? ((content: unknown) => ({
      ok: true, content, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: PR, mergeCommit: MERGE_COMMIT,
    } as MergeProof)))(decision),
    readIssue: async (n) => { calls.readIssue.push(n); return issue(ids, { path }); },
    gate, codeRevision: REV, log: opts.logStream ? pino({ level: 'info' }, opts.logStream) : silent,
  });
  const registry = createSkillRegistry([skill]);
  const dispatch = (decisionId = ID) => registry.dispatch({ skill: 'decide', decisionId }, ctx);
  const read = <T>(fn: (db: DB) => T): T => { const db = openReadOnlyDb(path); try { return fn(db); } finally { db.close(); } };
  const failures = () => read((db) => db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all() as Record<string, unknown>[]);
  const placeOf = (id: number) => read((db) => db.prepare(
    'SELECT issue_number, review_class, unrescued_issue, unrescued_at FROM enrich_failures WHERE beer_id = ?',
  ).get(id));
  const write = (change: (db: Writer) => void) => { const w = openDb(path); try { change(w); } finally { w.close(); } };
  return { ids, bystander, path, dispatch, calls, failures, placeOf, write };
}

const completed = (value: Record<string, unknown>) => ({
  kind: 'completed',
  parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
});
const answer = (result: string, moved: number[], cleared: number[]) => completed({
  decisionId: ID, kind: 'remap', result, from: FROM, to: TO, moved, cleared,
  pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
});
const STALE = { kind: 'refused', reason: 'decision_stale' };

function capture() {
  const lines: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
  return { logStream, refusals: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.msg === 'data-agent: decide refused').map(({ reason, decisionId, field }) => ({ reason, decisionId, field })) };
}

describe('a remap', () => {
  test('applied: both rows on `to`, markers cleared, class kept, the bystander untouched, one GitHub read', async () => {
    const f = fixture();
    const before = f.failures();
    const outcome = await f.dispatch();
    const after = f.failures();
    // Every column of every row except the three the remap writes is as it was.
    const strip = (rows: Record<string, unknown>[]) => rows.map(({ issue_number: _i, unrescued_issue: _u, unrescued_at: _a, ...rest }) => rest);
    expect({
      outcome, calls: f.calls,
      placed: f.ids.map(f.placeOf), bystander: f.placeOf(f.bystander), rest: strip(after),
    }).toEqual({
      outcome: answer('applied', f.ids, []),
      calls: { readIssue: [TO], opened: 1 },
      placed: [
        { issue_number: TO, review_class: 'matcher_bug', unrescued_issue: null, unrescued_at: null },
        { issue_number: TO, review_class: 'matcher_bug', unrescued_issue: null, unrescued_at: null },
      ],
      bystander: { issue_number: FROM, review_class: 'matcher_bug', unrescued_issue: null, unrescued_at: null },
      rest: strip(before),
    });
  });

  test('a second call after applied: already_applied, no GitHub read, no writable handle', async () => {
    const f = fixture();
    await f.dispatch();
    const again = await f.dispatch();
    expect({ again, calls: f.calls }).toEqual({ again: answer('already_applied', [], []), calls: { readIssue: [TO], opened: 1 } });
  });

  test('every row already on `to` without a marker: already_applied, no GitHub read, nothing opened', async () => {
    const f = fixture({ rows: [{ ...MOCZYBRODA, issue: TO }] });
    expect({ outcome: await f.dispatch(), calls: f.calls })
      .toEqual({ outcome: answer('already_applied', [], []), calls: { readIssue: [], opened: 0 } });
  });

  test('one row on `to`, one on `from`: only the second moves', async () => {
    const f = fixture({ rows: [{ ...MOCZYBRODA, issue: TO }, OLD_NATION] });
    expect({ outcome: await f.dispatch(), placed: f.placeOf(f.ids[1]) }).toEqual({
      outcome: answer('applied', [f.ids[1]], []),
      placed: { issue_number: TO, review_class: 'matcher_bug', unrescued_issue: null, unrescued_at: null },
    });
  });

  test('a row on `to` with another issue\'s marker: applied with that row in cleared, its marker gone', async () => {
    // The file says what the agent saw when it wrote it: the row not yet moved, no marker. Someone moved
    // it and a verdict of issue 334 marked it since; the marker on a row already on `to` is not compared.
    const f = fixture({
      rows: [{ ...OLD_NATION, issue: TO }],
      decision: (ids, rows) => ({ ...fileOf(ids, rows), rows: [{ beerId: ids[0], brewery: 'Old Nation', name: 'B-43', unrescued: null }] }),
    });
    const outcome = await f.dispatch();
    expect({ outcome, placed: f.placeOf(f.ids[0]), calls: f.calls }).toEqual({
      outcome: answer('applied', [], [f.ids[0]]),
      placed: { issue_number: TO, review_class: 'matcher_bug', unrescued_issue: null, unrescued_at: null },
      calls: { readIssue: [TO], opened: 1 },
    });
  });

  test('a row on `to` with a marker of `to` itself: already_applied, the verdict under the new issue kept', async () => {
    const marker = { issue: TO, at: '2026-12-10T09:00:00.000Z' };
    const f = fixture({ rows: [{ ...MOCZYBRODA, issue: TO, marker }] });
    expect({ outcome: await f.dispatch(), placed: f.placeOf(f.ids[0]), calls: f.calls }).toEqual({
      outcome: answer('already_applied', [], []),
      placed: { issue_number: TO, review_class: 'matcher_bug', unrescued_issue: TO, unrescued_at: marker.at },
      calls: { readIssue: [], opened: 0 },
    });
  });
});

describe('a row that is not as the file names it: decision_stale, nothing written, no GitHub read', () => {
  test.each<[string, (f: ReturnType<typeof fixture>) => void, string]>([
    ['the row moved to a third issue', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET issue_number = 999 WHERE beer_id = ?').run(f.ids[1])), 'rows.issue_number'],
    ['the row has no issue', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET issue_number = NULL WHERE beer_id = ?').run(f.ids[1])), 'rows.issue_number'],
    ['the beer was renamed', (f) => f.write((db) => db.prepare('UPDATE beers SET name = ? WHERE id = ?').run('B-44', f.ids[0])), 'rows.name'],
    ['the beer has another brewery', (f) => f.write((db) => db.prepare('UPDATE beers SET brewery = ? WHERE id = ?').run('New Nation', f.ids[0])), 'rows.brewery'],
    ['the failure row is gone', (f) => f.write((db) => db.prepare('DELETE FROM enrich_failures WHERE beer_id = ?').run(f.ids[1])), 'rows.beer'],
    ['the row got a marker since', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET unrescued_issue = 700, unrescued_at = ? WHERE beer_id = ?').run(MARKER_AT, f.ids[1])), 'rows.unrescued'],
    ['the marker lost its issue', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET unrescued_issue = NULL WHERE beer_id = ?').run(f.ids[0])), 'rows.unrescued'],
    ['the marker has another time', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET unrescued_at = ? WHERE beer_id = ?').run('2026-11-01T00:00:00.000Z', f.ids[0])), 'rows.unrescued'],
    ['the row has a rescue proof under `from`', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET rescued_issue = ? WHERE beer_id = ?').run(FROM, f.ids[1])), 'rows.rescued'],
    ['the row has no review class', (f) => f.write((db) => db.prepare('UPDATE enrich_failures SET review_class = NULL WHERE beer_id = ?').run(f.ids[1])), 'rows.review_class'],
  ])('%s', async (_name, spoil, field) => {
    const log = capture();
    const f = fixture({ logStream: log.logStream });
    spoil(f);
    const before = f.failures();
    expect({ outcome: await f.dispatch(), unchanged: f.failures(), calls: f.calls, refusals: log.refusals() }).toEqual({
      outcome: STALE, unchanged: before, calls: { readIssue: [], opened: 0 },
      refusals: [{ reason: 'decision_stale', decisionId: ID, field }],
    });
  });
});

describe('the issue the rows move to', () => {
  test.each<[string, (ids: number[]) => IssueRead, string]>([
    ['GitHub has no such issue', () => ({ ok: false, reason: 'missing' }), 'to.missing'],
    ['it is a pull request', (ids) => ({ ...openIssue({ beer_ids: ids, where: [] }), isPull: true } as IssueRead), 'to.kind'],
    ['it is closed', (ids) => ({ ...openIssue({ beer_ids: ids, where: [] }), state: 'closed' } as IssueRead), 'to.state'],
    ['it has no orphan-triage label', (ids) => ({ ...openIssue({ beer_ids: ids, where: [] }), labels: ['matcher-bug'] } as IssueRead), 'to.label'],
    ['it has no scope block', () => ({ ok: true, state: 'open', isPull: false, labels: ['orphan-triage'], body: 'Механізм без скоупу.' }), 'to.scope'],
  ])('%s: decision_stale, nothing opened, nothing written', async (_name, issue, field) => {
    const log = capture();
    const f = fixture({ issue: async (ids) => issue(ids), logStream: log.logStream });
    const before = f.failures();
    expect({ outcome: await f.dispatch(), unchanged: f.failures(), calls: f.calls, refusals: log.refusals() }).toEqual({
      outcome: STALE, unchanged: before, calls: { readIssue: [TO], opened: 0 },
      refusals: [{ reason: 'decision_stale', decisionId: ID, field }],
    });
  });

  // Judged under the write lock on the rows as they are then, never on the snapshot older than the read.
  test('a row contradicts its scope: decision_stale, the transaction rolled back, nothing written', async () => {
    const log = capture();
    const f = fixture({ issue: async (ids) => openIssue({ beer_ids: [ids[0]], where: [{ col: 'candidates_count', op: '>', value: 5 }] }), logStream: log.logStream });
    const before = f.failures();
    expect({ outcome: await f.dispatch(), unchanged: f.failures(), calls: f.calls, refusals: log.refusals() }).toEqual({
      outcome: STALE, unchanged: before, calls: { readIssue: [TO], opened: 1 },
      refusals: [{ reason: 'decision_stale', decisionId: ID, field: 'to.scope' }],
    });
  });

  test('a row that came to fit the scope during the GitHub read: applied on the rows as they are under the lock', async () => {
    const f = fixture({
      issue: async (ids, { path }) => {
        const w = openDb(path);
        w.prepare('UPDATE enrich_failures SET candidates_count = 7 WHERE beer_id = ?').run(ids[1]);
        w.close();
        return openIssue({ beer_ids: [ids[0]], where: [{ col: 'candidates_count', op: '>', value: 5 }] });
      },
    });
    expect(await f.dispatch()).toEqual(answer('applied', f.ids, []));
  });

  test('a scope whose `where` admits the rows outside its cohort: applied', async () => {
    const f = fixture({ issue: async () => openIssue({ beer_ids: [], where: [{ col: 'candidates_count', op: '>', value: 0 }] }) });
    expect(await f.dispatch()).toEqual(answer('applied', f.ids, []));
  });

  test('the scope reads the failure row\'s own brewery, as the bot\'s triage does, not the beer row\'s', async () => {
    const f = fixture({
      rows: [MOCZYBRODA],
      issue: async () => openIssue({ beer_ids: [], where: [{ col: 'brewery', op: 'contains', value: 'Shop Spelling' }] }),
    });
    f.write((db) => db.prepare('UPDATE enrich_failures SET brewery = ? WHERE beer_id = ?').run('Moczybroda Shop Spelling', f.ids[0]));
    expect(await f.dispatch()).toEqual(answer('applied', f.ids, []));
  });

  test('the scope reads the row\'s own review class: a parser_bug row fits a parser_bug-only scope', async () => {
    const f = fixture({
      rows: [MOCZYBRODA],
      issue: async () => openIssue({ beer_ids: [], where: [{ col: 'candidates_count', op: '>', value: 0 }, { col: 'review_class', op: '=', value: 'parser_bug' }] }),
    });
    f.write((db) => db.prepare('UPDATE enrich_failures SET review_class = ? WHERE beer_id = ?').run('parser_bug', f.ids[0]));
    expect({ outcome: await f.dispatch(), placed: f.placeOf(f.ids[0]) }).toEqual({
      outcome: answer('applied', f.ids, []),
      placed: { issue_number: TO, review_class: 'parser_bug', unrescued_issue: null, unrescued_at: null },
    });
  });

  test('the scope reads the row\'s own review class: a parser_bug-only scope refuses a matcher_bug row', async () => {
    const log = capture();
    const f = fixture({
      rows: [MOCZYBRODA], logStream: log.logStream,
      issue: async () => openIssue({ beer_ids: [], where: [{ col: 'candidates_count', op: '>', value: 0 }, { col: 'review_class', op: '=', value: 'parser_bug' }] }),
    });
    expect({ outcome: await f.dispatch(), refusals: log.refusals() })
      .toEqual({ outcome: STALE, refusals: [{ reason: 'decision_stale', decisionId: ID, field: 'to.scope' }] });
  });

  test('GitHub unavailable: github_unavailable, nothing opened, nothing written', async () => {
    const f = fixture({ issue: async () => ({ ok: false, reason: 'github_unavailable' }) });
    const before = f.failures();
    expect({ outcome: await f.dispatch(), unchanged: f.failures(), opened: f.calls.opened })
      .toEqual({ outcome: { kind: 'refused', reason: 'github_unavailable' }, unchanged: before, opened: 0 });
  });
});

describe('the state moving during the GitHub read: checked again under the write lock, rolled back whole', () => {
  test('the row stops satisfying the scope\'s `where`: decision_stale, neither row moved', async () => {
    const log = capture();
    const f = fixture({
      logStream: log.logStream,
      issue: async (ids, { path }) => {
        const w = openDb(path);
        w.prepare('UPDATE enrich_failures SET candidates_count = 0 WHERE beer_id = ?').run(ids[1]);
        w.close();
        return openIssue({ beer_ids: [], where: [{ col: 'candidates_count', op: '>', value: 0 }] });
      },
    });
    const outcome = await f.dispatch();
    expect({ outcome, places: f.ids.map((id) => (f.placeOf(id) as { issue_number: number }).issue_number), opened: f.calls.opened, refusals: log.refusals() })
      .toEqual({ outcome: STALE, places: [FROM, FROM], opened: 1, refusals: [{ reason: 'decision_stale', decisionId: ID, field: 'to.scope' }] });
  });

  test('a row moved to a third issue: decision_stale, the other row not moved either', async () => {
    const log = capture();
    const f = fixture({
      logStream: log.logStream,
      issue: async (ids, { path }) => {
        const w = openDb(path);
        w.prepare('UPDATE enrich_failures SET issue_number = 999 WHERE beer_id = ?').run(ids[1]);
        w.close();
        return openIssue({ beer_ids: ids, where: [] });
      },
    });
    const outcome = await f.dispatch();
    expect({ outcome, places: f.ids.map((id) => (f.placeOf(id) as { issue_number: number }).issue_number), refusals: log.refusals() })
      .toEqual({ outcome: STALE, places: [FROM, 999], refusals: [{ reason: 'decision_stale', decisionId: ID, field: 'rows.issue_number' }] });
  });

  test('another writer holding the lock: busy, nothing written', async () => {
    let holder: Writer | undefined;
    const f = fixture({
      issue: async (ids, { path }) => {
        holder = openDb(path);
        holder.prepare('BEGIN IMMEDIATE').run();
        return openIssue({ beer_ids: ids, where: [] });
      },
    });
    const before = f.failures();
    const outcome = await f.dispatch();
    holder!.prepare('ROLLBACK').run();
    holder!.close();
    expect({ outcome, unchanged: f.failures() }).toEqual({ outcome: { kind: 'refused', reason: 'busy' }, unchanged: before });
  });

  test('the database file replaced before the call: db_not_writable before any state answer, no issue read', async () => {
    const f = fixture();
    copyFileSync(f.path, `${f.path}.restored`);
    renameSync(`${f.path}.restored`, f.path);
    expect({ outcome: await f.dispatch(), calls: f.calls })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, calls: { readIssue: [], opened: 0 } });
  });

  test('the database file replaced during the read: db_not_writable, nothing opened', async () => {
    const f = fixture({
      issue: async (ids, { path }) => {
        copyFileSync(path, `${path}.restored`);
        renameSync(`${path}.restored`, path);
        return openIssue({ beer_ids: ids, where: [] });
      },
    });
    const before = f.failures();
    expect({ outcome: await f.dispatch(), unchanged: f.failures(), opened: f.calls.opened })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, unchanged: before, opened: 0 });
  });
});

describe('the consent', () => {
  test.each(['decision_not_merged', 'github_unavailable'] as const)('the proof answers %s: that reason, no issue read', async (reason) => {
    const f = fixture({ proof: () => ({ ok: false, reason }) });
    expect({ outcome: await f.dispatch(), calls: f.calls }).toEqual({ outcome: { kind: 'refused', reason }, calls: { readIssue: [], opened: 0 } });
  });

  test('a remap file the schema refuses (from equal to to): decision_invalid, no issue read', async () => {
    const f = fixture({ decision: (ids, rows) => ({ ...fileOf(ids, rows), to: FROM }) });
    expect({ outcome: await f.dispatch(), calls: f.calls })
      .toEqual({ outcome: { kind: 'refused', reason: 'decision_invalid' }, calls: { readIssue: [], opened: 0 } });
  });
});

describe('a remap out of nowhere (from 0)', () => {
  const NOWHERE = `2026-12-28-remap-0-${TO}`;
  const run = (issue: number | null, change: (db: Writer) => void = () => {}) => {
    const f = fixture({
      rows: [{ brewery: 'Old Nation', name: 'B-43', issue }],
      decision: (ids, rows) => ({ ...fileOf(ids, rows), id: NOWHERE, from: 0 }),
    });
    f.write(change);
    return { f, outcome: f.dispatch(NOWHERE) };
  };

  test('a row without an issue moves in, and its decision ends', async () => {
    const { f, outcome } = run(null, (db) => { db.prepare("UPDATE enrich_failures SET decision_id = '2026-10-05-release-0'").run(); });
    expect(await outcome).toEqual(completed({
      decisionId: NOWHERE, kind: 'remap', result: 'applied', from: 0, to: TO, moved: f.ids, cleared: [],
      pullRequest: PR, mergeCommit: MERGE_COMMIT, codeRevision: REV,
    }));
    expect(f.failures().map((r) => [r.issue_number, r.review_class, r.decision_id])).toEqual([
      [TO, 'matcher_bug', null], [FROM, 'matcher_bug', '2026-10-05-release-0'],
    ]);
  });

  test('a row that has an issue is stale', async () => {
    expect(await run(FROM).outcome).toEqual(STALE);
  });

  test('a row whose class is no defect is stale', async () => {
    expect(await run(null, (db) => { db.prepare("UPDATE enrich_failures SET review_class = 'not_on_untappd'").run(); }).outcome).toEqual(STALE);
  });
});
