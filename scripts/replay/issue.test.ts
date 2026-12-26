import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSnapshot } from '../../src/data-agent/snapshot';
import { CANARY_QUERY } from '../../src/jobs/enrich-orphans';
import type { BeerSearch, SearchResult } from '../../src/sources/untappd/search';
import { openDb, type DB } from '../../src/storage/db';
import { markUnrescued, recordEnrichFailure, setEnrichFailureReview } from '../../src/storage/enrich_failures';
import { migrate } from '../../src/storage/schema';
import { seedBeer } from '../../src/storage/seed-beer.testing';
import { runCli, writeFileAtomic } from './cli';
import { formatIssueReplay, replayIssue, type IssueReplay } from './issue';
import { parseIssueReplayFile } from './issue-diff';
import type { CodeRevision } from './revision';

const REVISION: CodeRevision = { commit: 'c0ffee0123456789abcdef0123456789abcdef01', dirty: false };
const NOW = new Date('2026-12-02T10:00:00.000Z');
const ISSUE = 697;

const GUINNESS: SearchResult = {
  bid: 4473, beer_name: 'Guinness Draught', brewery_name: 'Guinness', style: 'Stout - Irish Dry', abv: 4.2, global_rating: 3.6,
};
// One catalogue entry per keyword of a row's name: a query naming the keyword finds it.
const CATALOGUE: Record<string, SearchResult> = {
  // A Pinta beer that is not the one a Pinta collab row asks for: a candidate that does not match.
  pinta: { bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8 },
  atak: { bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8 },
  pacific: { bid: 202, beer_name: 'Pacific Haze', brewery_name: 'Artezan', style: 'IPA - New England', abv: 5.5, global_rating: 3.9 },
  rocket: { bid: 303, beer_name: 'Rocket Lager', brewery_name: 'Stu Mostow', style: 'Lager - Pale', abv: 4.8, global_rating: 3.5 },
};

const refusal = (reason: string) => new Error(`data-agent: search refused: ${reason}`);

/**
 * A fake remote search; nothing reaches the network. `canaries` answers the canary calls in order
 * (the last answer repeats); `fail` throws for any query naming the keyword; `found` lists the
 * keywords the catalogue answers for; every other query finds nothing. Every query is recorded.
 */
function fakeSearch(opts: {
  canaries?: (SearchResult[] | Error)[]; fail?: Record<string, Error>; found?: string[];
  /** The service's search budget: every call that reaches the fake spends one. */
  left?: { search: number };
} = {}) {
  const canaries = opts.canaries ?? [[GUINNESS]];
  const queries: string[] = [];
  let canaryCalls = 0;
  const search: BeerSearch = {
    search: async (query) => {
      queries.push(query);
      if (opts.left !== undefined) opts.left.search -= 1;
      if (query === CANARY_QUERY) {
        const answer = canaries[Math.min(canaryCalls, canaries.length - 1)];
        canaryCalls += 1;
        if (answer instanceof Error) throw answer;
        return answer;
      }
      const lower = query.toLowerCase();
      const failing = Object.keys(opts.fail ?? {}).find((kw) => lower.includes(kw));
      if (failing !== undefined) throw opts.fail![failing];
      const hit = (opts.found ?? []).find((kw) => lower.includes(kw));
      return hit === undefined ? [] : [CATALOGUE[hit]];
    },
  };
  return { search, queries };
}

function addIssueRow(db: DB, row: { brewery: string; name: string; abv: number | null; untappdId?: number }, issue = ISSUE): number {
  const beerId = seedBeer(db, {
    untappd_id: row.untappdId ?? null, name: row.name, brewery: row.brewery, style: null, abv: row.abv, rating_global: null,
    normalized_name: row.name.toLowerCase(), normalized_brewery: row.brewery.toLowerCase(),
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery: row.brewery, name: row.name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-11-30T08:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'matcher_bug', 'note', '2026-11-30T08:01:00Z', issue)).toBe('written');
  return beerId;
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

// Issue 697 holds three probe-able rows; the middle one carries an `unrescued` marker from an
// earlier fix. The source is built the way production has it (openDb + migrate), the snapshot the
// way the data-agent builds it.
async function fixture(seed?: (db: DB, ids: { atak: number; pacific: number; rocket: number }) => void) {
  const db = openDb(':memory:');
  migrate(db);
  const ids = {
    atak: addIssueRow(db, { brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 }),
    pacific: addIssueRow(db, { brewery: 'Artezan', name: 'Pacific Haze', abv: 5.5 }),
    rocket: addIssueRow(db, { brewery: 'Stu Mostow', name: 'Rocket Lager', abv: 4.8 }),
  };
  expect(markUnrescued(db, ids.pacific, ISSUE, '2026-11-15T00:00:00Z')).toBe(true);
  seed?.(db, ids);
  const dir = mkdtempSync(join(tmpdir(), 'wbb-replay-issue-'));
  const snapshotPath = join(dir, 'snap.db');
  const report = await buildSnapshot(db, snapshotPath);
  db.close();
  const workDir = mkdtempSync(join(tmpdir(), 'wbb-replay-issue-work-'));
  const shaBefore = sha256(snapshotPath);
  const run = (search: BeerSearch, over: Partial<Parameters<typeof replayIssue>[0]> = {}) => replayIssue({
    snapshotPath, workDir, scope: ISSUE, search, budget: () => null, callsPerRow: 8,
    now: () => NOW, sleep: async () => {}, codeRevision: REVISION, ...over,
  });
  return { ids, snapshotPath, workDir, schemaVersion: report.schemaVersion, shaBefore, run };
}

const asReplay = (r: Awaited<ReturnType<typeof replayIssue>>) => r as IssueReplay;

test('every row of the issue is probed, the marked one too, and the file says which was marked', async () => {
  const f = await fixture();
  const { search } = fakeSearch({ found: ['atak', 'pacific', 'rocket'] });
  const replay = await f.run(search);
  expect(replay).toEqual({
    snapshotSha256: f.shaBefore,
    snapshotSchemaVersion: f.schemaVersion,
    codeSchemaHead: f.schemaVersion,
    codeRevision: REVISION,
    issue: ISSUE,
    probedAt: '2026-12-02T10:00:00.000Z',
    rows: [
      { beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false },
      { beerId: f.ids.pacific, verdict: 'rescued', bid: 202, wasMarked: true },
      { beerId: f.ids.rocket, verdict: 'rescued', bid: 303, wasMarked: false },
    ],
    counts: { rowsTotal: 3, probed: 3, rescued: 3, unrescued: 0, inconclusive: 0, unreached: 0, marked: 1 },
    maxRows: null,
    stoppedBy: null,
  });
});

test('no verdict is ever already_marked: markers are cleared on the scratch copy', async () => {
  const f = await fixture();
  const { search } = fakeSearch();
  const replay = asReplay(await f.run(search));
  expect(replay.rows.map((r) => r.verdict)).toEqual(['unrescued', 'unrescued', 'unrescued']);
});

test('the snapshot is byte-identical after a run and the scratch copy is gone', async () => {
  const f = await fixture();
  await f.run(fakeSearch({ found: ['atak'] }).search);
  expect({ sha: sha256(f.snapshotPath), work: readdirSync(f.workDir) }).toEqual({ sha: f.shaBefore, work: [] });
});

test('a run that fails leaves the snapshot byte-identical and no scratch copy behind', async () => {
  const f = await fixture();
  const run = f.run(fakeSearch().search, { budget: () => { throw new Error('budget source broke'); } });
  await expect(run).rejects.toThrow('budget source broke');
  expect({ sha: sha256(f.snapshotPath), work: readdirSync(f.workDir) }).toEqual({ sha: f.shaBefore, work: [] });
});

test.each([
  ['everything found', { found: ['atak', 'pacific', 'rocket'] },
    { rowsTotal: 3, probed: 3, rescued: 3, unrescued: 0, inconclusive: 0, unreached: 0, marked: 1 }],
  ['nothing found', {},
    { rowsTotal: 3, probed: 3, rescued: 0, unrescued: 3, inconclusive: 0, unreached: 0, marked: 1 }],
  ['an upstream error on one row', { found: ['atak', 'rocket'], fail: { pacific: new Error('socket hang up') } },
    { rowsTotal: 3, probed: 3, rescued: 2, unrescued: 0, inconclusive: 1, unreached: 0, marked: 1 }],
  ['a search that ended badly on one row', { found: ['atak', 'rocket'], fail: { pacific: new Error('data-agent: search ended as TASK_STATE_FAILED') } },
    { rowsTotal: 3, probed: 3, rescued: 2, unrescued: 0, inconclusive: 1, unreached: 0, marked: 1 }],
])('exact counts: %s', async (_name, behaviour, counts) => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch(behaviour).search));
  expect([replay.counts, replay.stoppedBy]).toEqual([counts, null]);
});

test('a refusal during the second row cuts the run there: that row and the rest are unreached', async () => {
  const f = await fixture();
  const fake = fakeSearch({ found: ['atak', 'rocket'], fail: { pacific: refusal('busy') } });
  const replay = asReplay(await f.run(fake.search));
  expect({
    rows: replay.rows, counts: replay.counts, stoppedBy: replay.stoppedBy,
    // Nothing is asked after the refusal except the closing canary.
    rocketAsked: fake.queries.some((q) => q.toLowerCase().includes('rocket')),
    last: fake.queries[fake.queries.length - 1],
  }).toEqual({
    rows: [{ beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false }],
    counts: { rowsTotal: 3, probed: 1, rescued: 1, unrescued: 0, inconclusive: 0, unreached: 2, marked: 1 },
    stoppedBy: 'refused',
    rocketAsked: false,
    last: CANARY_QUERY,
  });
  expect(readdirSync(f.workDir)).toEqual([]);
});

test('a refusal during the first row leaves nothing probed', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ fail: { atak: refusal('budget_exhausted') } }).search));
  expect([replay.rows, replay.counts, replay.stoppedBy]).toEqual([
    [], { rowsTotal: 3, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 3, marked: 1 }, 'refused',
  ]);
});

test('the budget stops the run before the second row: a row and the closing canary must fit', async () => {
  const f = await fixture();
  // callsPerRow 8: the first row sees exactly 9 (fits), the second sees 8 (does not).
  const seen = [{ search: 9 }, { search: 8 }];
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific', 'rocket'] }).search, {
    budget: () => seen.shift() ?? { search: 0 },
  }));
  expect([replay.rows, replay.counts, replay.stoppedBy]).toEqual([
    [{ beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false }],
    { rowsTotal: 3, probed: 1, rescued: 1, unrescued: 0, inconclusive: 0, unreached: 2, marked: 1 },
    'budget',
  ]);
});

test('--max-rows 1 probes the first row by beer id, counts the rest unreached, asks nothing more but the closing canary', async () => {
  const f = await fixture();
  const fake = fakeSearch({ found: ['atak', 'pacific', 'rocket'] });
  const replay = asReplay(await f.run(fake.search, { maxRows: 1 }));
  expect({
    rows: replay.rows, counts: replay.counts, maxRows: replay.maxRows, stoppedBy: replay.stoppedBy,
    laterRowsAsked: fake.queries.filter((q) => /pacific|rocket/i.test(q)),
    last: fake.queries[fake.queries.length - 1],
  }).toEqual({
    rows: [{ beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false }],
    counts: { rowsTotal: 3, probed: 1, rescued: 1, unrescued: 0, inconclusive: 0, unreached: 2, marked: 1 },
    maxRows: 1, stoppedBy: 'max-rows', laterRowsAsked: [], last: CANARY_QUERY,
  });
});

test.each([[0], [-1], [1.5], [Number.NaN], [Infinity], ['3' as unknown as number]])(
  'a direct caller passing maxRows %s is refused before any search is spent',
  async (maxRows) => {
    const f = await fixture();
    const fake = fakeSearch({ found: ['atak', 'pacific', 'rocket'] });
    await expect(f.run(fake.search, { maxRows })).rejects.toThrow(
      new Error(`replay: maxRows must be a positive integer or absent, got ${String(maxRows)}`),
    );
    expect(fake.queries).toEqual([]);
  },
);

test.each([[undefined], [null]])('a direct caller passing maxRows %s is no limit', async (maxRows) => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific', 'rocket'] }).search, { maxRows: maxRows as unknown as undefined }));
  expect([replay.maxRows, replay.stoppedBy]).toEqual([null, null]);
});

test('--max-rows 2 is deterministic for one codebase: two runs take the same rows, beer id ascending (not a claim about main vs branch)', async () => {
  const f = await fixture();
  const first = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific', 'rocket'] }).search, { maxRows: 2 }));
  const second = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific', 'rocket'] }).search, { maxRows: 2 }));
  expect([first.rows.map((r) => r.beerId), second.rows.map((r) => r.beerId), first.counts.unreached, first.stoppedBy])
    .toEqual([[f.ids.atak, f.ids.pacific], [f.ids.atak, f.ids.pacific], 1, 'max-rows']);
});

test.each([[3], [4], [1000]])('--max-rows %i, equal to or above the row count (3), stops nothing', async (maxRows) => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific', 'rocket'] }).search, { maxRows }));
  expect([replay.counts, replay.maxRows, replay.stoppedBy]).toEqual([
    { rowsTotal: 3, probed: 3, rescued: 3, unrescued: 0, inconclusive: 0, unreached: 0, marked: 1 }, maxRows, null,
  ]);
});

test('a refusal on the one permitted row ends the run as refused, with all rows unreached', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ fail: { atak: refusal('busy') } }).search, { maxRows: 1 }));
  expect([replay.rows, replay.counts.unreached, replay.stoppedBy]).toEqual([[], 3, 'refused']);
});

// The probe asks the budget before every row and inside every lookup. Here it reads full until the first
// rung of row 1 has been searched (canary + rung = 2 queries), then empty: exactly when row 2 is asked.
test('when the limit and the budget stop at the same row, max-rows is the stoppedBy (the limit is checked first)', async () => {
  const f = await fixture();
  const fake = fakeSearch({ found: ['atak'] });
  const budget = () => ({ search: fake.queries.length >= 2 ? 0 : 100 });
  const limited = asReplay(await f.run(fake.search, { maxRows: 1, budget }));
  expect([limited.counts.probed, limited.stoppedBy]).toEqual([1, 'max-rows']);
});

test('control: the same budget without a limit stops the run as budget', async () => {
  const f = await fixture();
  const fake = fakeSearch({ found: ['atak'] });
  const budget = () => ({ search: fake.queries.length >= 2 ? 0 : 100 });
  const unlimited = asReplay(await f.run(fake.search, { budget }));
  expect([unlimited.counts.probed, unlimited.stoppedBy]).toEqual([1, 'budget']);
});

test('a closing canary that fails after a max-rows stop still discards the run', async () => {
  const f = await fixture();
  const fake = fakeSearch({ canaries: [[GUINNESS], []], found: ['atak'] });
  expect(await f.run(fake.search, { maxRows: 1 })).toEqual({ canaryFailed: true });
});

test('an issue with no rows still names the limit it was given', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch().search, { scope: 999, maxRows: 5 }));
  expect([replay.maxRows, replay.stoppedBy]).toEqual([5, null]);
});

test('an unknown budget (null) does not stop the run', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch().search, { budget: () => null }));
  expect([replay.counts.probed, replay.stoppedBy]).toEqual([3, null]);
});

test('an empty opening canary: canaryFailed, no row is looked up, no scratch copy left', async () => {
  const f = await fixture();
  const fake = fakeSearch({ canaries: [[]] });
  expect({ out: await f.run(fake.search), queries: fake.queries, work: readdirSync(f.workDir) })
    .toEqual({ out: { canaryFailed: true }, queries: [CANARY_QUERY], work: [] });
});

test('an opening canary that throws a plain error is a failed canary', async () => {
  const f = await fixture();
  expect(await f.run(fakeSearch({ canaries: [new Error('socket hang up')] }).search)).toEqual({ canaryFailed: true });
});

test('a refused opening canary answers the refusal reason', async () => {
  const f = await fixture();
  const fake = fakeSearch({ canaries: [refusal('budget_exhausted')] });
  expect({ out: await f.run(fake.search), queries: fake.queries, work: readdirSync(f.workDir) })
    .toEqual({ out: { refused: 'budget_exhausted' }, queries: [CANARY_QUERY], work: [] });
});

test.each([
  ['the client\'s own unknown', 'unknown'],
  ['a text the client never maps', 'tired'],
])('a canary refused for %s reason answers refused: unknown', async (_name, reason) => {
  const f = await fixture();
  expect({ out: await f.run(fakeSearch({ canaries: [refusal(reason)] }).search), work: readdirSync(f.workDir) })
    .toEqual({ out: { refused: 'unknown' }, work: [] });
});

test.each([
  ['empty', [], { canaryFailed: true }],
  ['refused', refusal('circuit_open'), { refused: 'circuit_open' }],
])('a closing canary that is %s discards the whole run', async (_name, closing, expected) => {
  const f = await fixture();
  const fake = fakeSearch({ canaries: [[GUINNESS], closing], found: ['atak', 'pacific', 'rocket'] });
  expect(await f.run(fake.search)).toEqual(expected);
});

test('rowsTotal and marked use the probe filter: retired and already linked rows do not count', async () => {
  const f = await fixture((db) => {
    const retired = addIssueRow(db, { brewery: 'Zamkniety', name: 'Stary Sierota', abv: null });
    expect(markUnrescued(db, retired, ISSUE, '2026-11-15T00:00:00Z')).toBe(true);
    db.prepare('UPDATE enrich_failures SET retired_at = ? WHERE beer_id = ?').run('2026-11-20T00:00:00Z', retired);
    const linked = addIssueRow(db, { brewery: 'Gdzies', name: 'Juz Znalezione', abv: null, untappdId: 9001 });
    expect(markUnrescued(db, linked, ISSUE, '2026-11-15T00:00:00Z')).toBe(true);
    // A marked row of another issue is not this issue's.
    const other = addIssueRow(db, { brewery: 'Inny', name: 'Cudzy Wiersz', abv: null }, 698);
    expect(markUnrescued(db, other, 698, '2026-11-15T00:00:00Z')).toBe(true);
  });
  const replay = asReplay(await f.run(fakeSearch().search));
  expect([replay.rows.map((r) => r.beerId), replay.counts]).toEqual([
    [f.ids.atak, f.ids.pacific, f.ids.rocket],
    { rowsTotal: 3, probed: 3, rescued: 0, unrescued: 3, inconclusive: 0, unreached: 0, marked: 1 },
  ]);
});

test('an issue with no rows searches nothing, not even the canary, and still answers an honest zero', async () => {
  const f = await fixture();
  const fake = fakeSearch();
  const replay = asReplay(await f.run(fake.search, { scope: 999 }));
  expect({ issue: replay.issue, rows: replay.rows, counts: replay.counts, stoppedBy: replay.stoppedBy, probedAt: replay.probedAt, work: readdirSync(f.workDir), queries: fake.queries }).toEqual({
    issue: 999, rows: [], stoppedBy: null, probedAt: '2026-12-02T10:00:00.000Z', work: [],
    counts: { rowsTotal: 0, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 0, marked: 0 },
    queries: [],
  });
});

test('a missing snapshot fails before any search', async () => {
  const f = await fixture();
  const fake = fakeSearch();
  await expect(f.run(fake.search, { snapshotPath: join(f.workDir, 'missing-snapshot.db') })).rejects.toThrow('ENOENT');
  expect([fake.queries, readdirSync(f.workDir)]).toEqual([[], []]);
});

test('a file that is not an SQLite database is refused before any search or copy', async () => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'wbb-replay-issue-bad-'));
  const bad = join(dir, 'bad.db');
  writeFileSync(bad, 'not a database at all, just some bytes that are long enough to have a header....................');
  const fake = fakeSearch();
  await expect(f.run(fake.search, { snapshotPath: bad })).rejects.toThrow(`replay: ${bad} is not an SQLite database`);
  expect([fake.queries, readdirSync(f.workDir)]).toEqual([[], []]);
});

test('a snapshot in WAL mode is refused: its copy would grow sidecar files', async () => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'wbb-replay-issue-wal-'));
  const wal = join(dir, 'wal.db');
  const db = openDb(wal);
  migrate(db);
  db.close();
  const before = sha256(wal);
  const fake = fakeSearch();
  await expect(f.run(fake.search, { snapshotPath: wal }))
    .rejects.toThrow(`replay: ${wal} is in WAL mode — a snapshot is a single-file database`);
  expect([fake.queries, readdirSync(f.workDir), sha256(wal), readdirSync(dir)]).toEqual([[], [], before, ['wal.db']]);
});

test('the file form: fixed key order, two-space JSON, trailing newline', () => {
  const replay: IssueReplay = {
    // Keys deliberately out of order: the formatter fixes it.
    stoppedBy: 'budget',
    maxRows: 2,
    counts: { marked: 1, unreached: 1, inconclusive: 0, unrescued: 1, rescued: 1, probed: 2, rowsTotal: 3 },
    rows: [{ wasMarked: true, bid: null, verdict: 'unrescued', beerId: 9 }, { bid: 4004, beerId: 4, verdict: 'rescued', wasMarked: false }],
    probedAt: '2026-12-02T10:00:00.000Z',
    issue: 697,
    codeRevision: { dirty: false, commit: REVISION.commit },
    codeSchemaHead: 51,
    snapshotSchemaVersion: 50,
    snapshotSha256: 'ab'.repeat(32),
  };
  expect(formatIssueReplay(replay)).toBe(`{
  "snapshotSha256": "${'ab'.repeat(32)}",
  "snapshotSchemaVersion": 50,
  "codeSchemaHead": 51,
  "codeRevision": {
    "commit": "${REVISION.commit}",
    "dirty": false
  },
  "issue": 697,
  "probedAt": "2026-12-02T10:00:00.000Z",
  "rows": [
    {
      "beerId": 4,
      "verdict": "rescued",
      "bid": 4004,
      "wasMarked": false
    },
    {
      "beerId": 9,
      "verdict": "unrescued",
      "bid": null,
      "wasMarked": true
    }
  ],
  "counts": {
    "rowsTotal": 3,
    "probed": 2,
    "rescued": 1,
    "unrescued": 1,
    "inconclusive": 0,
    "unreached": 1,
    "marked": 1
  },
  "maxRows": 2,
  "stoppedBy": "budget"
}
`);
});

test('a refusal during the last row: the rows before it are kept, the last is unreached', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak', 'pacific'], fail: { rocket: refusal('busy') } }).search));
  expect([replay.rows, replay.counts, replay.stoppedBy, readdirSync(f.workDir)]).toEqual([
    [{ beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false }, { beerId: f.ids.pacific, verdict: 'rescued', bid: 202, wasMarked: true }],
    { rowsTotal: 3, probed: 2, rescued: 2, unrescued: 0, inconclusive: 0, unreached: 1, marked: 1 },
    'refused',
    [],
  ]);
});

test('a refusal with the client\'s unknown reason mid-run is a refusal too', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak'], fail: { pacific: refusal('unknown') } }).search));
  expect([replay.counts, replay.stoppedBy]).toEqual([
    { rowsTotal: 3, probed: 1, rescued: 1, unrescued: 0, inconclusive: 0, unreached: 2, marked: 1 }, 'refused',
  ]);
});

// A collab row: the lookup searches each brewery part. The Pinta part's search returns a candidate
// that does not match; the Stu Mostow part comes next.
const COLLAB_ISSUE = 701;
const withCollabRow = (db: DB) => { addIssueRow(db, { brewery: 'Pinta/Stu Mostow', name: 'Zupa Dnia', abv: 5.0 }, COLLAB_ISSUE); };

test('control: the collab row\'s later part is searched and, finding nothing, the row is unrescued', async () => {
  const f = await fixture(withCollabRow);
  const fake = fakeSearch({ found: ['pinta'] });
  const replay = asReplay(await f.run(fake.search, { scope: COLLAB_ISSUE }));
  expect([replay.rows.map((r) => r.verdict), fake.queries.some((q) => q.toLowerCase().includes('mostow'))]).toEqual([['unrescued'], true]);
});

test('a refusal on a later search of a row, after earlier ones returned non-matching candidates: unreached, never unrescued', async () => {
  const f = await fixture(withCollabRow);
  const replay = asReplay(await f.run(fakeSearch({ found: ['pinta'], fail: { mostow: refusal('busy') } }).search, { scope: COLLAB_ISSUE }));
  expect([replay.rows, replay.counts, replay.stoppedBy]).toEqual([
    [], { rowsTotal: 1, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 1, marked: 0 }, 'refused',
  ]);
});

test('the last slot belongs to the closing canary: a lookup is refused before the service at one search left', async () => {
  const f = await fixture(withCollabRow);
  // 3 left: the canary takes one (2 left, a row of callsPerRow 1 fits), the Pinta search one (1 left),
  // the Stu Mostow search is refused before the service, and the closing canary takes the last.
  const left = { search: 3 };
  const fake = fakeSearch({ found: ['pinta'], left });
  const out = join(f.workDir, 'issue.json');
  const outcome = await runCli(['issue', '--snapshot', f.snapshotPath, '--issue', String(COLLAB_ISSUE), '--out', out], {
    replay: async () => { throw new Error('not links'); },
    writeAtomic: writeFileAtomic, readFile: readFileSync,
    issueReplay: (run) => replayIssue({ ...run, callsPerRow: 1, search: fake.search, budget: () => left, now: () => NOW, sleep: async () => {}, codeRevision: REVISION }),
  });
  const file = JSON.parse(readFileSync(out, 'utf8')) as IssueReplay;
  expect({
    exitCode: outcome.exitCode, rows: file.rows, counts: file.counts, stoppedBy: file.stoppedBy,
    queries: fake.queries.length, first: fake.queries[0], last: fake.queries[2], left: left.search,
    work: readdirSync(f.workDir),
  }).toEqual({
    exitCode: 0, rows: [], counts: { rowsTotal: 1, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 1, marked: 0 },
    stoppedBy: 'refused', queries: 3, first: CANARY_QUERY, last: CANARY_QUERY, left: 0, work: ['issue.json'],
  });
});

test('with the budget unknown throughout, the last-slot guard never refuses', async () => {
  const f = await fixture(withCollabRow);
  const fake = fakeSearch({ found: ['pinta'] });
  const replay = asReplay(await f.run(fake.search, { scope: COLLAB_ISSUE, callsPerRow: 1, budget: () => null }));
  expect([replay.rows.map((r) => r.verdict), replay.stoppedBy]).toEqual([['unrescued'], null]);
});

test('the scratch copy holds exactly the bytes whose hash the file names', async () => {
  const f = await fixture();
  const hashes: string[] = [];
  const replay = asReplay(await f.run(fakeSearch().search, { onScratchCopy: (path) => { hashes.push(sha256(path)); } }));
  expect(hashes).toEqual([replay.snapshotSha256]);
});

test('the scratch copy is owner-only whatever the umask', async () => {
  const f = await fixture();
  const modes: number[] = [];
  const previous = process.umask(0o022);
  try {
    await f.run(fakeSearch().search, { onScratchCopy: (path) => { modes.push(statSync(path).mode & 0o777); } });
  } finally {
    process.umask(previous);
  }
  expect(modes).toEqual([0o600]);
});

test('a rescued row carries the bid it was matched to; other verdicts carry null', async () => {
  const f = await fixture();
  const replay = asReplay(await f.run(fakeSearch({ found: ['atak'], fail: { pacific: new Error('socket hang up') } }).search));
  expect(replay.rows).toEqual([
    { beerId: f.ids.atak, verdict: 'rescued', bid: 101, wasMarked: false },
    { beerId: f.ids.pacific, verdict: 'inconclusive', bid: null, wasMarked: true },
    { beerId: f.ids.rocket, verdict: 'unrescued', bid: null, wasMarked: false },
  ]);
});

describe('named rows without an issue', () => {
  const loose = async () => {
    let id = 0;
    const f = await fixture((db) => {
      id = addIssueRow(db, { brewery: 'Pinta', name: 'Atak Chmielu Loose', abv: 6.1 });
      db.prepare('UPDATE enrich_failures SET issue_number = NULL WHERE beer_id = ?').run(id);
    });
    return { f, id };
  };

  test('only the named row is probed, and the file names no issue', async () => {
    const { f, id } = await loose();
    const { search } = fakeSearch({ found: ['atak'] });
    const replay = asReplay(await f.run(search, { scope: { beerIds: [id] } }));
    expect({ issue: replay.issue, rows: replay.rows.map((r) => r.beerId), rowsTotal: replay.counts.rowsTotal })
      .toEqual({ issue: null, rows: [id], rowsTotal: 1 });
  });

  test('a row that has an issue is refused before any search, by its id', async () => {
    const { f, id } = await loose();
    const { search, queries } = fakeSearch({ found: ['atak'] });
    await expect(f.run(search, { scope: { beerIds: [id, f.ids.rocket] } }))
      .rejects.toThrow(`replay: not a live orphan without an issue in the snapshot: ${f.ids.rocket}`);
    expect(queries).toEqual([]);
  });

  test('the file of such a run reads back', async () => {
    const { f, id } = await loose();
    const { search } = fakeSearch({ found: ['atak'] });
    const replay = asReplay(await f.run(search, { scope: { beerIds: [id] } }));
    expect(parseIssueReplayFile('x.json', formatIssueReplay(replay)).issue).toBe(null);
  });
});
