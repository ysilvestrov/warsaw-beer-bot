import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HydratedBeer, SearchResult } from '../sources/untappd/search';
import { openDb, type DB } from '../storage/db';
import { setJobState } from '../storage/job_state';
import { migrate } from '../storage/schema';
import { openReadOnlyDb } from './db';
import { createSearchBudget } from './search-budget';
import { createUntappdGate, GateRefused } from './untappd-gate';

const CIRCUIT_KEY = 'untappd_circuit_open_until';
const START = Date.parse('2026-12-02T10:00:00Z');
const MINUTE = 60_000;

const RESULTS: SearchResult[] = [{
  bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8,
}];
const HYDRATED = new Map<number, HydratedBeer | null>([
  [101, { ...RESULTS[0], beer_slug: 'pinta-atak-chmielu', brewery_alias: [] }],
  [102, null],
]);

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fileDb(): { path: string; db: DB } {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-gate-')), 'bot.db');
  const db = openDb(path);
  migrate(db);
  return { path, db };
}

// A scripted upstream: every call is recorded; `mode` decides how the next one ends.
function harness(opts: { db?: DB; limit?: number; pauseMs?: number; onSleep?: () => void } = {}) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const failure = new Error('upstream down');
  const state = { mode: 'ok' as 'ok' | 'fail', nowMs: START };
  const answer = async () => {
    if (state.mode === 'fail') throw failure;
    return RESULTS;
  };
  const upstream = {
    search: async (query: string) => { calls.push(query); return answer(); },
    hydrateByBid: async (bids: number[]) => {
      calls.push(`hydrate:${bids.join(',')}`);
      await answer();
      return HYDRATED;
    },
  };
  const stateDir = mkdtempSync(join(tmpdir(), 'wbb-gate-state-'));
  const budget = createSearchBudget(stateDir, opts.limit ?? 100);
  const gate = createUntappdGate({
    upstream, db: opts.db ?? fileDb().db, budget, pauseMs: opts.pauseMs ?? 500,
    now: () => new Date(state.nowMs),
    sleep: async (ms) => { sleeps.push(ms); opts.onSleep?.(); },
  });
  const budgetFile = () => readFileSync(join(stateDir, 'search-budget.json'), 'utf8');
  return { gate, calls, sleeps, failure, state, budget, budgetFile, used: () => budget.used(new Date(state.nowMs)) };
}

const refusedWith = (reason: string) => expect.objectContaining({ name: 'GateRefused', reason });

describe('the shared circuit', () => {
  test('an open circuit refuses before the upstream is called and spends no budget', async () => {
    const { db } = fileDb();
    setJobState(db, CIRCUIT_KEY, new Date(START + MINUTE).toISOString());
    const h = harness({ db });
    const outcome = h.gate.search.search('pinta').catch((e: unknown) => e);
    expect({ outcome: await outcome, calls: h.calls, used: h.used() })
      .toEqual({ outcome: refusedWith('circuit_open'), calls: [], used: 0 });
  });

  test('an open circuit refuses hydrate as well', async () => {
    const { db } = fileDb();
    setJobState(db, CIRCUIT_KEY, new Date(START + MINUTE).toISOString());
    const h = harness({ db });
    await expect(h.gate.search.hydrateByBid([101])).rejects.toEqual(refusedWith('circuit_open'));
    expect(h.calls).toEqual([]);
  });

  test('a circuit that expired a millisecond ago lets the call through', async () => {
    const { db } = fileDb();
    setJobState(db, CIRCUIT_KEY, new Date(START - 1).toISOString());
    const h = harness({ db });
    expect({ results: await h.gate.search.search('pinta'), calls: h.calls }).toEqual({ results: RESULTS, calls: ['pinta'] });
  });

  test('GateRefused is an Error carrying its reason', () => {
    const e = new GateRefused('budget_exhausted');
    expect({ isError: e instanceof Error, name: e.name, reason: e.reason, message: e.message })
      .toEqual({ isError: true, name: 'GateRefused', reason: 'budget_exhausted', message: 'untappd gate refused: budget_exhausted' });
  });

  test('a circuit that opens during the pause refuses the call, which spends no budget', async () => {
    const { db } = fileDb();
    const h = harness({ db, onSleep: () => setJobState(db, CIRCUIT_KEY, new Date(START + MINUTE).toISOString()) });
    await h.gate.search.search('a');
    const before = h.budgetFile();
    const outcome = await h.gate.search.search('b').catch((e: unknown) => e);
    expect({ outcome, sleeps: h.sleeps, calls: h.calls, file: h.budgetFile() })
      .toEqual({ outcome: refusedWith('circuit_open'), sleeps: [500], calls: ['a'], file: before });
  });
});

describe('the budget', () => {
  test('an exhausted budget refuses without calling the upstream', async () => {
    const h = harness({ limit: 1 });
    await h.gate.search.search('first');
    await expect(h.gate.search.search('second')).rejects.toEqual(refusedWith('budget_exhausted'));
    expect({ calls: h.calls, used: h.used() }).toEqual({ calls: ['first'], used: 1 });
  });

  test('a failed call still spends its slot: attempts are counted', async () => {
    const h = harness();
    h.state.mode = 'fail';
    await expect(h.gate.search.search('pinta')).rejects.toBe(h.failure);
    expect(h.used()).toBe(1);
  });

  test('a refusal does not wait for the pause', async () => {
    const h = harness({ limit: 1 });
    await h.gate.search.search('first');
    await expect(h.gate.search.search('second')).rejects.toEqual(refusedWith('budget_exhausted'));
    expect(h.sleeps).toEqual([]);
  });
});

describe('the gate\'s own failure breaker', () => {
  test('every upstream error reaches the caller unchanged', async () => {
    const h = harness();
    h.state.mode = 'fail';
    await expect(h.gate.search.search('a')).rejects.toBe(h.failure);
    await expect(h.gate.search.hydrateByBid([101])).rejects.toBe(h.failure);
  });

  test('the third failure in a row opens it for 15 minutes', async () => {
    const h = harness();
    h.state.mode = 'fail';
    for (const q of ['a', 'b', 'c']) await expect(h.gate.search.search(q)).rejects.toBe(h.failure);
    h.state.mode = 'ok';
    await expect(h.gate.search.search('d')).rejects.toEqual(refusedWith('circuit_open'));
    h.state.nowMs = START + 15 * MINUTE - 1;
    await expect(h.gate.search.search('e')).rejects.toEqual(refusedWith('circuit_open'));
    h.state.nowMs = START + 15 * MINUTE + 1;
    const results = await h.gate.search.search('f');
    expect({ results, calls: h.calls, used: h.used() }).toEqual({ results: RESULTS, calls: ['a', 'b', 'c', 'f'], used: 4 });
  });

  test('after the window one more failure reopens it at once', async () => {
    const h = harness();
    h.state.mode = 'fail';
    for (const q of ['a', 'b', 'c']) await expect(h.gate.search.search(q)).rejects.toBe(h.failure);
    h.state.nowMs = START + 15 * MINUTE + 1;
    await expect(h.gate.search.search('d')).rejects.toBe(h.failure);
    await expect(h.gate.search.search('e')).rejects.toEqual(refusedWith('circuit_open'));
    expect(h.calls).toEqual(['a', 'b', 'c', 'd']);
  });

  test('a success between failures resets the count', async () => {
    const h = harness();
    h.state.mode = 'fail';
    for (const q of ['a', 'b']) await expect(h.gate.search.search(q)).rejects.toBe(h.failure);
    h.state.mode = 'ok';
    await h.gate.search.search('c');
    h.state.mode = 'fail';
    for (const q of ['d', 'e']) await expect(h.gate.search.search(q)).rejects.toBe(h.failure);
    await expect(h.gate.search.search('f')).rejects.toBe(h.failure);
    expect(h.calls).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  test('failures of search and hydrate count together', async () => {
    const h = harness();
    h.state.mode = 'fail';
    await expect(h.gate.search.search('a')).rejects.toBe(h.failure);
    await expect(h.gate.search.hydrateByBid([101])).rejects.toBe(h.failure);
    await expect(h.gate.search.search('b')).rejects.toBe(h.failure);
    await expect(h.gate.search.hydrateByBid([102])).rejects.toEqual(refusedWith('circuit_open'));
  });
});

describe('serialisation and the pause', () => {
  test('hydrate returns the upstream map unchanged', async () => {
    const h = harness();
    expect({ map: await h.gate.search.hydrateByBid([101, 102]), calls: h.calls })
      .toEqual({ map: HYDRATED, calls: ['hydrate:101,102'] });
  });

  test('two concurrent calls run one after the other with exactly the pause between them', async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const answers = [deferred<SearchResult[]>(), deferred<SearchResult[]>()];
    const called = [deferred<void>(), deferred<void>()];
    const slept = deferred<void>();
    const pause = deferred<void>();
    const gate = createUntappdGate({
      upstream: {
        search: (q: string) => { called[calls.length].resolve(); calls.push(q); return answers[calls.length - 1].promise; },
        hydrateByBid: async () => new Map(),
      },
      db: fileDb().db,
      budget: createSearchBudget(mkdtempSync(join(tmpdir(), 'wbb-gate-state-')), 10),
      pauseMs: 500,
      now: () => new Date(START),
      sleep: (ms) => { sleeps.push(ms); slept.resolve(); return pause.promise; },
    });
    const a = gate.search.search('a');
    const b = gate.search.search('b');
    await called[0].promise;
    const whileFirstRuns = { calls: [...calls], sleeps: [...sleeps] };
    answers[0].resolve(RESULTS);
    await a;
    await slept.promise;
    const duringPause = { calls: [...calls], sleeps: [...sleeps] };
    pause.resolve();
    await called[1].promise;
    answers[1].resolve([]);
    expect({ whileFirstRuns, duringPause, b: await b, calls }).toEqual({
      whileFirstRuns: { calls: ['a'], sleeps: [] },
      duringPause: { calls: ['a'], sleeps: [500] },
      b: [],
      calls: ['a', 'b'],
    });
  });

  test('the pause counts from the end of the previous call: time already passed is not waited again', async () => {
    const h = harness();
    await h.gate.search.search('a');
    h.state.nowMs = START + 200;
    await h.gate.search.search('b');
    h.state.nowMs = START + 2000;
    await h.gate.search.search('c');
    expect(h.sleeps).toEqual([300]);
  });

  test('a clock stepped an hour backwards waits exactly the pause, never longer', async () => {
    const h = harness();
    await h.gate.search.search('a');
    h.state.nowMs = START - 60 * MINUTE;
    await h.gate.search.search('b');
    expect(h.sleeps).toEqual([500]);
  });

  test('a failed call is followed by the pause as well', async () => {
    const h = harness();
    h.state.mode = 'fail';
    await expect(h.gate.search.search('a')).rejects.toBe(h.failure);
    h.state.mode = 'ok';
    await h.gate.search.search('b');
    expect(h.sleeps).toEqual([500]);
  });

  test('a pause of 0 never sleeps', async () => {
    const h = harness({ pauseMs: 0 });
    await h.gate.search.search('a');
    await h.gate.search.search('b');
    expect(h.sleeps).toEqual([]);
  });
});

describe('the gate writes nothing to the bot database', () => {
  // Read-only at the SQLite level: any write through this handle would throw.
  function readOnly(seed?: (db: DB) => void): DB {
    const { path, db } = fileDb();
    seed?.(db);
    db.close();
    return openReadOnlyDb(path);
  }

  test('the instrument is real: a write through the read-only handle throws', () => {
    const db = readOnly();
    expect(() => setJobState(db, CIRCUIT_KEY, 'x')).toThrow(/readonly/);
  });

  test('success, upstream error, own-breaker trip and budget refusal all run on a read-only handle', async () => {
    const h = harness({ db: readOnly(), limit: 5 });
    const ok = await h.gate.search.search('ok');
    h.state.mode = 'fail';
    const errors: unknown[] = [];
    for (const q of ['x', 'y', 'z']) errors.push(await h.gate.search.search(q).catch((e: unknown) => e));
    const tripped = await h.gate.search.search('tripped').catch((e: unknown) => e);
    h.state.nowMs = START + 16 * MINUTE;
    h.state.mode = 'ok';
    await h.gate.search.hydrateByBid([101]);
    const exhausted = await h.gate.search.search('over').catch((e: unknown) => e);
    expect({ ok, errors, tripped, exhausted }).toEqual({
      ok: RESULTS,
      errors: [h.failure, h.failure, h.failure],
      tripped: refusedWith('circuit_open'),
      exhausted: refusedWith('budget_exhausted'),
    });
  });

  test('a shared-circuit refusal runs on a read-only handle', async () => {
    const h = harness({ db: readOnly((db) => setJobState(db, CIRCUIT_KEY, new Date(START + MINUTE).toISOString())) });
    await expect(h.gate.search.search('pinta')).rejects.toEqual(refusedWith('circuit_open'));
  });

  test('an expired or malformed circuit value is read, not cleaned up', async () => {
    const h = harness({ db: readOnly((db) => setJobState(db, CIRCUIT_KEY, 'not-a-date')) });
    expect(await h.gate.search.search('pinta')).toEqual(RESULTS);
  });
});
