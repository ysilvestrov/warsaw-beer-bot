import pino from 'pino';
import { vi } from 'vitest';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { getBeer, recordLookupNotFound } from '../storage/beers';
import { seedBeer } from '../storage/seed-beer.testing';
import {
  recordEnrichFailure, setEnrichFailureReview, retireEnrichFailure, markUnrescued,
} from '../storage/enrich_failures';
import { getJobState, setJobState } from '../storage/job_state';
import { isCircuitOpen } from '../domain/untappd-circuit';
import { countIssueRows, listIssueRowMarkers, probeIssueRows, tallyVerdicts, type ProbeOutcome } from './adjudicate-issue-rows';

const log = pino({ level: 'silent' });

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

// An orphan whose triage verdict already names `issue` as its rescuing fix — the shape
// every row probeIssueRows is asked about has. Mirrors seedLocked
// (src/jobs/unlock-fixed-orphans.test.ts:36): a seed that writes through a guarded API
// must assert the write actually landed, or a silently no-op'd seed makes every
// assertion below true about nothing.
function orphanWithIssue(db: ReturnType<typeof fresh>, beerId: number, issue: number): void {
  const name = `Row ${beerId}`;
  const returnedId = seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: returnedId, brewery: 'Mad Brew', name,
    search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 3, candidates_summary: '', at: '2026-08-01T00:00:00Z',
  });
  const written = setEnrichFailureReview(db, returnedId, 'matcher_bug', 'note', '2026-08-01T01:00:00Z', issue);
  expect(written).toBe('written');
}

const okCanary = async () => true;
const notFound = async () =>
  ({ kind: 'not_found' as const, searchUrls: ['u'], candidates: [] });

describe('probeIssueRows', () => {
  it('writes NOTHING to the database during a probe', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    db.prepare('UPDATE beers SET untappd_lookup_count = 2, untappd_lookup_at = ? WHERE id = 1')
      .run('2026-08-01T00:00:00Z');

    const out = await probeIssueRows(
      { db, log, lookup: notFound, canary: okCanary, now: () => new Date('2026-09-02T10:00:00Z') },
      576,
    );

    expect(out.status).toBe('ok');
    const row = db.prepare('SELECT unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = 1')
      .get() as { unrescued_at: string | null; unrescued_issue: number | null };
    expect(row.unrescued_at).toBeNull();
    expect(row.unrescued_issue).toBeNull();
    const beer = getBeer(db, 1)!;
    expect(beer.untappd_lookup_count).toBe(2);
    expect(beer.untappd_lookup_at).toBe('2026-08-01T00:00:00Z');
  });

  // #576 I1: the runner wires its breaker as `{ canAttempt: (now) => !isCircuitOpen(...), ... }`
  // (never `createPersistentCircuitBreaker`, whose `canAttempt` deletes `job_state` on a
  // malformed or expired value — that was the bug review found live). This test drives
  // `probeIssueRows` through THAT exact composition with an EXPIRED open_until already
  // persisted, and demands `job_state` come back byte-identical — the assertion the original
  // "writes NOTHING" test above never made, because it only checked `enrich_failures`/`beers`.
  it('leaves an expired circuit-open marker in job_state untouched (production breaker wiring)', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const KEY = 'untappd_circuit_open_until';
    setJobState(db, KEY, '2026-08-01T00:00:00.000Z'); // long expired relative to the probe's `now`

    const breaker = {
      canAttempt: (now: Date) => !isCircuitOpen(db, KEY, now),
      onResult: () => {},
      state: 'closed' as const,
    };
    const out = await probeIssueRows(
      { db, log, lookup: notFound, canary: okCanary, breaker, now: () => new Date('2026-09-02T10:00:00Z') },
      576,
    );

    expect(out.status).toBe('ok');
    expect(getJobState(db, KEY)).toBe('2026-08-01T00:00:00.000Z');
  });

  it('returns a verdict per row, carrying the exact input it probed', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    // Ненульовий лукап-стан навмисно: якби проба писала у файл константу замість того, що
    // справді стоїть у рядку, з нулями це було б невідрізнити. #576 (рев'ю PR #580).
    recordLookupNotFound(db, 1, '2026-08-30T02:11:07.000Z');
    const out = await probeIssueRows(
      { db, log, lookup: notFound, canary: okCanary, now: () => new Date('2026-09-02T10:00:00Z') },
      576,
    );
    expect(out).toEqual({
      status: 'ok',
      file: {
        issue: 576,
        probed_at: '2026-09-02T10:00:00.000Z',
        verdicts: [{
          beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued',
          lookup_count: 1, lookup_at: '2026-08-30T02:11:07.000Z', rearm_count: 0,
          unrescued_at: null, unrescued_issue: null,
        }],
      },
    });
  });

  it('refuses to probe at all when the closing canary fails', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    let calls = 0;
    const canary = async () => { calls += 1; return calls === 1; };   // before ok, after fails
    const out = await probeIssueRows({ db, log, lookup: notFound, canary }, 576);
    expect(out).toEqual({ status: 'canary_failed', at: 'after' });
  });

  it('does not probe a single row when the opening canary fails', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db, log, lookup, canary: async () => false }, 576);
    expect(out).toEqual({ status: 'canary_failed', at: 'before' });
    expect(lookup).not.toHaveBeenCalled();
  });

  // Finding 2 (review round on #576): a rotated key raises rather than returning 200+empty —
  // the exact case the canary exists to catch. A throw here must read as a failed canary, not
  // escape as an unhandled rejection that skips the "nothing written" outcome entirely.
  it('treats a throwing opening canary as a failed canary, not a crash', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = vi.fn(notFound);
    const canary = async () => { throw new Error('auth error: key rotated'); };
    const out = await probeIssueRows({ db, log, lookup, canary }, 576);
    expect(out).toEqual({ status: 'canary_failed', at: 'before' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('treats a throwing closing canary as a failed canary, not a crash', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    let calls = 0;
    const canary = async () => {
      calls += 1;
      if (calls === 1) return true;         // before: ok
      throw new Error('auth error: key rotated');   // after: throws
    };
    const out = await probeIssueRows({ db, log, lookup: notFound, canary }, 576);
    expect(out).toEqual({ status: 'canary_failed', at: 'after' });
  });

  it('does not probe when the circuit is open, and does not touch the breaker', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = vi.fn(notFound);
    const canary = vi.fn(okCanary);
    const out = await probeIssueRows(
      {
        db, log, lookup, canary,
        breaker: {
          canAttempt: () => false,
          onResult: () => { throw new Error('breaker must not be written'); },
          state: 'open' as const,
        },
      },
      576,
    );
    expect(out).toEqual({ status: 'circuit_open' });
    expect(lookup).not.toHaveBeenCalled();
    expect(canary).not.toHaveBeenCalled();
  });

  it('sleeps between probes and honours the limit', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    const slept: number[] = [];
    const out = await probeIssueRows(
      {
        db, log, lookup: notFound, canary: okCanary, limit: 2,
        sleep: async (ms) => { slept.push(ms); }, sleepMs: 500,
      },
      576,
    );
    expect(out.status).toBe('ok');
    expect(out.status === 'ok' && out.file.verdicts).toHaveLength(2);
    expect(slept).toEqual([500, 500]);       // one per probed row, none skipped
  });

  // #1087: маркер — запис останнього виміру, а не пропуск. Свій, чужий і жоден пробуються
  // однаково, а вердикт несе рівно той маркер, який бачила проба: `apply` замінить лише його.
  it('probes a row whatever its marker, and the verdict carries the marker it saw', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    markUnrescued(db, 1, 576, '2026-09-01T00:00:00Z');
    markUnrescued(db, 2, 334, '2026-09-28T15:30:05.643Z');
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary, sleep: async () => {} }, 576);
    const file = (out as Extract<ProbeOutcome, { status: 'ok' }>).file;
    expect({
      seen: file.verdicts.map((v) => [v.beer_id, v.verdict, v.unrescued_at, v.unrescued_issue]),
      lookups: lookup.mock.calls.length,
      tally: tallyVerdicts(file.verdicts),
    }).toEqual({
      seen: [
        [1, 'unrescued', '2026-09-01T00:00:00Z', 576],
        [2, 'unrescued', '2026-09-28T15:30:05.643Z', 334],
        [3, 'unrescued', null, null],
      ],
      lookups: 3,
      tally: { rescued: 0, unrescued: 3, inconclusive: 0, already_marked: 0 },
    });
  });

  // #558 review finding #5, reasserted here: the row query's `ef.retired_at IS NULL` and
  // `b.untappd_id IS NULL` clauses had zero coverage before this test, and dropping either
  // would silently make the probe re-probe (and mark unrescued) a row a shipped fix already
  // resolved, or a row whose beer already carries a real Untappd bid — neither has anything
  // left to adjudicate.
  it('skips a retired row and a row whose beer already matched — neither is probed', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    expect(retireEnrichFailure(db, 1, 'resolved by a shipped fix', '2026-08-05T00:00:00Z')).toBe(true);

    orphanWithIssue(db, 2, 576);
    db.prepare('UPDATE beers SET untappd_id = ? WHERE id = 2').run(999576);

    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary }, 576);

    expect(out.status === 'ok' && out.file.verdicts).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  // Finding 2 (review round on #576): every other test in this file drives `lookup` through
  // `notFound`, so a swap of the rescued/unrescued branches — or a dropped inconclusive
  // branch — would pass all of them. One test per remaining LookupOutcome kind closes that.
  it('maps a matched probe to rescued', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = async () =>
      ({ kind: 'matched' as const, result: { bid: 42, name: 'x', brewery: 'y' } as never });
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary }, 576);
    expect(out.status === 'ok' && out.file.verdicts[0]).toMatchObject({
      verdict: 'rescued', bid: 42, abv: null, real_failure_count: 1,
    });
  });

  it('maps a transient probe to inconclusive', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = async () => ({ kind: 'transient' as const, error: new Error('boom') });
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary }, 576);
    expect(out.status === 'ok' && out.file.verdicts[0].verdict).toBe('inconclusive');
  });

  it('maps a blocked probe to inconclusive', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const lookup = async () => ({ kind: 'blocked' as const, searchUrl: 'u' });
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary }, 576);
    expect(out.status === 'ok' && out.file.verdicts[0].verdict).toBe('inconclusive');
  });
});

// Harness B: the data-agent pages an issue by a `beer_id` cursor. Additive: without `afterBeerId`
// the probe prepares the very query it always did.
describe('probeIssueRows with afterBeerId, and countIssueRows', () => {
  // No branch: an outcome other than `ok` has no file, and reading it fails the test.
  const idsOf = (out: ProbeOutcome) => (out as Extract<ProbeOutcome, { status: 'ok' }>).file.verdicts.map((v) => v.beer_id);
  const noSleep = async () => {};

  it('without afterBeerId prepares the row query byte for byte as before', async () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const prepare = vi.spyOn(db, 'prepare');
    await probeIssueRows({ db, log, lookup: notFound, canary: okCanary, sleep: noSleep }, 576);
    expect(prepare.mock.calls.map((c) => c[0])).toEqual([
      `SELECT b.id, b.brewery, b.name, b.abv, b.untappd_lookup_at, b.untappd_lookup_count,
              b.rearm_count, ef.unrescued_at, ef.unrescued_issue, ef.real_failure_count
         FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ef.issue_number = ?
          AND ef.retired_at IS NULL
          AND b.untappd_id IS NULL
        ORDER BY b.id`,
    ]);
  });

  it('with the first row\'s id probes only the rows after it', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary, sleep: noSleep, afterBeerId: 1 }, 576);
    expect({ status: out.status, ids: idsOf(out), lookups: lookup.mock.calls.length })
      .toEqual({ status: 'ok', ids: [2, 3], lookups: 2 });
  });

  it('with the last row\'s id: an ok run with an empty verdict file, as for an issue with no rows', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows(
      { db, log, lookup, canary: okCanary, sleep: noSleep, afterBeerId: 3, now: () => new Date('2026-12-01T09:00:00Z') }, 576,
    );
    expect({ out, lookups: lookup.mock.calls.length }).toEqual({
      out: { status: 'ok', file: { issue: 576, probed_at: '2026-12-01T09:00:00.000Z', verdicts: [] } },
      lookups: 0,
    });
  });

  it('the cursor and the limit combine: after the first row, a limit of 1 takes the second', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    const out = await probeIssueRows({ db, log, lookup: notFound, canary: okCanary, sleep: noSleep, afterBeerId: 1, limit: 1 }, 576);
    expect(idsOf(out)).toEqual([2]);
  });

  // Rows 1-4 on issue 576 and 5 on 577; 1 retired, 3 matched: the probe takes 2 and 4.
  function mixed() {
    const db = fresh();
    for (const id of [1, 2, 3, 4]) orphanWithIssue(db, id, 576);
    orphanWithIssue(db, 5, 577);
    expect(retireEnrichFailure(db, 1, 'resolved by a shipped fix', '2026-08-05T00:00:00Z')).toBe(true);
    db.prepare('UPDATE beers SET untappd_id = ? WHERE id = 3').run(999576);
    return db;
  }

  it.each([
    ['no cursor', undefined, 2],
    ['a cursor before every row', 0, 2],
    ['a cursor on a probed row', 2, 1],
    ['a cursor on a matched row', 3, 1],
    ['a cursor on the last row', 4, 0],
  ])('countIssueRows with %s counts the rows the probe takes', (_label, after, count) => {
    expect(countIssueRows(mixed(), 576, after)).toBe(count);
  });

  it.each([
    ['no cursor', undefined, [2, 4]],
    ['a cursor on a probed row', 2, [4]],
    ['a cursor on the last row', 4, []],
  ])('the probe with %s takes exactly the rows counted', async (_label, after, ids) => {
    const out = await probeIssueRows({ db: mixed(), log, lookup: notFound, canary: okCanary, sleep: noSleep, afterBeerId: after }, 576);
    expect(idsOf(out)).toEqual(ids);
  });

  it('countIssueRows counts only the named issue', () => {
    expect(countIssueRows(mixed(), 577)).toBe(1);
  });

  // Harness C: replay:issue reads which of the probe's rows carry a marker through the probe's own filter.
  it('listIssueRowMarkers lists exactly the rows the probe takes, ascending, with their unrescued marker', () => {
    const db = mixed();
    orphanWithIssue(db, 6, 576);
    expect(markUnrescued(db, 4, 576, '2026-08-06T00:00:00Z')).toBe(true);
    // A marker on a row the probe does not take (retired) must not appear.
    expect(markUnrescued(db, 1, 576, '2026-08-06T00:00:00Z')).toBe(true);
    expect(listIssueRowMarkers(db, 576)).toEqual([
      { beerId: 2, marked: false }, { beerId: 4, marked: true }, { beerId: 6, marked: false },
    ]);
  });

  it('listIssueRowMarkers of an issue with no rows is empty', () => {
    expect(listIssueRowMarkers(mixed(), 999)).toEqual([]);
  });
});

// Harness B fix round 1: the data-agent stops a run while the closing canary can still be paid for.
describe('probeIssueRows with beforeRow', () => {
  const noSleep = async () => {};
  const NOW = () => new Date('2026-12-01T09:00:00Z');
  const verdictsOf = (out: ProbeOutcome) =>
    (out as Extract<ProbeOutcome, { status: 'ok' }>).file.verdicts.map((v) => [v.beer_id, v.verdict]);
  function threeRows(then: (db: ReturnType<typeof fresh>) => void = () => {}) {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    then(db);
    return db;
  }

  it('without the hook every row is probed, as before', async () => {
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db: threeRows(), log, lookup, canary: okCanary, sleep: noSleep, now: NOW }, 576);
    expect({ verdicts: verdictsOf(out), lookups: lookup.mock.calls.length })
      .toEqual({ verdicts: [[1, 'unrescued'], [2, 'unrescued'], [3, 'unrescued']], lookups: 3 });
  });

  it('a hook that answers false before the second row stops there; the closing canary still runs', async () => {
    const lookup = vi.fn(notFound);
    const canary = vi.fn(okCanary);
    const beforeRow = vi.fn(() => false).mockReturnValueOnce(true);
    const out = await probeIssueRows({ db: threeRows(), log, lookup, canary, beforeRow, sleep: noSleep, now: NOW }, 576);
    expect({
      status: out.status, verdicts: verdictsOf(out), lookups: lookup.mock.calls.length,
      hookCalls: beforeRow.mock.calls.length, canaries: canary.mock.calls.length,
    }).toEqual({ status: 'ok', verdicts: [[1, 'unrescued']], lookups: 1, hookCalls: 2, canaries: 2 });
  });

  it('a stop before the first row is an ok run with an empty file', async () => {
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows(
      { db: threeRows(), log, lookup, canary: okCanary, beforeRow: () => false, sleep: noSleep, now: NOW }, 576,
    );
    expect({ out, lookups: lookup.mock.calls.length }).toEqual({
      out: { status: 'ok', file: { issue: 576, probed_at: '2026-12-01T09:00:00.000Z', verdicts: [] } }, lookups: 0,
    });
  });

  it('a closing canary that fails after a stop still discards the run', async () => {
    const canary = vi.fn(async () => false).mockResolvedValueOnce(true);
    const out = await probeIssueRows(
      { db: threeRows(), log, lookup: notFound, canary, beforeRow: () => false, sleep: noSleep }, 576,
    );
    expect(out).toEqual({ status: 'canary_failed', at: 'after' });
  });

  it('is asked before a marked row like before any other', async () => {
    const beforeRow = vi.fn(() => true);
    const out = await probeIssueRows(
      { db: threeRows((db) => markUnrescued(db, 1, 576, '2026-09-01T00:00:00Z')), log, lookup: notFound, canary: okCanary, beforeRow, sleep: noSleep }, 576,
    );
    expect({ verdicts: verdictsOf(out), hookCalls: beforeRow.mock.calls.length })
      .toEqual({ verdicts: [[1, 'unrescued'], [2, 'unrescued'], [3, 'unrescued']], hookCalls: 3 });
  });

  it('a marked row after the stop is not reported either: iteration has ended', async () => {
    const db = fresh();
    for (const id of [1, 2]) orphanWithIssue(db, id, 576);
    markUnrescued(db, 2, 576, '2026-09-01T00:00:00Z');
    const out = await probeIssueRows({ db, log, lookup: notFound, canary: okCanary, beforeRow: () => false, sleep: noSleep }, 576);
    expect(verdictsOf(out)).toEqual([]);
  });
});
