import assert from 'node:assert';
import { lookupBeer } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #862: the #353 zero-hit retry first cuts the trailing packaging only (rung A) and makes the
// full cut (rung B, which also drops a trailing style word) only when rung A got no candidate.

const AGNUS_TRIPEL: SearchResult = {
  bid: 30450,
  beer_name: 'Corsendonk Agnus Tripel / Abbey Pale Ale',
  brewery_name: 'Brouwerij Corsendonk',
  style: 'Belgian Tripel',
  abv: 7.5,
  global_rating: 3.7,
};

const AGNUS_2010: SearchResult = {
  bid: 4812389,
  beer_name: 'Corsendonk Agnus 2010',
  brewery_name: 'Brouwerij Corsendonk',
  style: 'Belgian Tripel',
  abv: 7.5,
  global_rating: 3.6,
};

const OTHER_BREWERY: SearchResult = {
  bid: 777001,
  beer_name: 'Agnus Tripel',
  brewery_name: 'Some Other Brewing',
  style: 'Belgian Tripel',
  abv: 7.5,
  global_rating: 3.5,
};

// #862 round 2: a beer listed under another brewery whose only evidence is the complete
// alternative label `Northstar Lager Mosaic Lager`. `Mosaic Lager CAN` cut to `Mosaic Lager`
// (rung A) and to `Mosaic` (rung B) sends the same query; only rung A's name carries that label.
const COLLAB_MOSAIC_LAGER: SearchResult = {
  bid: 880003,
  beer_name: 'Mosaic Lager',
  brewery_name: 'Other Side Brewing',
  style: 'Lager - Pale',
  abv: 5,
  global_rating: 3.5,
  alias_alt: ['Northstar Lager Mosaic Lager'],
};

const PIE_EATING_CONTEST: SearchResult = {
  bid: 5599633,
  beer_name: 'Pie Eating Contest',
  brewery_name: 'Basqueland Brewing',
  style: 'Stout - Imperial / Double Pastry',
  abv: 11.2,
  global_rating: 4.1,
};

function recordingSearch(answers: Record<string, SearchResult[]>): { search: BeerSearch; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    search: {
      search: async (query: string) => {
        queries.push(query);
        return answers[query] ?? [];
      },
    },
  };
}

describe('#862 packaging-only rung before the full #353 cut', () => {
  test('47188 Corsendonk / AGNUS TRIPEL TUBA: rung A finds Agnus Tripel, rung B is never asked', async () => {
    const { search, queries } = recordingSearch({
      'Corsendonk AGNUS TRIPEL': [AGNUS_TRIPEL],
      'Corsendonk AGNUS': [AGNUS_2010],
    });

    const out = await lookupBeer({ brewery: 'Corsendonk', name: 'AGNUS TRIPEL TUBA', abv: 7.5, search });

    expect(queries).toEqual(['Corsendonk AGNUS TRIPEL TUBA', 'Corsendonk AGNUS TRIPEL']);
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(30450);
  });

  test('rung A with only a rejected candidate is terminal: rung B does not run', async () => {
    const { search, queries } = recordingSearch({
      'Corsendonk AGNUS TRIPEL': [OTHER_BREWERY],
      'Corsendonk AGNUS': [AGNUS_2010],
    });

    const out = await lookupBeer({ brewery: 'Corsendonk', name: 'AGNUS TRIPEL TUBA', abv: 7.5, search });

    expect(queries).toEqual(['Corsendonk AGNUS TRIPEL TUBA', 'Corsendonk AGNUS TRIPEL']);
    expect(out.kind).toBe('not_found');
  });

  test('rung A with zero candidates falls through to the full cut (rung B)', async () => {
    const { search, queries } = recordingSearch({});

    const out = await lookupBeer({ brewery: 'Corsendonk', name: 'AGNUS TRIPEL TUBA', abv: 7.5, search });

    expect(queries).toEqual(['Corsendonk AGNUS TRIPEL TUBA', 'Corsendonk AGNUS TRIPEL', 'Corsendonk AGNUS']);
    expect(out.kind).toBe('not_found');
  });

  test('ABV guard holds on rung A: 6.0 input against a 7.5 candidate is not_found, rung B not asked', async () => {
    const { search, queries } = recordingSearch({
      'Corsendonk AGNUS TRIPEL': [AGNUS_TRIPEL],
      'Corsendonk AGNUS': [AGNUS_2010],
    });

    const out = await lookupBeer({ brewery: 'Corsendonk', name: 'AGNUS TRIPEL TUBA', abv: 6.0, search });

    expect(queries).toEqual(['Corsendonk AGNUS TRIPEL TUBA', 'Corsendonk AGNUS TRIPEL']);
    expect(out.kind).toBe('not_found');
  });

  test('70004 Basqueland / Pie Eating Contest - keg K 20l without ABV: one cut, keg letter gone', async () => {
    const { search, queries } = recordingSearch({
      'Basqueland Pie Eating Contest': [PIE_EATING_CONTEST],
    });

    const out = await lookupBeer({ brewery: 'Basqueland', name: 'Pie Eating Contest - keg K 20l', search });

    expect(queries).toEqual(['Basqueland Pie Eating Contest keg 20l', 'Basqueland Pie Eating Contest']);
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5599633);
  });

  test('rung A equal to rung B is skipped: Mind Haze 473ml asks the same queries as before', async () => {
    const { search, queries } = recordingSearch({});

    const out = await lookupBeer({ brewery: 'Firestone Walker', name: 'Mind Haze 473ml', search });

    expect(queries).toEqual(['Firestone Walker Mind Haze 473ml', 'Firestone Walker Mind Haze']);
    expect(out.kind).toBe('not_found');
  });

  test('a style word before the packaging costs one extra rung-A query (Oranjeboom Lager CAN)', async () => {
    const { search, queries } = recordingSearch({});

    const out = await lookupBeer({ brewery: 'Oranjeboom', name: 'Oranjeboom Lager CAN', search });

    expect(queries).toEqual(['Oranjeboom Lager CAN', 'Oranjeboom Lager', 'Oranjeboom']);
    expect(out.kind).toBe('not_found');
  });

  test('rung B does not repeat rung A\'s query when both send the same one (brewery token repeated)', async () => {
    const { search, queries } = recordingSearch({});

    const out = await lookupBeer({ brewery: 'Northstar Lager', name: 'Mosaic Lager CAN', search });

    expect(queries).toEqual(['Northstar Lager Mosaic Lager CAN', 'Northstar Lager Mosaic']);
    expect(out.kind).toBe('not_found');
  });

  test('with the same query on both rungs, rung A judges the hits against its longer name', async () => {
    const { search, queries } = recordingSearch({
      'Northstar Lager Mosaic': [COLLAB_MOSAIC_LAGER],
    });

    const out = await lookupBeer({ brewery: 'Northstar Lager', name: 'Mosaic Lager CAN', search });

    expect(queries).toEqual(['Northstar Lager Mosaic Lager CAN', 'Northstar Lager Mosaic']);
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(880003);
  });

  test('a first query with any candidate, even a rejected one, starts no packaging retry', async () => {
    const { search, queries } = recordingSearch({
      'Corsendonk AGNUS TRIPEL TUBA': [OTHER_BREWERY],
    });

    const out = await lookupBeer({ brewery: 'Corsendonk', name: 'AGNUS TRIPEL TUBA', abv: 7.5, search });

    expect(queries).toEqual(['Corsendonk AGNUS TRIPEL TUBA']);
    expect(out.kind).toBe('not_found');
  });
});
