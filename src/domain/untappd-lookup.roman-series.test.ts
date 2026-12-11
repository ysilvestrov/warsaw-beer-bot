import { lookupBeer } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #896: beer 68023 `BIRBANT Brewery` / `Turbo%2`, 0.5%. Candidates exactly as the live search returned them on
// 2026-12-11 for `BIRBANT Turbo%`; `BIRBANT Turbo%2` returned nothing.
const r = (bid: number, beer_name: string, abv: number, style: string, global_rating: number, rating_count: number): SearchResult =>
  ({ bid, brewery_name: 'Browar Birbant', beer_name, abv, style, global_rating, rating_count });

const TURBO_POOL = [
  r(5886475, 'Turbo%', 0.5, 'Sour - Fruited', 3.73, 909),
  r(6289402, 'TURBO% II', 0.5, 'Sour - Fruited', 3.74, 715),
  r(6629716, 'TURBO', 5.5, 'Sour - Smoothie / Pastry', 3.77, 298),
  r(6596613, 'TURBO% Redblast', 0.5, 'Sour - Fruited', 3.83, 158),
];

function scriptedSearch(answers: Record<string, SearchResult[]>): BeerSearch & { queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    search: async (query: string) => {
      queries.push(query);
      return answers[query] ?? [];
    },
  };
}

describe('#896 Turbo%2 → TURBO% II', () => {
  test('68023 links the second series, not the first', async () => {
    const search = scriptedSearch({ 'BIRBANT Turbo%': TURBO_POOL });
    const out = await lookupBeer({ brewery: 'BIRBANT Brewery', name: 'Turbo%2', abv: 0.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6289402 } });
    expect(search.queries).toEqual(['BIRBANT Turbo%']);
  });

  test('without the second series in the pool the first is not taken', async () => {
    // The fixed query reaches the pool; the digit filter still refuses `Turbo%` (no number) for `Turbo%2`.
    const search = scriptedSearch({ 'BIRBANT Turbo%': TURBO_POOL.filter((c) => c.bid !== 6289402) });
    const out = await lookupBeer({ brewery: 'BIRBANT Brewery', name: 'Turbo%2', abv: 0.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['BIRBANT Turbo%']);
  });
});
