import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { parseVerdictFile } from '../../jobs/adjudicate-apply';
import { CANARY_QUERY } from '../../jobs/enrich-orphans';
import type { HydratedBeer, SearchResult } from '../../sources/untappd/search';
import { recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { openDb } from '../../storage/db';
import { setJobState } from '../../storage/job_state';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { createSearchBudget } from '../search-budget';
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
  const state = { failing: false };
  const upstream: HydratingSearch = {
    search: async (q) => {
      queries.push(q);
      if (state.failing) throw new Error('upstream down');
      if (q === CANARY_QUERY) return canary;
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

// Issue 697 holds a row the fake rescues and a row it finds nothing for. The skill gets the
// database read-only, as the data-agent opens bot.db: any write in the probe throws.
function fixture(opts: { seed?: (db: Writer) => void; budget?: number; canary?: SearchResult[]; gate?: UntappdGate } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-adjudicate-'));
  const path = join(dir, 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  const ids = { atak: addLinkedRow(writer, 'Pinta', 'Atak Chmielu', 6.1), unknown: addLinkedRow(writer, 'Mad Brew', 'Still unknown', null) };
  opts.seed?.(writer);
  writer.close();
  const db = openReadOnlyDb(path);
  const { upstream, queries, state: upstreamState } = fakeUpstream(opts.canary);
  const gate = opts.gate ?? createUntappdGate({
    upstream, db, pauseMs: 0, now: () => NOW,
    budget: createSearchBudget(join(dir, 'budget'), opts.budget ?? 100),
  });
  const stateDir = join(dir, 'state');
  const store = createVerdictStore(stateDir);
  const skill = adjudicateSkill({ db, gate, store, log: silent, now: () => NOW, sleep: async () => {} });
  const registry = createSkillRegistry([skill]);
  const dispatch = (request: Record<string, unknown>) => registry.dispatch({ skill: 'adjudicate', ...request }, ctx);
  const stored = () => readdirSync(join(stateDir, 'verdicts'));
  return { ids, dispatch, stored, store, queries, stateDir, skill, gate, upstreamState };
}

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
          },
        },
        metadata: undefined, filename: '', mediaType: 'application/json',
      }],
    },
    stored: [`${completedData(outcome).verdictId}.json`],
  });
});

test('the data part carries no verdicts, only the five summary keys', async () => {
  const outcome = await fixture().dispatch({ issue: 697 });
  expect(Object.keys(completedData(outcome)).sort()).toEqual(['issue', 'probedAt', 'summary', 'tally', 'verdictId']);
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

test('a gate that refuses every lookup after the canary leaves every row inconclusive, never unrescued', async () => {
  const refusing: UntappdGate = {
    search: {
      search: async (q) => {
        if (q === CANARY_QUERY) return [GUINNESS];
        throw new GateRefused('budget_exhausted');
      },
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    },
  };
  const outcome = await fixture({ gate: refusing }).dispatch({ issue: 697 });
  expect(completedData(outcome).tally).toEqual({ rescued: 0, unrescued: 0, inconclusive: 2, already_marked: 0 });
});

test('a lookup refused mid-run, then a passing closing canary: the run is stored, the refused row inconclusive', async () => {
  // The first row's search passes; the second row's is refused; the closing canary passes.
  const refusingSecond: UntappdGate = {
    search: {
      search: async (q) => {
        if (q === CANARY_QUERY) return [GUINNESS];
        if (q.toLowerCase().includes('atak')) return [ATAK];
        throw new GateRefused('circuit_open');
      },
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    },
  };
  const f = fixture({ gate: refusingSecond });
  const outcome = await f.dispatch({ issue: 697 });
  expect({ tally: completedData(outcome).tally, stored: f.stored().length })
    .toEqual({ tally: { rescued: 1, unrescued: 0, inconclusive: 1, already_marked: 0 }, stored: 1 });
});

test('the gate\'s own breaker refusing the opening canary is answered as circuit_open, nothing stored', async () => {
  const f = fixture();
  f.upstreamState.failing = true;
  for (const q of ['x', 'y', 'z']) await expect(f.gate.search.search(q)).rejects.toThrow('upstream down');
  f.upstreamState.failing = false;
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [], queries: ['x', 'y', 'z'] });
});

test('a shared circuit that opens after the probe\'s own check refuses the canary as circuit_open', async () => {
  // The probe reads the circuit at its start; the gate reads it again before the canary search.
  const canaryRefused: UntappdGate = {
    search: {
      search: async () => { throw new GateRefused('circuit_open'); },
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    },
  };
  const f = fixture({ gate: canaryRefused });
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored() })
    .toEqual({ outcome: { kind: 'refused', reason: 'circuit_open' }, stored: [] });
});

test('a real budget that runs out mid-run refuses the closing canary: refused as budget_exhausted, nothing stored', async () => {
  // Two slots: the opening canary and the first row's one search; the second row and the closing
  // canary are refused by the gate.
  const f = fixture({ budget: 2 });
  expect({ outcome: await f.dispatch({ issue: 697 }), stored: f.stored(), queries: f.queries.length })
    .toEqual({ outcome: { kind: 'refused', reason: 'budget_exhausted' }, stored: [], queries: 2 });
});

test('limit probes only the first rows of the issue', async () => {
  const outcome = await fixture().dispatch({ issue: 697, limit: 1 });
  expect(completedData(outcome).tally).toEqual({ rescued: 1, unrescued: 0, inconclusive: 0, already_marked: 0 });
});

test('a limit of exactly 200 is accepted', async () => {
  const outcome = await fixture().dispatch({ issue: 697, limit: 200 });
  expect(completedData(outcome).summary).toBe('probed 2 rows for issue 697: 1 rescued / 1 unrescued / 0 inconclusive / 0 already marked');
});

test('an issue with no rows completes with an empty tally and still stores its file', async () => {
  const f = fixture();
  const outcome = await f.dispatch({ issue: 698 });
  expect({ tally: completedData(outcome).tally, stored: f.stored().length })
    .toEqual({ tally: { rescued: 0, unrescued: 0, inconclusive: 0, already_marked: 0 }, stored: 1 });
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
])('%s is refused as invalid_input and never reaches the gate', async (_label, request) => {
  const f = fixture();
  expect({ outcome: await f.dispatch(request), queries: f.queries, stored: f.stored() })
    .toEqual({ outcome: { kind: 'refused', reason: 'invalid_input' }, queries: [], stored: [] });
});

test('a second adjudicate while one runs is refused as busy', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const gate: UntappdGate = {
    search: {
      search: async () => { await held; return []; },
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    },
  };
  const f = fixture({ gate });
  const first = f.dispatch({ issue: 697 });
  const second = await f.dispatch({ issue: 697 });
  release();
  expect({ second, first: await first, max: f.skill.maxConcurrent })
    .toEqual({ second: { kind: 'refused', reason: 'busy' }, first: { kind: 'refused', reason: 'canary_failed' }, max: 1 });
});
