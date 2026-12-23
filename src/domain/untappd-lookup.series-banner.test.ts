import { lookupBeer } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #732: a PINTA "Pinta Miesiąca" series banner in the brewery field zeroes the Untappd query.
// Candidates as the live search returned them on 2026-12-03 for the brand query (spec П1).
const r = (bid: number, brewery_name: string, beer_name: string, abv: number | null, style: string | null): SearchResult =>
  ({ bid, brewery_name, beer_name, abv, style, global_rating: 3.6, rating_count: 500 });

const AUSSIE = [r(6895001, 'PINTA', 'Aussie', 5.0, 'Australian Sparkling Ale')];
const PONGA = [
  r(7640270, 'PINTA', 'Ponga', 5.0, 'Pilsner - New Zealand'),
  r(5100001, 'Ponta Pinta', 'Ponta Pinta Lager', 5.0, 'Lager - Pale'),
];
const BRONCO = [r(7699438, 'PINTA', 'Bronco', 5.5, 'Stout - American')];

// Answers only the listed queries; every other query returns nothing. Records every query asked.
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

describe('#732 series-banner rung', () => {
  test('38095 Aussie 12° under `Pinta Miesiaca Pazdziernik Brewery` → PINTA Aussie', async () => {
    const search = scriptedSearch({ 'PINTA Aussie': AUSSIE });
    const out = await lookupBeer({ brewery: 'Pinta Miesiaca Pazdziernik Brewery', name: 'Aussie 12°', abv: 5.0, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6895001 } });
    expect(search.queries).toEqual(['Pinta Miesiaca Pazdziernik Aussie', 'PINTA Aussie']);
  });

  test('68271 Ponga 12° under `PINTA Miesiaca Listopad Brewery` → PINTA Ponga, not Ponta Pinta', async () => {
    const search = scriptedSearch({ 'PINTA Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga 12°', abv: 5.0, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7640270 } });
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga', 'PINTA Ponga']);
  });

  test('70069 Bronco 13° under `Pinta Miesiaca Grudzień 2026 Brewery` → PINTA Bronco', async () => {
    const search = scriptedSearch({ 'PINTA Bronco': BRONCO });
    const out = await lookupBeer({ brewery: 'Pinta Miesiaca Grudzień 2026 Brewery', name: 'Bronco 13°', abv: 5.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7699438 } });
    expect(search.queries).toEqual(['Pinta Miesiaca Grudzień Bronco', 'PINTA Bronco']);
  });

  test('a banner query that returns candidates is judged alone: no brand query', async () => {
    const search = scriptedSearch({ 'PINTA Miesiaca Listopad Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga 12°', abv: 5.0, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7640270 } });
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga']);
  });

  test('a banner query whose candidates the matcher refuses does not fall through to the brand query', async () => {
    const search = scriptedSearch({ 'PINTA Miesiaca Listopad Ponga': BRONCO, 'PINTA Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga 12°', abv: 5.0, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga']);
  });

  test('banner + style descriptor: the banner rung runs before the #353 retry and rescues', async () => {
    const search = scriptedSearch({ 'PINTA Ponga Pilsner': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga Pilsner 12°', abv: 5.0, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7640270 } });
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga Pilsner', 'PINTA Ponga Pilsner']);
  });

  test('banner + style descriptor, brand query empty: the #353 retry does not try the banner rung again', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga Pilsner 12°', abv: 5.0, search });
    expect(out.kind).toBe('not_found');
    // #882: the brewery-token rung adds one query per remaining brand token before the #353 retry.
    expect(search.queries).toEqual([
      'PINTA Miesiaca Listopad Ponga Pilsner',
      'PINTA Ponga Pilsner',
      'Miesiaca Ponga Pilsner',
      'Listopad Ponga Pilsner',
      'PINTA Miesiaca Listopad Ponga',
    ]);
  });

  test('brand candidates the matcher refuses do not disable the #353 retry', async () => {
    const search = scriptedSearch({ 'PINTA Ponga Pilsner': BRONCO, 'PINTA Miesiaca Listopad Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga Pilsner 12°', abv: 5.0, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7640270 } });
    // #882: the brewery-token rung adds one query per remaining brand token before the #353 retry.
    expect(search.queries).toEqual([
      'PINTA Miesiaca Listopad Ponga Pilsner',
      'PINTA Ponga Pilsner',
      'Miesiaca Ponga Pilsner',
      'Listopad Ponga Pilsner',
      'PINTA Miesiaca Listopad Ponga',
    ]);
  });

  test('an unresolved tie on the brand query ends the lookup: the #353 retry does not pick one side', async () => {
    const pongo = r(5200001, 'PINTA', 'Pongo', 5.0, 'Pilsner');
    const ponge = r(5200002, 'PINTA', 'Ponge', 5.0, 'Pilsner');
    const search = scriptedSearch({ 'PINTA Ponga Pilsner': [pongo, ponge], 'PINTA Miesiaca Listopad Ponga': [pongo] });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga Pilsner 12°', abv: 5.0, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga Pilsner', 'PINTA Ponga Pilsner']);
  });

  test('a non-alcoholic tap never takes the alcoholic brand hit', async () => {
    const search = scriptedSearch({ 'PINTA Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga 12°', abv: 0.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga', 'PINTA Ponga', 'Miesiaca Ponga', 'Listopad Ponga']);
  });

  test('a brand hit whose ABV contradicts the tap is refused', async () => {
    const search = scriptedSearch({ 'PINTA Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery', name: 'Ponga 12°', abv: 7.0, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga', 'PINTA Ponga', 'Miesiaca Ponga', 'Listopad Ponga']);
  });

  test('banner in a collab: the brand query only for the banner part', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'PINTA Miesiaca Listopad Brewery / Other Brewery', name: 'Ponga 12°', abv: 5.0, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['PINTA Miesiaca Listopad Ponga', 'Other Ponga', 'PINTA Ponga', 'Miesiaca Ponga', 'Listopad Ponga']);
  });

  test('a brewery without a banner gets no brand query on a zero result', async () => {
    const search = scriptedSearch({ 'PINTA Ponga': PONGA });
    const out = await lookupBeer({ brewery: 'Pinta Brewery', name: 'Ponga 12°', abv: 5.0, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Pinta Ponga']);
  });
});
