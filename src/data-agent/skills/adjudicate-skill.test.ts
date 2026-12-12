import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { parseVerdictFile } from '../../jobs/adjudicate-apply';
import { CANARY_QUERY } from '../../jobs/enrich-orphans';
import type { HydratedBeer, SearchResult } from '../../sources/untappd/search';
import { markUnrescued, recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { openDb } from '../../storage/db';
import { setJobState } from '../../storage/job_state';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { createSearchBudget, type BudgetRemaining, type SearchBudget } from '../search-budget';
import { createUntappdGate, GateRefused, type HydratingSearch, type UntappdGate } from '../untappd-gate';
import { createVerdictStore } from '../verdict-store';
import { adjudicateSkill } from './adjudicate-skill';
import { createSkillRegistry } from './registry';

const silent = pino({ level: 'silent' });
const ctx = { log: silent };
const NOW = new Date('2026-12-01T09:00:00.000Z');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const GUINNESS: SearchResult = {
  bid: 4473, beer_name: 'Guinness Draught', brewery_name: 'Guinness', style: 'Stout - Irish Dry', abv: 4.2, global_rating: 3.6,
};
const ATAK: SearchResult = {
  bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8,
};

// The fake behind the gate: the canary finds Guinness, any query naming Atak finds it, the rest
// finds nothing. Every query is recorded. No test reaches Untappd.
function fakeUpstream(canary: SearchResult[] = [GUINNESS]) {
  const queries: string[] = [];
  // onQuery: every query, after the gate took its slot; onRowQuery: a row's lookup only.
  const state: { failing: boolean; onQuery?: (q: string) => void; onRowQuery?: () => void } = { failing: false };
  const upstream: HydratingSearch = {
    search: async (q) => {
      queries.push(q);
      state.onQuery?.(q);
      if (state.failing) throw new Error('upstream down');
      if (q === CANARY_QUERY) return canary;
      state.onRowQuery?.();
      return q.toLowerCase().includes('atak') ? [ATAK] : [];
    },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  };
  return { upstream, queries, state };
}

type Writer = ReturnType<typeof openDb>;

function addLinkedRow(db: Writer, brewery: string, name: string, abv: number | null, issue = 697): number {
  const beerId = seedBeer(db, {
    untappd_id: null, name, brewery, style: null, abv, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery, name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-11-30T08:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'matcher_bug', 'note', '2026-11-30T08:01:00Z', issue)).toBe('written');
  return beerId;
}

// A hand-made gate: every class gets the same search; `remaining` is fixed.
function gateOf(search: HydratingSearch, remaining: BudgetRemaining = { search: 100, adjudicate: 100 }): UntappdGate {
  return { forClass: () => search, remaining: () => remaining };
}

// Issue 697 holds a row the fake rescues and a row it finds nothing for. The skill gets the
// database read-only, as the data-agent opens bot.db: any write in the probe throws.
function fixture(opts: {
  seed?: (db: Writer) => void; budget?: number; reserve?: number; callsPerRow?: number;
  spend?: (budget: SearchBudget) => void; canary?: SearchResult[]; gate?: UntappdGate;
  codeRevision?: string | null; applyWritable?: () => boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-adjudicate-'));
  const path = join(dir, 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  const ids = { atak: addLinkedRow(writer, 'Pinta', 'Atak Chmielu', 6.1), unknown: addLinkedRow(writer, 'Mad Brew', 'Still unknown', null) };
  opts.seed?.(writer);
  writer.close();
  const db = openReadOnlyDb(path);
  const { upstream, queries, state: upstreamState } = fakeUpstream(opts.canary);
  const budgetDir = join(dir, 'budget');
  const budget = createSearchBudget(budgetDir, { daily: opts.budget ?? 100, adjudicateReserve: opts.reserve ?? 0 });
  opts.spend?.(budget);
  const gate = opts.gate ?? createUntappdGate({ upstream, db, pauseMs: 0, now: () => NOW, budget });
  const stateDir = join(dir, 'state');
  const store = createVerdictStore(stateDir);
  const skill = adjudicateSkill({
    db, gate, store, log: silent, now: () => NOW, sleep: async () => {}, callsPerRow: opts.callsPerRow ?? 8,
    codeRevision: opts.codeRevision === undefined ? REV : opts.codeRevision,
    applyWritable: opts.applyWritable ?? (() => true),
  });
  const registry = createSkillRegistry([skill]);
  const dispatch = (request: Record<string, unknown>) => registry.dispatch({ skill: 'adjudicate', ...request }, ctx);
  const stored = () => readdirSync(join(stateDir, 'verdicts'));
  const budgetFile = () => readFileSync(join(budgetDir, 'search-budget.json'), 'utf8');
  // A second, writable connection, for a row that changes between two pages.
  const write = (change: (db: Writer) => void) => { const w = openDb(path); change(w); w.close(); };
  // A missing file reads as null, and the `!` makes that a failed test, not an empty list.
  const probedIds = (verdictId: unknown) => store.load(verdictId as string)!.verdicts.map((v) => v.beer_id);
  return { ids, dispatch, stored, store, queries, stateDir, skill, gate, upstreamState, budget, budgetFile, write, probedIds };
}

/** The revision the fixture's skill was built with: every answer repeats it. */
const REV = 'abcdef0123456789abcdef0123456789abcdef01';

const completedData = (outcome: unknown) => (outcome as { parts: { content: { value: Record<string, unknown> } }[] }).parts[0].content.value;

test('a rescued and an unrescued row: one verdict file is stored and only its summary is returned', async () => {
  const f = fixture();
  const outcome = await f.dispatch({ issue: 697 });
  expect({ outcome, stored: f.stored() }).toEqual({
    outcome: {
      kind: 'completed',
      parts: [{
        content: {
          $case: 'data',
          value: {
            verdictId: expect.stringMatching(UUID_RE),
            issue: 697,
            probedAt: '2026-12-01T09:00:00.000Z',
            tally: { rescued: 1, unrescued: 1, inconclusive: 0, already_marked: 0 },
            summary: 'probed 2 rows for issue 697: 1 rescued / 1 unrescued / 0 inconclusive / 0 already marked',
            rowsTotal: 2,
            probed: 2,
            rowsRemaining: 0,
            nextAfterBeerId: null,
            // Four gate calls (two canaries, one search a row) out of 100.
            budgetRemaining: { search: 96, adjudicate: 96 },
            codeRevision: REV,
            callsPerRow: 8,
            applyWritable: true,
          },
        },
        metadata: undefined, filename: '', mediaType: 'application/json',
      }],
    },
    stored: [`${completedData(outcome).verdictId}.json`],
  });
});

test('the data part carries no verdicts, only the thirteen summary keys', async () => {
  const outcome = await fixture().dispatch({ issue: 697 });
  expect(Object.keys(completedData(outcome)).sort()).toEqual([
    'applyWritable', 'budgetRemaining', 'callsPerRow', 'codeRevision', 'issue', 'nextAfterBeerId', 'probed', 'probedAt', 'rowsRemaining', 'rowsTotal', 'summary', 'tally', 'verdictId',
  ]);
});

test.each([
  ['a revision', REV],
  ['no revision', null],
])('with %s read at start, each of the three answer branches carries it as codeRevision', async (_label, codeRevision) => {
  const refusingGate = gateOf({
    search: async (q) => { if (q === CANARY_QUERY) return [GUINNESS]; throw new GateRefused('budget_exhausted'); },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const storedRun = completedData(await fixture({ codeRevision }).dispatch({ issue: 697 }));
  const emptyIssue = completedData(await fixture({ codeRevision }).dispatch({ issue: 698 }));
  const nothingProbed = completedData(await fixture({ codeRevision, gate: refusingGate }).dispatch({ issue: 697 }));
  expect([storedRun, emptyIssue, nothingProbed].map((d) => ({ verdictId: d.verdictId, codeRevision: d.codeRevision })))
    .toEqual([
      { verdictId: expect.stringMatching(UUID_RE), codeRevision },
      { verdictId: null, codeRevision },
      { verdictId: null, codeRevision },
    ]);
});

test.each([
  ['can write', true],
  ['cannot write', false],
])('when the service %s the database, each of the three answer branches says so as applyWritable', async (_label, writable) => {
  const refusingGate = gateOf({
    search: async (q) => { if (q === CANARY_QUERY) return [GUINNESS]; throw new GateRefused('budget_exhausted'); },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const applyWritable = () => writable;
  const storedRun = completedData(await fixture({ applyWritable }).dispatch({ issue: 697 }));
  const emptyIssue = completedData(await fixture({ applyWritable }).dispatch({ issue: 698 }));
  const nothingProbed = completedData(await fixture({ applyWritable, gate: refusingGate }).dispatch({ issue: 697 }));
  expect([storedRun, emptyIssue, nothingProbed].map((d) => ({ summary: d.summary, applyWritable: d.applyWritable })))
    .toEqual([
      { summary: 'probed 2 rows for issue 697: 1 rescued / 1 unrescued / 0 inconclusive / 0 already marked', applyWritable: writable },
      { summary: 'no rows to probe', applyWritable: writable },
      { summary: 'no rows probed', applyWritable: writable },
    ]);
});

test('applyWritable is asked at each call, not once: a grant between two calls shows in the second answer', async () => {
  const answers = [false, true];
  const f = fixture({ applyWritable: () => answers.shift() ?? false });
  const first = completedData(await f.dispatch({ issue: 698 })).applyWritable;
  const second = completedData(await f.dispatch({ issue: 698 })).applyWritable;
  expect([first, second]).toEqual([false, true]);
});

test('the stored file passes parseVerdictFile and holds each row\'s verdict', async () => {
  const f = fixture();
  const id = completedData(await f.dispatch({ issue: 697 })).verdictId as string;
  const parsed = parseVerdictFile(JSON.parse(readFileSync(join(f.stateDir, 'verdicts', `${id}.json`), 'utf8')));
  expect({ issue: parsed.issue, probedAt: parsed.probed_at, loaded: f.store.load(id) })
    .toEqual({ issue: 697, probedAt: '2026-12-01T09:00:00.000Z', loaded: parsed });
  expect(parsed.verdicts).toMatchObject([
    { beer_id: f.ids.atak, brewery: 'Pinta', name: 'Atak Chmielu', verdict: 'rescued', bid: 101, abv: 6.1 },
    { beer_id: f.ids.unknown, brewery: 'Mad Brew', name: 'Still unknown', verdict: 'unrescued' },
  ]);
});

// `apply` compares this field with the revision it runs, so the stored file must carry exactly
// the revision the service read at start, and an explicit null when it read none.
test.each([
  ['a revision', REV, REV],
  ['no revision', null, null],
])('with %s read at start, the stored file names it as code_revision', async (_label, codeRevision, expected) => {
  const f = fixture({ codeRevision });
  const id = completedData(await f.dispatch({ issue: 697 })).verdictId as string;
  expect(f.store.load(id)!.code_revision).toBe(expected);
});

test('the stored file holds code_revision as a key even when it is null', async () => {
  const f = fixture({ codeRevision: null });
  const id = completedData(await f.dispatch({ issue: 697 })).verdictId as string;
  const raw = JSON.parse(readFileSync(join(f.stateDir, 'verdicts', `${id}.json`), 'utf8')) as Record<string, unknown>;
  expect(Object.keys(raw).sort()).toEqual(['code_revision', 'issue', 'probed_at', 'verdicts']);
});

test('a run on a database opened read-only completes, so the probe writes nothing', async () => {
  const outcome = await fixture().dispatch({ issue: 697 });
  expect(outcome.kind).toBe('completed');
});

test('an open shared circuit is refused as circuit_open before any search, and nothing is stored', async () => {
  const f = fixture({ seed: (w) => setJobState(w, 'untappd_circuit_open_until', new Date(NOW.getTime() + 60_000).toISOString()) });
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [], queries: [] });
});

test('an empty canary is refused as canary_failed, no row is probed, and nothing is stored', async () => {
  const f = fixture({ canary: [] });
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries })
    .toEqual({ outcome: { kind: 'refused', reason: 'canary_failed' }, stored: [], queries: [CANARY_QUERY] });
});

// The caller sizes its own run from this number, so it is the server's configured value, not a default.
describe('callsPerRow is the value the skill was built with, on every answer', () => {
  test('a stored run names it', async () => {
    const data = completedData(await fixture({ callsPerRow: 3 }).dispatch({ issue: 697 }));
    expect(data.callsPerRow).toBe(3);
  });

  test('an empty page names it', async () => {
    const data = completedData(await fixture({ callsPerRow: 5 }).dispatch({ issue: 999 }));
    expect({ rowsTotal: data.rowsTotal, callsPerRow: data.callsPerRow }).toEqual({ rowsTotal: 0, callsPerRow: 5 });
  });

  test('a run in which no row was really probed names it', async () => {
    const refusing = gateOf({
      search: async (q) => {
        if (q === CANARY_QUERY) return [GUINNESS];
        throw new GateRefused('budget_exhausted');
      },
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    });
    const data = completedData(await fixture({ gate: refusing, callsPerRow: 11 }).dispatch({ issue: 697 }));
    expect({ probed: data.probed, callsPerRow: data.callsPerRow }).toEqual({ probed: 0, callsPerRow: 11 });
  });
});

test('a gate that refuses every lookup after the canary stores nothing and is not done, never unrescued', async () => {
  const refusing = gateOf({
    search: async (q) => {
      if (q === CANARY_QUERY) return [GUINNESS];
      throw new GateRefused('budget_exhausted');
    },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const f = fixture({ gate: refusing });
  const data = completedData(await f.dispatch({ issue: 697 }));
  // The first lookup was refused: no row was really probed, nothing is stored, nothing is "done".
  expect({ data, stored: f.stored() }).toEqual({
    data: {
      verdictId: null, issue: 697, probedAt: null, tally: { rescued: 0, unrescued: 0, inconclusive: 0, already_marked: 0 },
      summary: 'no rows probed', rowsTotal: 2, probed: 0, rowsRemaining: 2, nextAfterBeerId: 0,
      budgetRemaining: { search: 100, adjudicate: 100 }, codeRevision: REV, callsPerRow: 8, applyWritable: true,
    },
    stored: [],
  });
});

test('a lookup refused mid-run, then a passing closing canary: the run is stored up to the refused row, which remains', async () => {
  // The first row's search passes; the second row's is refused; the closing canary passes.
  const refusingSecond = gateOf({
    search: async (q) => {
      if (q === CANARY_QUERY) return [GUINNESS];
      if (q.toLowerCase().includes('atak')) return [ATAK];
      throw new GateRefused('circuit_open');
    },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const f = fixture({ gate: refusingSecond });
  const data = completedData(await f.dispatch({ issue: 697 }));
  expect({
    tally: data.tally, ids: f.probedIds(data.verdictId), probed: data.probed, summary: data.summary,
    remaining: data.rowsRemaining, next: data.nextAfterBeerId, stored: f.stored().length,
  }).toEqual({
    tally: { rescued: 1, unrescued: 0, inconclusive: 0, already_marked: 0 }, ids: [f.ids.atak], probed: 1,
    summary: 'probed 1 rows for issue 697: 1 rescued / 0 unrescued / 0 inconclusive / 0 already marked',
    remaining: 1, next: f.ids.atak, stored: 1,
  });
});

test('the gate\'s own breaker refusing the opening canary is answered as circuit_open, nothing stored', async () => {
  const f = fixture();
  f.upstreamState.failing = true;
  for (const q of ['x', 'y', 'z']) await expect(f.gate.forClass('search').search(q)).rejects.toThrow('upstream down');
  f.upstreamState.failing = false;
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [], queries: ['x', 'y', 'z'] });
});

test('a shared circuit that opens after the probe\'s own check refuses the canary as circuit_open', async () => {
  // The probe reads the circuit at its start; the gate reads it again before the canary search.
  const canaryRefused = gateOf({
    search: async () => { throw new GateRefused('circuit_open'); },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const f = fixture({ gate: canaryRefused });
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored() })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [] });
});

test('a search caller draining the unreserved day mid-run stops the run early; it is stored, not discarded', async () => {
  // Daily 20, reserve 4, 2 calls a row: affords 9 rows. With the first row's search another caller
  // takes every search slot it can (16), leaving adjudicate 2 < 2 + 1: the run stops before the
  // second row and the closing canary takes one of the two.
  const f = fixture({ budget: 20, reserve: 4, callsPerRow: 2, seed: (w) => { addLinkedRow(w, 'Mad Brew', 'Third row', null); } });
  f.upstreamState.onRowQuery = () => { for (let i = 0; i < 20; i += 1) f.budget.tryConsume('search', NOW); };
  const data = completedData(await f.dispatch({ issue: 697 }));
  expect({
    ids: f.probedIds(data.verdictId), rowsTotal: data.rowsTotal, probed: data.probed, next: data.nextAfterBeerId,
    budgetRemaining: data.budgetRemaining, file: JSON.parse(f.budgetFile()), queries: f.queries, stored: f.stored().length,
  }).toEqual({
    ids: [f.ids.atak], rowsTotal: 3, probed: 1, next: f.ids.atak,
    budgetRemaining: { search: 0, adjudicate: 1 }, file: { day: '2026-12-01', used: { search: 16, adjudicate: 3 } },
    queries: [CANARY_QUERY, 'Pinta Atak Chmielu', CANARY_QUERY], stored: 1,
  });
});

test('rows that cost more calls than budgeted stop the run while the closing canary still has its slot', async () => {
  // Daily 11, 2 calls a row budgeted, each row really costs 3 (its search and two more): affords
  // 4 rows up front. Before each row the gate must still hold 3; before the fourth only 1 is left,
  // so the run stops and the closing canary takes that last slot.
  const added: number[] = [];
  const f = fixture({
    budget: 11, callsPerRow: 2,
    seed: (w) => { added.push(addLinkedRow(w, 'Mad Brew', 'Third row', null), addLinkedRow(w, 'Mad Brew', 'Fourth row', null)); },
  });
  f.upstreamState.onRowQuery = () => { f.budget.tryConsume('adjudicate', NOW); f.budget.tryConsume('adjudicate', NOW); };
  const seen: number[] = [];
  f.upstreamState.onQuery = () => { seen.push(f.budget.remaining(NOW).adjudicate); };
  const data = completedData(await f.dispatch({ issue: 697 }));
  expect({
    ids: f.probedIds(data.verdictId), rowsTotal: data.rowsTotal, probed: data.probed, next: data.nextAfterBeerId,
    seen, file: JSON.parse(f.budgetFile()), budgetRemaining: data.budgetRemaining,
  }).toEqual({
    ids: [f.ids.atak, f.ids.unknown, added[0]], rowsTotal: 4, probed: 3, next: added[0],
    // Left after each call's slot: the closing canary (last) found exactly one.
    seen: [10, 9, 6, 3, 0],
    file: { day: '2026-12-01', used: { search: 0, adjudicate: 11 } }, budgetRemaining: { search: 0, adjudicate: 0 },
  });
});

test('a refused closing canary still discards the run: the shared circuit opens before it', async () => {
  // The budget hook cannot prevent this one: the first row's search opens the bot's circuit, the
  // second row's lookup and the closing canary are refused by the gate.
  const f = fixture();
  f.upstreamState.onRowQuery = () => {
    f.write((w) => setJobState(w, 'untappd_circuit_open_until', new Date(NOW.getTime() + 60_000).toISOString()));
  };
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [], queries: [CANARY_QUERY, 'Pinta Atak Chmielu'] });
});

test('limit probes only the first rows of the issue and names the cursor for the rest', async () => {
  const f = fixture();
  const data = completedData(await f.dispatch({ issue: 697, limit: 1 }));
  expect({ tally: data.tally, rowsTotal: data.rowsTotal, probed: data.probed, remaining: data.rowsRemaining, next: data.nextAfterBeerId }).toEqual({
    tally: { rescued: 1, unrescued: 0, inconclusive: 0, already_marked: 0 }, rowsTotal: 2, probed: 1, remaining: 1, next: f.ids.atak,
  });
});

test('a limit of exactly 200 is accepted', async () => {
  const outcome = await fixture().dispatch({ issue: 697, limit: 200 });
  expect(completedData(outcome).summary).toBe('probed 2 rows for issue 697: 1 rescued / 1 unrescued / 0 inconclusive / 0 already marked');
});

describe('an empty page costs nothing', () => {
  // One search slot spent first, so the budget file exists and its bytes can be compared.
  const spendOne = (b: SearchBudget) => { b.tryConsume('search', NOW); };
  const empty = (issue: number, budgetRemaining: BudgetRemaining) => ({
    kind: 'completed',
    parts: [{
      content: {
        $case: 'data',
        value: {
          verdictId: null, issue, probedAt: null, tally: { rescued: 0, unrescued: 0, inconclusive: 0, already_marked: 0 },
          summary: 'no rows to probe', rowsTotal: 0, probed: 0, rowsRemaining: 0, nextAfterBeerId: null, budgetRemaining, codeRevision: REV, callsPerRow: 8, applyWritable: true,
        },
      },
      metadata: undefined, filename: '', mediaType: 'application/json',
    }],
  });

  test('an issue with no rows: completed, no call, nothing stored, the budget file unchanged', async () => {
    const f = fixture({ spend: spendOne });
    const before = f.budgetFile();
    expect({ outcome: await f.dispatch({ issue: 698 }), queries: f.queries, stored: f.stored(), file: f.budgetFile() })
      .toEqual({ outcome: empty(698, { search: 99, adjudicate: 99 }), queries: [], stored: [], file: before });
  });

  test('a cursor on the last row: the same empty answer', async () => {
    const f = fixture({ spend: spendOne });
    const before = f.budgetFile();
    expect({ outcome: await f.dispatch({ issue: 697, afterBeerId: f.ids.unknown }), queries: f.queries, stored: f.stored(), file: f.budgetFile() })
      .toEqual({ outcome: empty(697, { search: 99, adjudicate: 99 }), queries: [], stored: [], file: before });
  });

  test('an empty page is answered as done even when the budget could not afford a row', async () => {
    const f = fixture({ budget: 10, spend: spendOne });
    expect({ outcome: await f.dispatch({ issue: 698 }), queries: f.queries })
      .toEqual({ outcome: empty(698, { search: 9, adjudicate: 9 }), queries: [] });
  });
});

test.each([
  ['issue zero', { issue: 0 }],
  ['a negative issue', { issue: -1 }],
  ['a fractional issue', { issue: 1.5 }],
  ['an issue given as a string', { issue: '697' }],
  ['no issue', {}],
  ['limit zero', { issue: 697, limit: 0 }],
  ['limit 201', { issue: 697, limit: 201 }],
  ['an extra field', { issue: 697, verdicts: [] }],
  ['a negative cursor', { issue: 697, afterBeerId: -1 }],
  ['a fractional cursor', { issue: 697, afterBeerId: 1.5 }],
  ['a cursor given as a string', { issue: 697, afterBeerId: '1' }],
])('%s is refused as invalid_input and never reaches the gate', async (_label, request) => {
  const f = fixture();
  expect({ outcome: await f.dispatch(request), queries: f.queries, stored: f.stored() })
    .toEqual({ outcome: { kind: 'refused', reason: 'invalid_input' }, queries: [], stored: [] });
});

test('a second adjudicate while one runs is refused as busy', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const gate = gateOf({
    search: async () => { await held; return []; },
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  });
  const f = fixture({ gate });
  const first = f.dispatch({ issue: 697 });
  const second = await f.dispatch({ issue: 697 });
  release();
  expect({ second, first: await first, max: f.skill.maxConcurrent })
    .toEqual({ second: { kind: 'refused', reason: 'busy' }, first: { kind: 'refused', reason: 'canary_failed' }, max: 1 });
});

describe('what the run can afford, and paging by cursor', () => {
  // A third row of issue 697, after the fixture's two: the fake finds nothing for it.
  const third = (w: Writer) => { addLinkedRow(w, 'Mad Brew', 'Third row', null); };

  test('17 left at 8 calls a row affords one row: the first of three, with the cursor on it', async () => {
    const f = fixture({ budget: 17, reserve: 5, seed: third });
    const data = completedData(await f.dispatch({ issue: 697 }));
    expect({
      rowsTotal: data.rowsTotal, probed: data.probed, next: data.nextAfterBeerId, ids: f.probedIds(data.verdictId),
      budgetRemaining: data.budgetRemaining, file: JSON.parse(f.budgetFile()), queries: f.queries,
    }).toEqual({
      rowsTotal: 3, probed: 1, next: f.ids.atak, ids: [f.ids.atak],
      // Three calls, all charged to adjudicate: search may take min(17 - 5 - 0, 17 - 3) = 12.
      budgetRemaining: { search: 12, adjudicate: 14 },
      file: { day: '2026-12-01', used: { search: 0, adjudicate: 3 } },
      queries: [CANARY_QUERY, 'Pinta Atak Chmielu', CANARY_QUERY],
    });
  });

  test('a second call from that cursor takes the next row', async () => {
    const f = fixture({ budget: 17, seed: third });
    const first = completedData(await f.dispatch({ issue: 697 }));
    const second = completedData(await f.dispatch({ issue: 697, afterBeerId: first.nextAfterBeerId }));
    expect({ rowsTotal: second.rowsTotal, probed: second.probed, next: second.nextAfterBeerId, ids: f.probedIds(second.verdictId) })
      .toEqual({ rowsTotal: 2, probed: 1, next: f.ids.unknown, ids: [f.ids.unknown] });
  });

  test('10 left at 8 calls a row affords exactly one row', async () => {
    const f = fixture({ budget: 10 });
    const data = completedData(await f.dispatch({ issue: 697 }));
    expect({ probed: data.probed, next: data.nextAfterBeerId }).toEqual({ probed: 1, next: f.ids.atak });
  });

  test('9 left at 8 calls a row is refused as budget_exhausted: no call, the budget file unchanged, nothing stored', async () => {
    const f = fixture({ budget: 10, spend: (b) => { b.tryConsume('adjudicate', NOW); } });
    const before = f.budgetFile();
    expect({ outcome: await f.dispatch({ issue: 697 }), queries: f.queries, file: f.budgetFile(), stored: f.stored() })
      .toEqual({ outcome: { kind: 'refused', reason: 'budget_exhausted' }, queries: [], file: before, stored: [] });
  });

  test('search spending cannot reach the reserve: adjudicate still affords a row', async () => {
    // Daily 20, reserve 10: search took its 10, leaving adjudicate exactly 10.
    const f = fixture({
      budget: 20, reserve: 10, spend: (b) => { for (let i = 0; i < 11; i += 1) b.tryConsume('search', NOW); },
    });
    const data = completedData(await f.dispatch({ issue: 697 }));
    expect({ probed: data.probed, budgetRemaining: data.budgetRemaining, file: JSON.parse(f.budgetFile()) }).toEqual({
      probed: 1, budgetRemaining: { search: 0, adjudicate: 7 }, file: { day: '2026-12-01', used: { search: 10, adjudicate: 3 } },
    });
  });

  test('a row with a smaller id that disappears between pages neither skips nor repeats a row', async () => {
    const added: number[] = [];
    const f = fixture({ seed: (w) => { added.push(addLinkedRow(w, 'Mad Brew', 'Third row', null), addLinkedRow(w, 'Mad Brew', 'Fourth row', null)); } });
    const first = completedData(await f.dispatch({ issue: 697, limit: 2 }));
    const [thirdId, fourthId] = added;
    // The first page's first row is matched by the bot before the second page.
    f.write((w) => w.prepare('UPDATE beers SET untappd_id = 101 WHERE id = ?').run(f.ids.atak));
    const second = completedData(await f.dispatch({ issue: 697, afterBeerId: first.nextAfterBeerId }));
    expect({
      first: { ids: f.probedIds(first.verdictId), next: first.nextAfterBeerId, rowsTotal: first.rowsTotal },
      second: { ids: f.probedIds(second.verdictId), next: second.nextAfterBeerId, rowsTotal: second.rowsTotal },
    }).toEqual({
      first: { ids: [f.ids.atak, f.ids.unknown], next: f.ids.unknown, rowsTotal: 4 },
      second: { ids: [thirdId, fourthId], next: null, rowsTotal: 2 },
    });
  });

  test('a cursor of 0 takes the issue from its first row', async () => {
    const f = fixture();
    const data = completedData(await f.dispatch({ issue: 697, afterBeerId: 0 }));
    expect({ rowsTotal: data.rowsTotal, ids: f.probedIds(data.verdictId) }).toEqual({ rowsTotal: 2, ids: [f.ids.atak, f.ids.unknown] });
  });
});

describe('nextAfterBeerId is null only when nothing remains', () => {
  // A hand-made gate whose adjudicate budget drops to `drainTo` whenever a canary is searched, as a
  // concurrent `search` draining the day would: at 1 the hook refuses the very first row. A test
  // raises it (a new day) before the follow-up call.
  function drainedAtCanary() {
    const remaining = { search: 100, adjudicate: 100 };
    const state = { drainTo: 1 };
    const rowQueries: string[] = [];
    const gate: UntappdGate = {
      remaining: () => remaining,
      forClass: () => ({
        search: async (q) => {
          if (q === CANARY_QUERY) { remaining.adjudicate = Math.min(remaining.adjudicate, state.drainTo); return [GUINNESS]; }
          rowQueries.push(q);
          return [];
        },
        hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
      }),
    };
    const newDay = () => { remaining.adjudicate = 100; state.drainTo = 100; };
    return { gate, newDay, rowQueries };
  }

  test('a run stopped before its first row: probed 0, every row remaining, the cursor it came with (none → 0)', async () => {
    const g = drainedAtCanary();
    const f = fixture({ gate: g.gate });
    const data = completedData(await f.dispatch({ issue: 697 }));
    g.newDay();
    const again = completedData(await f.dispatch({ issue: 697, afterBeerId: data.nextAfterBeerId }));
    expect({
      first: { probed: data.probed, rowsTotal: data.rowsTotal, remaining: data.rowsRemaining, next: data.nextAfterBeerId },
      again: { ids: f.probedIds(again.verdictId), next: again.nextAfterBeerId, remaining: again.rowsRemaining },
      rowQueries: g.rowQueries,
    }).toEqual({
      first: { probed: 0, rowsTotal: 2, remaining: 2, next: 0 },
      again: { ids: [f.ids.atak, f.ids.unknown], next: null, remaining: 0 },
      rowQueries: ['Pinta Atak Chmielu', 'Mad Brew Still unknown'],
    });
  });

  test('a run stopped before its first row after cursor 7 answers cursor 7, and the next call probes row 8 once', async () => {
    const added: number[] = [];
    const g = drainedAtCanary();
    const f = fixture({ gate: g.gate, seed: (w) => { for (let i = 3; i <= 8; i += 1) added.push(addLinkedRow(w, 'Mad Brew', `Row ${i}`, null)); } });
    const data = completedData(await f.dispatch({ issue: 697, afterBeerId: 7 }));
    g.newDay();
    const again = completedData(await f.dispatch({ issue: 697, afterBeerId: data.nextAfterBeerId }));
    expect({
      added,
      first: { probed: data.probed, rowsTotal: data.rowsTotal, remaining: data.rowsRemaining, next: data.nextAfterBeerId },
      again: { ids: f.probedIds(again.verdictId), next: again.nextAfterBeerId },
      rowQueries: g.rowQueries,
    }).toEqual({
      added: [3, 4, 5, 6, 7, 8],
      first: { probed: 0, rowsTotal: 1, remaining: 1, next: 7 },
      again: { ids: [8], next: null },
      // The query ladder drops the trailing number of the name.
      rowQueries: ['Mad Brew Row'],
    });
  });
});

test('a lookup never takes the closing canary\'s last slot, and the row it could not finish is not stored', async () => {
  // Daily 3, one call a row: affords one row. The row's ladder has two rungs (one per brewery of the
  // collab), both finding nothing. After the opening canary 2 are left; the first rung takes one;
  // the second would take the last, so it is refused before the gate and the closing canary has it.
  // The row was not fully probed: no verdict for it, and the answer is not "done".
  const f = fixture({ budget: 3, callsPerRow: 1, seed: (w) => { addLinkedRow(w, 'Pinta & Hopito', 'Ultra Ciemna Strona Mocy', null, 699); } });
  const seen: number[] = [];
  f.upstreamState.onQuery = () => { seen.push(f.budget.remaining(NOW).adjudicate); };
  const data = completedData(await f.dispatch({ issue: 699 }));
  expect({ data, queries: f.queries, seen, file: JSON.parse(f.budgetFile()), stored: f.stored() }).toEqual({
    data: {
      verdictId: null, issue: 699, probedAt: null, tally: { rescued: 0, unrescued: 0, inconclusive: 0, already_marked: 0 },
      summary: 'no rows probed', rowsTotal: 1, probed: 0, rowsRemaining: 1, nextAfterBeerId: 0,
      budgetRemaining: { search: 0, adjudicate: 0 }, codeRevision: REV, callsPerRow: 1, applyWritable: true,
    },
    queries: [CANARY_QUERY, 'Pinta Ultra Ciemna Strona Mocy', CANARY_QUERY],
    // Left after each call's slot: one slot was left for the closing canary, and it took it.
    seen: [2, 1, 0],
    file: { day: '2026-12-01', used: { search: 0, adjudicate: 3 } }, stored: [],
  });
});

describe('a refused lookup truncates the run at its row', () => {
  // A three-brewery collab: a three-rung ladder, every rung finding nothing.
  const COLLAB: [string, string] = ['Pinta & Hopito & Stu Mostów', 'Ultra Ciemna Strona Mocy'];
  const markedRow = (w: Writer, name: string) => {
    const id = addLinkedRow(w, 'Mad Brew', name, null, 699);
    expect(markUnrescued(w, id, 699, '2026-11-30T09:00:00Z')).toBe(true);
    return id;
  };

  test('refused during the 2nd row: only the 1st is stored, the 3rd is never reached', async () => {
    // Daily 5, one call a row: affords three. Canary 4 left; row 1 (one rung, matched) 3; row 2's
    // first two rungs leave 1, so its third is refused; row 3 is never reached; the closing canary takes 1.
    const ids: number[] = [];
    const f = fixture({
      budget: 5, callsPerRow: 1,
      seed: (w) => { ids.push(addLinkedRow(w, 'Pinta', 'Atak Chmielu', 6.1, 699), addLinkedRow(w, ...COLLAB, null, 699), markedRow(w, 'Marked')); },
    });
    const data = completedData(await f.dispatch({ issue: 699 }));
    expect({
      ids: f.probedIds(data.verdictId), probed: data.probed, tally: data.tally, remaining: data.rowsRemaining,
      next: data.nextAfterBeerId, queries: f.queries, file: JSON.parse(f.budgetFile()), stored: f.stored().length,
    }).toEqual({
      ids: [ids[0]], probed: 1, tally: { rescued: 1, unrescued: 0, inconclusive: 0, already_marked: 0 }, remaining: 2,
      next: ids[0],
      queries: [CANARY_QUERY, 'Pinta Atak Chmielu', 'Pinta Ultra Ciemna Strona Mocy', 'Hopito Ultra Ciemna Strona Mocy', CANARY_QUERY],
      file: { day: '2026-12-01', used: { search: 0, adjudicate: 5 } }, stored: 1,
    });
  });

  test('a marked row is looked up like any other: it pays its calls and the refusal lands on the third row', async () => {
    // Daily 5, one call a row. Canary 4 left; row 1 (marked, one rung, nothing found) 3; row 2 (one
    // rung, nothing found) 2; row 3 starts (2 ≥ callsPerRow + 1), its first rung leaves 1, its second
    // is refused. Lookup index 2 is the third verdict. (All three are new beers, so their ids follow
    // this order.)
    const ids: number[] = [];
    const f = fixture({
      budget: 5, callsPerRow: 1,
      seed: (w) => { ids.push(markedRow(w, 'Marked'), addLinkedRow(w, 'Mad Brew', 'Nobody knows', null, 699), addLinkedRow(w, ...COLLAB, null, 699)); },
    });
    const data = completedData(await f.dispatch({ issue: 699 }));
    expect({
      verdicts: f.store.load(data.verdictId as string)!.verdicts.map((v) => [v.beer_id, v.verdict, v.unrescued_issue]),
      probed: data.probed, tally: data.tally, remaining: data.rowsRemaining, next: data.nextAfterBeerId,
    }).toEqual({
      verdicts: [[ids[0], 'unrescued', 699], [ids[1], 'unrescued', null]],
      probed: 2, tally: { rescued: 0, unrescued: 2, inconclusive: 0, already_marked: 0 }, remaining: 1, next: ids[1],
    });
  });

  test('a plain upstream error is not a refusal: those rows stay inconclusive and are stored', async () => {
    const f = fixture();
    f.upstreamState.onRowQuery = () => { throw new Error('upstream down'); };
    const data = completedData(await f.dispatch({ issue: 697 }));
    expect({
      ids: f.probedIds(data.verdictId), tally: data.tally, remaining: data.rowsRemaining, next: data.nextAfterBeerId,
    }).toEqual({
      ids: [f.ids.atak, f.ids.unknown], tally: { rescued: 0, unrescued: 0, inconclusive: 2, already_marked: 0 }, remaining: 0, next: null,
    });
  });
});
