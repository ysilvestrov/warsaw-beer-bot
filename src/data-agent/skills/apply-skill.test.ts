import { chmodSync, copyFileSync, mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import type { VerdictFile } from '../../jobs/adjudicate-issue-rows';
import { inspectOrphanIssue } from '../../jobs/orphan-closeout';
import { recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { databaseIdentity } from '../db-identity';
import { createVerdictStore } from '../verdict-store';
import { openWritableDb } from '../write-db';
import { applySkill } from './apply-skill';
import { createSkillRegistry } from './registry';

const silent = pino({ level: 'silent' });
const ctx = { log: silent };
const NOW = new Date('2026-12-05T09:00:00.000Z');
const PROBED_AT = '2026-12-05T08:00:00.000Z';
const REV = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_REV = '0123456789abcdef0123456789abcdef01234567';
const HOUR = 60 * 60 * 1000;
const ABSENT_ID = '11111111-1111-4111-8111-111111111111';

type Writer = ReturnType<typeof openDb>;

// An orphan triaged onto `issue`, seeded through the guarded API; the seed asserts it landed.
function addLinkedRow(db: Writer, brewery: string, name: string, abv: number | null, issue: number): number {
  const beerId = seedBeer(db, {
    untappd_id: null, name, brewery, style: null, abv, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery, name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-12-04T08:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'matcher_bug', 'note', '2026-12-04T08:01:00Z', issue)).toBe('written');
  return beerId;
}

// The rows' state at the probe, as `probeIssueRows` writes it into the file: one not_found failure
// (real_failure_count 1), no lookup yet, never re-armed.
const rescued = (beerId: number, brewery: string, name: string, abv: number | null) => ({
  beer_id: beerId, brewery, name, verdict: 'rescued' as const,
  lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 101, abv, real_failure_count: 1,
});
const unrescued = (beerId: number, brewery: string, name: string) => ({
  beer_id: beerId, brewery, name, verdict: 'unrescued' as const, lookup_count: 0, lookup_at: null, rearm_count: 0,
});

// Issue 732 holds a row the probe rescued and a row it did not; issue 733 holds one rescued row.
function fixture(opts: { codeRevision?: string | null; openWritable?: (path: string) => DB; logStream?: Writable } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-apply-'));
  const path = join(dir, 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  const ids = {
    atak: addLinkedRow(writer, 'Pinta', 'Atak Chmielu', 6.1, 732),
    unknown: addLinkedRow(writer, 'Mad Brew', 'Still unknown', null, 732),
    lone: addLinkedRow(writer, 'Pinta', 'Lone Hop', 5.0, 733),
  };
  writer.close();
  const store = createVerdictStore(join(dir, 'state'), { now: () => NOW });
  const opened = { count: 0 };
  const open = opts.openWritable ?? openWritableDb;
  const log = opts.logStream ? pino({ level: 'info' }, opts.logStream) : silent;
  // What start.ts records when it opens its long-lived read handle.
  const sameDatabase = databaseIdentity(path);
  const skill = applySkill({
    openWritable: () => { opened.count += 1; return open(path); },
    sameDatabase,
    store, log, now: () => NOW,
    codeRevision: opts.codeRevision === undefined ? REV : opts.codeRevision,
  });
  const registry = createSkillRegistry([skill]);
  const dispatch = (request: Record<string, unknown>) => registry.dispatch({ skill: 'apply', ...request }, ctx);
  const file732 = (extra: Partial<VerdictFile> = {}): VerdictFile => ({
    issue: 732, probed_at: PROBED_AT, code_revision: REV,
    verdicts: [rescued(ids.atak, 'Pinta', 'Atak Chmielu', 6.1), unrescued(ids.unknown, 'Mad Brew', 'Still unknown')],
    ...extra,
  });
  const read = <T>(fn: (db: DB) => T): T => { const db = openReadOnlyDb(path); try { return fn(db); } finally { db.close(); } };
  // Everything apply could write, to show a refusal or a repeat changed nothing.
  const state = () => read((db) => ({
    failures: db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all(),
    beers: db.prepare('SELECT * FROM beers ORDER BY id').all(),
  }));
  const write = (change: (db: Writer) => void) => { const w = openDb(path); change(w); w.close(); };
  return { ids, path, store, skill, dispatch, opened, file732, read, state, write };
}

const data = (outcome: unknown) => (outcome as { parts: { content: { value: Record<string, unknown> } }[] }).parts[0].content.value;

describe('applying a verdict file this service issued', () => {
  test('a rescued and an unrescued verdict: the exact answer, and both markers in the database', async () => {
    const f = fixture();
    const verdictId = f.store.save(f.file732());
    const outcome = await f.dispatch({ verdictId });
    const rows = f.read((db) => db.prepare(
      'SELECT beer_id, rescued_issue, rescued_bid, unrescued_at, unrescued_issue FROM enrich_failures WHERE issue_number = 732 ORDER BY beer_id',
    ).all());
    expect({ outcome, rows }).toEqual({
      outcome: {
        kind: 'completed',
        parts: [{
          content: {
            $case: 'data',
            value: {
              verdictId, issue: 732, probedAt: PROBED_AT, appliedAt: '2026-12-05T09:00:00.000Z',
              marked: 1, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [],
              tally: { rescued: 1, unrescued: 1, inconclusive: 0, already_marked: 0 }, codeRevision: REV,
            },
          },
          metadata: undefined, filename: '', mediaType: 'application/json',
        }],
      },
      rows: [
        { beer_id: f.ids.atak, rescued_issue: 732, rescued_bid: 101, unrescued_at: null, unrescued_issue: null },
        { beer_id: f.ids.unknown, rescued_issue: null, rescued_bid: null, unrescued_at: '2026-12-05T09:00:00.000Z', unrescued_issue: 732 },
      ],
    });
  });

  // `apply` never writes an inconclusive or an already_marked verdict: the answer's tally is the
  // only place a caller sees how many verdicts of the file got nothing by design.
  test('a file with one verdict of each kind: the answer names all four, and only the two written ones change the database', async () => {
    const f = fixture();
    const extra = { inconclusive: 0, marked: 0 };
    f.write((w) => {
      extra.inconclusive = addLinkedRow(w, 'Browar X', 'Upstream down', 5.5, 732);
      extra.marked = addLinkedRow(w, 'Browar Y', 'Marked before', 4.0, 732);
    });
    const untouched = () => f.read((db) => db.prepare('SELECT * FROM enrich_failures WHERE beer_id IN (?, ?) ORDER BY beer_id')
      .all(extra.inconclusive, extra.marked));
    const before = untouched();
    const verdictId = f.store.save(f.file732({
      verdicts: [
        rescued(f.ids.atak, 'Pinta', 'Atak Chmielu', 6.1),
        unrescued(f.ids.unknown, 'Mad Brew', 'Still unknown'),
        { beer_id: extra.inconclusive, brewery: 'Browar X', name: 'Upstream down', verdict: 'inconclusive', lookup_count: 0, lookup_at: null, rearm_count: 0 },
        { beer_id: extra.marked, brewery: 'Browar Y', name: 'Marked before', verdict: 'already_marked', lookup_count: 0, lookup_at: null, rearm_count: 0 },
      ],
    }));
    const outcome = await f.dispatch({ verdictId });
    const written = f.read((db) => db.prepare(
      'SELECT beer_id, rescued_issue, unrescued_issue FROM enrich_failures WHERE beer_id IN (?, ?) ORDER BY beer_id',
    ).all(f.ids.atak, f.ids.unknown));
    expect({ answer: data(outcome), written, untouched: untouched() }).toEqual({
      answer: {
        verdictId, issue: 732, probedAt: PROBED_AT, appliedAt: '2026-12-05T09:00:00.000Z',
        marked: 1, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [],
        tally: { rescued: 1, unrescued: 1, inconclusive: 1, already_marked: 1 }, codeRevision: REV,
      },
      written: [
        { beer_id: f.ids.atak, rescued_issue: 732, unrescued_issue: null },
        { beer_id: f.ids.unknown, rescued_issue: null, unrescued_issue: 732 },
      ],
      untouched: before,
    });
  });

  test('an issue whose every row is rescued is ready to close after apply, and was not before', async () => {
    const f = fixture();
    const before = f.read((db) => inspectOrphanIssue(db, 733).ready);
    const verdictId = f.store.save({
      issue: 733, probed_at: PROBED_AT, code_revision: REV, verdicts: [rescued(f.ids.lone, 'Pinta', 'Lone Hop', 5.0)],
    });
    const outcome = await f.dispatch({ verdictId });
    const after = f.read((db) => inspectOrphanIssue(db, 733).ready);
    expect({ before, rescuedMarked: data(outcome).rescuedMarked, after }).toEqual({ before: false, rescuedMarked: 1, after: true });
  });

  // #1087: the second run sees the marker the first one set, not the one its probe saw (none): lookup_moved, and nothing changes.
  test('applying the same id again marks nothing new and changes nothing', async () => {
    const f = fixture();
    const verdictId = f.store.save(f.file732());
    await f.dispatch({ verdictId });
    const afterFirst = f.state();
    const second = data(await f.dispatch({ verdictId }));
    expect({
      counts: { marked: second.marked, alreadyMarked: second.alreadyMarked, rescuedMarked: second.rescuedMarked, rescuedAlreadyMarked: second.rescuedAlreadyMarked, skipped: second.skipped },
      unchanged: f.state(),
    }).toEqual({
      counts: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 1, skipped: [{ beerId: f.ids.unknown, reason: 'lookup_moved' }] },
      unchanged: afterFirst,
    });
  });

  test('a row re-armed after the probe is skipped as lookup_moved, and the other row is written', async () => {
    const f = fixture();
    const verdictId = f.store.save(f.file732());
    f.write((w) => { w.prepare('UPDATE beers SET rearm_count = rearm_count + 1 WHERE id = ?').run(f.ids.unknown); });
    const answer = data(await f.dispatch({ verdictId }));
    const unrescuedAt = f.read((db) => db.prepare('SELECT unrescued_at FROM enrich_failures WHERE beer_id = ?').get(f.ids.unknown));
    expect({ rescuedMarked: answer.rescuedMarked, marked: answer.marked, skipped: answer.skipped, unrescuedAt }).toEqual({
      rescuedMarked: 1, marked: 0, skipped: [{ beerId: f.ids.unknown, reason: 'lookup_moved' }], unrescuedAt: { unrescued_at: null },
    });
  });

  test('the success log line names the issue, the id and the counts', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const f = fixture({ logStream });
    const verdictId = f.store.save(f.file732());
    await f.dispatch({ verdictId });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ msg, issue, verdictId: id, marked, rescuedMarked, skipped }) => ({ msg, issue, id, marked, rescuedMarked, skipped })))
      .toEqual([{ msg: 'data-agent: apply wrote the verdict file', issue: 732, id: verdictId, marked: 1, rescuedMarked: 1, skipped: 0 }]);
  });
});

describe('every refusal comes before the database is opened for writing', () => {
  // AI review round 1, finding 6: `adjudicate` and `closeout` read through the handle opened at
  // start; `apply` opens by path. A file renamed over that path since start is another database.
  test('a database file replaced since start is refused as db_not_writable: nothing opened, nothing written to either file', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const f = fixture({ logStream });
    const verdictId = f.store.save(f.file732());
    // The service's read handle, opened at start: it keeps the original file after the rename.
    const held = openReadOnlyDb(f.path);
    const heldState = () => ({
      failures: held.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all(),
      beers: held.prepare('SELECT * FROM beers ORDER BY id').all(),
    });
    const before = heldState();
    copyFileSync(f.path, `${f.path}.restored`);
    renameSync(`${f.path}.restored`, f.path);
    const outcome = await f.dispatch({ verdictId });
    const after = { held: heldState(), replaced: f.state() };
    held.close();
    expect({ outcome, opened: f.opened.count }).toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 0 });
    expect(after).toEqual({ held: before, replaced: before });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ level, msg, reason, verdictId: id }) => ({ level, msg, reason, id })))
      .toEqual([{
        level: 40, msg: 'data-agent: apply refused — the database file was replaced since start; restart the service',
        reason: 'db_not_writable', id: verdictId,
      }]);
  });

  // AI review round 2, finding 4: the identity is checked again once the writable handle is open, so
  // a file renamed over the path between the first check and the open is not written either.
  test('a database file replaced just before the writable open: refused as db_not_writable after the open, the handle closed, nothing written to either file', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const handles: DB[] = [];
    const f = fixture({
      logStream,
      openWritable: (path) => {
        copyFileSync(path, `${path}.restored`);
        renameSync(`${path}.restored`, path);
        const db = openWritableDb(path);
        handles.push(db);
        return db;
      },
    });
    const verdictId = f.store.save(f.file732());
    const held = openReadOnlyDb(f.path);
    const heldState = () => ({
      failures: held.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all(),
      beers: held.prepare('SELECT * FROM beers ORDER BY id').all(),
    });
    const before = heldState();
    const outcome = await f.dispatch({ verdictId });
    const after = { held: heldState(), replaced: f.state() };
    held.close();
    expect({ outcome, opened: f.opened.count, open: handles.map((d) => d.open) })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 1, open: [false] });
    expect(after).toEqual({ held: before, replaced: before });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ level, msg, reason, verdictId: id }) => ({ level, msg, reason, id })))
      .toEqual([{
        level: 40, msg: 'data-agent: apply refused — the database file was replaced since start; restart the service',
        reason: 'db_not_writable', id: verdictId,
      }]);
  });

  test('the same database file as at start is applied', async () => {
    const f = fixture();
    const verdictId = f.store.save(f.file732());
    const outcome = await f.dispatch({ verdictId });
    expect({ kind: (outcome as { kind: string }).kind, marked: data(outcome).marked, opened: f.opened.count })
      .toEqual({ kind: 'completed', marked: 1, opened: 1 });
  });

  test.each([
    ['an issued-shaped id the store does not hold', ABSENT_ID],
    ['a string that is not an issued id', '../x'],
  ])('%s is refused as unknown_verdict', async (_label, verdictId) => {
    const f = fixture();
    f.store.save(f.file732());
    expect({ outcome: await f.dispatch({ verdictId }), opened: f.opened.count })
      .toEqual({ outcome: { kind: 'refused', reason: 'unknown_verdict' }, opened: 0 });
  });

  test('the refusal of an unknown id does not log the raw input', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const f = fixture({ logStream });
    await f.dispatch({ verdictId: '../secret-path' });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ msg, reason, verdictId }) => ({ msg, reason, verdictId })))
      .toEqual([{ msg: 'data-agent: apply refused', reason: 'unknown_verdict', verdictId: undefined }]);
    expect(lines.join('')).not.toContain('secret-path');
  });

  test('a refusal of an issued id logs the reason and the id', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const f = fixture({ logStream, codeRevision: null });
    const verdictId = f.store.save(f.file732());
    await f.dispatch({ verdictId });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ msg, reason, verdictId: id }) => ({ msg, reason, id })))
      .toEqual([{ msg: 'data-agent: apply refused', reason: 'revision_mismatch', id: verdictId }]);
  });

  test.each([
    ['probed four hours and one millisecond ago', new Date(NOW.getTime() - 4 * HOUR - 1).toISOString()],
    ['probed one millisecond in the future', new Date(NOW.getTime() + 1).toISOString()],
  ])('a file %s is refused as stale_verdict and nothing changes', async (_label, probedAt) => {
    const f = fixture();
    const verdictId = f.store.save(f.file732({ probed_at: probedAt }));
    const before = f.state();
    expect({ outcome: await f.dispatch({ verdictId }), opened: f.opened.count, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'stale_verdict' }, opened: 0, unchanged: before });
  });

  test('a file probed exactly four hours ago is still applied', async () => {
    const f = fixture();
    const probedAt = new Date(NOW.getTime() - 4 * HOUR).toISOString();
    const verdictId = f.store.save(f.file732({ probed_at: probedAt }));
    const outcome = await f.dispatch({ verdictId });
    expect({ kind: outcome.kind, probedAt: data(outcome).probedAt, marked: data(outcome).marked, opened: f.opened.count })
      .toEqual({ kind: 'completed', probedAt: '2026-12-05T05:00:00.000Z', marked: 1, opened: 1 });
  });

  const withoutField = ({ code_revision: _drop, ...rest }: VerdictFile): VerdictFile => rest;
  const withRevision = (codeRevision: string | null) => (file: VerdictFile): VerdictFile => ({ ...file, code_revision: codeRevision });
  test.each([
    ['the service does not know its revision', null, withRevision(REV)],
    ['the file has no code_revision', REV, withoutField],
    ['the file was probed by code that did not know its revision', REV, withRevision(null)],
    ['the file was probed by another commit', REV, withRevision(OTHER_REV)],
    // Equal on both sides, and still no proof: two unknowns are not the same revision.
    ['neither the service nor the file knows a revision', null, withRevision(null)],
    ['the service does not know its revision and the file has no field', null, withoutField],
  ])('%s: refused as revision_mismatch and nothing changes', async (_label, codeRevision, shape) => {
    const f = fixture({ codeRevision });
    const verdictId = f.store.save(shape(f.file732()));
    const before = f.state();
    expect({ outcome: await f.dispatch({ verdictId }), opened: f.opened.count, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'revision_mismatch' }, opened: 0, unchanged: before });
  });
});

describe('a database the service cannot write', () => {
  test('a database file with mode 0444 is refused as db_not_writable and nothing changes', async () => {
    const f = fixture();
    const verdictId = f.store.save(f.file732());
    chmodSync(f.path, 0o444);
    const before = f.state();
    expect({ outcome: await f.dispatch({ verdictId }), opened: f.opened.count, unchanged: f.state() })
      .toEqual({ outcome: { kind: 'refused', reason: 'db_not_writable' }, opened: 1, unchanged: before });
  });

  test('an opener that fails with SQLITE_CANTOPEN is refused as db_not_writable', async () => {
    const f = fixture({ openWritable: () => { throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' }); } });
    const verdictId = f.store.save(f.file732());
    expect(await f.dispatch({ verdictId })).toEqual({ kind: 'refused', reason: 'db_not_writable' });
  });

  // A stand-in handle whose transaction (the first write) fails with `err`.
  const failingHandle = (err: Error, closed: { count: number }) => () => ({
    prepare: () => ({}),
    transaction: () => () => { throw err; },
    close: () => { closed.count += 1; },
  }) as unknown as DB;

  test.each([
    ['SQLITE_BUSY', 'busy'],
    ['SQLITE_BUSY_SNAPSHOT', 'busy'],
    ['SQLITE_READONLY', 'db_not_writable'],
    ['SQLITE_READONLY_DBMOVED', 'db_not_writable'],
  ])('a write that fails with %s is refused as %s, and the handle is closed', async (code, reason) => {
    const closed = { count: 0 };
    const f = fixture({ openWritable: failingHandle(Object.assign(new Error('write failed'), { code }), closed) });
    const verdictId = f.store.save(f.file732());
    expect({ outcome: await f.dispatch({ verdictId }), closed: closed.count })
      .toEqual({ outcome: { kind: 'refused', reason }, closed: 1 });
  });

  // A write that committed stays a completed call when the handle then fails to close.
  test('a close that throws after a committed write: completed with the exact counts, the markers are in the database, one warn line', async () => {
    const lines: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const f = fixture({
      logStream,
      openWritable: (path) => {
        const db = openWritableDb(path);
        const realClose = db.close.bind(db);
        db.close = () => { realClose(); throw new Error('close failed'); };
        return db;
      },
    });
    const verdictId = f.store.save(f.file732());
    const outcome = await f.dispatch({ verdictId });
    const rows = f.read((db) => db.prepare(
      'SELECT beer_id, rescued_issue, unrescued_issue FROM enrich_failures WHERE issue_number = 732 ORDER BY beer_id',
    ).all());
    const warns = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.level === 40)
      .map(({ msg, verdictId: id }) => ({ msg, id }));
    expect({
      kind: outcome.kind,
      counts: (({ marked, alreadyMarked, rescuedMarked, rescuedAlreadyMarked, skipped }) => ({ marked, alreadyMarked, rescuedMarked, rescuedAlreadyMarked, skipped }))(data(outcome)),
      rows, warns,
    }).toEqual({
      kind: 'completed',
      counts: { marked: 1, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [] },
      rows: [
        { beer_id: f.ids.atak, rescued_issue: 732, unrescued_issue: null },
        { beer_id: f.ids.unknown, rescued_issue: null, unrescued_issue: 732 },
      ],
      warns: [{ msg: 'data-agent: apply could not close its handle', id: verdictId }],
    });
  });

  test('a close that throws after a refused write leaves the refusal as the outcome', async () => {
    const f = fixture({
      openWritable: () => ({
        prepare: () => ({}),
        transaction: () => () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); },
        close: () => { throw new Error('close failed'); },
      }) as unknown as DB,
    });
    const verdictId = f.store.save(f.file732());
    expect(await f.dispatch({ verdictId })).toEqual({ kind: 'refused', reason: 'busy' });
  });

  test('any other error fails the call, and the handle is closed', async () => {
    const closed = { count: 0 };
    const f = fixture({ openWritable: failingHandle(Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }), closed) });
    const verdictId = f.store.save(f.file732());
    await expect(f.skill.run({ verdictId }, ctx)).rejects.toThrow('database disk image is malformed');
    expect(closed.count).toBe(1);
  });
});

describe('the skill definition', () => {
  test('one call at a time', () => {
    expect(fixture().skill.maxConcurrent).toBe(1);
  });

  test.each([
    ['an extra field', { verdictId: ABSENT_ID, force: true }],
    ['an empty id', { verdictId: '' }],
    ['an id longer than 64 characters', { verdictId: 'a'.repeat(65) }],
    ['a non-string id', { verdictId: 7 }],
    ['no id', {}],
  ])('%s is refused as invalid_input before the store or the database', async (_label, request) => {
    const f = fixture();
    expect({ outcome: await f.dispatch(request), opened: f.opened.count })
      .toEqual({ outcome: { kind: 'refused', reason: 'invalid_input' }, opened: 0 });
  });
});
