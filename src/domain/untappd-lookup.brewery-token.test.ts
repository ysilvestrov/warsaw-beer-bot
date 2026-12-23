import { lookupBeer } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #882: an extra non-brand token in the brewery field (`Reden Chorzów Brewery`, `Mini Browar Reden Brewery`)
// zeroes the Untappd query. Candidates as the live search returned them on 2026-12-22 (spec П2).
const r = (bid: number, brewery_name: string, beer_name: string, abv: number | null, style: string | null): SearchResult =>
  ({ bid, brewery_name, beer_name, abv, style, global_rating: 3.6, rating_count: 500 });

const REDEN_MARCOWE = [
  r(5340461, 'Reden', 'Marcowe', 5.5, 'Märzen'),
  r(2048933, 'Minibrowar Reden', 'Marcowe', 5.5, 'Märzen'),
];
const REDEN_MANGO = [
  r(4951287, 'Reden', 'Mango Fruit Ale', 5.6, 'Fruit Beer'),
  r(6215830, 'Reden', 'Mango Session Fruit Ale', 4.5, 'Fruit Beer'),
];
const WILD_MIND_MANGO = [
  r(4386602, 'Wild Mind Ales', 'Fruit Soup: Mango Papaya', 5.0, 'Sour - Fruited'),
  r(2567115, 'Wild Mind Ales', 'Velvet Crush: Passion Fruit & Mango', 5.0, 'Sour - Fruited'),
];
const CHORZOW_MARCOWE = [r(9100001, 'Browar Chorzów', 'Marcowe', 5.5, 'Märzen')];
const MINI_BROWAR_MANGO = [r(9100002, 'Mini Browar', 'Mango Fruit Ale', 5.6, 'Fruit Beer')];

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

describe('#882 brewery-token rung', () => {
  test('67994 `Reden Chorzów Brewery / Marcowe 14°` → Reden Marcowe 5340461', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': REDEN_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5340461 } });
    expect(search.queries).toEqual(['Reden Chorzów Marcowe', 'Reden Marcowe', 'Chorzów Marcowe']);
  });

  test('68384 `Mini Browar Reden Brewery / Mango fruit ale` → Reden Mango Fruit Ale 4951287, Wild Mind refused', async () => {
    const search = scriptedSearch({ 'Mini Mango fruit ale': WILD_MIND_MANGO, 'Reden Mango fruit ale': REDEN_MANGO });
    const out = await lookupBeer({ brewery: 'Mini Browar Reden Brewery', name: 'Mango fruit ale', abv: 5.6, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 4951287 } });
    expect(search.queries).toEqual(['Mini Reden Mango fruit ale', 'Mini Mango fruit ale', 'Reden Mango fruit ale']);
  });

  test('two token queries accepting two different beers → not_found with both as evidence', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': REDEN_MARCOWE, 'Chorzów Marcowe': CHORZOW_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
    expect(out).toMatchObject({ candidates: [...REDEN_MARCOWE, ...CHORZOW_MARCOWE] });
    expect(search.queries).toEqual(['Reden Chorzów Marcowe', 'Reden Marcowe', 'Chorzów Marcowe']);
  });

  test('the foreign brewery whose token comes first does not win: `Mini Browar` vs `Reden` → not_found', async () => {
    const search = scriptedSearch({ 'Mini Mango fruit ale': MINI_BROWAR_MANGO, 'Reden Mango fruit ale': REDEN_MANGO });
    const out = await lookupBeer({ brewery: 'Mini Browar Reden Brewery', name: 'Mango fruit ale', abv: 5.6, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Mini Reden Mango fruit ale', 'Mini Mango fruit ale', 'Reden Mango fruit ale']);
  });

  test('a tap without ABV is never matched by the rung', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': REDEN_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: null, search });
    expect(out.kind).toBe('not_found');
    expect(out).toMatchObject({ candidates: REDEN_MARCOWE });
  });

  test('a candidate without ABV is never matched by the rung', async () => {
    const noAbv = [r(5340461, 'Reden', 'Marcowe', null, 'Märzen')];
    const search = scriptedSearch({ 'Reden Marcowe': noAbv });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
  });

  test('a rung candidate with ABV outside the tolerance is not matched', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': [r(5340461, 'Reden', 'Marcowe', 5.9, 'Märzen')] });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
  });

  test('a rung candidate exactly at the ABV tolerance is matched', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': [r(5340461, 'Reden', 'Marcowe', 5.8, 'Märzen')] });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5340461 } });
  });

  test('a brewery with one brand token gets no rung query', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'Reden Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Reden Marcowe']);
  });

  test('tokens shorter than four characters get no rung query', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'Mad Cat Brewery', name: 'Galaxy', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Mad Cat Galaxy']);
  });

  test('three brand tokens: at most two rung queries', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'Reden Chorzów Silesia Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Reden Chorzów Silesia Marcowe', 'Reden Marcowe', 'Chorzów Marcowe']);
  });

  test('a first query that returned candidates (even refused) never reaches the rung', async () => {
    const search = scriptedSearch({ 'Reden Chorzów Marcowe': WILD_MIND_MANGO, 'Reden Marcowe': REDEN_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 14°', abv: 5.5, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual(['Reden Chorzów Marcowe']);
  });

  test('rung candidates the matcher refuses do not switch off the #271 head retry', async () => {
    const search = scriptedSearch({ 'Reden Marcowe, Jasne': WILD_MIND_MANGO, 'Reden Chorzów Marcowe': REDEN_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe, Jasne', abv: 5.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5340461 } });
    expect(search.queries).toEqual([
      'Reden Chorzów Marcowe, Jasne',
      'Reden Marcowe, Jasne',
      'Chorzów Marcowe, Jasne',
      'Reden Chorzów Marcowe',
    ]);
  });

  // The same pool under a one-token brewery is matched by the #659 moved-letter rescue (judge), see the control.
  const UHT = [r(6843957, 'Reden', 'UHT', 6.5, null)];

  test('control: a refused ladder pool reaches the moved-letter rescue (`UTH` → `UHT`)', async () => {
    const search = scriptedSearch({ 'Reden UTH': UHT });
    const out = await lookupBeer({ brewery: 'Reden Brewery', name: 'UTH 15°', abv: 6.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6843957 } });
  });

  test('rung candidates stay out of the terminal rescues: the same `UHT` pool is evidence only', async () => {
    const search = scriptedSearch({ 'Reden UTH': UHT });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'UTH 15°', abv: 6.5, search });
    expect(out).toEqual({
      kind: 'not_found',
      searchUrls: [
        'https://untappd.com/search?q=Reden%20Chorz%C3%B3w%20UTH&type=beer',
        'https://untappd.com/search?q=Reden%20UTH&type=beer',
        'https://untappd.com/search?q=Chorz%C3%B3w%20UTH&type=beer',
      ],
      candidates: UHT,
    });
  });

  test('the noise-typo retry does not run the rung again: two rung queries for the whole lookup', async () => {
    const search = scriptedSearch({});
    const out = await lookupBeer({ brewery: 'BRAURIE KEESMANN Brewery', name: 'Bambergen Herren', abv: 4.8, search });
    expect(out.kind).toBe('not_found');
    expect(search.queries).toEqual([
      'BRAURIE KEESMANN Bambergen Herren',
      'BRAURIE Bambergen Herren',
      'KEESMANN Bambergen Herren',
    ]);
  });

  test('a non-alcoholic tap never takes an alcoholic rung hit', async () => {
    const search = scriptedSearch({ 'Reden Marcowe': REDEN_MARCOWE });
    const out = await lookupBeer({ brewery: 'Reden Chorzów Brewery', name: 'Marcowe 0%', abv: 0.5, search });
    expect(out.kind).toBe('not_found');
  });
});
