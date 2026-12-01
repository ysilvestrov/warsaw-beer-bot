import pino from 'pino';
import type { HydratedBeer, SearchResult } from '../../sources/untappd/search';
import { GateRefused, type UntappdGate } from '../untappd-gate';
import { createSkillRegistry } from './registry';
import { searchSkill } from './search-skill';

const ctx = { log: pino({ level: 'silent' }) };

const RESULTS: SearchResult[] = [
  { bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8, rating_count: 12 },
  { bid: 102, beer_name: 'Pierwsza Pomoc', brewery_name: 'Pinta', style: null, abv: null, global_rating: null },
];
const BEER_101: HydratedBeer = { ...RESULTS[0], beer_slug: 'pinta-atak-chmielu', brewery_alias: ['Browar Pinta'] };

function fakeGate(over: Partial<UntappdGate['search']> = {}) {
  const calls: unknown[] = [];
  const gate: UntappdGate = {
    search: {
      search: async (query) => { calls.push({ search: query }); return RESULTS; },
      hydrateByBid: async (bids) => {
        calls.push({ hydrate: bids });
        // 101 known, 102 explicitly unknown (null), 103 untrusted (absent).
        return new Map<number, HydratedBeer | null>([[101, BEER_101], [102, null]]);
      },
      ...over,
    },
  };
  return { gate, calls };
}

const dispatch = (request: Record<string, unknown>, gate = fakeGate().gate) =>
  createSkillRegistry([searchSkill({ gate })]).dispatch({ skill: 'search', ...request }, ctx);

const dataPart = (value: unknown) => ({
  kind: 'completed',
  parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
});

test.each([
  ['an empty query', { op: 'search', query: '' }],
  ['a whitespace-only query', { op: 'search', query: '   ' }],
  ['a query of 201 characters', { op: 'search', query: 'a'.repeat(201) }],
  ['a query that is not a string', { op: 'search', query: 5 }],
  ['no bids', { op: 'hydrate', bids: [] }],
  ['51 bids', { op: 'hydrate', bids: Array.from({ length: 51 }, (_, i) => i + 1) }],
  ['a negative bid', { op: 'hydrate', bids: [1, -2] }],
  ['a zero bid', { op: 'hydrate', bids: [0] }],
  ['a fractional bid', { op: 'hydrate', bids: [1.5] }],
  ['a repeated bid', { op: 'hydrate', bids: [7, 8, 7] }],
  ['an extra field', { op: 'search', query: 'pinta', limit: 5 }],
  ['bids on a search', { op: 'search', query: 'pinta', bids: [1] }],
  ['an unknown op', { op: 'delete', query: 'pinta' }],
  ['no op', { query: 'pinta' }],
])('%s is refused as invalid_input and never reaches the gate', async (_label, request) => {
  const { gate, calls } = fakeGate();
  expect({ outcome: await dispatch(request, gate), calls }).toEqual({ outcome: { kind: 'refused', reason: 'invalid_input' }, calls: [] });
});

test.each([
  ['a query of exactly 200 characters', { op: 'search', query: 'a'.repeat(200) }, { search: 'a'.repeat(200) }],
  ['a query trimmed before it is sent', { op: 'search', query: '  pinta  ' }, { search: 'pinta' }],
  ['exactly 50 bids', { op: 'hydrate', bids: Array.from({ length: 50 }, (_, i) => i + 1) },
    { hydrate: Array.from({ length: 50 }, (_, i) => i + 1) }],
])('%s is accepted', async (_label, request, call) => {
  const { gate, calls } = fakeGate();
  const outcome = await dispatch(request, gate);
  expect({ kind: outcome.kind, calls }).toEqual({ kind: 'completed', calls: [call] });
});

test('search returns the gate\'s results unchanged in one data part', async () => {
  expect(await dispatch({ op: 'search', query: 'pinta' })).toEqual(dataPart({ results: RESULTS }));
});

test('hydrate answers pairs in request order, keeping null and leaving out absent bids', async () => {
  expect(await dispatch({ op: 'hydrate', bids: [103, 102, 101] }))
    .toEqual(dataPart({ beers: [[102, null], [101, BEER_101]] }));
});

test.each(['circuit_open', 'budget_exhausted'] as const)('a gate refusal %s becomes a refusal with that reason', async (reason) => {
  const { gate } = fakeGate({ search: async () => { throw new GateRefused(reason); } });
  expect(await dispatch({ op: 'search', query: 'pinta' }, gate)).toEqual({ kind: 'refused', reason });
});

test('a gate refusal on hydrate becomes a refusal too', async () => {
  const { gate } = fakeGate({ hydrateByBid: async () => { throw new GateRefused('circuit_open'); } });
  expect(await dispatch({ op: 'hydrate', bids: [1] }, gate)).toEqual({ kind: 'refused', reason: 'circuit_open' });
});

test('any other upstream error is thrown, unchanged', async () => {
  const failure = new Error('HTTP 503 from upstream');
  const { gate } = fakeGate({ search: async () => { throw failure; } });
  await expect(dispatch({ op: 'search', query: 'pinta' }, gate)).rejects.toBe(failure);
});

test('the skill is named search and admits four calls at once', () => {
  const def = searchSkill({ gate: fakeGate().gate });
  expect({ id: def.id, maxConcurrent: def.maxConcurrent }).toEqual({ id: 'search', maxConcurrent: 4 });
});
