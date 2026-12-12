import { lookupBeer } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #964: beer 68509 `Gwarek Brewery` / `More Than a Hundred Percent 21°`, 8.0%. Candidates exactly as the live
// search returned them on 2026-12-12 for `Gwarek More Than Hundred Percent` (2 hits, page of 15).
const r = (bid: number, beer_name: string, abv: number | null, style: string, rating_count: number): SearchResult =>
  ({ bid, beer_name, brewery_name: 'Browar Gwarek', style, abv, global_rating: 3.79, brewery_alias: [], alias_alt: [], rating_count });

const GALAXY = r(7650764, 'More Than A Hundred Percent: Galaxy, Citra & El Dorado', 8, 'IPA - Triple New England / Hazy', 29);
const NELSON = r(7650766, 'More Than A Hundred Percent: Nelson Sauvin, Sabro & Motueka', 5, 'IPA - Session New England / Hazy', 24);
const LIVE_POOL = [GALAXY, NELSON];
const QUERY = 'Gwarek More Than Hundred Percent';
const BREWERY = 'Gwarek Brewery';
const NAME = 'More Than a Hundred Percent 21°';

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

// Every query of the ladder gets the same pool, so a changed row name still reaches the tie.
const lookup = (pool: SearchResult[], abv: number | null, name = NAME) =>
  lookupBeer({ brewery: BREWERY, name, abv, search: { search: async () => pool } });

describe('#964 series variant picked by ABV on a tie', () => {
  test('68509 links the 8.0% variant', async () => {
    const search = scriptedSearch({ [QUERY]: LIVE_POOL });
    const out = await lookupBeer({ brewery: BREWERY, name: NAME, abv: 8, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7650764 } });
    expect(search.queries).toEqual([QUERY]);
  });

  test('the same tie at 5.0% links the other variant', async () => {
    expect(await lookup(LIVE_POOL, 5)).toMatchObject({ kind: 'matched', result: { bid: 7650766 } });
  });

  test('without the row ABV nothing is picked', async () => {
    expect((await lookup(LIVE_POOL, null)).kind).toBe('not_found');
  });

  test('an ABV no variant carries picks nothing', async () => {
    expect((await lookup(LIVE_POOL, 6.5)).kind).toBe('not_found');
  });

  test('tolerance boundary: 7.7 is inside, 7.6 outside', async () => {
    expect(await lookup(LIVE_POOL, 7.7)).toMatchObject({ kind: 'matched', result: { bid: 7650764 } });
    expect((await lookup(LIVE_POOL, 7.6)).kind).toBe('not_found');
  });

  test('a variant with ABV 0 or unknown is not evidence', async () => {
    expect((await lookup([{ ...GALAXY, abv: 0 }, NELSON], 8)).kind).toBe('not_found');
    expect((await lookup([{ ...GALAXY, abv: null }, NELSON], 8)).kind).toBe('not_found');
  });

  test('two variants with the same ABV pick nothing', async () => {
    expect((await lookup([GALAXY, { ...NELSON, abv: 8 }], 8)).kind).toBe('not_found');
  });

  test('a three-way tie of the series still picks the single ABV match', async () => {
    const third = r(7650799, 'More Than A Hundred Percent: Mosaic, Simcoe, Strata & Riwaka', 6, 'IPA - New England / Hazy', 20);
    expect(await lookup([GALAXY, NELSON, third], 8)).toMatchObject({ kind: 'matched', result: { bid: 7650764 } });
  });

  test('a longer-tailed variant outside the tie with the same ABV blocks the pick', async () => {
    const longer = r(7650800, 'More Than A Hundred Percent: Mosaic, Simcoe, Strata, Nectaron & Riwaka', 8, 'IPA - New England / Hazy', 20);
    expect((await lookup([GALAXY, NELSON, longer], 8)).kind).toBe('not_found');
  });

  test('the only ABV match outside the tie is not picked', async () => {
    const longer = r(7650800, 'More Than A Hundred Percent: Mosaic, Simcoe, Strata, Nectaron & Riwaka', 8, 'IPA - New England / Hazy', 20);
    expect((await lookup([{ ...GALAXY, abv: 5 }, { ...NELSON, abv: 6 }, longer], 8)).kind).toBe('not_found');
  });

  test('a series head that is not the row name picks nothing', async () => {
    // The row name is a strict prefix of the head: the two variants still tie, but the head is not the row name.
    expect((await lookup(LIVE_POOL, 8, 'More Than a Hundred')).kind).toBe('not_found');
  });

  test('a beer of the brewery outside the series does not count against the pick', async () => {
    const other = r(7650900, 'Hazy Galaxy', 8, 'IPA - New England / Hazy', 40);
    expect(await lookup([...LIVE_POOL, other], 8)).toMatchObject({ kind: 'matched', result: { bid: 7650764 } });
  });

  test('tied variants of different series heads pick nothing', async () => {
    const otherHead = { ...NELSON, beer_name: 'More Than A Hundred Percent Gold: Nelson, Sabro & Motueka' };
    expect((await lookup([GALAXY, otherHead], 8)).kind).toBe('not_found');
  });

  test('a tie of names without a colon stays a #487 tie', async () => {
    const plain = [
      { ...GALAXY, beer_name: 'More Than A Hundred Percent Galaxy, Citra & El Dorado' },
      { ...NELSON, beer_name: 'More Than A Hundred Percent Nelson Sauvin, Sabro & Motueka' },
    ];
    expect((await lookup(plain, 8)).kind).toBe('not_found');
  });

  test('a full page of results may hide another variant', async () => {
    const filler = Array.from({ length: 13 }, (_, i) =>
      ({ ...r(9000000 + i, `Unrelated Beer ${String.fromCharCode(65 + i)}`, 5, 'Lager', 10), brewery_name: 'Browar Inny' }));
    expect((await lookup([...LIVE_POOL, ...filler], 8)).kind).toBe('not_found');
  });

  test('a competitor on the float edge of the tolerance blocks the pick', async () => {
    // 7.9 - 7.6 is 0.3000000000000007 in double: both variants are within 0.3 of the row, so nothing is unique.
    expect((await lookup([{ ...GALAXY, abv: 7.5 }, { ...NELSON, abv: 7.9 }], 7.6)).kind).toBe('not_found');
  });

  test('a tied variant with unknown ABV blocks the pick', async () => {
    expect((await lookup([GALAXY, { ...NELSON, abv: null }], 8)).kind).toBe('not_found');
  });

  test('a variant whose code hides its colon head still counts as a competitor', async () => {
    const coded = r(7650820, 'More Than A Hundred Percent: Mosaic, Simcoe, Strata, Nectaron AB:20', 8, 'IPA - New England / Hazy', 20);
    expect((await lookup([GALAXY, NELSON, coded], 8)).kind).toBe('not_found');
  });

  test('tied beers of two breweries are not one series', async () => {
    const otherBrewery = { ...NELSON, abv: 6, brewery_name: 'Gwarek Collective' };
    const blocked = await lookup([GALAXY, otherBrewery], 8);
    expect(blocked.kind).toBe('not_found');
  });

  test('a retry that shortened the row name does not make the head the row name', async () => {
    // The row names the Nelson variant; its own query finds nothing, and the #271 comma-tail retry searches the head.
    const row = 'More Than a Hundred Percent, Nelson Sauvin, Sabro & Motueka';
    const out = await lookupBeer({
      brewery: BREWERY, name: row, abv: 8,
      search: { search: async (query: string) => (query.includes('Nelson') ? [] : LIVE_POOL) },
    });
    expect(out.kind).toBe('not_found');
  });

  test('a tie the #746 colon-prefix rescue resolves keeps its pick', async () => {
    // The row name is the tail of both candidates; the heads differ, so only #746 can pick, by ABV.
    const a = r(7650810, 'More Than A: Hundred Percent', 8, 'IPA - New England / Hazy', 29);
    const b = r(7650811, 'More Than B: Hundred Percent', 5, 'IPA - New England / Hazy', 24);
    expect(await lookup([a, b], 8, 'Hundred Percent')).toMatchObject({ kind: 'matched', result: { bid: 7650810 } });
  });

  test('a non-alcoholic variant is never the pick for an alcoholic row', async () => {
    const third = r(7650799, 'More Than A Hundred Percent: Mosaic, Simcoe, Strata & Riwaka', 6, 'IPA - New England / Hazy', 20);
    const nonAlcoholic = { ...GALAXY, style: 'Non-Alcoholic Beer - IPA' };
    expect((await lookup([nonAlcoholic, NELSON, third], 8)).kind).toBe('not_found');
  });
});
