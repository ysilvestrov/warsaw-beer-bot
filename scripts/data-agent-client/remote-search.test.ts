import { lookupBeer } from '../../src/domain/untappd-lookup';
import { HttpError } from '../../src/sources/http';
import type { HydratedBeer, SearchResult } from '../../src/sources/untappd/search';
import type { SkillResult } from './client';
import { createRemoteSearch } from './remote-search';

const RESULTS: SearchResult[] = [
  { bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8,
    brewery_alias: ['Browar Pinta'], alias_alt: [], rating_count: 12 },
  { bid: 102, beer_name: 'Pierwsza Pomoc', brewery_name: 'Pinta', style: null, abv: null, global_rating: null },
];
const BEER_101: HydratedBeer = { ...RESULTS[0], beer_slug: 'pinta-atak-chmielu', brewery_alias: ['Browar Pinta'] };

const completed = (value: unknown): SkillResult => ({ state: 'TASK_STATE_COMPLETED', message: 'done', data: [value], files: [] });
const LEFT = { search: 41, adjudicate: 130 };

function recording(result: SkillResult, opts?: Parameters<typeof createRemoteSearch>[1]) {
  const payloads: Record<string, unknown>[] = [];
  const search = createRemoteSearch(async (payload) => { payloads.push(payload); return result; }, opts);
  return { search, payloads };
}

test('search sends the skill call and returns the results', async () => {
  const { search, payloads } = recording(completed({ results: RESULTS, budgetRemaining: LEFT }));
  expect({ results: await search.search('pinta atak'), payloads })
    .toEqual({ results: RESULTS, payloads: [{ skill: 'search', op: 'search', query: 'pinta atak' }] });
});

test('hydrateByBid builds the map from the pairs, keeping null and not inventing absent bids', async () => {
  const { search, payloads } = recording(completed({ beers: [[102, null], [101, BEER_101]], budgetRemaining: LEFT }));
  const map = await search.hydrateByBid([101, 102, 103]);
  expect({ map, payloads }).toEqual({
    map: new Map<number, HydratedBeer | null>([[102, null], [101, BEER_101]]),
    payloads: [{ skill: 'search', op: 'hydrate', bids: [101, 102, 103] }],
  });
});

test('hydrateByBid with no bids answers an empty map without calling the agent', async () => {
  const { search, payloads } = recording(completed({ beers: [], budgetRemaining: LEFT }));
  expect({ map: await search.hydrateByBid([]), payloads }).toEqual({ map: new Map(), payloads: [] });
});

test('a refusal becomes an error naming the reason', async () => {
  const { search } = recording({
    state: 'TASK_STATE_REJECTED', message: 'refused: budget_exhausted', data: [], files: [], refusal: 'budget_exhausted',
  });
  await expect(search.search('pinta')).rejects.toThrow(new Error('data-agent: search refused: budget_exhausted'));
});

test('an unknown refusal becomes an error naming it as unknown', async () => {
  const { search } = recording({
    state: 'TASK_STATE_REJECTED', message: 'refused: quota_exceeded', data: [], files: [], refusal: 'unknown',
  });
  await expect(search.search('pinta')).rejects.toThrow(new Error('data-agent: search refused: unknown'));
});

test('a refusal on hydrate becomes the same error', async () => {
  const { search } = recording({
    state: 'TASK_STATE_REJECTED', message: 'refused: circuit_open', data: [], files: [], refusal: 'circuit_open',
  });
  await expect(search.hydrateByBid([1])).rejects.toThrow(new Error('data-agent: search refused: circuit_open'));
});

test.each([
  ['a failed task', { state: 'TASK_STATE_FAILED', message: 'skill failed: search', data: [], files: [] }, 'TASK_STATE_FAILED'],
  ['a rejection without a refusal', { state: 'TASK_STATE_REJECTED', message: 'unknown skill', data: [], files: [] }, 'TASK_STATE_REJECTED'],
])('%s becomes an error naming the state', async (_label, result, state) => {
  const { search } = recording(result);
  await expect(search.search('pinta')).rejects.toThrow(new Error(`data-agent: search ended as ${state}`));
});

test.each([
  ['no data part', []],
  ['two data parts', [{ results: [], budgetRemaining: LEFT }, { results: [], budgetRemaining: LEFT }]],
  ['results that are not an array', [{ results: 'none', budgetRemaining: LEFT }]],
  ['a result without a bid', [{ results: [{ beer_name: 'x', brewery_name: 'y', style: null, abv: null, global_rating: null }], budgetRemaining: LEFT }]],
  ['a result with a string abv', [{ results: [{ ...RESULTS[1], abv: '6%' }], budgetRemaining: LEFT }]],
  ['beers instead of results', [{ beers: [], budgetRemaining: LEFT }]],
  ['a budgetRemaining without its adjudicate count', [{ results: [], budgetRemaining: { search: 1 } }]],
  ['a negative budgetRemaining', [{ results: [], budgetRemaining: { search: -1, adjudicate: 0 } }]],
  ['a fractional budgetRemaining', [{ results: [], budgetRemaining: { search: 1.5, adjudicate: 0 } }]],
])('a search answer with %s is malformed', async (_label, data) => {
  const { search } = recording({ state: 'TASK_STATE_COMPLETED', message: 'done', data, files: [] });
  await expect(search.search('pinta')).rejects.toThrow(new Error('data-agent: malformed search response'));
});

test.each([
  ['results instead of beers', [{ results: [], budgetRemaining: LEFT }]],
  ['a malformed budgetRemaining', [{ beers: [], budgetRemaining: { search: -1, adjudicate: 0 } }]],
  ['a pair of three', [{ beers: [[101, null, 1]], budgetRemaining: LEFT }]],
  ['a beer without its slug field', [{ beers: [[101, { ...RESULTS[0], brewery_alias: [] }]], budgetRemaining: LEFT }]],
  ['a bid that is not an integer', [{ beers: [['101', null]], budgetRemaining: LEFT }]],
])('a hydrate answer with %s is malformed', async (_label, data) => {
  const { search } = recording({ state: 'TASK_STATE_COMPLETED', message: 'done', data, files: [] });
  await expect(search.hydrateByBid([101])).rejects.toThrow(new Error('data-agent: malformed search response'));
});

// Version skew: the server deploys at merge, the client runs from whatever branch the agent has.
// A key it does not know, or an older server's answer without budgetRemaining, must not turn every
// search into an error (lookupBeer would read each as transient: every row inconclusive).
test.each([
  ['an unknown extra key', { results: RESULTS, budgetRemaining: LEFT, nextPageToken: 'x' }],
  ['an unknown key inside budgetRemaining', { results: RESULTS, budgetRemaining: { ...LEFT, replay: 3 } }],
  ['no budgetRemaining', { results: RESULTS }],
])('a search answer with %s is accepted and returns the same results', async (_label, value) => {
  const { search } = recording(completed(value));
  expect(await search.search('pinta')).toEqual(RESULTS);
});

test.each([
  ['an unknown extra key', { beers: [[101, BEER_101]], budgetRemaining: LEFT, servedBy: 'v2' }],
  ['no budgetRemaining', { beers: [[101, BEER_101]] }],
])('a hydrate answer with %s is accepted and returns the same map', async (_label, value) => {
  const { search } = recording(completed(value));
  expect(await search.hydrateByBid([101])).toEqual(new Map([[101, BEER_101]]));
});

test('a budgetRemaining of zero for both classes is accepted', async () => {
  const { search } = recording(completed({ results: RESULTS, budgetRemaining: { search: 0, adjudicate: 0 } }));
  expect(await search.search('pinta')).toEqual(RESULTS);
});

test('none of its errors is an HttpError', async () => {
  const { search } = recording({ state: 'TASK_STATE_FAILED', data: [], files: [] });
  const error = await search.search('pinta').catch((e: unknown) => e);
  expect({ http: error instanceof HttpError, error: error instanceof Error }).toEqual({ http: false, error: true });
});

// lookupBeer reads an HttpError with a block status as `blocked` and anything else as `transient`
// (src/domain/untappd-lookup.ts, the catch around `args.search.search`): a refused remote search
// must never pass for "not found" or for a block.
test('lookupBeer with a refusing remote search answers transient', async () => {
  const { search } = recording({
    state: 'TASK_STATE_REJECTED', message: 'refused: budget_exhausted', data: [], files: [], refusal: 'budget_exhausted',
  });
  const outcome = await lookupBeer({ brewery: 'Pinta', name: 'Atak Chmielu', search });
  expect(outcome).toEqual({ kind: 'transient', error: new Error('data-agent: search refused: budget_exhausted') });
});

describe('onBudget', () => {
  const seen = () => {
    const budgets: { search: number; adjudicate: number }[] = [];
    return { budgets, onBudget: (b: { search: number; adjudicate: number }) => { budgets.push(b); } };
  };

  test('is told the remaining budget of a completed search, once', async () => {
    const { budgets, onBudget } = seen();
    const { search } = recording(completed({ results: RESULTS, budgetRemaining: LEFT }), { onBudget });
    await search.search('pinta');
    expect(budgets).toEqual([LEFT]);
  });

  test('is told the remaining budget of a completed hydrate, once', async () => {
    const { budgets, onBudget } = seen();
    const { search } = recording(completed({ beers: [[101, BEER_101]], budgetRemaining: LEFT }), { onBudget });
    await search.hydrateByBid([101]);
    expect(budgets).toEqual([LEFT]);
  });

  test.each([
    ['search', completed({ results: RESULTS }), (s: ReturnType<typeof createRemoteSearch>) => s.search('pinta')],
    ['hydrate', completed({ beers: [] }), (s: ReturnType<typeof createRemoteSearch>) => s.hydrateByBid([101])],
  ])('is not called when the %s answer has no budgetRemaining', async (_op, result, act) => {
    const { budgets, onBudget } = seen();
    await act(recording(result, { onBudget }).search);
    expect(budgets).toEqual([]);
  });

  test('is not called for a hydrate with no bids (no call is made)', async () => {
    const { budgets, onBudget } = seen();
    await recording(completed({ beers: [], budgetRemaining: LEFT }), { onBudget }).search.hydrateByBid([]);
    expect(budgets).toEqual([]);
  });

  test.each([
    ['a refusal', { state: 'TASK_STATE_REJECTED', message: 'refused', data: [], files: [], refusal: 'budget_exhausted' } as SkillResult],
    ['a failed task', { state: 'TASK_STATE_FAILED', message: 'failed', data: [], files: [] } as SkillResult],
    ['a malformed answer', completed({ results: 'none', budgetRemaining: LEFT })],
  ])('is not called for %s', async (_label, result) => {
    const { budgets, onBudget } = seen();
    await recording(result, { onBudget }).search.search('pinta').catch(() => undefined);
    expect(budgets).toEqual([]);
  });

  test('a throwing onBudget does not turn a completed search into a failure', async () => {
    const onBudget = () => { throw new Error('observer bug'); };
    const { search } = recording(completed({ results: RESULTS, budgetRemaining: LEFT }), { onBudget });
    expect(await search.search('pinta')).toEqual(RESULTS);
  });

  test('a throwing onBudget does not fail a hydrate either', async () => {
    const onBudget = () => { throw new Error('observer bug'); };
    const { search } = recording(completed({ beers: [[101, BEER_101]], budgetRemaining: LEFT }), { onBudget });
    expect(await search.hydrateByBid([101])).toEqual(new Map([[101, BEER_101]]));
  });
});
