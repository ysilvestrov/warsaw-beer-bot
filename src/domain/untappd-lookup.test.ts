import assert from 'node:assert';
import { vi } from 'vitest';
import { buildSearchUrl } from '../sources/untappd/search';
import { lookupBeer, coverageScore } from './untappd-lookup';
import { HttpError } from '../sources/http';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

function fakeSearch(fn: (q: string) => SearchResult[] | Promise<SearchResult[]>): BeerSearch {
  return { search: async (q) => fn(q) };
}
function throwingSearch(err: unknown): BeerSearch {
  return { search: async () => { throw err; } };
}

describe('lookupBeer', () => {
  test('matched: brewery overlaps + name fuzzy >= 0.85 returns best result', async () => {
    const search = fakeSearch(() => [
      { bid: 5000, beer_name: 'Fifty / Fifty - Pineapple', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 5001, beer_name: 'Fifty / Fifty Clementine & Passionfruit', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.98 },
    ]);
    const out = await lookupBeer({
      brewery: 'Magic Road Brewery',
      name: 'Fifty/Fifty Clementine & Passionfruit',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5001);
    expect(out.result.global_rating).toBe(3.98);
  });

  test('not_found: brewery hard-gate filters every candidate', async () => {
    const search = fakeSearch(() => [
      { bid: 9000, beer_name: 'Fifty/Fifty Clementine & Passionfruit', brewery_name: 'Some Other Brewery', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({
      brewery: 'Magic Road Brewery',
      name: 'Fifty/Fifty Clementine & Passionfruit',
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('matched: token-prefix gate accepts official-suffix brewery', async () => {
    // Candidate brewery has extra non-noise tokens ("craft beer") that the
    // old exact-equality gate would reject; only the token-prefix gate passes.
    const search = fakeSearch(() => [
      { bid: 6620595, beer_name: 'Buzdygan Rozkoszy', brewery_name: 'Harpagan Craft Beer', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 3240662, beer_name: 'Buzdygan Rozkoszy Rum BA', brewery_name: 'Harpagan Craft Beer', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({
      brewery: 'Harpagan Brewery',
      name: 'Buzdygan Rozkoszy',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6620595);
  });

  test('matched: ABV breaks exact name-key ties between same-brand vintages', async () => {
    // normalizeName strips the year, so both names collapse to "buzdygan
    // rozkoszy" and tie at score 1.0. Untappd returns the 9.8% 2026 vintage
    // first; only the ABV tiebreak should pull the 8.5% entry the tap shows.
    const search = fakeSearch(() => [
      { bid: 6620595, beer_name: 'Buzdygan Rozkoszy 2026', brewery_name: 'Harpagan Craft Beer', style: 'IPA', abv: 9.8, global_rating: 3.5 },
      { bid: 2388534, beer_name: 'Buzdygan Rozkoszy', brewery_name: 'Harpagan Contracts', style: 'IPA', abv: 8.5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({
      brewery: 'Harpagan Brewery',
      name: 'Buzdygan Rozkoszy',
      abv: 8.5,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(2388534);
  });

  test('not_found: brewery passes hard-gate but every name is below 0.85 fuzzy', async () => {
    const search = fakeSearch(() => [
      { bid: 9000, beer_name: 'Atak Chmielu IPA', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 9001, beer_name: 'Buty Skejta Pils', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({
      brewery: 'Magic Road Brewery',
      name: 'Fifty/Fifty Clementine & Passionfruit',
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('transient: search throws → kind=transient with the error captured', async () => {
    const boom = new Error('ETIMEDOUT');
    const out = await lookupBeer({
      brewery: 'Magic Road',
      name: 'Fifty/Fifty',
      search: throwingSearch(boom),
    });
    expect(out.kind).toBe('transient');
    assert(out.kind === 'transient');
    expect(out.error).toBe(boom);
  });

  test('empty search results return not_found', async () => {
    const out = await lookupBeer({
      brewery: 'Magic Road',
      name: 'Fifty/Fifty',
      search: fakeSearch(() => []),
    });
    expect(out.kind).toBe('not_found');
  });

  test('strips brewery noise word from the search query', async () => {
    const calledQueries: string[] = [];
    const search = fakeSearch((q) => {
      calledQueries.push(q);
      return [{ bid: 6172039, beer_name: 'WOCKY TALKY', brewery_name: 'JBW Browar', style: 'IPA', abv: 5, global_rating: 3.18 }];
    });
    const out = await lookupBeer({ brewery: 'JBW Brewery', name: 'Wocky Talky', search });

    expect(calledQueries[0]).toContain('JBW');
    expect(calledQueries[0]).toContain('Wocky');
    expect(calledQueries[0]).not.toContain('Brewery');

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6172039);
  });

  test('non-collab brewery: single search call (behaviour unchanged)', async () => {
    const calledQueries: string[] = [];
    const search = fakeSearch((q) => {
      calledQueries.push(q);
      return [{ bid: 1, beer_name: 'Fifty/Fifty', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.5 }];
    });
    await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Fifty/Fifty', search });
    expect(calledQueries).toHaveLength(1);
    expect(calledQueries[0]).toContain('Magic');
    expect(calledQueries[0]).toContain('Road');
    expect(calledQueries[0]).not.toContain('Brewery');
  });

  test('slash collab: first part returns 0 results, second part matches', async () => {
    const calledQueries: string[] = [];
    const search = fakeSearch((q) => {
      calledQueries.push(q);
      if (q.includes('TankBusters')) return [];
      return [{ bid: 7777, beer_name: 'S.M.O.K.E.', brewery_name: 'TankBusters / Blech.Brut', style: 'IPA', abv: 5, global_rating: 3.5 }];
    });
    const out = await lookupBeer({
      brewery: 'TankBusters/Blech.Brut/Yeast Side Labs Brewery',
      name: 'S.M.O.K.E.',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(7777);
    expect(calledQueries).toHaveLength(2);
    expect(calledQueries[0]).toContain('TankBusters');
    expect(calledQueries[1]).toContain('Blech');
  });

  test('x-connector collab: first part finds the beer', async () => {
    const calledQueries: string[] = [];
    const search = fakeSearch((q) => {
      calledQueries.push(q);
      return [{ bid: 8888, beer_name: 'NOT YOUR MILKSHAKE', brewery_name: 'Ziemia Obiecana', style: 'IPA', abv: 5, global_rating: 3.5 }];
    });
    const out = await lookupBeer({
      brewery: 'ZIEMIA OBIECANA x Weźże Krafta Brewery',
      name: 'NOT YOUR MILKSHAKE',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(8888);
    expect(calledQueries).toHaveLength(1);
    expect(calledQueries[0]).toContain('ZIEMIA');
  });

  test('collab: transient on any part short-circuits immediately', async () => {
    const boom = new Error('ETIMEDOUT');
    let callCount = 0;
    const search: BeerSearch = { search: async () => { callCount++; throw boom; } };
    const out = await lookupBeer({
      brewery: 'TankBusters/Blech.Brut Brewery',
      name: 'S.M.O.K.E.',
      search,
    });
    expect(out.kind).toBe('transient');
    assert(out.kind === 'transient');
    expect(out.error).toBe(boom);
    expect(callCount).toBe(1);
  });

  test('blocked: HttpError 403 → blocked (not transient)', async () => {
    const out = await lookupBeer({ brewery: 'X', name: 'Y', search: throwingSearch(new HttpError(403, 'u')) });
    expect(out.kind).toBe('blocked');
  });

  test('blocked: HttpError 429 → blocked (not transient)', async () => {
    // block-page detection has moved to the transport layer (BeerSearch impl);
    // both 403 and 429 are covered by isBlockStatus
    const out = await lookupBeer({ brewery: 'X', name: 'Y', search: throwingSearch(new HttpError(429, 'u')) });
    expect(out.kind).toBe('blocked');
  });

  describe('diagnostics (orphan logging)', () => {
    test('not_found returns the tried search URL(s) and parsed candidates', async () => {
      const search = fakeSearch(() => [
        { bid: 1, beer_name: 'Atak Chmielu', brewery_name: 'Magic Road', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({ brewery: 'Magic Road', name: 'Totally Different Beer', search });
      expect(out.kind).toBe('not_found');
      assert(out.kind === 'not_found');
      expect(out.searchUrls[0]).toContain('Magic%20Road');
      expect(out.candidates.map((c) => c.beer_name)).toContain('Atak Chmielu');
    });

    test('not_found with zero results returns empty candidates', async () => {
      const out = await lookupBeer({ brewery: 'Magic Road', name: 'Whatever', search: fakeSearch(() => []) });
      expect(out.kind).toBe('not_found');
      assert(out.kind === 'not_found');
      expect(out.candidates).toEqual([]);
      expect(out.searchUrls.length).toBeGreaterThan(0);
    });

    test('blocked returns the search URL that tripped the block', async () => {
      const out = await lookupBeer({ brewery: 'Magic Road', name: 'X', search: throwingSearch(new HttpError(403, 'u')) });
      expect(out.kind).toBe('blocked');
      assert(out.kind === 'blocked');
      expect(out.searchUrl).toContain('Magic%20Road');
    });
  });

  describe('name-keys stage (#117)', () => {
    test('matched: reordered name (below fuzzy 0.85) via key intersection', async () => {
      const search = fakeSearch(() => [
        { bid: 11827, beer_name: 'Festweisse (TAP04)', brewery_name: 'Schneider Weisse G. Schneider & Sohn', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({ brewery: 'Schneider', name: 'TAP04 FESTWEISSE', search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(11827);
    });

    test('matched: collab partner in input name → base-beer key hit', async () => {
      const search = fakeSearch(() => [
        { bid: 6683161, beer_name: 'Fast Talking', brewery_name: 'Root + Branch Brewing', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({ brewery: 'Root + Branch', name: 'Fast Talking / North Park', search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6683161);
    });

    test('not_found: single-token name with no fuzzy hit stays not_found', async () => {
      const search = fakeSearch(() => [
        { bid: 1, beer_name: 'Totally Different', brewery_name: 'Root + Branch', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({ brewery: 'Root + Branch', name: 'Hazy', search });
      expect(out.kind).toBe('not_found');
    });
  });

  describe('fuzzy target normalization (#137)', () => {
    test('matched: strips duplicated brewery before fuzzy matching candidate names', async () => {
      const search = fakeSearch(() => [
        { bid: 7201, beer_name: 'Nealko', brewery_name: 'Rohozec', style: 'IPA', abv: 0.5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({
        brewery: 'Rohozec Brewery',
        name: 'Rohozec Nealko',
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(7201);
    });

    test('matched: fuzzy-checks each single-token collab side when name keys are weak', async () => {
      const search = fakeSearch(() => [
        { bid: 7202, beer_name: 'Lièvre', brewery_name: 'Nano Cinco', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({
        brewery: 'Nano Cinco',
        name: 'Lièvre / Slake',
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(7202);
    });

    test('not_found: single-token collab side does not fuzzy-match a longer variant', async () => {
      const search = fakeSearch(() => [
        { bid: 7203, beer_name: 'Lièvre Rouge', brewery_name: 'Nano Cinco', style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);
      const out = await lookupBeer({
        brewery: 'Nano Cinco',
        name: 'Lièvre / Slake',
        search,
      });
      expect(out.kind).toBe('not_found');
    });
  });

  test('matched: empty input brewery → exact name bypasses gate (#149)', async () => {
    const search = fakeSearch(() => [
      { bid: 22540, beer_name: 'St-Feuillien Blonde', brewery_name: 'Brasserie St-Feuillien', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 999, beer_name: 'Bière Léon', brewery_name: 'Chez Léon 1893', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: '', name: 'St-Feuillien Blonde', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(22540);
  });

  test('matched: contained (trailing) brewery token + exact name (#120)', async () => {
    const search = fakeSearch(() => [
      { bid: 1673808, beer_name: 'Kultowe Pils', brewery_name: 'Kultowy Browar Staropolski', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 2, beer_name: 'Rodowite Pils', brewery_name: 'Kultowy Browar Staropolski', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Staropolski', name: 'KULTOWE PILS', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1673808);
  });

  test('not_found: relaxed brewery + approximate (not exact) name is NOT fuzzy-matched (#120 FP guard)', async () => {
    // fuzzy('imperial stout reserve','imperial stout reserva') = 0.955, but the brewery
    // only matches via the relaxed contained-token path, so an EXACT name is required.
    const search = fakeSearch(() => [
      { bid: 77, beer_name: 'Imperial Stout Reserva', brewery_name: 'Kultowy Browar Staropolski', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Staropolski', name: 'Imperial Stout Reserve', search });
    expect(out.kind).toBe('not_found');
  });

  test('not_found: empty brewery + different name → no match (#149 FP guard)', async () => {
    const search = fakeSearch(() => [
      { bid: 5, beer_name: 'Completely Different Beer', brewery_name: 'Some Brewery', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: '', name: 'St-Feuillien Blonde', search });
    expect(out.kind).toBe('not_found');
  });

  test('matched: brand-as-beer-name — input brewery sits in candidate beer name, exact name (#138B)', async () => {
    const search = fakeSearch(() => [
      { bid: 5932, beer_name: "Murphy's Irish Stout", brewery_name: 'Heineken Ireland', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 2, beer_name: "Mike Murphy's Irish Stout", brewery_name: 'Northville', style: 'IPA', abv: 5, global_rating: 3.5 },
      { bid: 3, beer_name: 'Murphys Dry Irish Stout', brewery_name: 'Great Barn', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: "Murphy's Brewery", name: "Murphy's Irish Stout", search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5932);
  });

  test('not_found: brand in candidate name but the name differs (#138B FP guard)', async () => {
    const search = fakeSearch(() => [
      { bid: 2, beer_name: "Mike Murphy's Irish Stout", brewery_name: 'Northville', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: "Murphy's Brewery", name: "Murphy's Irish Stout", search });
    expect(out.kind).toBe('not_found');
  });

  test('not_found: brand token absent from all candidate beer names → brandPool empty (#138B FP guard)', async () => {
    const search = fakeSearch(() => [
      { bid: 9, beer_name: 'Atak Chmielu', brewery_name: 'Some Other Brewery', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Atak Chmielu', search });
    expect(out.kind).toBe('not_found');
  });

  describe('shared structural-noise normalization (#269)', () => {
    test.each([
      { bid: 30278, brewery: 'NEPOMUCEN', input: 'Nonalco Matcha IPA (puszka)', candidate: 'Nonalco Matcha IPA' },
      { bid: 30277, brewery: 'Browar Stu Mostów', input: 'Free Pan Da (puszka)', candidate: 'Free Pan Da' },
      { bid: 30276, brewery: 'Browar Stu Mostów', input: 'Ole! (puszka)', candidate: 'Ole!' },
      { bid: 30294, brewery: 'StarKraft', input: 'Jubilance (Pure Bedlam Collab)', candidate: 'Jubilance' },
    ])('matched: noisy input resolves to clean candidate $bid', async ({ bid, brewery, input, candidate }) => {
      const search = fakeSearch(() => [
        { bid, beer_name: candidate, brewery_name: brewery, style: 'IPA', abv: 5, global_rating: 3.5 },
      ]);

      const out = await lookupBeer({ brewery, name: input, search });

      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(bid);
    });

    test('matched: NoLo Hemperor passes the existing bilingual brewery gate (12082)', async () => {
      const search = fakeSearch(() => [
        {
          bid: 12082,
          beer_name: 'NoLo – Hemperor',
          brewery_name: 'Piwne Podziemie / Beer Underground',
          style: 'Non-Alcoholic Beer',
          abv: 0.5,
          global_rating: 3.5,
        },
      ]);

      const out = await lookupBeer({
        brewery: 'Piwne Podziemie Brewery',
        name: 'NoLo – Hemperor <0,5% alc <0,5%',
        search,
      });

      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(12082);
    });
  });

  describe('reviewed matcher near-misses (#234)', () => {
    test.each([
      {
        brewery: 'Umanpivo Brewery',
        name: 'Waissburg Blanche',
        candidate: { bid: 31202, beer_name: 'Waissburg Blanche', brewery_name: 'Уманьпиво', style: 'Witbier', abv: 5, global_rating: 3.5 },
      },
      {
        brewery: 'Grimbergen Brewery',
        name: 'Blanche',
        candidate: { bid: 31278, beer_name: 'Grimbergen Blanche', brewery_name: 'Brouwerij Alken-Maes', style: 'Witbier', abv: 6, global_rating: 3.5 },
      },
      {
        brewery: 'Wroclove Brewery',
        name: 'Dunkel',
        candidate: { bid: 31297, beer_name: 'Wroclove Dunkel 13.5', brewery_name: 'Browar Witnica', style: 'Dunkel', abv: 5.3, global_rating: 3.5 },
      },
      {
        brewery: 'NAPOMUCEN Brewery',
        name: 'LABIRYNT',
        candidate: { bid: 31262, beer_name: 'Labirynth', brewery_name: 'Nepo Brewing', style: 'IPA', abv: 6, global_rating: 3.5 },
      },
      {
        brewery: 'Pivovar Poutnik Brewery',
        name: 'Pilhrimov',
        candidate: { bid: 31271, beer_name: 'Poutník Světlý ležák Premium 12°', brewery_name: 'Pivovar Pelhřimov', style: 'Lager', abv: 5, global_rating: 3.5 },
      },
      {
        brewery: 'Brauerei Knoblach Brewery',
        name: 'Pfingstoffla',
        candidate: { bid: 30902, beer_name: 'Pfingststöffla', brewery_name: 'Brauerei Knoblach Schammelsdorf', style: 'Lager', abv: 5, global_rating: 3.5 },
      },
      {
        brewery: 'Brauerei Knoblach Schammelsdorf Brewery',
        name: 'Lagerbier ungespundet',
        candidate: { bid: 31165, beer_name: 'Schammelsdorfer Lagerbier', brewery_name: 'Brauerei Knoblach Schammelsdorf', style: 'Lager', abv: 5, global_rating: 3.5 },
      },
      {
        brewery: 'Cydr z Mazowsza Brewery',
        name: 'Cydr jabłkowy',
        candidate: { bid: 31347, beer_name: 'Jabłkowy cydr z Mazowsza', brewery_name: 'Cydr z Mazowsza', style: 'Cider', abv: 5, global_rating: 3.5 },
      },
      {
        brewery: 'NEPO Brewing Brewery',
        name: 'Tropical Wave',
        candidate: { bid: 31531, beer_name: 'TropiCool Wave Oaza Garden', brewery_name: 'Nepo Brewing', style: 'IPA', abv: 6.5, global_rating: 3.5 },
      },
      {
        brewery: 'Jeżek Kwaśnicowy Brewery',
        name: 'Jeżek kwasnicowy',
        candidate: { bid: 494, beer_name: 'Ježek Kvasnicový', brewery_name: 'Pivovar Jihlava', style: 'Lager', abv: 4.8, global_rating: 3.5 },
      },
    ])('matched: reviewed near candidate $candidate.bid', async ({ brewery, name, candidate }) => {
      const out = await lookupBeer({ brewery, name, search: fakeSearch(() => [candidate]) });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(candidate.bid);
    });
  });

  test('#271 head-retry: an unnumbered comma tail still retries with the head and matches', async () => {
    const search = fakeSearch((q) =>
      q === 'Pinta Fantazja'
        ? [{ bid: 7000, beer_name: 'Fantazja', brewery_name: 'Pinta', style: 'Sour', abv: 5, global_rating: 3.7 }]
        : [],
    );
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Fantazja, Pastry Sour z Guavą, Mango', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(7000);
  });

  test('#271: no head-retry when the full query already returned candidates (even if unmatched)', async () => {
    let calls = 0;
    const search = fakeSearch(() => {
      calls++;
      return [{ bid: 9, beer_name: 'Whatever', brewery_name: 'Other Brewery', style: 'IPA', abv: 5, global_rating: 3 }];
    });
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Fantazja #1, Mango', search });
    expect(out.kind).toBe('not_found');
    expect(calls).toBe(1); // brewery gate rejected the candidate; retry must NOT fire
  });

  test('#271: no head-retry for a dash-only tail (excluded delimiter)', async () => {
    let calls = 0;
    const search = fakeSearch(() => { calls++; return []; });
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Imperial Stout - Barrel Aged', search });
    expect(out.kind).toBe('not_found');
    expect(calls).toBe(1); // no comma/#N delimiter → no head-retry
  });

  test('#271: single-retry guard — head-retry does not recurse forever', async () => {
    let calls = 0;
    const search = fakeSearch(() => { calls++; return []; });
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Fantazja, Mango, Guava', search });
    expect(out.kind).toBe('not_found');
    expect(calls).toBe(2); // original pass + exactly one head-retry pass
  });

  test('#271: decimal comma in degree/abv/volume is not treated as a list delimiter', async () => {
    let queried = '';
    const search: BeerSearch = {
      search: async (query: string) => {
        queried = query;
        return [];
      },
    };
    await lookupBeer({ brewery: 'Kormoran', name: 'Rewolucje 12,5°', search });
    // Should strip the degree spec whole in cleanSearchQuery, not truncate to "Rewolucje 12" via headBeforeTail
    expect(queried).toBe('Kormoran Rewolucje');
  });

  test('#271: comma following a digit is treated as a list delimiter when followed by non-digit', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (query === 'Pinta Fantazja') {
          return [{
            bid: 12345,
            beer_name: 'Fantazja 1',
            brewery_name: 'Browar Pinta',
            style: 'Sour - Fruited',
            abv: 5.0,
            global_rating: 4.0,
          }];
        }
        return [];
      },
    };
    const out = await lookupBeer({ brewery: 'Pinta', name: 'Fantazja 1, Mango', search });
    expect(out.kind).toBe('matched');
  });

  test('#271: comma immediately followed by a digit is not treated as a list delimiter (Foo,2)', async () => {
    let calls = 0;
    const search: BeerSearch = {
      search: async () => {
        calls++;
        return [];
      },
    };
    await lookupBeer({ brewery: 'Example', name: 'Foo,2', search });
    expect(calls).toBe(1); // exactly 1 query, no head-retry with 'Foo'
  });

  test('#321 grade: single same-grade lager candidate (Desitka → Kamenická 10)', async () => {
    const search = fakeSearch(() => [
      { bid: 12141, beer_name: 'Kamenická 10', brewery_name: 'Pivovar Kamenice nad Lipou', style: 'Czech Pale Lager', abv: 4.2, global_rating: 3.3 },
    ]);
    const out = await lookupBeer({ brewery: 'Kamenice nad Lipou Brewery', name: 'Desitka', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(12141);
  });

  test('#321 grade: bare number excludes ale styles (11 → Ležák, not Gose/IPA)', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Ležák 11%', brewery_name: 'Nachmelená Opice', style: 'Czech Pale Lager', abv: 4.6, global_rating: 3.5 },
      { bid: 2, beer_name: 'Góséčko mango+calamansi 11%', brewery_name: 'Nachmelená Opice', style: 'Gose', abv: 4.6, global_rating: 3.5 },
      { bid: 3, beer_name: 'Session IPA 11%', brewery_name: 'Nachmelená Opice', style: 'IPA - Session', abv: 4.6, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Nachmelená Opice Brewery', name: '11', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1);
  });

  test('#321 grade: fewest-descriptor lager wins over seasonals (Trutnov 11 → plain)', async () => {
    const search = fakeSearch(() => [
      { bid: 30, beer_name: 'Vánoční světlý ležák 11°', brewery_name: 'Krakonoš', style: 'Czech Pale Lager', abv: 4.8, global_rating: 3.5 },
      { bid: 31, beer_name: 'Světlý ležák 11°', brewery_name: 'Krakonoš', style: 'Czech Pale Lager', abv: 4.8, global_rating: 3.6 },
      { bid: 32, beer_name: 'Velikonoční světlý ležák 11°', brewery_name: 'Krakonoš', style: 'Czech Pale Lager', abv: 4.8, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Pivovar Krakonoš Brewery', name: 'Trutnov 11', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(31);
  });

  test('#321 grade: spelled word matches same-grade candidates (Dvanastka → 12°)', async () => {
    // NB: uses a strict-matching brewery to isolate the grade logic. The real orphans
    // 29429/29556 ('Kamenica' vs 'Pivovar Kamenice nad Lipou') additionally need a
    // kamenica↔kamenice curated brewery alias to pass the strict gate — that is a separate
    // brewery-alias concern, out of scope for #321 (grade reconciliation).
    const search = fakeSearch(() => [
      { bid: 40, beer_name: 'Kamenická 12', brewery_name: 'Pivovar Kamenice nad Lipou', style: 'Czech Amber Lager', abv: 5, global_rating: 3.5 },
      { bid: 41, beer_name: 'Spílková Dvanáctka', brewery_name: 'Pivovar Kamenice nad Lipou', style: 'Czech Pale Lager', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Kamenice nad Lipou Brewery', name: 'Dvanastka', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect([40, 41]).toContain(out.result.bid);
  });

  test('#321 grade: no same-grade non-ale candidate → not_found (does not force a match)', async () => {
    const search = fakeSearch(() => [
      { bid: 50, beer_name: 'Hazy IPA 11%', brewery_name: 'Nachmelená Opice', style: 'IPA', abv: 6.5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Nachmelená Opice Brewery', name: '11', search });
    expect(out.kind).toBe('not_found');
  });

  test('#665 grade fallback does not interpret Polish wheat as a pale lager', async () => {
    const search = fakeSearch(() => [
      { bid: 61, beer_name: 'Pšeničné 11', brewery_name: 'Nachmelená Opice', style: 'Pszeniczne', abv: 4.6, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Nachmelená Opice', name: 'Jedenactka', search });
    expect(out.kind).toBe('not_found');
  });

  test('#321 grade: dark candidate excluded for a plain (pale-default) bare-number grade', async () => {
    // Bare "10" normalizes to empty, so no earlier name stage fires — this routes purely
    // through the grade stage, where the dark candidate must be excluded (pale is default).
    const search = fakeSearch(() => [
      { bid: 60, beer_name: 'Tmavá desítka', brewery_name: 'Nachmelená Opice', style: 'Czech Dark Lager', abv: 4.2, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Nachmelená Opice Brewery', name: '10', search });
    expect(out.kind).toBe('not_found');
  });

  test('Měšťanský: nominative gate opens, dominant name resolves (Kutná Hora Zlata 12)', async () => {
    const search = fakeSearch(() => [
      { bid: 70, beer_name: 'Kutnohorská Zlatá 12', brewery_name: 'Měšťanský pivovar Kutná Hora', style: 'Czech Pale Lager', abv: 5, global_rating: 3.5, rating_count: 10_000 },
      { bid: 71, beer_name: 'Kutnohorská Zlatá 12 Chmelená za studena', brewery_name: 'Měšťanský pivovar Kutná Hora', style: 'Czech Pale Lager', abv: 5, global_rating: 3.5, rating_count: 1_000 },
      { bid: 72, beer_name: 'Zlatá 12 nefiltrovaná', brewery_name: 'Měšťanský pivovar Kutná Hora', style: 'Czech Pale Lager', abv: 5, global_rating: 3.5, rating_count: 500 },
    ]);
    const out = await lookupBeer({ brewery: 'Kutna Hora Brewery', name: 'Zlata 12', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(70);
  });
});

// #369/#322: the shop publishes "Moc 0.0%" for AleBrowar KWAS CHLEBOWY JASNY.
// Bright (0.0%) and Light (0.5%) share the same approximate name evidence. Since #409,
// ABV cannot turn that ambiguity into identity without popularity evidence.
describe('#369/#322 — relayed ABV does not select between approximate twins', () => {
  const twins: SearchResult[] = [
    { bid: 5489374, beer_name: 'Kwas Chlebowy Bright', brewery_name: 'AleBrowar', style: 'Kwas Chlebowy', abv: 0, global_rating: 3.4 },
    { bid: 5489375, beer_name: 'Kwas Chlebowy Light', brewery_name: 'AleBrowar', style: 'Kwas Chlebowy', abv: 0.5, global_rating: 3.3 },
  ];

  test('leaves Bright versus Light unresolved when abv is 0', async () => {
    const out = await lookupBeer({
      brewery: 'AleBrowar', name: 'Kwas Chlebowy', abv: 0, search: fakeSearch(() => twins),
    });
    expect(out.kind).toBe('not_found');
  });

  test('leaves Bright versus Light unresolved when abv is 0.5', async () => {
    const out = await lookupBeer({
      brewery: 'AleBrowar', name: 'Kwas Chlebowy', abv: 0.5, search: fakeSearch(() => twins),
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when first collab query page is truncated with zero strict hits (Finding 1)', async () => {
    const fillers: SearchResult[] = Array.from({ length: 15 }, (_, i) => ({
      bid: 9900000 + i,
      beer_name: `Other Beer ${i + 1}`,
      brewery_name: 'Unrelated Brewery',
      style: 'Lager',
      abv: 5.0,
      rating_count: 5,
      global_rating: null,
    }));
    const search = fakeSearch((q) => {
      if (q.includes('First')) return fillers;
      return [
        { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 100, global_rating: null },
      ];
    });
    const out = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when an unresolved Stage 2a.5 tie exists outside the expansion candidate (Finding 2)', async () => {
    const search = fakeSearch(() => [
      { bid: 9910001, beer_name: 'LSD Raspberry', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 50, global_rating: null },
      { bid: 9910002, beer_name: 'LSD Cherry', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 50, global_rating: null },
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 10, global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when ambiguous explicit identityHits exist in alias_alt (Finding 3)', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 100, global_rating: null, alias_alt: ['Moczybroda LSD'] },
      { bid: 9920002, beer_name: 'Moczybroda Special', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 100, global_rating: null, alias_alt: ['Moczybroda LSD'] },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains for ordinary non-uppercase single-word names (Red vs RED) and GENERIC_TYPO_RESCUE_NAMES (HELLES) (Findings 4 & 5)', async () => {
    const redSearch = fakeSearch(() => [
      { bid: 9930001, beer_name: 'Raspberry Eclipse Dream', brewery_name: 'Test Brewery', style: 'Ale', abv: 5.0, rating_count: 50, global_rating: null },
    ]);
    const redOut = await lookupBeer({
      brewery: 'Test Brewery',
      name: 'Red',
      abv: 5.0,
      search: redSearch,
    });
    expect(redOut.kind).toBe('not_found');

    const hellesSearch = fakeSearch(() => [
      { bid: 9930002, beer_name: 'Hop Every Little Lager Every Summer', brewery_name: 'Test Brewery', style: 'Lager', abv: 5.0, rating_count: 50, global_rating: null },
    ]);
    const hellesOut = await lookupBeer({
      brewery: 'Test Brewery',
      name: 'HELLES',
      abv: 5.0,
      search: hellesSearch,
    });
    expect(hellesOut.kind).toBe('not_found');
  });

  test('abstains when parenthetical edition qualifier is stripped by cleanup (LSD (Raspberry)) (Finding 6)', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 100, global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD (Raspberry)',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('matches supplementary Unicode initialism by code points rather than UTF-16 code units (Finding 7)', async () => {
    const search = fakeSearch(() => [
      { bid: 9940001, beer_name: '𐐀lpha 𐐁eta 𐐂amma', brewery_name: 'Test Brewery', style: 'Ale', abv: 5.0, rating_count: 20, global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Test Brewery',
      name: '𐐀𐐁𐐂',
      abv: 5.0,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9940001 } });
  });

  test('handles repeated observations of the same bid deterministically across pools regardless of order (Finding 8)', async () => {
    const searchOrderA = fakeSearch((q) => {
      if (q.includes('First')) {
        return [{ bid: 9950001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.6, rating_count: 20, global_rating: null }];
      }
      return [{ bid: 9950001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.9, rating_count: 20, global_rating: null }];
    });
    const outA = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 7.6,
      search: searchOrderA,
    });
    expect(outA).toMatchObject({ kind: 'matched', result: { bid: 9950001 } });

    const searchOrderB = fakeSearch((q) => {
      if (q.includes('First')) {
        return [{ bid: 9950001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.9, rating_count: 20, global_rating: null }];
      }
      return [{ bid: 9950001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.6, rating_count: 20, global_rating: null }];
    });
    const outB = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 7.6,
      search: searchOrderB,
    });
    expect(outB).toMatchObject({ kind: 'matched', result: { bid: 9950001 } });
  });

  test('abstains when tie bid matches only an earlier non-tie title (Finding 4)', async () => {
    const search = fakeSearch((q) => {
      if (q.includes('First')) {
        return [
          { bid: 9960001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 10, global_rating: null },
        ];
      }
      return [
        { bid: 9960001, beer_name: 'LSD Raspberry', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 50, global_rating: null },
        { bid: 9960002, beer_name: 'LSD Cherry', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 50, global_rating: null },
      ];
    });
    const out = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('picks the closer ABV SearchResult payload deterministically across repeated observations (Finding 5)', async () => {
    const searchOrderA = fakeSearch((q) => {
      if (q.includes('First')) {
        return [{ bid: 9970001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.7, rating_count: 20, global_rating: null }];
      }
      return [{ bid: 9970001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.6, rating_count: 20, global_rating: null }];
    });
    const outA = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 7.6,
      search: searchOrderA,
    });
    expect(outA).toMatchObject({ kind: 'matched', result: { bid: 9970001, abv: 7.6 } });

    const searchOrderB = fakeSearch((q) => {
      if (q.includes('First')) {
        return [{ bid: 9970001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.6, rating_count: 20, global_rating: null }];
      }
      return [{ bid: 9970001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.7, rating_count: 20, global_rating: null }];
    });
    const outB = await lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 7.6,
      search: searchOrderB,
    });
    expect(outB).toMatchObject({ kind: 'matched', result: { bid: 9970001, abv: 7.6 } });
  });

  test('abstains for mixed-script uncased tokens (A東京) and brewery-prefix-masked lowercase tokens (LSD lsd) (Findings 6 & 7)', async () => {
    const mixedSearch = fakeSearch(() => [
      { bid: 9980001, beer_name: 'Alpha 東風 京橋', brewery_name: 'Test Brewery', style: 'Ale', abv: 5.0, rating_count: 20, global_rating: null },
    ]);
    const mixedOut = await lookupBeer({
      brewery: 'Test Brewery',
      name: 'A東京',
      abv: 5.0,
      search: mixedSearch,
    });
    expect(mixedOut.kind).toBe('not_found');

    const maskedSearch = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'LSD Brewery', style: 'Sour', abv: 3.5, rating_count: 100, global_rating: null },
    ]);
    const maskedOut = await lookupBeer({
      brewery: 'LSD Brewery',
      name: 'LSD lsd',
      abv: 3.5,
      search: maskedSearch,
    });
    expect(maskedOut.kind).toBe('not_found');
  });

  test('allows style abbreviation rescue after a single ABV-contradicting identityHit in an earlier query (Finding 8)', async () => {
    const search = fakeSearch((q) => {
      if (q.includes('First')) {
        return [
          { bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 9.0, rating_count: 69, global_rating: null, alias_alt: ['First Ipa'] },
        ];
      }
      return [
        { bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 69, global_rating: null },
      ];
    });
    const out = await lookupBeer({
      brewery: 'First Brewery / De facto Brewery',
      name: 'Ipa',
      abv: 4.7,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5300111, abv: 4.7 } });
  });
});

describe('#382 query ladder', () => {
  function recordingSearch(fn: (q: string) => SearchResult[]) {
    const queries: string[] = [];
    return {
      queries,
      search: { search: async (q: string) => { queries.push(q); return fn(q); } } as BeerSearch,
    };
  }

  test('widens to the reduced rung when the narrow rung returns nothing', async () => {
    const { queries, search } = recordingSearch((q) =>
      q === 'Ципа Сидр Грушевий PERRY'
        ? []
        : [{ bid: 7001, beer_name: 'Сидр Грушевий PERRY', brewery_name: 'Ципа', style: 'Cider', abv: 5, global_rating: 3.5 }],
    );
    const out = await lookupBeer({ brewery: 'Ципа', name: 'Сидр Грушевий PERRY', search });
    expect(queries).toEqual(['Ципа Сидр Грушевий PERRY', 'PERRY']);
    expect(out.kind).toBe('matched');
  });

  test('never widens when the narrow rung returned candidates, even if none match', async () => {
    // The wide rung's extra candidates are a superset the narrow rung already excluded;
    // re-searching would only re-offer rows the same stages just rejected.
    const { queries, search } = recordingSearch((q) =>
      q === 'Ципа Сидр Грушевий PERRY'
        ? [{ bid: 7002, beer_name: 'Something Else', brewery_name: 'Other Brewery', style: 'IPA', abv: 5, global_rating: 3.5 }]
        : [{ bid: 7003, beer_name: 'Сидр Грушевий PERRY', brewery_name: 'Ципа', style: 'Cider', abv: 5, global_rating: 3.5 }],
    );
    const out = await lookupBeer({ brewery: 'Ципа', name: 'Сидр Грушевий PERRY', search });
    expect(queries).toEqual(['Ципа Сидр Грушевий PERRY']);
    expect(out.kind).toBe('not_found');
  });

  test('all-Latin input issues exactly one query per brewery part', async () => {
    const { queries, search } = recordingSearch(() => []);
    await lookupBeer({ brewery: 'Pinta', name: 'Atak Chmielu', search });
    expect(queries).toEqual(['Pinta Atak Chmielu']);
  });

  test('every attempted rung is reported in searchUrls', async () => {
    const { search } = recordingSearch(() => []);
    const out = await lookupBeer({ brewery: 'Ципа', name: 'Сидр Грушевий PERRY', search });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.searchUrls).toHaveLength(2);
    expect(decodeURIComponent(out.searchUrls[0])).toContain('Ципа Сидр Грушевий PERRY');
    expect(decodeURIComponent(out.searchUrls[1])).toContain('PERRY');
  });

  test('a block on the narrow rung returns blocked without trying the wide rung', async () => {
    const { queries, search } = recordingSearch(() => { throw new HttpError(403, 'https://untappd.com'); });
    const out = await lookupBeer({ brewery: 'Ципа', name: 'Сидр Грушевий PERRY', search });
    expect(out.kind).toBe('blocked');
    expect(queries).toEqual(['Ципа Сидр Грушевий PERRY']);
  });

  test('#271 head-retry still fires when every rung of every part is empty', async () => {
    const queries: string[] = [];
    const search: BeerSearch = { search: async (q) => { queries.push(q); return []; } };
    const out = await lookupBeer({ brewery: 'Ципа', name: 'Орєнтал, Лохина, Чорна Смородина', search });
    expect(out.kind).toBe('not_found');
    // the head-only retry ran in addition to the ladder rungs
    expect(queries.length).toBeGreaterThan(2);
  });

  test('a collab part whose candidates all fail the brewery gate falls through to the next part', async () => {
    const queries: string[] = [];
    const search: BeerSearch = {
      search: async (q) => {
        queries.push(q);
        // First collab part returns a candidate from an unrelated brewery (fails the gate);
        // the second part returns the real match.
        return q.includes('Alpha')
          ? [{ bid: 8001, beer_name: 'Some Beer', brewery_name: 'Unrelated Brewery', style: 'IPA', abv: 5, global_rating: 3.5 }]
          : [{ bid: 8002, beer_name: 'Some Beer', brewery_name: 'Beta', style: 'IPA', abv: 5, global_rating: 4.1 }];
      },
    };
    const out = await lookupBeer({ brewery: 'Alpha x Beta', name: 'Some Beer', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(8002);
    expect(queries.length).toBeGreaterThan(1);
  });
});

describe('#347 curated alias batch', () => {
  test('33544: parent-company prefix, popularity separates the decoy siblings', async () => {
    const search = fakeSearch(() => [
      { bid: 323265, beer_name: 'Książęce Złote Pszeniczne', brewery_name: 'Tyskie Browary Książęce', style: 'Wheat Beer - Other', abv: 4.9, global_rating: 3.4, rating_count: 10_000 },
      { bid: 4732673, beer_name: 'Książęce Złote Pszeniczne 0,0%', brewery_name: 'Tyskie Browary Książęce', style: 'Non-Alcoholic - Wheat', abv: 0, global_rating: 3.1, rating_count: 1_000 },
      { bid: 6743380, beer_name: 'Złote Pszeniczne Z Nutą Mango', brewery_name: 'Tyskie Browary Książęce', style: 'Wheat Beer - Fruited', abv: 4.8, global_rating: 3.2, rating_count: 500 },
    ]);
    const out = await lookupBeer({ brewery: 'Browary Książęce Brewery', name: 'Złote Pszeniczne', abv: 4.9, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(323265);

    // Search order is not identity evidence: reversing every candidate keeps the dominant beer.
    const reversed = fakeSearch(() => [
      { bid: 6743380, beer_name: 'Złote Pszeniczne Z Nutą Mango', brewery_name: 'Tyskie Browary Książęce', style: 'Wheat Beer - Fruited', abv: 4.8, global_rating: 3.2, rating_count: 500 },
      { bid: 4732673, beer_name: 'Książęce Złote Pszeniczne 0,0%', brewery_name: 'Tyskie Browary Książęce', style: 'Non-Alcoholic - Wheat', abv: 0, global_rating: 3.1, rating_count: 1_000 },
      { bid: 323265, beer_name: 'Książęce Złote Pszeniczne', brewery_name: 'Tyskie Browary Książęce', style: 'Wheat Beer - Other', abv: 4.9, global_rating: 3.4, rating_count: 10_000 },
    ]);
    const outReversed = await lookupBeer({ brewery: 'Browary Książęce Brewery', name: 'Złote Pszeniczne', abv: 4.9, search: reversed });
    expect(outReversed.kind).toBe('matched');
    if (outReversed.kind !== 'matched') return;
    expect(outReversed.result.bid).toBe(323265);
  });

  test('11995: portfolio label reaches the group brewery', async () => {
    const search = fakeSearch(() => [
      { bid: 71011, beer_name: 'Ježek Kvasnicový', brewery_name: 'Pivovar Jihlava', style: 'Pilsner - Czech / Bohemian', abv: 4.9, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Lobkowicz Brewery', name: 'Ježek Kvasnicovy', abv: 4.9, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(71011);
  });

  test('34336: picks the group brewery over the same-named house beer', async () => {
    const search = fakeSearch(() => [
      { bid: 215285, beer_name: 'Lobkowicz Premium ležák', brewery_name: 'Pivovary Lobkowicz', style: 'Pilsner - Czech / Bohemian', abv: 4.7, global_rating: 3.4 },
      { bid: 301434, beer_name: 'Rychtář Premium', brewery_name: 'Pivovar Rychtář', style: 'Pilsner - Czech / Bohemian', abv: 5.0, global_rating: 3.5 },
      { bid: 897066, beer_name: 'Lobkowicz Premium Černý', brewery_name: 'Pivovary Lobkowicz', style: 'Lager - Tmavé (Czech Dark)', abv: 4.7, global_rating: 3.3 },
    ]);
    const out = await lookupBeer({ brewery: 'Pivovar Lobkowicz Brewery', name: 'Rychtář Premium 12°', abv: 5.0, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(301434);
  });

  test('the widened gate does not let a Rychtář row take a Lobkowicz beer', async () => {
    const search = fakeSearch(() => [
      { bid: 215285, beer_name: 'Lobkowicz Premium ležák', brewery_name: 'Pivovary Lobkowicz', style: 'Pilsner - Czech / Bohemian', abv: 4.7, global_rating: 3.4 },
      { bid: 301434, beer_name: 'Rychtář Premium', brewery_name: 'Pivovar Rychtář', style: 'Pilsner - Czech / Bohemian', abv: 5.0, global_rating: 3.5 },
    ]);
    // No ABV on purpose: the name stage alone must discriminate.
    const out = await lookupBeer({ brewery: 'Pivovar Rychtář', name: 'Premium', search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(301434);
  });

  test('34371: bare-town shop label reaches the full brewery name', async () => {
    const search = fakeSearch(() => [
      { bid: 1036654, beer_name: 'Pszeniczne Cieszyńskie', brewery_name: 'Arcyksiążęcy Browar Zamkowy Cieszyn', style: 'Wheat Beer - Hefeweizen', abv: 5.4, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Cieszyn Brewery', name: 'Pszeniczne 12,5°', abv: 5.4, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1036654);
  });

  test('34352: series-as-brewery reaches Mad Brew, not the other tomato goses', async () => {
    const search = fakeSearch(() => [
      { bid: 6819716, beer_name: 'Tomatol Wasabi', brewery_name: 'Mad Brew', style: 'Sour - Tomato / Vegetable Gose', abv: 3.8, global_rating: 3.6 },
      { bid: 6689682, beer_name: 'KOTOMATO WASABI TOMATO GOSE', brewery_name: 'Rebrew', style: 'Sour - Tomato / Vegetable Gose', abv: 5, global_rating: 3.5 },
      { bid: 5970182, beer_name: 'WASABI TOMATO GOSE', brewery_name: 'LiS Brew', style: 'Sour - Tomato / Vegetable Gose', abv: 6, global_rating: 3.4 },
    ]);
    const out = await lookupBeer({ brewery: 'Tomatol', name: 'Wasabi', abv: 3.8, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6819716);
  });

  describe('#409 order-independent scored candidate selection', () => {
    const nearCandidates = (): SearchResult[] => [
      { bid: 6648348, beer_name: 'Tomatøl:BULDAK BULGOGI', brewery_name: 'Mad Brew', style: 'Sour - Tomato / Vegetable Gose', abv: 4.2, global_rating: 3.6 },
      { bid: 6708599, beer_name: 'Tomatol: Bulgogi Sriracha', brewery_name: 'Mad Brew', style: 'Sour - Tomato / Vegetable Gose', abv: 4.2, global_rating: 3.5 },
    ];
    // The full strings score above the Stage 2b threshold, while alpha ↔ beta is
    // below near-name token coverage, so these candidates exercise fuzzy matching.
    const fuzzyCandidates = (): SearchResult[] => [
      { bid: 7101, beer_name: 'Extraordinary Magnificent Beta', brewery_name: 'Example Brewery', style: 'Fruit Beer', abv: 5, global_rating: 3.6 },
      { bid: 7102, beer_name: 'Extraordinary Magnificent Beta', brewery_name: 'Example Brewery', style: 'Fruit Beer', abv: 5, global_rating: 3.5 },
    ];

    async function outcomesForBothOrders(
      brewery: string,
      name: string,
      abv: number,
      candidates: SearchResult[],
    ) {
      return Promise.all([
        lookupBeer({ brewery, name, abv, search: fakeSearch(() => candidates) }),
        lookupBeer({ brewery, name, abv, search: fakeSearch(() => [...candidates].reverse()) }),
      ]);
    }

    test('near-name: missing popularity leaves an exact top-score tie unresolved in either order', async () => {
      const outcomes = await outcomesForBothOrders('Tomatol', 'Bulgogi', 3.8, nearCandidates());

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['not_found', 'not_found']);
    });

    test('near-name: an unresolved tie stops before a later collaboration part can match', async () => {
      let callCount = 0;
      const out = await lookupBeer({
        brewery: 'Mad Brew / Other Brewery',
        name: 'Bulgogi',
        abv: 4.2,
        search: fakeSearch(() => {
          callCount += 1;
          if (callCount === 1) return nearCandidates();
          return [{
            bid: 7100,
            beer_name: 'Bulgogi',
            brewery_name: 'Other Brewery',
            style: 'Fruit Beer',
            abv: 4.2,
            global_rating: 3.7,
          }];
        }),
      });

      expect(out.kind).toBe('not_found');
      expect(callCount).toBe(1);
    });

    test('near-name: popularity dominance selects the same compatible leader in either order', async () => {
      const candidates = nearCandidates();
      candidates[0].rating_count = 1_000;
      candidates[1].rating_count = 10_000;

      const outcomes = await outcomesForBothOrders('Tomatol', 'Bulgogi', 4.2, candidates);

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['matched', 'matched']);
      expect(outcomes.map((outcome) => outcome.kind === 'matched' ? outcome.result.bid : null))
        .toEqual([6708599, 6708599]);
    });

    test('partial popularity evidence cannot manufacture dominance in either scored stage', async () => {
      const near = nearCandidates();
      near[0].rating_count = 10_000;
      const fuzzy = fuzzyCandidates();
      fuzzy[0].rating_count = 10_000;

      const [nearOut, fuzzyOut] = await Promise.all([
        lookupBeer({
          brewery: 'Tomatol',
          name: 'Bulgogi',
          abv: 4.2,
          search: fakeSearch(() => near),
        }),
        lookupBeer({
          brewery: 'Example Brewery',
          name: 'Extraordinary Magnificent Alpha',
          abv: 5,
          search: fakeSearch(() => fuzzy),
        }),
      ]);

      expect([nearOut.kind, fuzzyOut.kind]).toEqual(['not_found', 'not_found']);
    });

    test('near-name: a contradicting popularity leader does not promote an ABV-compatible runner-up', async () => {
      const candidates = nearCandidates();
      candidates[0] = { ...candidates[0], abv: 9, rating_count: 10_000 };
      candidates[1] = { ...candidates[1], abv: 3.8, rating_count: 1_000 };

      const outcomes = await outcomesForBothOrders('Tomatol', 'Bulgogi', 3.8, candidates);

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['not_found', 'not_found']);
    });

    test('near-name: one distinct top candidate keeps matching despite an ABV contradiction', async () => {
      const [candidate] = nearCandidates();
      const lowerScored = {
        ...candidate,
        bid: 6708600,
        beer_name: 'Tomatol: Bulgogi Sriracha Extra',
      };
      const out = await lookupBeer({
        brewery: 'Tomatol',
        name: 'Bulgogi',
        abv: 3.8,
        search: fakeSearch(() => [lowerScored, candidate, { ...candidate }]),
      });

      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6648348);
    });

    test('fuzzy: missing popularity leaves an exact top-score tie unresolved in either order', async () => {
      const outcomes = await outcomesForBothOrders(
        'Example Brewery',
        'Extraordinary Magnificent Alpha',
        5,
        fuzzyCandidates(),
      );

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['not_found', 'not_found']);
    });

    test('fuzzy: an unresolved tie stops before a later collaboration part can match', async () => {
      let callCount = 0;
      const out = await lookupBeer({
        brewery: 'Example Brewery / Other Brewery',
        name: 'Extraordinary Magnificent Alpha',
        abv: 5,
        search: fakeSearch(() => {
          callCount += 1;
          if (callCount === 1) return fuzzyCandidates();
          return [{
            bid: 7200,
            beer_name: 'Extraordinary Magnificent Alpha',
            brewery_name: 'Other Brewery',
            style: 'Fruit Beer',
            abv: 5,
            global_rating: 3.7,
          }];
        }),
      });

      expect(out.kind).toBe('not_found');
      expect(callCount).toBe(1);
    });

    test('fuzzy: popularity dominance selects the same compatible leader in either order', async () => {
      const candidates = fuzzyCandidates();
      candidates[0].rating_count = 1_000;
      candidates[1].rating_count = 10_000;

      const outcomes = await outcomesForBothOrders(
        'Example Brewery',
        'Extraordinary Magnificent Alpha',
        5,
        candidates,
      );

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['matched', 'matched']);
      expect(outcomes.map((outcome) => outcome.kind === 'matched' ? outcome.result.bid : null))
        .toEqual([7102, 7102]);
    });

    test('fuzzy: a contradicting popularity leader does not promote an ABV-compatible runner-up', async () => {
      const candidates = fuzzyCandidates();
      candidates[0] = { ...candidates[0], abv: 9, rating_count: 10_000 };
      candidates[1] = { ...candidates[1], abv: 5, rating_count: 1_000 };

      const outcomes = await outcomesForBothOrders(
        'Example Brewery',
        'Extraordinary Magnificent Alpha',
        5,
        candidates,
      );

      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['not_found', 'not_found']);
    });

    test('fuzzy: one distinct top candidate keeps matching despite an ABV contradiction', async () => {
      const [lowerScored] = fuzzyCandidates();
      const candidate = {
        ...lowerScored,
        bid: 7103,
        beer_name: 'Extraordinary Magnificent Kappa',
      };
      const out = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Extraordinary Magnificent Alpha',
        abv: 7,
        search: fakeSearch(() => [lowerScored, candidate, { ...candidate }]),
      });

      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(7103);
    });
  });
});

describe('#427 upstream identity evidence', () => {
  test('identity alias: a complete collaboration label admits Dżemer', async () => {
    const search = fakeSearch(() => [
      { bid: 6603979, beer_name: 'Dżemer', brewery_name: 'Sadyba', style: 'Fruit Beer', abv: 5, global_rating: 3.7,
        alias_alt: ['Sadyba Dżemer', 'Magic Road Dżemer'] },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Dżemer', abv: 5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6603979);
  });

  test('identity alias: a brewery repeated in the shop name is not duplicated', async () => {
    const search = fakeSearch(() => [
      { bid: 6603979, beer_name: 'Dżemer', brewery_name: 'Sadyba', style: 'Fruit Beer', abv: 5, global_rating: 3.7,
        alias_alt: ['Sadyba Dżemer', 'Magic Road Dżemer'] },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Magic Road Dżemer', abv: 5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6603979);
  });

  test('identity alias: a bare beer alias cannot bypass the brewery gate', async () => {
    const search = fakeSearch(() => [
      { bid: 6603979, beer_name: 'Dżemer', brewery_name: 'Sadyba', style: 'Fruit Beer', abv: 5, global_rating: 3.7,
        alias_alt: ['Dżemer'] },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Dżemer', abv: 5, search });

    expect(out.kind).toBe('not_found');
  });

  test('identity alias: a canonical brewery match keeps precedence over rescue evidence', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Dżemer', brewery_name: 'Magic Road', style: 'Fruit Beer', abv: 5, global_rating: 3.8 },
      { bid: 2, beer_name: 'Dżemer', brewery_name: 'Sadyba', style: 'Fruit Beer', abv: 5, global_rating: 3.7,
        alias_alt: ['Magic Road Dżemer'] },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Dżemer', abv: 5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1);
  });

  test('#465 identity alias: bare brewery brand does not admit an unrelated beer when name is empty', async () => {
    const search = fakeSearch(() => [
      {
        bid: 999999,
        beer_name: 'Random Beer',
        brewery_name: 'Other Brewery',
        style: 'IPA',
        abv: 5,
        global_rating: 3.5,
        alias_alt: ['Magic Road'],
      },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road', name: '', abv: 5, search });

    expect(out.kind).toBe('not_found');
  });

  test('#501 identity alias: matches candidate when alias_alt has leading brewery noise', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6622277,
        beer_name: 'Hommage aux Cent Ponts',
        brewery_name: 'Fauve',
        style: 'IPA - Imperial / Double New England / Hazy',
        abv: 7.5,
        global_rating: 3.96,
        alias_alt: ['Browar Stu Mostów Hommage Aux Cent Ponts'],
      },
    ]);

    const out = await lookupBeer({ brewery: 'Stu Mostów Brewery', name: 'Hommage aux Cent Ponts', abv: 7.5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6622277);
  });

  test('#401 identity alias: empty-brewery collab name matches candidate alias_alt', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6588490,
        beer_name: 'House of New Orleans',
        brewery_name: 'Dutch Bargain',
        style: 'Stout - Imperial / Double',
        abv: 13,
        global_rating: 4.1,
        alias_alt: ['Brouwerij LOST House of New Orleans'],
      },
    ]);

    const out = await lookupBeer({ brewery: '', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: null, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6588490);
  });

  test('identity alias: non-collab beer name never matches candidate alias_alt with different brewery', async () => {
    const search = fakeSearch(() => [
      {
        bid: 999999,
        beer_name: 'Unrelated Beer',
        brewery_name: 'Other Brewery',
        style: 'IPA',
        abv: 6.0,
        global_rating: 4.0,
        alias_alt: ['Totally Different Beer'],
      },
    ]);

    const out = await lookupBeer({ brewery: 'Magic Road Brewery', name: 'Totally Different Beer', abv: 6.0, search });
    expect(out.kind).toBe('not_found');
  });

  test('identity alias: collab side never matches candidate alias_alt with unrelated brewery without brewery corroboration', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6588490,
        beer_name: 'House of New Orleans',
        brewery_name: 'Some Other Brewer',
        style: 'Stout - Imperial / Double',
        abv: 13,
        global_rating: 4.1,
        alias_alt: ['Brouwerij LOST House of New Orleans'],
      },
    ]);

    const out = await lookupBeer({ brewery: 'Dutch Bargain', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: 13, search });
    expect(out.kind).toBe('not_found');
  });

  test('identity alias: empty-brewery collab rejects candidate from unrelated brewery', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6588490,
        beer_name: 'House of New Orleans',
        brewery_name: 'Unrelated Brewery',
        style: 'Stout - Imperial / Double',
        abv: 13,
        global_rating: 4.1,
        alias_alt: ['Brouwerij LOST House of New Orleans'],
      },
    ]);

    const out = await lookupBeer({ brewery: '', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: 13, search });
    expect(out.kind).toBe('not_found');
  });

  test('identity alias: collab in beer name matches candidate from input brewery', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6588490,
        beer_name: 'House of New Orleans',
        brewery_name: 'Dutch Bargain',
        style: 'Stout - Imperial / Double',
        abv: 13,
        global_rating: 4.1,
        alias_alt: ['Brouwerij LOST House of New Orleans'],
      },
    ]);

    const out = await lookupBeer({ brewery: 'Dutch Bargain', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: 13, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6588490);
  });

  test('fuzzyTargets: unspaced ampersand in beer name (Salt&Vinegar) is never split into separate targets (#671)', async () => {
    const search = fakeSearch(() => [
      {
        bid: 12345,
        beer_name: 'Salt',
        brewery_name: 'Other Brewery',
        style: 'Gose',
        abv: 4.5,
        global_rating: 3.5,
      },
    ]);

    const out = await lookupBeer({ brewery: '', name: 'Salt&Vinegar', abv: 4.5, search });
    expect(out.kind).toBe('not_found');
  });

  test('identity alias: empty-brewery collab rejects candidate whose alias_alt is only the candidate brewery brand', async () => {
    const search = fakeSearch(() => [
      {
        bid: 123456,
        beer_name: 'Random IPA',
        brewery_name: 'Dutch Bargain',
        style: 'IPA',
        abv: 6.0,
        global_rating: 3.8,
        alias_alt: ['Dutch Bargain'],
      },
    ]);

    const out = await lookupBeer({ brewery: '', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: null, search });
    expect(out.kind).toBe('not_found');
  });

  test('identity alias: empty-brewery collab rejects candidate whose brewery name only matches words in the beer title', async () => {
    const search = fakeSearch(() => [
      {
        bid: 123457,
        beer_name: 'Some Beer',
        brewery_name: 'House Brewing',
        style: 'Stout',
        abv: 13,
        global_rating: 4.0,
        alias_alt: ['Brouwerij LOST House of New Orleans'],
      },
    ]);

    const out = await lookupBeer({ brewery: '', name: 'Dutch Bargain/Brouwerij LOST House of New Orleans', abv: null, search });
    expect(out.kind).toBe('not_found');
  });

  test('native brewery alias: Carlsberg ownership admits the unique Okocim beer', async () => {
    const search = fakeSearch(() => [
      { bid: 9055, beer_name: 'Okocim Jasne Okocimskie / Jasne Pełne', brewery_name: 'Browar Okocim', style: 'Pilsner', abv: 5, global_rating: 3.1,
        brewery_alias: ['Carlsberg Polska'], alias_alt: ['Okocim Jasne Pełne'] },
      { bid: 1768290, beer_name: 'Okocim Jasne Pełne 3,4%', brewery_name: 'Browar Okocim', style: 'Lager', abv: 3.4, global_rating: 2.7,
        brewery_alias: ['Carlsberg Polska'] },
      { bid: 4555473, beer_name: 'Okocim Jasne Lekkie', brewery_name: 'Browar Okocim', style: 'Lager', abv: 3.5, global_rating: 0,
        brewery_alias: ['Carlsberg Polska'] },
    ]);

    const out = await lookupBeer({ brewery: 'Carlsberg Brewery', name: 'okocim jasne', abv: 5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(9055);
  });

  test('native brewery alias: Stu Mostów admits the unique WRCLW beer', async () => {
    const search = fakeSearch(() => [
      { bid: 1741395, beer_name: 'WRCLW Schöps', brewery_name: 'WRCLW', style: 'Wheat Beer', abv: 5, global_rating: 3.4,
        brewery_alias: ['Browar Stu Mostów', 'Stu Mostów'] },
    ]);

    const out = await lookupBeer({ brewery: 'Stu Mostów Brewery', name: 'WRCLW Schöps', abv: 4.8, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1741395);
  });

  test('style-family veto: a sole native-alias candidate of another family is rejected (#1064)', async () => {
    const porter = { bid: 2, beer_name: 'WRCLW Baltic Porter Nitro', brewery_name: 'WRCLW', style: 'Porter - Baltic', abv: 9,
      global_rating: 3.9, brewery_alias: ['Browar Stu Mostów', 'Stu Mostów'] };
    const search = fakeSearch(() => [porter]);

    const out = await lookupBeer({ brewery: 'Stu Mostów Brewery', name: 'WRCLW Pils 12,5°', abv: null, search });

    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates.map((c) => c.bid)).toEqual([2]);
  });

  test('style-family veto: a sole candidate of another family is rejected (#1064)', async () => {
    const search = fakeSearch(() => [
      { bid: 3, beer_name: 'Katowickie Weizen', brewery_name: 'Browar Katowice', style: 'Wheat Beer - Hefeweizen', abv: 5, global_rating: 3.5 },
    ]);

    const out = await lookupBeer({ brewery: 'Browar Katowice', name: 'Katowickie Pils 12°', abv: null, search });

    expect(out.kind).toBe('not_found');
  });

  const katowickieBeside = (otherName: string) => fakeSearch(() => [
    { bid: 3, beer_name: 'Katowickie Weizen', brewery_name: 'Browar Katowice', style: 'Wheat Beer - Hefeweizen', abv: 5, global_rating: 3.5 },
    { bid: 5, beer_name: otherName, brewery_name: 'Browar Katowice', style: 'Lager', abv: 5, global_rating: 3.4 },
  ]);

  test('style-family veto: beside a vetoed Weizen, the style-less brand beer is not taken (#1064)', async () => {
    const out = await lookupBeer({ brewery: 'Browar Katowice', name: 'Katowickie Pils 12°', abv: null, search: katowickieBeside('Katowickie') });

    expect(out.kind).toBe('not_found');
  });

  test('style-family veto: beside a vetoed Weizen, the same-family beer is taken (#1064)', async () => {
    const out = await lookupBeer({ brewery: 'Browar Katowice', name: 'Katowickie Pils 12°', abv: null, search: katowickieBeside('Katowickie Pils') });

    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5);
  });

  test('style-family veto: the same family still matches (#1064)', async () => {
    const search = fakeSearch(() => [
      { bid: 4, beer_name: 'Katowickie Pils', brewery_name: 'Browar Katowice', style: 'Pilsner - German', abv: 5, global_rating: 3.5 },
    ]);

    const out = await lookupBeer({ brewery: 'Browar Katowice', name: 'Katowickie Pils 12°', abv: null, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(4);
  });

  test('native brewery alias: a sole candidate with contradictory ABV is rejected', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Okocim Jasne', brewery_name: 'Browar Okocim', style: 'Lager', abv: 9, global_rating: 3,
        brewery_alias: ['Carlsberg Polska'] },
    ]);

    const out = await lookupBeer({ brewery: 'Carlsberg Brewery', name: 'Okocim Jasne', abv: 5, search });

    expect(out.kind).toBe('not_found');
  });

  test('native brewery alias: structured evidence still applies when the canonical label is only relaxed-contained', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Okocim Jasne Pełne', brewery_name: 'Group Carlsberg Holdings', style: 'Lager', abv: 5, global_rating: 3,
        brewery_alias: ['Carlsberg Polska'] },
    ]);

    const out = await lookupBeer({ brewery: 'Carlsberg Brewery', name: 'Okocim Jasne', abv: 5, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1);
  });

  test.each([false, true])('native brewery alias: ambiguous PLATAN stays unresolved (reversed=%s)', async (reversed) => {
    const candidates: SearchResult[] = [
      { bid: 1, beer_name: 'Platan Jedenáctka', brewery_name: 'Pivovar Protivín', style: 'Pilsner', abv: 4.6, global_rating: 3.2,
        brewery_alias: ['Pivovary Lobkowicz'] },
      { bid: 2, beer_name: 'Platan Granát', brewery_name: 'Pivovar Protivín', style: 'Lager', abv: 4.6, global_rating: 3.2,
        brewery_alias: ['Pivovary Lobkowicz'] },
    ];
    const search = fakeSearch(() => reversed ? [...candidates].reverse() : candidates);

    const out = await lookupBeer({ brewery: 'Lobkowicz Brewery', name: 'PLATAN', abv: 4.6, search });

    expect(out.kind).toBe('not_found');
  });

  test.each([
    ['Ruby', 5944, [
      { bid: 5944, beer_name: 'Leffe Ruby', brewery_name: 'Abbaye de Leffe', style: 'Fruit Beer', abv: 5, global_rating: 3.3 },
      { bid: 4264020, beer_name: 'Leffe Ruby 0,0%', brewery_name: 'Abbaye de Leffe', style: 'Non-Alcoholic', abv: 0, global_rating: 2.8,
        alias_alt: ['Leffe Ruby 0% Alc.'] },
    ]],
    ['Blonde', 5940, [
      { bid: 5940, beer_name: 'Leffe Blonde / Blond', brewery_name: 'Abbaye de Leffe', style: 'Belgian Blonde', abv: 6.6, global_rating: 3.5 },
      { bid: 5943, beer_name: 'Leffe Triple / Tripel', brewery_name: 'Abbaye de Leffe', style: 'Belgian Tripel', abv: 8.5, global_rating: 3.6,
        alias_alt: ['leffe triple blonde'] },
      { bid: 2948556, beer_name: 'Leffe Blonde / Blond 0,0%', brewery_name: 'Abbaye de Leffe', style: 'Non-Alcoholic', abv: 0, global_rating: 2.8 },
    ]],
  ] satisfies Array<[string, number, SearchResult[]]>)('brand remainder: Leffe / %s matches the exact branded beer name', async (name, bid, candidates) => {
    const search = fakeSearch(() => candidates);

    const out = await lookupBeer({ brewery: 'Leffe', name, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(bid);
  });

  test('brand remainder: CRAFT is removed from the complete candidate beer name', async () => {
    const search = fakeSearch(() => [
      { bid: 6518418, beer_name: 'Craft Star - Double Stout', brewery_name: 'Mad Brew', style: 'Stout', abv: 8.4, global_rating: 3.5 },
    ]);

    const out = await lookupBeer({ brewery: 'CRAFT', name: 'STAR Double Stout', abv: 6, search });

    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6518418);
  });

  test('brand remainder: a fuzzy remainder is rejected', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Leffe Ruby Cherry', brewery_name: 'Abbaye de Leffe', style: 'Belgian Ale', abv: 5, global_rating: 3.3 },
    ]);

    const out = await lookupBeer({ brewery: 'Leffe', name: 'Ruby', search });

    expect(out.kind).toBe('not_found');
  });

  test('brand remainder: an ampersand flavour suffix is part of the name, not an alternate label', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Leffe Ruby & Cherry', brewery_name: 'Abbaye de Leffe', style: 'Fruit Beer', abv: 5, global_rating: 3.3 },
    ]);

    const out = await lookupBeer({ brewery: 'Leffe', name: 'Ruby', search });

    expect(out.kind).toBe('not_found');
  });

  test('brand remainder: two exact candidates without unique ABV evidence stay unresolved', async () => {
    const search = fakeSearch(() => [
      { bid: 1, beer_name: 'Leffe Ruby', brewery_name: 'Abbaye de Leffe', style: 'Belgian Ale', abv: 5, global_rating: 3.3 },
      { bid: 2, beer_name: 'Leffe Ruby', brewery_name: 'Abbaye de Leffe', style: 'Fruit Beer', abv: 5, global_rating: 3.1 },
    ]);

    const out = await lookupBeer({ brewery: 'Leffe', name: 'Ruby', search });

    expect(out.kind).toBe('not_found');
  });
});

describe('lookupBeer — name identity floor (#505)', () => {
  test('matched: a bare style-word candidate is reachable', async () => {
    const search = fakeSearch(() => [
      { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Hefeweizen', abv: 4.8, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Primator Brewery', name: 'Weizenbier', abv: 4.8, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(30947);
  });

  test('matched: the digit that IS the name beats the ABV coincidence', async () => {
    // The shop says 5.0, which points at 1664 Blanc. The name says 1664.
    const search = fakeSearch(() => [
      { bid: 5939, beer_name: '1664', brewery_name: 'Brasseries Kronenbourg', style: 'Lager', abv: 5.5, global_rating: 3.4 },
      { bid: 5999, beer_name: '1664 Blanc', brewery_name: 'Brasseries Kronenbourg', style: 'Witbier', abv: 5, global_rating: 3.6 },
    ]);
    const out = await lookupBeer({ brewery: 'Kronenbourg Brewery', name: 'Kronenbourg 1664', abv: 5, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5939);
  });

  test('BOTH sides must apply the rule: input-only would break this row', async () => {
    // Guards the measured regression: with the rule on the input side only, the target
    // becomes "weizen" while the candidate stays "", and this row stops matching.
    const search = fakeSearch(() => [
      { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Hefeweizen', abv: 4.8, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Primator Brewery', name: 'Primator Weizen', abv: 4.8, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(30947);
  });

  test('not_found: restored evidence never fuzzy-reaches a different beer', async () => {
    // "IPA" must not become "IPALIT".
    const search = fakeSearch(() => [
      { bid: 4463769, beer_name: 'IPALIT (ИПАЛИТ)', brewery_name: 'Augustine (Августин)', style: 'IPA', abv: 7.5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Августин', name: 'IPA', abv: 7, search });
    expect(out.kind).toBe('not_found');
  });

  test('not_found: a bare brand plus a style word stays an honest orphan', async () => {
    // "Tyskie Lager" carries no identity beyond the brand; guessing is worse than refusing.
    const search = fakeSearch(() => [
      { bid: 5334255, beer_name: 'Tyskie Sport Lager', brewery_name: 'Tyskie Browary Książęce', style: 'Lager', abv: 4.6, global_rating: 3.2 },
      { bid: 5099975, beer_name: 'Książęce Lager', brewery_name: 'Tyskie Browary Książęce', style: 'Lager', abv: 5, global_rating: 3.3 },
    ]);
    const out = await lookupBeer({ brewery: 'Tyskie Brewery', name: 'Tyskie Lager', abv: 4.6, search });
    expect(out.kind).toBe('not_found');
  });

  test('unchanged: a name the filter leaves intact still matches as before', async () => {
    const search = fakeSearch(() => [
      { bid: 6620595, beer_name: 'Buzdygan Rozkoszy', brewery_name: 'Harpagan Craft Beer', style: 'IPA', abv: 5, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: 'Harpagan', name: 'Buzdygan Rozkoszy IPA', abv: 5, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6620595);
  });

  test('not_found: the identity-alias rescue refuses an ABV contradiction on restored evidence', async () => {
    // "Lambic Boon" restores to "lambic"; the rescue must not hand back a 7% beer for a 4% tap.
    // The alias "boon lambic" (brewery + name) is the identity path that opens the identityHits pool.
    const search = fakeSearch(() => [
      { bid: 756972, beer_name: 'Unblended Oude Lambiek', brewery_name: 'Brouwerij Boon',
        style: 'Lambic - Traditional', abv: 7, global_rating: 3.7,
        brewery_alias: ['boon brewery', 'frank boon'],
        alias_alt: ['lambic', 'lambik', 'boon lambic', 'unblended lambic'],
        rating_count: 5000 },
    ]);
    const out = await lookupBeer({ brewery: 'Brouwerij Boon Brewery', name: 'Lambic Boon', abv: 4, search });
    expect(out.kind).toBe('not_found');
  });

  test('matched: the identity-alias rescue accepts when ABV agrees on restored evidence', async () => {
    // When ABV matches, the identity-alias rescue correctly accepts the candidate.
    const search = fakeSearch(() => [
      { bid: 756972, beer_name: 'Unblended Oude Lambiek', brewery_name: 'Brouwerij Boon',
        style: 'Lambic - Traditional', abv: 7, global_rating: 3.7,
        brewery_alias: ['boon brewery', 'frank boon'],
        alias_alt: ['lambic', 'lambik', 'boon lambic', 'unblended lambic'],
        rating_count: 5000 },
    ]);
    const out = await lookupBeer({ brewery: 'Brouwerij Boon Brewery', name: 'Lambic Boon', abv: 7, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(756972);
  });

  test('not_found: an empty input brewery must not let a restored identity win on no evidence', async () => {
    // brewery="" puts every candidate in the #149 relaxed pool. "IPA" restores to
    // "ipa" with no brewery evidence at all — accepting it here would match an
    // arbitrary brewery's IPA, exactly the wrong-link family this branch exists
    // to prevent (measured live on PR #507's review).
    const search = fakeSearch(() => [
      { bid: 111, beer_name: 'IPA', brewery_name: 'Some Brewery', style: 'IPA', abv: 6, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({ brewery: '', name: 'IPA', abv: 6, search });
    expect(out.kind).toBe('not_found');
  });

  test('matched: candidate-side identity strips the candidate\'s own embedded brewery', async () => {
    // Unknown-brewery input (#149 relaxed path) against a candidate that bakes its
    // own brewery into the title. A single-token name keeps nameKeys() too weak to
    // resolve this at Stage 2a, so the match can only land via the identity-aware
    // relaxedExact branch that reads the candidate through candIdentValue (brewery
    // stripped), not raw normalizeName(r.beer_name) (brewery still attached).
    const search = fakeSearch(() => [
      { bid: 42001, beer_name: 'Pinta Atak', brewery_name: 'Pinta', style: 'IPA', abv: 6.2, global_rating: 3.6 },
    ]);
    const out = await lookupBeer({ brewery: '', name: 'Atak', abv: 6.2, search });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(42001);
  });

  describe('#613 collab-token boundary rescue', () => {
    const candidates: SearchResult[] = [
      {
        bid: 5989079,
        beer_name: 'Birthday Cookie: Multi Qlti 2024',
        brewery_name: 'Funky Fluid',
        style: 'Stout - Imperial / Double Pastry',
        abv: 13,
        global_rating: 4.08,
        brewery_alias: ['Browar Funky Fluid'],
        alias_alt: [],
        rating_count: 131,
      },
      {
        bid: 6852067,
        beer_name: 'Birthday Cookie: Multi Qlti 2026',
        brewery_name: 'Funky Fluid',
        style: 'Stout - Imperial / Double Pastry',
        abv: 13,
        global_rating: 0,
        brewery_alias: ['Browar Funky Fluid'],
        alias_alt: [],
        rating_count: 0,
      },
      {
        bid: 5526331,
        beer_name: 'Birthday Cookie: Multi Qlti (2023)',
        brewery_name: 'Funky Fluid',
        style: 'Stout - Imperial / Double Pastry',
        abv: 12,
        global_rating: 4.29273,
        brewery_alias: ['Browar Funky Fluid'],
        alias_alt: [],
        rating_count: 110,
      },
    ];

    test.each([false, true])(
      'resolves the recorded 2026 row independently of result order (reversed=%s)',
      async (reversed) => {
        const results = reversed ? [...candidates].reverse() : candidates;
        const out = await lookupBeer({
          brewery: 'Funky Fluid X MultiQlti Brewery',
          name: 'Birthday Cookie MultiQlti 2026 36°',
          abv: 13,
          search: fakeSearch(() => results),
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(6852067);
      },
    );

    test('refuses boundary-equivalent candidates from the wrong year', async () => {
      const out = await lookupBeer({
        brewery: 'Funky Fluid X MultiQlti Brewery',
        name: 'Birthday Cookie MultiQlti 2026 36°',
        abv: 13,
        search: fakeSearch(() => candidates.filter((candidate) => candidate.bid !== 6852067)),
      });
      expect(out.kind).toBe('not_found');
    });

    // #636: a competitor of ANOTHER year no longer competes — the digit filter drops it before any stage, and the
    // right-year candidate alone was always accepted (a lone candidate matches on main too). Each guard below is
    // therefore tested against a competitor the digit filter keeps, chosen so that disabling exactly that guard turns
    // the test green-to-red (mutation-checked when #636 was written).
    const sameYearRival = { ...candidates[1], bid: 6852099, abv: 10, global_rating: 3.9, rating_count: 40 };
    const undatedRival = { ...sameYearRival, beer_name: 'Birthday Cookie: Multi Qlti', abv: 13 };

    test.each([
      {
        label: 'missing input year',
        inputName: 'Birthday Cookie MultiQlti 36°',
        candidateName: 'Birthday Cookie: Multi Qlti 2026',
        competitor: candidates[0],
      },
      {
        label: 'missing candidate year',
        inputName: 'Birthday Cookie MultiQlti 2026 36°',
        candidateName: 'Birthday Cookie: Multi Qlti',
        competitor: { ...undatedRival, abv: 10 },
      },
    ])('refuses $label', async ({ inputName, candidateName, competitor }) => {
      const target = { ...candidates[1], beer_name: candidateName };
      const out = await lookupBeer({
        brewery: 'Funky Fluid X MultiQlti Brewery',
        name: inputName,
        abv: 13,
        search: fakeSearch(() => [target, competitor]),
      });
      expect(out.kind).toBe('not_found');
    });

    test.each([
      // #985: same-tier 2026 drops undatedRival (`year-fallback`), so use sameYearRival to keep the Stage 2a.5 tie.
      { label: 'missing input ABV', inputAbv: null, candidateAbv: 13, competitor: sameYearRival },
      { label: 'missing candidate ABV', inputAbv: 13, candidateAbv: null, competitor: sameYearRival },
      { label: 'contradictory ABV', inputAbv: 13, candidateAbv: 12.5, competitor: undatedRival },
    ])('refuses $label', async ({ inputAbv, candidateAbv, competitor }) => {
      const target = { ...candidates[1], abv: candidateAbv };
      const out = await lookupBeer({
        brewery: 'Funky Fluid X MultiQlti Brewery',
        name: 'Birthday Cookie MultiQlti 2026 36°',
        abv: inputAbv,
        search: fakeSearch(() => [target, competitor]),
      });
      expect(out.kind).toBe('not_found');
    });

    test('does not ignore the same token boundary outside a collab participant', async () => {
      const out = await lookupBeer({
        brewery: 'Funky Fluid',
        name: 'Birthday Cookie MultiQlti 2026 36°',
        abv: 13,
        search: fakeSearch(() => [candidates[1], sameYearRival]),
      });
      expect(out.kind).toBe('not_found');
    });

    test('does not forgive a different one-letter token elsewhere in the name', async () => {
      const target = { ...candidates[1], beer_name: 'B Birthday Cookie: Multi Qlti 2026' };
      const out = await lookupBeer({
        brewery: 'Funky Fluid X MultiQlti Brewery',
        name: 'A Birthday Cookie MultiQlti 2026 36°',
        abv: 13,
        search: fakeSearch(() => [target, { ...sameYearRival, beer_name: 'B Birthday Cookie: Multi Qlti 2026' }]),
      });
      expect(out.kind).toBe('not_found');
    });

    test('refuses two distinct bids with the same repaired name, year, and ABV', async () => {
      const duplicate = { ...candidates[1], bid: 7000000 };
      const out = await lookupBeer({
        brewery: 'Funky Fluid X MultiQlti Brewery',
        name: 'Birthday Cookie MultiQlti 2026 36°',
        abv: 13,
        search: fakeSearch(() => [candidates[1], duplicate, candidates[0]]),
      });
      expect(out.kind).toBe('not_found');
    });
  });
});

describe('#353 zero-hit descriptor and packaging retry with guards', () => {
  test.each([
    ['Kraken IPA', 'not_found'],
    ['Kraken Imperial Stout', 'matched'],
  ])('style-family veto reads the original name across the retry: %s → %s (#1064)', async (candName, kind) => {
    const search: BeerSearch = {
      search: async (query: string) => (query.includes('Stout') ? [] : [{
        bid: 9100, beer_name: candName, brewery_name: 'Browar Kraken', style: null, abv: 7, global_rating: 3.8,
      }]),
    };

    const out = await lookupBeer({ brewery: 'Browar Kraken', name: 'Kraken Stout', search });

    expect(out.kind).toBe(kind);
  });

  test('rescues trailing style descriptors when primary search zeroes (#590 Mazák)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (query.includes('West Coast IPA')) return [];
        if (query.includes('Rainbow of Death')) {
          return [{
            bid: 2852216,
            beer_name: 'Rainbow of Death',
            brewery_name: 'Pivovar Mazák',
            style: 'IPA - American',
            abv: 6.5,
            global_rating: 4.0,
          }];
        }
        return [];
      },
    };

    const out = await lookupBeer({
      brewery: 'Mazák',
      name: '16° Rainbow of Death West Coast IPA',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(2852216);
  });

  test('rescues trailing packaging tokens when primary search zeroes (#388 Mind Haze 473ml)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (query.includes('473ml')) return [];
        if (query.includes('Mind Haze')) {
          return [{
            bid: 2916237,
            beer_name: 'Mind Haze',
            brewery_name: 'Firestone Walker Brewing Company',
            style: 'IPA - New England / Hazy',
            abv: 6.7,
            global_rating: 4.0,
          }];
        }
        return [];
      },
    };

    const out = await lookupBeer({
      brewery: 'Firestone Walker',
      name: 'Mind Haze 473ml',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(2916237);
  });

  test('rescues trailing CAN packaging token (#388 O.J. Blanche CAN)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (query.includes('CAN')) return [];
        if (query.includes('Blanche')) {
          return [{
            bid: 4624110,
            beer_name: 'O.J. Cloudy Wheat Beer / Blanche',
            brewery_name: 'Liquor Zaar',
            style: 'Wheat Beer - Witbier / Blanche',
            abv: 5.0,
            global_rating: 4.0,
          }];
        }
        return [];
      },
    };

    const out = await lookupBeer({
      brewery: 'Liquor Zaar',
      name: 'O.J. Blanche CAN',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(4624110);
  });

  test('alcohol-class guard: non-alcoholic input never matches alcoholic candidate twin (#353 / #33783)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (/bezalkoholowe/i.test(query)) return [];
        return [{
          bid: 1000186,
          beer_name: 'Pan IPAni',
          brewery_name: 'Browar Trzech Kumpli',
          style: 'IPA - White / Wheat',
          abv: 6.0,
          global_rating: 4.0,
        }];
      },
    };

    const out = await lookupBeer({
      brewery: 'Trzech Kumpli',
      name: 'Pan IPAni Bezalkoholowe',
      abv: 0.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('alcohol-class guard accepts non-alcoholic candidate when input has non-alcoholic descriptor (#404)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (/pale\s+ale/i.test(query)) return [];
        return [{
          bid: 5042332,
          beer_name: 'Maz Non-Alcoholic',
          brewery_name: 'Omnipollo',
          style: 'Non-Alcoholic - Pale Ale',
          abv: 0.3,
          global_rating: 4.0,
        }];
      },
    };

    const out = await lookupBeer({
      brewery: 'Omnipollo',
      name: 'Maz Non-Alcoholic Pale Ale',
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5042332);
  });

  test('alcohol-class guard rejects alcoholic twin for space-separated "Non Alcoholic" without input ABV', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (/pale\s+ale/i.test(query)) return [];
        return [{
          bid: 1000,
          beer_name: 'Maz',
          brewery_name: 'Omnipollo',
          style: 'Pale Ale',
          abv: 6.0,
          global_rating: 4.0,
        }];
      },
    };

    const out = await lookupBeer({
      brewery: 'Omnipollo',
      name: 'Maz Non Alcoholic Pale Ale',
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('ABV tolerance guard: descriptor-retry candidate with contradicting ABV is rejected (#353 / #33517)', async () => {
    const search: BeerSearch = {
      search: async (query: string) => {
        if (/niepasteryzowane/i.test(query)) return [];
        return [{
          bid: 9999,
          beer_name: 'Jasne',
          brewery_name: 'Browar Artezan',
          style: 'Lager - Pale',
          abv: 5.0,
          global_rating: 4.0,
        }];
      },
    };

    const out = await lookupBeer({
      brewery: 'Artezan Brewery',
      name: 'Jasne Niepasteryzowane',
      abv: 4.6, // 4.6 vs 5.0 => diff 0.4 > ABV_TOLERANCE 0.3
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('zero-hit only: does not trigger descriptor retry if primary search found candidates', async () => {
    const queriesCalled: string[] = [];
    const search: BeerSearch = {
      search: async (query: string) => {
        queriesCalled.push(query);
        // Returns an unrelated candidate that matcher will reject
        return [{
          bid: 1111,
          beer_name: 'Completely Different Name',
          brewery_name: 'Other Brewery',
          style: 'Stout',
          abv: 10.0,
          global_rating: 4.0,
        }];
      },
    };

    const out = await lookupBeer({
      brewery: 'Mazák',
      name: '16° Rainbow of Death West Coast IPA',
      search,
    });
    expect(out.kind).toBe('not_found');
    // Verify stripped query was NOT called because seenCandidates.length > 0
    expect(queriesCalled.some((q) => q === 'Mazak Rainbow of Death' || q === 'Mazák Rainbow of Death')).toBe(false);
  });
});

describe('#405 Sub-cohort A1: empty input brewery candidate stripping', () => {
  test('matched: empty input brewery strips candidate brewery in exact nameKeys', async () => {
    const search = fakeSearch(() => [
      {
        bid: 5315178,
        beer_name: 'Two Keepers',
        brewery_name: 'Loca Deserta Meadery',
        style: 'Mead - Session / Short',
        abv: 6.5,
        global_rating: 4.0,
      },
    ]);
    const out = await lookupBeer({
      brewery: '',
      name: 'Loca Deserta Meadery Two Keepers',
      abv: 6.5,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5315178);
  });

  test('matched: empty input brewery strips candidate brewery for 1-token beer name', async () => {
    const search = fakeSearch(() => [
      {
        bid: 123456,
        beer_name: 'Five',
        brewery_name: 'Brasserie St-Feuillien',
        style: 'Belgian Blonde',
        abv: 5.0,
        global_rating: 3.6,
      },
    ]);
    const out = await lookupBeer({
      brewery: '',
      name: 'St-Feuillien Five',
      abv: 5.0,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(123456);
  });

  test('not_found: empty input brewery refuses candidate whose brewery is not in name', async () => {
    const search = fakeSearch(() => [
      {
        bid: 999999,
        beer_name: 'Two Keepers',
        brewery_name: 'Unrelated Brewery',
        style: 'Mead',
        abv: 6.5,
        global_rating: 4.0,
      },
    ]);
    const out = await lookupBeer({
      brewery: '',
      name: 'Loca Deserta Meadery Two Keepers',
      abv: 6.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#405 Sub-cohort A3: swapped brewery and beer name', () => {
  test('matched: swapped brewery and name resolve via swappedBrandNameScore', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6757171,
        beer_name: 'PŁYNNE ZŁOTO',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA - Imperial / Double',
        abv: 7.5,
        global_rating: 3.7,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Płynne Złoto Brewery',
      name: 'Dziki Wschód 18,5°',
      abv: 7.5,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6757171);
  });

  test('matched: welded PanIPAni Brewery / Trzech Kumpli resolves via swappedBrandNameScore (#660)', async () => {
    const search = fakeSearch(() => [
      {
        bid: 1000186,
        beer_name: 'Pan IPAni',
        brewery_name: 'Browar Trzech Kumpli',
        style: 'IPA - White / Wheat',
        abv: 6.0,
        global_rating: 3.81,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'PanIPAni Brewery',
      name: 'Trzech Kumpli',
      abv: 6.0,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(1000186);
  });

  test('not_found: swapped resolution refuses incompatible ABV contradiction', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6757171,
        beer_name: 'PŁYNNE ZŁOTO',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA - Imperial / Double',
        abv: 7.5,
        global_rating: 3.7,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Płynne Złoto Brewery',
      name: 'Dziki Wschód 18,5°',
      abv: 4.5, // 3% ABV gap
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('not_found: swapped resolution refuses candidate with null ABV (strict corroboration required)', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6757171,
        beer_name: 'PŁYNNE ZŁOTO',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA - Imperial / Double',
        abv: null,
        global_rating: 3.7,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Płynne Złoto Brewery',
      name: 'Dziki Wschód 18,5°',
      abv: 7.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('not_found: swapped resolution refuses candidate beer with extra unswapped tokens', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6757172,
        beer_name: 'PŁYNNE ZŁOTO IPA',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA',
        abv: 7.5,
        global_rating: 3.7,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Płynne Złoto Brewery',
      name: 'Dziki Wschód',
      abv: 7.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('matched: swapped resolution deduplicates candidate rows with identical bid', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6757171,
        beer_name: 'PŁYNNE ZŁOTO',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA - Imperial / Double',
        abv: 7.5,
        global_rating: 3.7,
      },
      {
        bid: 6757171,
        beer_name: 'PŁYNNE ZŁOTO',
        brewery_name: 'Browar Dziki Wschód',
        style: 'IPA - Imperial / Double',
        abv: 7.5,
        global_rating: 3.7,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Płynne Złoto Brewery',
      name: 'Dziki Wschód 18,5°',
      abv: 7.5,
      search,
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6757171);
  });
});

describe('#636 lookupBeer drops candidates of another number or vintage before any stage', () => {
  const PP = 'Piwne Podziemie / Beer Underground';
  const hit = (bid: number, beer_name: string, abv: number | null = 6): SearchResult =>
    ({ bid, beer_name, brewery_name: PP, style: 'IPA - New England / Hazy', abv, global_rating: 3.8 });

  test('another number is refused even when it is the only candidate (live replay: #7 → #4)', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Dr.Hazy #7',
      search: fakeSearch(() => [hit(5899401, 'Dr. Hazy #4')]),
    });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    // the refused candidate is still triage evidence
    expect(out.candidates.map((c) => c.bid)).toEqual([5899401]);
  });

  test('control: the same number still matches', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Dr.Hazy #4',
      search: fakeSearch(() => [hit(5899401, 'Dr. Hazy #4')]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5899401);
  });

  test('a number only Untappd writes is dropped when an unnumbered candidate exists', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Juicy Trap',
      search: fakeSearch(() => [hit(6625206, 'Juicy Trap #20'), hit(5000001, 'Juicy Trap')]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5000001);
  });

  test('a number only Untappd writes is accepted when nothing better exists (Few More Beer)', async () => {
    const out = await lookupBeer({
      brewery: 'Tankbusters Brewery', name: 'Few More Beers 19°', abv: 8.4,
      search: fakeSearch(() => [{
        bid: 6819481, beer_name: 'Few More Beer 004/108', brewery_name: 'TankBusters.Co',
        style: 'IPA - Imperial / Double New England / Hazy', abv: 8.4, global_rating: 3.9,
      }]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6819481);
  });

  test('another vintage is refused', async () => {
    const out = await lookupBeer({
      brewery: 'Ziemia Obiecana', name: 'Stan Umysłu 2027',
      search: fakeSearch(() => [{
        bid: 6425121, beer_name: 'Stan Umysłu 2025 (Owsianego Rodzaju)', brewery_name: 'Ziemia Obiecana',
        style: 'Stout - Imperial / Double Oatmeal', abv: 6, global_rating: 3.9,
      }]),
    });
    expect(out.kind).toBe('not_found');
  });

  // Final review: the #271 head retry cuts ` #N` and the #353 descriptor retry drops brackets and grades, then calls
  // lookupBeer again with the shortened name. The filter must still judge by the ORIGINAL name — otherwise a number
  // Algolia cannot find (it ANDs the digit, the query zeroes) is dropped and the unnumbered sibling wins.
  const zeroOnDigits = (rows: SearchResult[]) => fakeSearch((q) => (/\d/.test(q) ? [] : rows));

  test('a retry keeps the digits of the original name (#19 must not match the unnumbered row)', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Juicy Trap #19',
      search: zeroOnDigits([hit(5000001, 'Juicy Trap')]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('a retry keeps the digits of the original name (#97 must not match #4)', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Dr.Hazy #97',
      search: zeroOnDigits([hit(5899401, 'Dr. Hazy #4')]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('the descriptor retry keeps the digits of the original name (Batch 19 dropped with the brackets)', async () => {
    // stripDescriptorAndPackaging('Juicy Trap (Batch 19) West Coast IPA') === 'Juicy Trap'. The query already drops
    // the brackets, so here the descriptor is what zeroes Algolia — the case the #353 retry exists for.
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Juicy Trap (Batch 19) West Coast IPA',
      search: fakeSearch((q) => (/West/.test(q) ? [] : [hit(5000001, 'Juicy Trap')])),
    });
    expect(out.kind).toBe('not_found');
  });

  test('control: a series retry still matches when the full identity agrees', async () => {
    const out = await lookupBeer({
      brewery: 'Piwne Podziemie Brewery', name: 'Dr.Hazy #4 HBC472',
      search: fakeSearch((q) => q === 'Piwne Podziemie DrHazy #4' ? [hit(5899401, 'Dr.Hazy #4 HBC472')] : []),
    });
    expect(out.kind).toBe('matched');
  });

  // PR #662 AI review, round 5 claimed #20 wins here because the series key keeps the alias prefix. It does not: the
  // prefilter keeps both hits, and the exact-name stages pick the unnumbered one. Kept as a regression guard.
  test('a brewery alias written into the beer name does not let the numbered hit win', async () => {
    const out = await lookupBeer({
      brewery: '', name: 'Beer Underground Juicy Trap',
      search: fakeSearch(() => [hit(6625206, 'Juicy Trap #20'), hit(5000001, 'Beer Underground Juicy Trap')]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5000001);
  });

  test('the series key ignores a brewery Untappd writes into the beer name (PR #662 AI review, round 4)', async () => {
    const out = await lookupBeer({
      brewery: '', name: 'TankBusters.Co Few More Beer', abv: 8.4,
      search: fakeSearch(() => [
        { bid: 6819481, beer_name: 'Few More Beer 004/108', brewery_name: 'TankBusters.Co', style: 'IPA', abv: 8.4, global_rating: 3.9 },
        { bid: 6000001, beer_name: 'TankBusters.Co Few More Beer', brewery_name: 'TankBusters.Co', style: 'IPA', abv: 8.4, global_rating: 3.9 },
      ]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6000001);
  });

  test('with no input brewery, an unrelated unnumbered beer does not push out a numbered one (PR #662 AI review, round 3)', async () => {
    const out = await lookupBeer({
      brewery: '', name: 'TankBusters.Co Few More Beer', abv: 8.4,
      search: fakeSearch(() => [
        // the same brewery, an unrelated name — only the series (digit-free name) tells them apart
        { bid: 7654321, beer_name: 'Completely Different Beer', brewery_name: 'TankBusters.Co', style: 'IPA', abv: 5, global_rating: 3.5 },
        { bid: 6819481, beer_name: 'Few More Beer 004/108', brewery_name: 'TankBusters.Co', style: 'IPA - Imperial / Double New England / Hazy', abv: 8.4, global_rating: 3.9 },
      ]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6819481);
  });

  test('with no input brewery, an unnumbered candidate still pushes out a numbered one (PR #662 AI review, round 2)', async () => {
    const out = await lookupBeer({
      brewery: '', name: 'Juicy Trap',
      search: fakeSearch(() => [hit(6625206, 'Juicy Trap #20'), hit(5000001, 'Juicy Trap')]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5000001);
  });

  test("another brewery's unnumbered beer does not push out the right brewery's numbered one (PR #662 AI review)", async () => {
    const out = await lookupBeer({
      brewery: 'Tankbusters Brewery', name: 'Few More Beers', abv: 8.4,
      search: fakeSearch(() => [
        // same digit-free name as the numbered row ('few more beer'), another brewery — only the brewery tells them apart
        { bid: 1234567, beer_name: 'Few More Beer', brewery_name: 'Other Brewery', style: 'IPA', abv: 5, global_rating: 3.5 },
        { bid: 6819481, beer_name: 'Few More Beer 004/108', brewery_name: 'TankBusters.Co', style: 'IPA - Imperial / Double New England / Hazy', abv: 8.4, global_rating: 3.9 },
      ]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6819481);
  });
});


describe('#665 Czech grade lookup context', () => {
  test.each<[string | null, string | null, string, string]>([
    ['Czech Lager', null, 'Alpha 12°', 'not_found'],
    [null, 'Czech Lager', 'Alpha 12°', 'not_found'],
    ['Czech Lager', null, 'Alpha 10°', 'matched'],
    ['IPA', 'Czech Lager', 'Alpha 12°', 'matched'],
    ['Pszeniczne', 'Czech Lager', 'Alpha 12°', 'matched'],
    ['Czech Lager', 'Pszeniczne', 'Alpha 12°', 'matched'],
  ])('styles %s / %s against %s yield %s', async (inputStyle, candidateStyle, name, kind) => {
    const out = await lookupBeer({ brewery: 'KONRAD Brewery', name: 'Alpha 10°', style: inputStyle,
      search: fakeSearch(() => [{ bid: 158057, beer_name: name, brewery_name: 'KONRAD Brewery',
        style: candidateStyle, abv: 5.2, global_rating: 3.5 }]) });
    expect(out.kind).toBe(kind);
  });

  test('descriptor retry keeps the original explicit grade', async () => {
    const bad: SearchResult = { bid: 158057, beer_name: 'Alpha 12°', brewery_name: 'KONRAD Brewery',
      style: 'Czech Lager', abv: 5.2, global_rating: 3.5 };
    const out = await lookupBeer({ brewery: 'KONRAD Brewery', name: 'Alpha 10° Světlý Ležák',
      search: fakeSearch((q) => /le[zž][aá]k/i.test(q) ? [] : [bad]) });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates).toEqual([bad]);
  });

  test('descriptor retry keeps the original raw-name ale veto', async () => {
    const good: SearchResult = { bid: 10, beer_name: 'Rainbow of Death 14°', brewery_name: 'Pivovar Mazák',
      style: 'Czech Lager', abv: 6.5, global_rating: 4 };
    const out = await lookupBeer({ brewery: 'Mazák', name: '16° Rainbow of Death West Coast IPA',
      search: fakeSearch((q) => /West/.test(q) ? [] : [good]) });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(10);
  });

  describe('Issue #658 brand-as-brewery rescues', () => {
    test('matches Kwak / Pauwel to Brouwerij Bosteels Pauwel Kwak via curated alias', async () => {
      const search = fakeSearch(() => [
        { bid: 358, beer_name: 'Pauwel Kwak', brewery_name: 'Brouwerij Bosteels', style: 'Pale Ale - Belgian', abv: 8.4, global_rating: 3.75, rating_count: 350000 },
        { bid: 4698810, beer_name: 'Kwak Blonde', brewery_name: 'Brouwerij Bosteels', style: 'Blonde / Golden Ale - Other', abv: 7.4, global_rating: 3.55, rating_count: 30000 },
      ]);
      const out = await lookupBeer({
        brewery: 'Kwak',
        name: 'Pauwel',
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(358);
    });

    test('matches Kozel / 11° Dark Lager to Pivovar Velké Popovice Kozel Černý / Dark via curated alias', async () => {
      const search = fakeSearch(() => [
        { bid: 70150, beer_name: 'Kozel Černý / Dark', brewery_name: 'Pivovar Velké Popovice', style: 'Lager - Tmavé (Czech Dark)', abv: 3.8, global_rating: 3.25, rating_count: 100000 },
        { bid: 4500655, beer_name: 'Kozel Lager Dark 3,5', brewery_name: 'Pivovar Velké Popovice', style: 'Lager - Tmavé (Czech Dark)', abv: 3.5, global_rating: 3.12, rating_count: 5000 },
      ]);
      const out = await lookupBeer({
        brewery: 'Kozel',
        name: '11° Dark Lager',
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(70150);
    });

    test('matches Cappuccino / Night Pulse 12° to Mad Brew Cappuccino Night Pulse via curated alias', async () => {
      const search = fakeSearch(() => [
        { bid: 6547618, beer_name: 'Cappuccino Night Pulse', brewery_name: 'Mad Brew', style: 'Stout - Imperial / Double Milk', abv: 12.0, global_rating: 4.15, rating_count: 50 },
      ]);
      const out = await lookupBeer({
        brewery: 'Cappuccino',
        name: 'Night Pulse 12°',
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6547618);
    });
  });

  describe('Issue #485 and #814 cider makers and spelling variants', () => {
    test('matches Chyliczki / Cydr Chyliczki - Japoński Sad to Cydr Chyliczki Japoński Sad via curated alias (#485)', async () => {
      const search = fakeSearch(() => [
        { bid: 4382570, beer_name: 'Japoński Sad', brewery_name: 'Cydr Chyliczki', style: 'Cider - Traditional / Apfelwein', abv: 7.0, global_rating: 3.8, rating_count: 50 },
      ]);
      const out = await lookupBeer({
        brewery: 'Chyliczki',
        name: 'Cydr Chyliczki - Japoński Sad',
        abv: 7.2,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(4382570);
    });

    test('matches Cydr polski Brewery / DZIK to Cydrownia Dzik via curated alias (#485)', async () => {
      const search = fakeSearch(() => [
        { bid: 825830, beer_name: 'Dzik', brewery_name: 'Cydrownia', style: 'Cider - Traditional / Apfelwein', abv: 4.5, global_rating: 3.3, rating_count: 500 },
      ]);
      const out = await lookupBeer({
        brewery: 'Cydr polski Brewery',
        name: 'DZIK',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(825830);
    });

    test('rejects Cydr polski Brewery candidate from an unrelated cider producer (#485)', async () => {
      const search = fakeSearch(() => [
        { bid: 9999999, beer_name: 'Dzik', brewery_name: 'Cydr Smykan', style: 'Cider - Traditional / Apfelwein', abv: 4.5, global_rating: 3.3, rating_count: 500 },
      ]);
      const out = await lookupBeer({
        brewery: 'Cydr polski Brewery',
        name: 'DZIK',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('matches CYDR DZIK / Cydr półsłodki to Cydrownia Dzik Półsłodki over gruszkowy sibling (#485, 288)', async () => {
      const search = fakeSearch(() => [
        { bid: 5441672, beer_name: 'Dzik Półsłodki', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.51, rating_count: 146 },
        { bid: 5540885, beer_name: 'Dzik Półsłodki Gruszkowy', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.48, rating_count: 118 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR DZIK',
        name: 'Cydr półsłodki',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(5441672);
    });

    test('matches CYDR DZIK Brewery / Cydr Gruszka to Cydrownia Dzik Polska Gruszka over gruszkowy siblings (#485, 11989)', async () => {
      const search = fakeSearch(() => [
        { bid: 880240, beer_name: 'Dzik Polska Gruszka', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.4, rating_count: 285 },
        { bid: 5540885, beer_name: 'Dzik Półsłodki Gruszkowy', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.48, rating_count: 118 },
        { bid: 1760278, beer_name: 'Gruszkowy Grójecki', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 2.74, rating_count: 25 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR DZIK Brewery',
        name: 'Cydr Gruszka',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(880240);
    });

    test('rejects single-token gruszka against multi-token gruszkowy siblings via #746 (#485, 11989)', async () => {
      const search = fakeSearch(() => [
        { bid: 5540885, beer_name: 'Dzik Półsłodki Gruszkowy', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.48, rating_count: 118 },
        { bid: 1760278, beer_name: 'Gruszkowy Grójecki', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 2.74, rating_count: 25 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR DZIK Brewery',
        name: 'Cydr Gruszka',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('rejects CYDR DZIK / polski cydr @4.5 against 0% null-ABV and 4.5% Cydrownia siblings (#485, 31299)', async () => {
      const search = fakeSearch(() => [
        { bid: 825830, beer_name: 'Dzik 4.5%', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.37, rating_count: 500 },
        { bid: 880240, beer_name: 'Dzik Polska Gruszka', brewery_name: 'Cydrownia', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.4, rating_count: 285 },
        { bid: 5441672, beer_name: 'Dzik Półsłodki', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.51, rating_count: 146 },
        { bid: 4670053, beer_name: 'Dzik Jabłko i Trawa Cytrynowa 0%', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 101 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR DZIK',
        name: 'polski cydr',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('rejects CYDR DZIK Brewery / Cydr Jabłko @4.5 against 0% null-ABV candidates (#485, 32126)', async () => {
      const search = fakeSearch(() => [
        { bid: 4670053, beer_name: 'Dzik Jabłko i Trawa Cytrynowa 0%', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 101 },
        { bid: 4670055, beer_name: 'Dzik Jabłko i Marakuja 0%', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.2, rating_count: 80 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR DZIK Brewery',
        name: 'Cydr Jabłko',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('blocks Stage 2a exact-key bypass against 0% null-ABV candidate (#485)', async () => {
      const search = fakeSearch(() => [
        { bid: 9999001, beer_name: 'Dzik Jabłko 0%', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 40 },
      ]);
      const out = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('does not treat 5.0% in candidate name as 0% non-alcoholic when candidate ABV is null or 5.0 (#485)', async () => {
      const outNull = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko 5.0%',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999002, beer_name: 'Dzik Jabłko 5.0%', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: null, global_rating: 3.4, rating_count: 50 },
        ]),
      });
      expect(outNull.kind).toBe('matched');
      assert(outNull.kind === 'matched');
      expect(outNull.result.bid).toBe(9999002);

      const outFive = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko 5.0%',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999002, beer_name: 'Dzik Jabłko 5.0%', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 5.0, global_rating: 3.4, rating_count: 50 },
        ]),
      });
      expect(outFive.kind).toBe('matched');
      assert(outFive.kind === 'matched');
      expect(outFive.result.bid).toBe(9999002);
    });

    test('preserves bare Cydr without emptying and does not strip unconfirmed brand lines like CiderInn (#485)', async () => {
      const bareHit = await lookupBeer({
        brewery: 'CYDR DZIK',
        name: 'Cydr',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 9999003, beer_name: 'Cydr', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
        ]),
      });
      expect(bareHit.kind).toBe('matched');
      assert(bareHit.kind === 'matched');
      expect(bareHit.result.bid).toBe(9999003);

      const unconfirmedLine = await lookupBeer({
        brewery: 'CYDR DZIK',
        name: 'Polski',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 9999004, beer_name: 'CiderInn Polske', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
        ]),
      });
      expect(unconfirmedLine.kind).toBe('not_found');
    });

    test('strictPool swappedBrandNameScore rejects contradicting known ABV but keeps null ABV (#485, #405)', async () => {
      const contradicted = await lookupBeer({
        brewery: 'PanIPAni Brewery',
        name: 'Trzech Kumpli',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 1000186, beer_name: 'Pan IPAni', brewery_name: 'Browar Trzech Kumpli', style: 'IPA - White / Wheat', abv: 6.0, global_rating: 3.81 },
        ]),
      });
      expect(contradicted.kind).toBe('not_found');
    });

    test('blocks spaced "0 %" and bare "0.0" in null-ABV candidate names (#485 review)', async () => {
      const outSpaced = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 9999010, beer_name: 'Dzik Jabłko 0 %', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 40 },
        ]),
      });
      expect(outSpaced.kind).toBe('not_found');

      const outBareZero = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 9999011, beer_name: 'Dzik Jabłko 0.0', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 40 },
        ]),
      });
      expect(outBareZero.kind).toBe('not_found');
    });

    test('upfront alcohol veto runs before digitIdentity so 0.5% beer does not suppress 5% #2 fallback (#485 review)', async () => {
      const out = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Amber Lager',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999012, beer_name: 'Amber Lager', brewery_name: 'Example Brewery', style: 'Lager', abv: 0.5, global_rating: 3.0, rating_count: 50 },
          { bid: 9999013, beer_name: 'Amber Lager #2', brewery_name: 'Example Brewery', style: 'Lager', abv: 5.0, global_rating: 3.6, rating_count: 60 },
        ]),
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(9999013);
    });

    test('alcohol veto does not unlock singleton shared-token fallback after dropping a strict mismatch (#485 review)', async () => {
      const out = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Blackberry Nebuchadnezzar',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999014, beer_name: 'Blackberry Trombone', brewery_name: 'Example Brewery', style: 'Sour', abv: 5.0, global_rating: 3.5, rating_count: 40 },
          { bid: 9999015, beer_name: 'Blackberry Nebuchadnezzar', brewery_name: 'Example Brewery', style: 'Non-Alcoholic', abv: 0.5, global_rating: 3.1, rating_count: 20 },
        ]),
      });
      expect(out.kind).toBe('not_found');
    });

    test('does not strip Cider from non-cider beers like Cider Donut Stout (#485 review)', async () => {
      const out = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Donute',
        abv: 8.0,
        search: fakeSearch(() => [
          { bid: 9999016, beer_name: 'Cider Donut Stout', brewery_name: 'Example Brewery', style: 'Stout - Pastry', abv: 8.0, global_rating: 3.9, rating_count: 100 },
        ]),
      });
      expect(out.kind).toBe('not_found');
    });

    test('does not match bare 0.0 inside alphanumeric tokens like v0.0beta, but catches 0.0. and 0.00 (#485 review r2)', async () => {
      const outBeta = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Prototype v0.0beta',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999020, beer_name: 'Prototype v0.0beta', brewery_name: 'Example Brewery', style: 'IPA', abv: 5.0, global_rating: 3.7, rating_count: 50 },
        ]),
      });
      expect(outBeta.kind).toBe('matched');
      assert(outBeta.kind === 'matched');
      expect(outBeta.result.bid).toBe(9999020);

      const outDot = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Orchard 0.0.',
        abv: null,
        search: fakeSearch(() => [
          { bid: 9999021, beer_name: 'Orchard', brewery_name: 'Example Brewery', style: 'IPA', abv: 5.0, global_rating: 3.7, rating_count: 50 },
        ]),
      });
      expect(outDot.kind).toBe('not_found');

      const outTwoZeros = await lookupBeer({
        brewery: 'Cydrownia',
        name: 'Dzik Jabłko',
        abv: 4.5,
        search: fakeSearch(() => [
          { bid: 9999022, beer_name: 'Dzik Jabłko 0.00', brewery_name: 'Cydrownia', style: 'Cider - Other', abv: null, global_rating: 3.1, rating_count: 40 },
        ]),
      });
      expect(outTwoZeros.kind).toBe('not_found');
    });

    test('styleGate still sees contradictory 0.5% candidate and number-fallback rejects contradicting ABV (#485 review r2)', async () => {
      const outStyle = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Orchard IPA',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999023, beer_name: 'Orchard Stout', brewery_name: 'Example Brewery', style: 'Stout', abv: 0.5, global_rating: 3.1, rating_count: 30 },
          { bid: 9999024, beer_name: 'Orchard', brewery_name: 'Example Brewery', style: 'IPA', abv: 5.0, global_rating: 3.6, rating_count: 40 },
        ]),
      });
      expect(outStyle.kind).toBe('not_found');

      const outAbvFallback = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Amber Lager',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999025, beer_name: 'Amber Lager', brewery_name: 'Example Brewery', style: 'Lager', abv: 0.5, global_rating: 3.0, rating_count: 50 },
          { bid: 9999026, beer_name: 'Amber Lager #2', brewery_name: 'Example Brewery', style: 'Lager', abv: 9.0, global_rating: 3.6, rating_count: 60 },
        ]),
      });
      expect(outAbvFallback.kind).toBe('not_found');
    });

    test('cider detection rejects Stout - Cider Barrel-Aged, accepts inputStyle Cider on Other, and ignores digit-excluded 0.5% for singleton (#485 review r2)', async () => {
      const outBarrel = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Donute',
        abv: 8.0,
        search: fakeSearch(() => [
          { bid: 9999027, beer_name: 'Cider Donut', brewery_name: 'Example Brewery', style: 'Stout - Cider Barrel-Aged', abv: 8.0, global_rating: 3.9, rating_count: 100 },
        ]),
      });
      expect(outBarrel.kind).toBe('not_found');

      const outInputStyle = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Peare',
        style: 'Cider',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999028, beer_name: 'Cider Pear', brewery_name: 'Example Brewery', style: 'Other', abv: 5.0, global_rating: 3.5, rating_count: 60 },
        ]),
      });
      expect(outInputStyle.kind).toBe('matched');
      assert(outInputStyle.kind === 'matched');
      expect(outInputStyle.result.bid).toBe(9999028);

      const outDigitExcluded = await lookupBeer({
        brewery: 'Example Brewery',
        name: 'Blackberry Nebuchadnezzar 2025',
        abv: 5.0,
        search: fakeSearch(() => [
          { bid: 9999029, beer_name: 'Blackberry Trombone 2025', brewery_name: 'Example Brewery', style: 'Sour', abv: 5.0, global_rating: 3.5, rating_count: 40 },
          { bid: 9999030, beer_name: 'Lime 2024', brewery_name: 'Example Brewery', style: 'Non-Alcoholic', abv: 0.5, global_rating: 3.1, rating_count: 20 },
        ]),
      });
      expect(outDigitExcluded.kind).toBe('matched');
      assert(outDigitExcluded.kind === 'matched');
      expect(outDigitExcluded.result.bid).toBe(9999029);
    });

    test('matches Magick road Brewery / Cherry & dark grapes to Magic Road Fufty / Fifty - Cherry & Dark Grapes via curated alias (#814)', async () => {
      const search = fakeSearch(() => [
        { bid: 6919376, beer_name: 'Fufty / Fifty - Cherry & Dark Grapes', brewery_name: 'Magic Road', style: 'Sour - Smoothie / Pastry', abv: 4.2, global_rating: 3.9, rating_count: 100 },
      ]);
      const out = await lookupBeer({
        brewery: 'Magick road Brewery',
        name: 'Cherry & dark grapes',
        abv: 4.2,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6919376);
    });

    test('rejects Magick road Brewery candidate from an unrelated brewery (e.g. Magic Rock) (#814)', async () => {
      const search = fakeSearch(() => [
        { bid: 8888888, beer_name: 'Cherry & dark grapes', brewery_name: 'Magic Rock Brewing', style: 'Sour - Other', abv: 4.2, global_rating: 3.9, rating_count: 100 },
      ]);
      const out = await lookupBeer({
        brewery: 'Magick road Brewery',
        name: 'Cherry & dark grapes',
        abv: 4.2,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('matches Maddriver Brewery / Vermont IPA 7,5° to Mad Driver Bezalkoholowe Vermont IPA via curated alias (#814)', async () => {
      const search = fakeSearch(() => [
        { bid: 2498571, beer_name: 'Mad Driver Bezalkoholowe Vermont IPA', brewery_name: 'Mad Driver', style: 'Non-Alcoholic - IPA', abv: 0.5, global_rating: 3.2, rating_count: 200 },
      ]);
      const out = await lookupBeer({
        brewery: 'Maddriver Brewery',
        name: 'Vermont IPA 7,5°',
        abv: 0.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(2498571);
    });
  });

  describe('Issue #918 brewery typo Berquell', () => {
    // Candidates as returned live by Algolia for `Berquell Erdbeer` on 2026-11-10.
    const candidates = [
      { bid: 46157, beer_name: 'Erdbeer Porter', brewery_name: 'Bergquell Brauerei Löbau', style: 'Porter - Other', abv: 4, global_rating: 2.91, rating_count: 9294 },
      { bid: 1387326, beer_name: 'Erdbeer Porter Alkoholfrei', brewery_name: 'Bergquell Brauerei Löbau', style: 'Non-Alcoholic Beer - Porter / Stout', abv: null, global_rating: 3.1, rating_count: 120 },
    ];

    test('matches Berquell Brewery / Erdbeer @4.2 to Bergquell Erdbeer Porter over the alcohol-free sibling', async () => {
      const out = await lookupBeer({ brewery: 'Berquell Brewery', name: 'Erdbeer', abv: 4.2, search: fakeSearch(() => candidates) });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(46157);
    });

    test('rejects an Erdbeer Porter from an unrelated brewery', async () => {
      const out = await lookupBeer({
        brewery: 'Berquell Brewery', name: 'Erdbeer', abv: 4.2,
        search: fakeSearch(() => [{ ...candidates[0], bid: 9999992, brewery_name: 'Browar Kazimierz' }]),
      });
      expect(out.kind).toBe('not_found');
    });
  });

  describe('Issue #826 and #832 cider producers Vinkon and Cydr Royal', () => {
    test('matches Vinkon / Cydr Bursztynowy to Potęga Tradycji Cydr Bursztynowy over perry siblings (#826)', async () => {
      const search = fakeSearch(() => [
        { bid: 2724671, beer_name: 'Cydr Bursztynowy', brewery_name: 'Potęga Tradycji', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
        { bid: 2695461, beer_name: 'Perry Bursztynowy', brewery_name: 'Potęga Tradycji', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.2, rating_count: 30 },
        { bid: 5590305, beer_name: 'Perry Bursztynowy z Kwiatem Czarnego Bzu', brewery_name: 'Potęga Tradycji', style: 'Cider - Perry / Poiré', abv: 4.5, global_rating: 3.1, rating_count: 20 },
      ]);
      const out = await lookupBeer({
        brewery: 'Vinkon',
        name: 'Cydr Bursztynowy',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(2724671);
    });

    test('matches Vinkon / Bursztynowy singleton hit to Potęga Tradycji Cydr Bursztynowy (#826)', async () => {
      const search = fakeSearch(() => [
        { bid: 2724671, beer_name: 'Cydr Bursztynowy', brewery_name: 'Potęga Tradycji', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
      ]);
      const out = await lookupBeer({
        brewery: 'Vinkon',
        name: 'Bursztynowy',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(2724671);
    });

    test('rejects Vinkon / Bursztynowy candidate from an unrelated brewery (#826)', async () => {
      const search = fakeSearch(() => [
        { bid: 9999991, beer_name: 'Cydr Bursztynowy', brewery_name: 'Cydrownia', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
      ]);
      const out = await lookupBeer({
        brewery: 'Vinkon',
        name: 'Bursztynowy',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('matches CYDR ROYAL / Cydr Jabłko to Royal Apple Cydr Jabłkowy over siblings (#832)', async () => {
      const search = fakeSearch(() => [
        { bid: 5965384, beer_name: 'Cydr Jabłkowy', brewery_name: 'Royal Apple', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.42, rating_count: 53 },
        { bid: 5965385, beer_name: 'Cydr z Czarnej Porzeczki', brewery_name: 'Royal Apple', style: 'Cider - Other Fruit', abv: 4.5, global_rating: 3.2, rating_count: 20 },
        { bid: 5965386, beer_name: 'Cydr z Wiśni', brewery_name: 'Royal Apple', style: 'Cider - Other Fruit', abv: 4.5, global_rating: 3.3, rating_count: 25 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR ROYAL',
        name: 'Cydr Jabłko',
        abv: 5.0,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(5965384);
    });

    test('rejects CYDR ROYAL candidate from confusable producer Royal Fruit Garden (#832)', async () => {
      const search = fakeSearch(() => [
        { bid: 1000001, beer_name: 'Cidre Royal Jabłkowy', brewery_name: 'Royal Fruit Garden', style: 'Cider - Traditional / Apfelwein', abv: 5.0, global_rating: 3.5, rating_count: 500 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR ROYAL',
        name: 'Cydr Jabłko',
        abv: 5.0,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    test('rejects CYDR ROYAL candidate from an unrelated cider producer (#832)', async () => {
      const search = fakeSearch(() => [
        { bid: 9999992, beer_name: 'Cydr Jabłkowy', brewery_name: 'Slow Flow Group (Smykan)', style: 'Cider - Sweet', abv: 4.5, global_rating: 3.4, rating_count: 50 },
      ]);
      const out = await lookupBeer({
        brewery: 'CYDR ROYAL',
        name: 'Cydr Jabłko',
        abv: 5.0,
        search,
      });
      expect(out.kind).toBe('not_found');
    });
  });

  describe('Issue #751 comma-split collaboration identity', () => {
    test('matches Kojetin Brewery / Som pohár čau 14° to the complete split SomPivo identity', async () => {
      const search = fakeSearch(() => [
        {
          bid: 6690910,
          beer_name: 'Som Pohár, Čau',
          brewery_name: 'SomPivo',
          style: 'IPA - Other',
          abv: 6.0,
          global_rating: 3.75,
          rating_count: 80,
          alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
        },
      ]);
      const out = await lookupBeer({
        brewery: 'Kojetin Brewery',
        name: 'Som pohár čau 14°',
        abv: 6.0,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6690910);
    });

    test('finds a split identity after an unrelated alternative alias', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['English title', 'Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6690910);
    });

    test('reconstructs a split identity when the credited brewery also contains a comma', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Foo, Bar', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Smith', ' Jones Brewing Foo', ' Bar'],
      }]);
      const out = await lookupBeer({ brewery: 'Smith, Jones Brewing', name: 'Foo Bar', abv: 6.0, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6690910);
    });

    test('does not fabricate a split identity from extra aliases when the shop brewery has no comma', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Foo, Bar', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Smith', 'Foo', ' Bar'],
      }]);
      const out = await lookupBeer({ brewery: 'Smith', name: 'Foo Bar', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('does not equate Kojetin with an unrelated SomPivo beer of the same name and ABV', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75, alias_alt: [],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('rejects a split identity when the registered title differs', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Ahoj', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('rejects a split identity with contradictory ABV', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 8.0, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('rejects a split identity whose style contradicts the alcoholic input', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'Non-Alcoholic Beer', abv: null, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('rejects conflicting ABV rows for the same split-identity bid', async () => {
      const search = fakeSearch(() => [8.0, 6.0].map((candidateAbv) => ({
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: candidateAbv, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      })));
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('a vetoed split identity does not block a valid native brewery alias', async () => {
      const search = fakeSearch(() => [
        { bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
          style: 'IPA - Other', abv: 8.0, global_rating: 3.75,
          alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'] },
        { bid: 6690911, beer_name: 'Som Pohár, Čau', brewery_name: 'Other Brewery',
          style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
          brewery_alias: ['Kojetin Brewery'] },
      ]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6690911);
    });

    test('does not accept another brewery from a split alternative label', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Pivovar Other Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('rejects a split identity whose full beer name normalizes to one token', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Čau, IPA', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín', 'Čau IPA'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Čau', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('normalizes a brewery descriptor inside the split identity prefix', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Kojetin Brewery Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(6690910);
    });

    test('does not join independent aliases for a comma-free title', async () => {
      const search = fakeSearch(() => [{
        bid: 6690910, beer_name: 'Som Pohár Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      }]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('does not choose between two beers with the same split identity and ABV', async () => {
      const search = fakeSearch(() => [6690910, 6690911].map((bid) => ({
        bid, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
        style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
        alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'],
      })));
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('does not use ABV to choose between two split identities', async () => {
      const search = fakeSearch(() => [
        { bid: 6690910, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
          style: 'IPA - Other', abv: 6.0, global_rating: 3.75,
          alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'] },
        { bid: 6690911, beer_name: 'Som Pohár, Čau', brewery_name: 'SomPivo',
          style: 'IPA - Other', abv: 7.0, global_rating: 3.75,
          alias_alt: ['Měšťanský pivovar Kojetín Som Pohár', 'Čau'] },
      ]);
      const out = await lookupBeer({ brewery: 'Kojetin Brewery', name: 'Som pohár čau 14°', abv: 6.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('a Kojetín-label beer with no SomPivo counterpart still matches Měšťanský pivovar Kojetín', async () => {
      const search = fakeSearch(() => [
        {
          bid: 123456,
          beer_name: 'Kojetínský Ležák',
          brewery_name: 'Měšťanský pivovar Kojetín',
          style: 'Pilsner - Czech / Bohemian',
          abv: 4.8,
          global_rating: 3.4,
          rating_count: 150,
        },
      ]);
      const out = await lookupBeer({
        brewery: 'Kojetin Brewery',
        name: 'Kojetínský Ležák',
        abv: 4.8,
        search,
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(123456);
    });
  });
});


test('#664 lookup rejects missing hard LAB8 and retains the returned evidence', async () => {
  const hit: SearchResult = { bid: 1, beer_name: 'LAB Porter', brewery_name: 'Pracownia Piwa', style: 'Porter', abv: 6, global_rating: 3.5 };
  const out = await lookupBeer({ brewery: 'Pracownia Piwa', name: 'LAB 8 Porter', abv: 6, search: fakeSearch(() => [hit]) });
  expect(out.kind).toBe('not_found');
  assert(out.kind === 'not_found');
  expect(out.candidates).toEqual([hit]);
});


describe('#664 numbered-series retry', () => {
  test.each<[string, string, string[]]>([
    ['Messorem', 'Temporalis #0061 Citra Dynaboost Nectaron Strata Hyperboost', ['Messorem Temporalis #0061 Citra Dynaboost Nectaron Strata Hyperboost', 'Messorem Temporalis #0061']],
    ['Dziki Wschod', '10th Anniversary no.5 Citrus', ['Dziki Wschod 10th Anniversary #5 Citrus', 'Dziki Wschod 10th Anniversary #5']],
    ['Dziki Wschod', '10th Anniversary nr.5 Citrus', ['Dziki Wschod 10th Anniversary #5 Citrus', 'Dziki Wschod 10th Anniversary #5']],
    ['Other', 'Beer #5', ['Other Beer #5']],
    ['Other', 'Beer #5 #6 Citrus', ['Other Beer #5 #6 Citrus']],
    ['Other', 'Beer #5 2024 Citrus', ['Other Beer #5 Citrus']],
    ['Other', 'Beer #5 9.0 Citrus', ['Other Beer #5 9.0 Citrus']],
    ['Other', 'Beer #5 11 Citrus', ['Other Beer #5 11 Citrus']],
    ['Other', 'Beer #5 29 Citrus', ['Other Beer #5 29 Citrus']],
    ['Pracownia Piwa', 'Beer #5 LAB8 Citrus', ['Pracownia Piwa Beer #5 LAB8 Citrus']],
    ['Moersleutel', 'Beer #5 EL29 Citrus', ['Moersleutel Beer #5 EL29 Citrus']],
    ['Other', 'Beer #5 HBC472 Citrus', ['Other Beer #5 HBC472 Citrus', 'Other Beer #5']],
    ['Other', 'Beer #5 14°', ['Other Beer #5']],
    ['Other', '#5 Citrus', ['Other #5 Citrus']],
    ['Other', 'Beer #5.0 Citrus', ['Other Beer #5.0 Citrus']],
    ['Alpha / Beta', 'Beer #005 Citrus', ['Alpha Beer #005 Citrus', 'Beta Beer #005 Citrus', 'Alpha Beer #005', 'Beta Beer #005']],
    ['Alpha / Alpha', 'Beer #005 Citrus', ['Alpha Beer #005 Citrus', 'Alpha Beer #005 Citrus', 'Alpha Beer #005']],
  ])('query sequence for %s / %s', async (brewery, name, queries) => {
    const search = { search: vi.fn().mockResolvedValue([]) };
    const out = await lookupBeer({ brewery, name, search });
    expect(out).toEqual({ kind: 'not_found', candidates: [], searchUrls: queries.map(buildSearchUrl) });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(queries);
  });

  test.each<[string, string, number]>([
    ['Beer #0062', 'Other', 6],
    ['Beer #0061', 'Wrong Brewery', 6],
    ['Beer #0061', 'Other', 12],
    ['Beer #0061', 'Other', 0.5],
  ])('shortened discovery cannot accept %s / %s / %s', async (beer_name, brewery_name, abv) => {
    const candidate: SearchResult = { bid: 1, beer_name, brewery_name, abv, style: 'IPA', global_rating: 3.5 };
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([candidate]) };
    const out = await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', abv: 6, search });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates).toEqual([candidate]);
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472', 'Other Beer #0061']);
  });

  test.each([12, 0.5])('a mismatching collaborator ABV %s does not skip remaining series queries', async (abv) => {
    const rejected: SearchResult = { bid: 1, beer_name: 'Beer #0061 HBC472', brewery_name: 'Alpha', abv, style: 'IPA', global_rating: 3.5 };
    const accepted: SearchResult = { bid: 2, beer_name: 'Beer #0061 HBC472', brewery_name: 'Beta', abv: 6, style: 'IPA', global_rating: 3.5 };
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([rejected]).mockResolvedValueOnce([accepted]) };
    expect(await lookupBeer({ brewery: 'Alpha / Beta', name: 'Beer #0061 HBC472', abv: 6, search }))
      .toEqual({ kind: 'matched', result: accepted });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual([
      'Alpha Beer #0061 HBC472', 'Beta Beer #0061 HBC472', 'Alpha Beer #0061', 'Beta Beer #0061',
    ]);
  });

  test('a discovered candidate still matches the full original name', async () => {
    const candidate: SearchResult = { bid: 1, beer_name: 'Beer #0061 HBC472', brewery_name: 'Other', abv: 6, style: 'IPA', global_rating: 3.5 };
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([candidate]) };
    expect(await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', abv: 6, search })).toEqual({ kind: 'matched', result: candidate });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472', 'Other Beer #0061']);
  });

  test('returned but rejected candidates do not authorize shortening', async () => {
    const candidate: SearchResult = { bid: 1, beer_name: 'Beer #0062 HBC472', brewery_name: 'Other', abv: 6, style: 'IPA', global_rating: 3.5 };
    const search = { search: vi.fn().mockResolvedValue([candidate]) };
    const out = await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', search });
    expect(out.kind).toBe('not_found');
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472']);
  });

  test('blocked full search does not shorten', async () => {
    const search = { search: vi.fn().mockRejectedValue(new HttpError(403, 'blocked')) };
    const out = await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', search });
    expect(out.kind).toBe('blocked');
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472']);
  });
  test('blocked series search retains its own URL and stops', async () => {
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockRejectedValue(new HttpError(403, 'blocked')) };
    expect(await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', search })).toEqual({
      kind: 'blocked', searchUrl: buildSearchUrl('Other Beer #0061'),
    });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472', 'Other Beer #0061']);
  });
  test('transient full search does not shorten', async () => {
    const error = new Error('temporary');
    const search = { search: vi.fn().mockRejectedValue(error) };
    expect(await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', search })).toEqual({ kind: 'transient', error });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472']);
  });
  test('series discovery cannot drop distinctive flavours from the matching input', async () => {
    const candidate: SearchResult = { bid: 1, beer_name: 'Beer #0061 Blueberry Chocolate', brewery_name: 'Other', abv: 6, style: 'IPA', global_rating: 3.5 };
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([candidate]) };
    const out = await lookupBeer({ brewery: 'Other', name: 'Beer #0061 Strawberry Cinnamon', abv: 6, search });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates).toEqual([candidate]);
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 Strawberry Cinnamon', 'Other Beer #0061']);
  });
  test('transient series search stays transient', async () => {
    const error = new Error('temporary');
    const search = { search: vi.fn().mockResolvedValueOnce([]).mockRejectedValue(error) };
    expect(await lookupBeer({ brewery: 'Other', name: 'Beer #0061 HBC472', search })).toEqual({ kind: 'transient', error });
    expect(search.search.mock.calls.map(([q]) => q)).toEqual(['Other Beer #0061 HBC472', 'Other Beer #0061']);
  });

  describe('nearNameScore single-token target guard (#746)', () => {
    it('refuses single-token target with a typo against multi-token candidate in lookupBeer', async () => {
      const candidate: SearchResult = {
        bid: 9991,
        beer_name: '10th Anniversary Collab: Josef',
        brewery_name: 'Browar Test',
        abv: 5.0,
        style: 'IPA',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Browar Test', name: 'JOZSEF', abv: 5.0, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Test JOZSEF')], candidates: [candidate] });
    });

    it('keeps coverageScore direction-agnostic while computing token coverage', () => {
      expect(coverageScore(['jozsef'], ['10th', 'anniversary', 'collab', 'josef'])).toBeGreaterThan(0.75);
      expect(coverageScore(['jozsef'], ['jozsef', 'lager'])).toBe(1.0);
      expect(coverageScore(['jozsef', 'collab'], ['josef', 'collab'])).toBeGreaterThan(0.75);
    });
  });

  describe('colon-prefix rescue (#746)', () => {
    it('rescues 37961 (Sarabanda Brewery / Pils 11,5° -> Classic: Pils)', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'matched', result: candidate });
    });

    it('rescues 37966 (Ziemia Obiecana/Maplewood Brewery / CASIMIR 13,0° -> 10th Anniversary Collab: Casimir)', async () => {
      const candidate: SearchResult = {
        bid: 6914830,
        beer_name: '10th Anniversary Collab: Casimir',
        brewery_name: 'Ziemia Obiecana',
        abv: 5.5,
        style: 'IPA',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Ziemia Obiecana/Maplewood Brewery', name: 'CASIMIR 13,0°', abv: 5.5, search });
      expect(out).toEqual({ kind: 'matched', result: candidate });
    });

    it('rescues 37967 (Ziemia Obiecana/Brew Your Mind Brewery / JOZSEF 17,0° -> 10th Anniversary Collab: Jozsef) while rejecting Josef trap', async () => {
      const jozsef: SearchResult = {
        bid: 6914829,
        beer_name: '10th Anniversary Collab: Jozsef',
        brewery_name: 'Ziemia Obiecana',
        abv: 6.5,
        style: 'IPA',
        global_rating: 3.5,
      };
      const josef: SearchResult = {
        bid: 6921732,
        beer_name: '10th Anniversary Collab: Josef',
        brewery_name: 'Ziemia Obiecana',
        abv: 6.5, // Finding 3: abv identical to input so exact tail guard is tested in isolation
        style: 'IPA',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [jozsef, josef]);
      const out = await lookupBeer({ brewery: 'Ziemia Obiecana/Brew Your Mind Brewery', name: 'JOZSEF 17,0°', abv: 6.5, search });
      expect(out).toEqual({ kind: 'matched', result: jozsef });
    });

    it('strictly rejects the Josef candidate alone against JOZSEF (exact tail guard)', async () => {
      const josef: SearchResult = {
        bid: 6921732,
        beer_name: '10th Anniversary Collab: Josef',
        brewery_name: 'Ziemia Obiecana',
        abv: 6.5, // Finding 3: abv identical to input so exact tail guard is tested in isolation
        style: 'IPA',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [josef]);
      const out = await lookupBeer({ brewery: 'Ziemia Obiecana/Brew Your Mind Brewery', name: 'JOZSEF 17,0°', abv: 6.5, search });
      expect(out).toEqual({
        kind: 'not_found',
        searchUrls: [
          buildSearchUrl('Ziemia Obiecana JOZSEF'),
          buildSearchUrl('Brew Your Mind JOZSEF'),
        ],
        candidates: [josef, josef],
      });
    });

    it('abstains (not_found) when multiple candidates from the same brewery match the colon tail with corroborating ABV', async () => {
      const cand1: SearchResult = {
        bid: 101,
        beer_name: 'Series Alpha: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const cand2: SearchResult = {
        bid: 102,
        beer_name: 'Series Beta: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [cand1, cand2]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [cand1, cand2] });
    });

    it('rejects candidate when ABV diverges beyond tolerance', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 5.5,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('prefers a plain exact candidate over a colon-prefixed variant in the same pool', async () => {
      const plain: SearchResult = {
        bid: 201,
        beer_name: 'Black Celebration #3',
        brewery_name: 'Browar Sarabanda',
        abv: 8.2,
        style: 'Stout',
        global_rating: 3.5,
      };
      const prefixed: SearchResult = {
        bid: 202,
        beer_name: 'Barrel Born: Black Celebration #3',
        brewery_name: 'Browar Sarabanda',
        abv: 8.0,
        style: 'Stout',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [prefixed, plain]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Black Celebration #3', abv: 8.2, search });
      expect(out).toEqual({ kind: 'matched', result: plain });
    });

    it('abstains from colon-prefix rescue when a plain candidate is present in the pool but was refused', async () => {
      const plainRefused: SearchResult = {
        bid: 201,
        beer_name: 'Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 6.0, // Diverges from target 4.8% by 1.2%, so rejected by stage 2/3
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const prefixed: SearchResult = {
        bid: 202,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8, // Matches target 4.8%
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [plainRefused, prefixed]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [plainRefused, prefixed] });
    });

    it('abstains from colon-prefix rescue when a plain candidate includes brewery name in its title', async () => {
      const plainWithBrewery: SearchResult = {
        bid: 203,
        beer_name: 'Sarabanda Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 6.0,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const prefixed: SearchResult = {
        bid: 204,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [plainWithBrewery, prefixed]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [plainWithBrewery, prefixed] });
    });

    it('accepts candidate on ABV tolerance boundary (gap = 0.3)', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 5.1, // 5.1 - 4.8 = 0.3 (within ABV_TOLERANCE)
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'matched', result: candidate });
    });

    it('rejects candidate just beyond ABV tolerance boundary (gap = 0.31)', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 5.11, // 5.11 - 4.8 = 0.31 (> ABV_TOLERANCE)
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('rejects candidate when input has ABV but candidate has null/undefined ABV', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: null,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('without input ABV, rejects single-token tail', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('without input ABV, accepts multi-token tail', async () => {
      const candidate: SearchResult = {
        bid: 202,
        beer_name: 'Barrel Born: Black Celebration',
        brewery_name: 'Browar Sarabanda',
        abv: 8.0,
        style: 'Stout',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Black Celebration', search });
      expect(out).toEqual({ kind: 'matched', result: candidate });
    });

    it('without input ABV, accepts multi-token tail even when collab side has single token (#746 Finding 2)', async () => {
      const candidate: SearchResult = {
        bid: 202,
        beer_name: 'Barrel Born: Black Celebration',
        brewery_name: 'Browar Sarabanda',
        abv: 8.0,
        style: 'Stout',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Black Celebration / Guest', search });
      expect(out).toEqual({ kind: 'matched', result: candidate });
    });

    it('rejects candidate on alcohol class mismatch (alcoholic candidate for non-alcoholic input)', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils Bezalkoholowe', abv: 0.0, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils Bezalkoholowe')], candidates: [candidate] });
    });

    it('rejects candidate on alcohol class mismatch (non-alcoholic candidate for alcoholic input)', async () => {
      const candidate: SearchResult = {
        bid: 6902834,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Sarabanda',
        abv: 0.5,
        style: 'Low Alcohol / Non-Alcoholic Beer',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('rejects candidate from a non-matching brewery', async () => {
      const candidate: SearchResult = {
        bid: 6902833,
        beer_name: 'Classic: Pils',
        brewery_name: 'Browar Inny',
        abv: 4.8,
        style: 'Pilsner',
        global_rating: 3.5,
      };
      const search = fakeSearch(() => [candidate]);
      const out = await lookupBeer({ brewery: 'Sarabanda Brewery', name: 'Pils 11,5°', abv: 4.8, search });
      expect(out).toEqual({ kind: 'not_found', searchUrls: [buildSearchUrl('Sarabanda Pils')], candidates: [candidate] });
    });

    it('a colon-prefix rescue vetoed by the series loop is not revived at the end of the lookup', async () => {
      const seriesPool: SearchResult[] = [
        { bid: 1, brewery_name: 'Browar Testowy', beer_name: 'Series: Zero #3 Mango', abv: 6, style: 'IPA', global_rating: 3.5 },
        { bid: 2, brewery_name: 'Browar Testowy', beer_name: 'Zero #3 Mango Red', abv: 6, style: 'IPA', global_rating: 3.5 },
        { bid: 3, brewery_name: 'Browar Testowy', beer_name: 'Zero #3 Mango Blue', abv: 6, style: 'IPA', global_rating: 3.5 },
      ];
      const out = await lookupBeer({
        brewery: 'Browar Testowy',
        name: 'Zero #3 Mango',
        abv: 6,
        search: { search: async (query: string) => (query === 'Testowy Zero #3' ? seriesPool : []) },
      });
      expect(out).toEqual({
        kind: 'not_found',
        searchUrls: [buildSearchUrl('Testowy Zero #3 Mango'), buildSearchUrl('Testowy Zero #3')],
        candidates: seriesPool,
      });
    });
  });

  describe('#769 collab co-brewer ABV tie-break', () => {
    const sarabandaCand: SearchResult = {
      bid: 5756147,
      beer_name: 'Wheat Love',
      brewery_name: 'Browar Sarabanda',
      style: 'Wheat Beer - American Pale Wheat',
      abv: 4.5,
      global_rating: 3.65,
      rating_count: 106,
    };
    const palatumCand: SearchResult = {
      bid: 5751710,
      beer_name: 'Wheat Love',
      brewery_name: 'Palatum',
      style: 'Wheat Beer - American Pale Wheat',
      abv: 4.8,
      global_rating: 3.60,
      rating_count: 59,
    };

    it('matched: co-brewer with exact matching ABV is selected over diverging co-brewer', async () => {
      const search = fakeSearch(() => [sarabandaCand, palatumCand]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: sarabandaCand,
      });
    });

    it('order independence: candidate order does not change the selected co-brewer', async () => {
      const search = fakeSearch(() => [palatumCand, sarabandaCand]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: sarabandaCand,
      });
    });

    it('matched: selects the other co-brewer when its ABV is the closer one', async () => {
      const search = fakeSearch(() => [sarabandaCand, palatumCand]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love',
        abv: 4.8,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: palatumCand,
      });
    });

    it('matched: Stage 2b fuzzy tie-break selects closest co-brewer', async () => {
      const c1: SearchResult = {
        bid: 8001,
        beer_name: 'Extraordinary Magnificent Superb Gamma',
        brewery_name: 'Browar Sarabanda',
        style: 'Fruit Beer',
        abv: 5.0,
        global_rating: 3.6,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 8002,
        beer_name: 'Extraordinary Magnificent Superb Gamma',
        brewery_name: 'Palatum',
        style: 'Fruit Beer',
        abv: 5.5,
        global_rating: 3.6,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Extraordinary Magnificent Superb Delta',
        abv: 5.0,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: c1,
      });
    });

    it('matched: delta exactly at ABV_TOLERANCE (0.30) is accepted', async () => {
      const c1: SearchResult = {
        bid: 351,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.8,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 352,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 5.5,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: c1,
      });
    });

    it('matched: injective bipartite assignment handles joint candidate matching multiple collab parts', async () => {
      const jointCand: SearchResult = {
        bid: 701,
        beer_name: 'Wheat Love',
        brewery_name: 'Sarabanda & Palatum',
        style: 'Wheat Beer',
        abv: 4.8,
        global_rating: 3.60,
        rating_count: 50,
      };
      const sarabandaOnly: SearchResult = {
        bid: 702,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const search = fakeSearch(() => [jointCand, sarabandaOnly]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out).toEqual({
        kind: 'matched',
        result: sarabandaOnly,
      });
    });

    it('not_found: non-collab brewery with candidates from alias-matched breweries fails closed', async () => {
      const c1: SearchResult = {
        bid: 101,
        beer_name: 'Pils',
        brewery_name: 'Browar Nepomucen',
        style: 'Pilsner',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 102,
        beer_name: 'Pils',
        brewery_name: 'Nepo',
        style: 'Pilsner',
        abv: 4.8,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Browar Nepomucen',
        name: 'Pils',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: candidates with identical equidistant ABVs fail closed', async () => {
      const c1: SearchResult = {
        bid: 301,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 302,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: candidates with equidistant ABVs under floating point representation fail closed', async () => {
      const c1: SearchResult = {
        bid: 311,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 3.9,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 312,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.1,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.0,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: candidates with different names fail closed', async () => {
      const c1: SearchResult = {
        bid: 321,
        beer_name: 'Wheat Love Alpha',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 322,
        beer_name: 'Wheat Love Beta',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.8,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: candidate with null ABV fails closed', async () => {
      const c1: SearchResult = {
        bid: 331,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 332,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: null,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: both candidates belonging to the same co-brewer fail closed', async () => {
      const c1: SearchResult = {
        bid: 341,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 342,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.8,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: null input ABV with low candidate ABVs fails closed', async () => {
      const c1: SearchResult = {
        bid: 501,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 0.1,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 502,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 0.2,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: delta exceeding ABV_TOLERANCE (0.31) fails closed', async () => {
      const c1: SearchResult = {
        bid: 361,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.81,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 362,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 5.5,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: winner ABV exceeding ABV_TOLERANCE fails closed', async () => {
      const c1: SearchResult = {
        bid: 401,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 5.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 402,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 6.0,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: non-finite input ABV (NaN) fails closed', async () => {
      const search = fakeSearch(() => [sarabandaCand, palatumCand]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: NaN,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: candidate with non-finite ABV (NaN) fails closed', async () => {
      const c1: SearchResult = {
        bid: 411,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: NaN,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 412,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: unrounded delta exceeding ABV_TOLERANCE (0.304) fails closed', async () => {
      const c1: SearchResult = {
        bid: 421,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.804,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 422,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 5.5,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });

    it('not_found: more tied candidates than collaboration parts (pigeonhole) fails closed', async () => {
      const c1: SearchResult = {
        bid: 431,
        beer_name: 'Wheat Love',
        brewery_name: 'Browar Sarabanda',
        style: 'Wheat Beer',
        abv: 4.5,
        global_rating: 3.65,
        rating_count: 50,
      };
      const c2: SearchResult = {
        bid: 432,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.6,
        global_rating: 3.60,
        rating_count: 50,
      };
      const c3: SearchResult = {
        bid: 433,
        beer_name: 'Wheat Love',
        brewery_name: 'Palatum',
        style: 'Wheat Beer',
        abv: 4.7,
        global_rating: 3.60,
        rating_count: 50,
      };
      const search = fakeSearch(() => [c1, c2, c3]);
      const out = await lookupBeer({
        brewery: 'Sarabanda & Palatum Brewery',
        name: 'Wheat Love 11°',
        abv: 4.5,
        search,
      });
      expect(out.kind).toBe('not_found');
    });
  });

  describe('#484 alcohol-class gate & candidate ABV 0', () => {
    test('alcohol-class gate: candidate with abv null but non-alcoholic style is rejected on descriptor retry', async () => {
      const search: BeerSearch = {
        search: async (query: string) => {
          if (/lager/i.test(query)) return [];
          return [{
            bid: 998,
            beer_name: 'Heineken',
            brewery_name: 'Heineken',
            style: 'Non-Alcoholic - Lager',
            abv: null,
            global_rating: 2.5,
          }];
        },
      };

      const out = await lookupBeer({ brewery: 'Heineken', name: 'Heineken Lager', abv: 5.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('alcohol-class gate: candidate with known positive ABV <= 0.7 is rejected for alcoholic input', async () => {
      const search: BeerSearch = {
        search: async (query: string) => {
          if (/lager/i.test(query)) return [];
          return [{
            bid: 997,
            beer_name: 'Heineken',
            brewery_name: 'Heineken',
            style: 'Lager',
            abv: 0.5,
            global_rating: 2.5,
          }];
        },
      };

      const out = await lookupBeer({ brewery: 'Heineken', name: 'Heineken Lager', abv: 5.0, search });
      expect(out.kind).toBe('not_found');
    });

    test('alcohol-class gate: candidate with unknown ABV (null) and regular style is not treated as non-alcoholic', async () => {
      const search: BeerSearch = {
        search: async (query: string) => {
          if (/lager/i.test(query)) return [];
          return [{
            bid: 12345,
            beer_name: 'Zero Gravity Conehead',
            brewery_name: 'Zero Gravity',
            style: 'IPA - American',
            abv: null,
            global_rating: 3.8,
          }];
        },
      };

      const out = await lookupBeer({ brewery: 'Zero Gravity', name: 'Conehead Lager', abv: 6.5, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(12345);
    });

    test('alcohol-class gate: candidate with known alcoholic ABV is not treated as non-alcoholic', async () => {
      const search: BeerSearch = {
        search: async (query: string) => {
          if (/lager/i.test(query)) return [];
          return [{
            bid: 12345,
            beer_name: 'Zero Gravity Conehead',
            brewery_name: 'Zero Gravity',
            style: 'IPA - American',
            abv: 6.5,
            global_rating: 3.8,
          }];
        },
      };

      const out = await lookupBeer({ brewery: 'Zero Gravity', name: 'Conehead Lager', abv: 6.5, search });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(12345);
    });

    describe('#653 leading article normalization in lookup', () => {
      const stonewallCandidates = [
        {
          bid: 2885563,
          beer_name: 'The Stonewall Inn IPA',
          brewery_name: 'Brooklyn Brewery',
          style: 'IPA - Session',
          abv: 4.0,
          rating_count: 122449,
          global_rating: 3.42,
        },
        {
          bid: 6992173,
          beer_name: 'The Stonewall Inn IPA Session IPA',
          brewery_name: 'Brooklyn Brewery',
          style: 'IPA - Session',
          abv: 4.6,
          rating_count: 50,
          global_rating: 3.39,
        },
      ];

      test('matches candidate with leading "The" when input lacks it and ABV 4.6 selects European variant', async () => {
        const search = fakeSearch(() => stonewallCandidates);

        const out = await lookupBeer({
          brewery: 'Brooklyn Brewery',
          name: 'Brooklyn Stonewall Inn IPA 10,6°',
          abv: 4.6,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(6992173);
      });

      test('matches candidate with leading "The" when input ABV 4.0 selects canonical US variant', async () => {
        const search = fakeSearch(() => stonewallCandidates);

        const out = await lookupBeer({
          brewery: 'Brooklyn Brewery',
          name: 'Brooklyn Stonewall Inn IPA',
          abv: 4.0,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(2885563);
      });

      test('matches candidate with leading "The" when input ABV is null, picking dominant candidate', async () => {
        const search = fakeSearch(() => stonewallCandidates);

        const out = await lookupBeer({
          brewery: 'Brooklyn Brewery',
          name: 'Brooklyn Stonewall Inn IPA',
          abv: null,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(2885563);
      });

      test('matches candidate when input has leading "The" and candidate lacks it (remainder >= 2 tokens)', async () => {
        const search = fakeSearch(() => [
          {
            bid: 11111,
            beer_name: 'Stonewall Inn IPA',
            brewery_name: 'Brooklyn Brewery',
            style: 'IPA - Session',
            abv: 4.6,
            global_rating: 3.39,
          },
        ]);

        const out = await lookupBeer({
          brewery: 'Brooklyn Brewery',
          name: 'The Stonewall Inn IPA',
          abv: 4.6,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(11111);
      });

      test('distinguishes "The End" from "End" when both exist in pool', async () => {
        const search = fakeSearch(() => [
          {
            bid: 22222,
            beer_name: 'End',
            brewery_name: 'Pinta',
            style: 'Stout',
            abv: 5.0,
            global_rating: 3.5,
          },
          {
            bid: 22223,
            beer_name: 'The End',
            brewery_name: 'Pinta',
            style: 'Stout',
            abv: 5.0,
            global_rating: 3.5,
          },
        ]);

        const out = await lookupBeer({
          brewery: 'Pinta',
          name: 'The End',
          abv: 5.0,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(22223);
      });

      test('matches multi-token name with leading "The" against candidate without "The"', async () => {
        const search = fakeSearch(() => [
          {
            bid: 22223,
            beer_name: 'End Of Days',
            brewery_name: 'Pinta',
            style: 'Stout',
            abv: 5.0,
            global_rating: 3.5,
          },
        ]);

        const out = await lookupBeer({
          brewery: 'Pinta',
          name: 'The End Of Days',
          abv: 5.0,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(22223);
      });

      test('correctly matches beer from brewery whose name starts with "The"', async () => {
        const search = fakeSearch(() => [
          {
            bid: 99999,
            beer_name: 'Barrel Pie',
            brewery_name: 'The Bruery',
            style: 'Stout - Imperial / Double',
            abv: 10.0,
            global_rating: 4.1,
          },
        ]);

        const out = await lookupBeer({
          brewery: 'The Bruery',
          name: 'The Bruery Barrel Pie',
          abv: 10.0,
          search,
        });

        expect(out.kind).toBe('matched');
        assert(out.kind === 'matched');
        expect(out.result.bid).toBe(99999);
      });
    });
  });

  describe('#393 sibling pool candidate depth', () => {
    test('exact 1-token candidate at rank 6 matches when top 5 lacks the base product', async () => {
      // CITADEL Томатка case (#393):
      // The true product "Томатка" (5.0%) is at rank 6 (index 5).
      // Variants at ranks 1-5 have flavour suffixes ("Томатка: Аджика", etc.) with 4.4% ABV.
      const candidates: SearchResult[] = [
        { bid: 101, beer_name: 'Томатка: Лайм, Копчений Чилі, Селера, Кінза, Часник', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 5.2, global_rating: 4.0 },
        { bid: 102, beer_name: 'Томатка: Аджика', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 4.4, global_rating: 3.9 },
        { bid: 103, beer_name: 'Томатка: Шалена Маринара Скорпіон', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 4.4, global_rating: 3.9 },
        { bid: 104, beer_name: 'Томатка Аджика 2.0', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 4.4, global_rating: 3.8 },
        { bid: 105, beer_name: 'Томатка: Маринара', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 4.4, global_rating: 3.9 },
        { bid: 6697878, beer_name: 'Томатка', brewery_name: 'CITADEL Brewpub', style: 'Sour - Tomato / Vegetable Gose', abv: 5.0, global_rating: 3.89 },
        { bid: 107, beer_name: 'Томатка: Том Ям Каролінський Жнець', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 5.0, global_rating: 4.1 },
        { bid: 108, beer_name: 'Томатка: Барбекю', brewery_name: 'CITADEL Brewpub', style: 'Sour', abv: 5.0, global_rating: 3.9 },
      ];

      // With truncated 5 candidates, rank 6 exact match is missing, resulting in not_found:
      const truncatedSearch = fakeSearch(() => candidates.slice(0, 5));
      const truncatedOut = await lookupBeer({
        brewery: 'CITADEL',
        name: 'Томатка',
        abv: 5.0,
        search: truncatedSearch,
      });
      expect(truncatedOut.kind).toBe('not_found');

      // With full candidates (hitsPerPage = 15), rank 6 exact match enters pool and wins:
      const fullSearch = fakeSearch(() => candidates);
      const fullOut = await lookupBeer({
        brewery: 'CITADEL',
        name: 'Томатка',
        abv: 5.0,
        search: fullSearch,
      });
      expect(fullOut.kind).toBe('matched');
      assert(fullOut.kind === 'matched');
      expect(fullOut.result.bid).toBe(6697878);
    });

    test('Magic Road Stout: exact 1-token candidate at rank 7 resolves tie between top-5 variants', async () => {
      // Magic Road Stout case (#393):
      // The true product "Stout" @ 4.5% is at rank 7 (index 6, 35 ratings).
      // Top 5 contains two other 4.5% stouts (Only Dry Stout, Simple Stout), creating a tie.
      const candidates: SearchResult[] = [
        { bid: 301, beer_name: 'Foreign Extra Stout', brewery_name: 'Magic Road', style: 'Stout', abv: 8.1, global_rating: 3.8, rating_count: 645 },
        { bid: 302, beer_name: '3rd Anniversary Imperial Stout', brewery_name: 'Magic Road', style: 'Stout', abv: 14.0, global_rating: 4.1, rating_count: 308 },
        { bid: 303, beer_name: 'Only Dry Stout', brewery_name: 'Magic Road', style: 'Stout - Irish Dry', abv: 4.5, global_rating: 3.6, rating_count: 257 },
        { bid: 304, beer_name: 'Maple Chocolate Imperial Stout', brewery_name: 'Magic Road', style: 'Stout', abv: 16.0, global_rating: 3.9, rating_count: 101 },
        { bid: 305, beer_name: 'Simple Stout', brewery_name: 'Magic Road', style: 'Stout - Irish Dry', abv: 4.5, global_rating: 3.5, rating_count: 41 },
        { bid: 306, beer_name: 'One More Ice', brewery_name: 'Magic Road', style: 'Stout', abv: 15.0, global_rating: 4.0, rating_count: 37 },
        { bid: 6632734, beer_name: 'Stout', brewery_name: 'Magic Road', style: 'Stout - Irish Dry', abv: 4.5, global_rating: 3.5, rating_count: 35 },
      ];

      // With 5 candidates, Only Dry Stout and Simple Stout tie at score 1.0 / ABV 4.5% without dominance -> not_found:
      const truncatedOut = await lookupBeer({
        brewery: 'Magic Road',
        name: 'Stout',
        abv: 4.5,
        search: fakeSearch(() => candidates.slice(0, 5)),
      });
      expect(truncatedOut.kind).toBe('not_found');

      // With full candidates (hitsPerPage = 15), exact name "Stout" at rank 7 wins:
      const fullOut = await lookupBeer({
        brewery: 'Magic Road',
        name: 'Stout',
        abv: 4.5,
        search: fakeSearch(() => candidates),
      });
      expect(fullOut.kind).toBe('matched');
      assert(fullOut.kind === 'matched');
      expect(fullOut.result.bid).toBe(6632734);
    });

    test('boundary: exact match at 15th position (index 14) is reachable and matches', async () => {
      const candidates: SearchResult[] = Array.from({ length: 15 }, (_, i) => ({
        bid: 500 + i,
        beer_name: i === 14 ? 'True Target' : `Variant #${i + 1} Target`,
        brewery_name: 'Craft Brewery',
        style: 'IPA',
        abv: i === 14 ? 6.0 : 6.5,
        global_rating: 3.8,
        rating_count: 100 - i,
      }));

      const out = await lookupBeer({
        brewery: 'Craft Brewery',
        name: 'True Target',
        abv: 6.0,
        search: fakeSearch(() => candidates),
      });
      expect(out.kind).toBe('matched');
      assert(out.kind === 'matched');
      expect(out.result.bid).toBe(514); // index 14
    });

    test('generic style name with multiple single-hop variants safely returns not_found preserving all candidates', async () => {
      // Nieczajna Session IPA case (#393/#803):
      // Tap has generic "Session IPA 12°" @ 5.0%.
      // Sibling pool has 12 variants, multiple sharing 5.0% ABV.
      const candidates: SearchResult[] = [
        { bid: 201, beer_name: 'Session Black IPA Konkursowe', brewery_name: 'Browar Nieczajna', style: 'IPA', abv: 5.3, global_rating: 3.84 },
        { bid: 202, beer_name: 'DDH Session Black IPA', brewery_name: 'Browar Nieczajna', style: 'IPA', abv: 4.9, global_rating: 3.74 },
        { bid: 203, beer_name: 'Talus Single Hop Session IPA', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.0, global_rating: 3.8 },
        { bid: 204, beer_name: 'Session IPA', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.9, global_rating: 3.63 },
        { bid: 205, beer_name: 'New England Session IPA', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.0, global_rating: 3.68 },
        { bid: 206, beer_name: 'DDH Session IPA Footgator 2.0', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 4.9, global_rating: 3.68 },
        { bid: 207, beer_name: 'Session IPA HBC 586', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.1, global_rating: 3.58 },
        { bid: 208, beer_name: 'Cascade Single Hop Session IPA', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.0, global_rating: 3.73 },
        { bid: 209, beer_name: 'Session West Coast IPA', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.0, global_rating: 3.66 },
        { bid: 210, beer_name: 'Session IPA Citra', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.2, global_rating: 3.5 },
        { bid: 6828812, beer_name: 'Session IPA - Single Hop: NZ Rhapzody', brewery_name: 'Browar Nieczajna', style: 'IPA - Other', abv: 5.0, global_rating: 3.5 },
        { bid: 6999832, beer_name: 'Session IPA - Nelson Sauvin & Riwaka', brewery_name: 'Browar Nieczajna', style: 'IPA - Session', abv: 5.0, global_rating: 3.5 },
      ];

      const search = fakeSearch(() => candidates);
      const out = await lookupBeer({
        brewery: 'Browar Nieczajna Brewery',
        name: 'Session IPA 12°',
        abv: 5.0,
        search,
      });
      expect(out.kind).toBe('not_found');
      assert(out.kind === 'not_found');
      // Assert that all 12 candidates were passed to lookup and retained in triage evidence:
      expect(out.candidates).toHaveLength(12);
      expect(out.candidates.map((c) => c.bid)).toEqual(candidates.map((c) => c.bid));
    });
  });
});

describe('#927 trailing Ale/Fruit Ale suffix rescue', () => {
  const mangoCandidates: SearchResult[] = [
    {
      bid: 4951287,
      beer_name: 'Mango Fruit Ale',
      brewery_name: 'Reden',
      style: 'Fruit Beer',
      abv: 5.6,
      global_rating: 3.5,
      rating_count: 263,
    },
    {
      bid: 5879770,
      beer_name: 'Ananas & Mango & Marakuja',
      brewery_name: 'Reden',
      style: 'Sour - Fruited',
      abv: 5.5,
      global_rating: 3.6,
      rating_count: 23,
    },
    {
      bid: 6215830,
      beer_name: 'Mango Session Fruit Ale',
      brewery_name: 'Reden',
      style: 'IPA - Session',
      abv: 4.5,
      global_rating: 3.4,
      rating_count: 12,
    },
    {
      bid: 3402301,
      beer_name: 'Mangomeda',
      brewery_name: 'Minibrowar Reden',
      style: 'Mead',
      abv: 5.5,
      global_rating: 3.7,
      rating_count: 9,
    },
  ];

  const piernikoweCandidates: SearchResult[] = [
    {
      bid: 5179531,
      beer_name: 'Piernikowe Ale',
      brewery_name: 'Browar Nowomiejski',
      style: 'Spiced / Herbed Beer',
      abv: 7.5,
      global_rating: 3.4,
      rating_count: 32,
    },
    {
      bid: 6551432,
      beer_name: 'Piernikowe Ale',
      brewery_name: 'Browar Nowomiejski',
      style: 'Other',
      abv: null,
      global_rating: 0,
      rating_count: 1,
    },
  ];

  test('rescues #68275 Reden Brewery / Mango 15° @ 5.6% to Mango Fruit Ale', async () => {
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango 15°',
      abv: 5.6,
      search: fakeSearch(() => mangoCandidates),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(4951287);
  });

  test('rescues #68326 Nowomiejski Brewery / Piernikowe 18° @ 7.5% to Piernikowe Ale', async () => {
    const out = await lookupBeer({
      brewery: 'Nowomiejski Brewery',
      name: 'Piernikowe 18°',
      abv: 7.5,
      search: fakeSearch(() => piernikoweCandidates),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(5179531);
  });

  test('refuses when input ABV is missing (Piernikowe 18°)', async () => {
    const out = await lookupBeer({
      brewery: 'Nowomiejski Brewery',
      name: 'Piernikowe 18°',
      abv: null,
      search: fakeSearch(() => piernikoweCandidates),
    });
    expect(out.kind).toBe('not_found');
  });

  test('refuses when ABV contradicts candidate (Mango 15° @ 4.5%)', async () => {
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango 15°',
      abv: 4.5,
      search: fakeSearch(() => [mangoCandidates[0], mangoCandidates[1]]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('does not strip intermediate style tokens (Mango Session Fruit Ale)', async () => {
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango 15°',
      abv: 4.5,
      search: fakeSearch(() => [mangoCandidates[2], mangoCandidates[1]]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('refuses cross-style match when STYLE_WORDS stripped a style token (Dead Guy IPA -> Dead Guy Ale)', async () => {
    const out = await lookupBeer({
      brewery: 'Rogue Ales',
      name: 'Dead Guy IPA',
      abv: 6.8,
      search: fakeSearch(() => [
        {
          bid: 800001,
          beer_name: 'Dead Guy Ale',
          brewery_name: 'Rogue Ales',
          style: 'Bock - Maibock',
          abv: 6.8,
          global_rating: 3.7,
          rating_count: 50,
        },
        {
          bid: 800002,
          beer_name: 'Dead Guy Red',
          brewery_name: 'Rogue Ales',
          style: 'Red Ale',
          abv: 6.8,
          global_rating: 3.6,
          rating_count: 40,
        },
      ]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('preserves cross-style guard across #353 descriptor retry (Reden / Mango IPA)', async () => {
    const queries: string[] = [];
    const responses = new Map<string, SearchResult[]>([
      ['Reden Mango IPA', []],
      ['Reden Mango', mangoCandidates],
    ]);
    const search: BeerSearch = {
      search: async (query: string) => {
        queries.push(query);
        return responses.get(query)!;
      },
    };
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango IPA',
      abv: 5.6,
      search,
    });
    expect(queries).toEqual(['Reden Mango IPA', 'Reden Mango']);
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates.map((c) => c.bid)).toEqual(mangoCandidates.map((c) => c.bid));
  });

  test('refuses ambiguous Mango Ale + Mango Fruit Ale when Stage 2a.5 ties', async () => {
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango 15°',
      abv: 5.6,
      search: fakeSearch(() => [
        {
          bid: 900001,
          beer_name: 'Mango Ale',
          brewery_name: 'Reden',
          style: 'Fruit Beer',
          abv: 5.6,
          global_rating: 3.5,
          rating_count: 100,
        },
        {
          bid: 900002,
          beer_name: 'Mango Gold',
          brewery_name: 'Reden',
          style: 'Blonde Ale',
          abv: 5.0,
          global_rating: 3.4,
          rating_count: 80,
        },
        mangoCandidates[0],
      ]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains in favour of direct candidate when both Islay Whisky Cask and Islay Whisky Cask Ale exist', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Islay Whisky Cask',
      abv: 7.4,
      search: fakeSearch(() => [
        {
          bid: 59498,
          beer_name: 'Islay Whisky Cask',
          brewery_name: 'Browar Testowy',
          style: 'Porter',
          abv: 7.4,
          global_rating: 3.9,
          rating_count: 40,
        },
        {
          bid: 59499,
          beer_name: 'Islay Whisky Cask Ale (2022)',
          brewery_name: 'Browar Testowy',
          style: 'Strong Ale',
          abv: 7.4,
          global_rating: 3.8,
          rating_count: 35,
        },
      ]),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(59498);
  });

  test('refuses when tied direct 1-token candidates exist alongside trailing Ale candidate', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Cask',
      abv: 7.4,
      search: fakeSearch(() => [
        {
          bid: 59501,
          beer_name: 'Cask',
          brewery_name: 'Browar Testowy',
          style: 'Porter',
          abv: 5.0,
          global_rating: 3.9,
          rating_count: 40,
        },
        {
          bid: 59502,
          beer_name: 'Cask',
          brewery_name: 'Browar Testowy',
          style: 'Stout',
          abv: 5.0,
          global_rating: 3.8,
          rating_count: 35,
        },
        {
          bid: 59503,
          beer_name: 'Cask Ale',
          brewery_name: 'Browar Testowy',
          style: 'Strong Ale',
          abv: 7.4,
          global_rating: 3.8,
          rating_count: 30,
        },
      ]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('refuses alcohol-class mismatch (alcoholic input vs Non-Alcoholic Fruit Ale)', async () => {
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango 15°',
      abv: 5.6,
      search: fakeSearch(() => [
        {
          bid: 910001,
          beer_name: 'Mango Fruit Ale',
          brewery_name: 'Reden',
          style: 'Non-Alcoholic - Fruited',
          abv: 5.6,
          global_rating: 3.5,
          rating_count: 120,
        },
      ]),
    });
    expect(out.kind).toBe('not_found');
  });
  test('refuses non-finite (NaN) input ABV', async () => {
    const out = await lookupBeer({
      brewery: 'Nowomiejski Brewery',
      name: 'Piernikowe 18°',
      abv: Number.NaN,
      search: fakeSearch(() => piernikoweCandidates),
    });
    expect(out.kind).toBe('not_found');
  });

  test('refuses candidate with non-finite (NaN) ABV', async () => {
    const out = await lookupBeer({
      brewery: 'Nowomiejski Brewery',
      name: 'Piernikowe 18°',
      abv: 7.5,
      search: fakeSearch(() => [
        { ...piernikoweCandidates[0], abv: Number.NaN },
        piernikoweCandidates[1],
      ]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains after #271 head retry when direct original-name candidate is in pool', async () => {
    const queries: string[] = [];
    const retryPool: SearchResult[] = [
      {
        bid: 920001,
        beer_name: 'Mango, Raspberry',
        brewery_name: 'Reden',
        style: 'Sour - Fruited',
        abv: 5.6,
        global_rating: 3.6,
        rating_count: 50,
      },
      {
        bid: 920002,
        beer_name: 'Mango Ale',
        brewery_name: 'Reden',
        style: 'Fruit Beer',
        abv: 5.6,
        global_rating: 3.6,
        rating_count: 50,
      },
      {
        bid: 920003,
        beer_name: 'Mango Gold',
        brewery_name: 'Reden',
        style: 'Blonde Ale',
        abv: 5.0,
        global_rating: 3.5,
        rating_count: 40,
      },
    ];
    const responses = new Map<string, SearchResult[]>([
      ['Reden Mango, Raspberry', []],
      ['Reden Mango', retryPool],
    ]);
    const search: BeerSearch = {
      search: async (query: string) => {
        queries.push(query);
        return responses.get(query)!;
      },
    };
    const out = await lookupBeer({
      brewery: 'Reden Brewery',
      name: 'Mango, Raspberry',
      abv: 5.6,
      search,
    });
    expect(queries).toEqual(['Reden Mango, Raspberry', 'Reden Mango']);
    expect(out.kind).toBe('not_found');
  });

  test('matches Orchard Fruit -> Orchard Fruit Ale even when Orchard Fruit Fruit Ale is absent/ambiguous', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Orchard Fruit',
      abv: 5.5,
      search: fakeSearch(() => [
        {
          bid: 930001,
          beer_name: 'Orchard Fruit Ale',
          brewery_name: 'Browar Testowy',
          style: 'Fruit Beer',
          abv: 5.5,
          global_rating: 3.6,
          rating_count: 40,
        },
        {
          bid: 930002,
          beer_name: 'Orchard Fruit Fruit Ale',
          brewery_name: 'Browar Testowy',
          style: 'Fruit Beer',
          abv: 5.5,
          global_rating: 3.5,
          rating_count: 40,
        },
        {
          bid: 930004,
          beer_name: 'Orchard Fruit Red',
          brewery_name: 'Browar Testowy',
          style: 'Fruit Beer',
          abv: 5.0,
          global_rating: 3.4,
          rating_count: 30,
        },
      ]),
    });
    expect(out.kind).toBe('not_found');

    const singleOut = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Orchard Fruit',
      abv: 5.5,
      search: fakeSearch(() => [
        {
          bid: 930001,
          beer_name: 'Orchard Fruit Ale',
          brewery_name: 'Browar Testowy',
          style: 'Fruit Beer',
          abv: 5.5,
          global_rating: 3.6,
          rating_count: 40,
        },
        {
          bid: 930003,
          beer_name: 'Orchard Fruit Honey',
          brewery_name: 'Browar Testowy',
          style: 'Fruit Beer',
          abv: 5.5,
          global_rating: 3.5,
          rating_count: 40,
        },
      ]),
    });
    expect(singleOut.kind).toBe('matched');
    assert(singleOut.kind === 'matched');
    expect(singleOut.result.bid).toBe(930001);
  });

  test('refuses trailing Ale match after #271 head retry drops explicit flavour (Orchard Fruit, Raspberry)', async () => {
    const queries: string[] = [];
    const retryPool: SearchResult[] = [
      {
        bid: 930001,
        beer_name: 'Orchard Fruit Ale',
        brewery_name: 'Browar Testowy',
        style: 'Fruit Beer',
        abv: 5.5,
        global_rating: 3.6,
        rating_count: 40,
      },
      {
        bid: 930003,
        beer_name: 'Orchard Fruit Honey',
        brewery_name: 'Browar Testowy',
        style: 'Fruit Beer',
        abv: 5.5,
        global_rating: 3.5,
        rating_count: 40,
      },
    ];
    const responses = new Map<string, SearchResult[]>([
      ['Testowy Orchard Fruit, Raspberry', []],
      ['Testowy Orchard Fruit', retryPool],
    ]);
    const search: BeerSearch = {
      search: async (query: string) => {
        queries.push(query);
        return responses.get(query)!;
      },
    };
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Orchard Fruit, Raspberry',
      abv: 5.5,
      search,
    });
    expect(queries).toEqual(['Testowy Orchard Fruit, Raspberry', 'Testowy Orchard Fruit']);
    expect(out.kind).toBe('not_found');
  });
});

describe('#953 abbreviated <N>Y anniversary tokens', () => {
  test('matches 10Y Recovery 40° to 10 Years: Recovery (bid 6728577)', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6728577,
        beer_name: '10 Years: Recovery',
        brewery_name: 'Moersleutel Craft Brewery',
        style: 'Stout - Imperial / Double',
        abv: 14,
        global_rating: 4.15,
        rating_count: 3403,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Moersleutel Brewery',
      name: '10Y Recovery 40°',
      abv: 14.0,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6728577 } });
  });

  test('rejects mismatched anniversary year (10Y vs 12 Years) at matching ABV', async () => {
    const search = fakeSearch(() => [
      {
        bid: 6728577,
        beer_name: '12 Years: Recovery',
        brewery_name: 'Moersleutel Craft Brewery',
        style: 'Stout - Imperial / Double',
        abv: 14,
        global_rating: 4.15,
        rating_count: 3403,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Moersleutel Brewery',
      name: '10Y Recovery 40°',
      abv: 14.0,
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#970 Dobrusska Brewery double-s alias rescue', () => {
  test('matches Dobrusska Brewery / Dobrusska 11° (4.4%) to Rodinný pivovar Rampušák Dobrušská 11 (bid 654837)', async () => {
    const search = fakeSearch(() => [
      {
        bid: 654837,
        beer_name: 'Dobrušská 11',
        brewery_name: 'Rodinný pivovar Rampušák',
        style: 'Pilsner - Czech / Bohemian',
        abv: 4.4,
        global_rating: 3.42,
        brewery_alias: ['rampusak dobruska', 'starocesky pivovarek'],
        alias_alt: ['dobrusska jedenactka'],
        rating_count: 1260,
      },
      {
        bid: 5987923,
        beer_name: 'Dobrušská 11 Nefiltrovaná',
        brewery_name: 'Rodinný pivovar Rampušák',
        style: 'Lager - Světlé (Czech Pale)',
        abv: 4.4,
        global_rating: 3.59,
        brewery_alias: ['rampusak dobruska', 'starocesky pivovarek'],
        alias_alt: [],
        rating_count: 42,
      },
      {
        bid: 445768,
        beer_name: 'Rampušák 12',
        brewery_name: 'Rodinný pivovar Rampušák',
        style: 'Pilsner - Czech / Bohemian',
        abv: 4.9,
        global_rating: 3.45,
        brewery_alias: ['rampusak dobruska', 'starocesky pivovarek'],
        alias_alt: [],
        rating_count: 1941,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Dobrusska Brewery',
      name: 'Dobrusska 11°',
      abv: 4.4,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 654837 } });
  });

  test('does not match Dobrusska 11° to a different beer from the same brewery when Dobrušská 11 is absent', async () => {
    const search = fakeSearch(() => [
      {
        bid: 445768,
        beer_name: 'Rampušák 12',
        brewery_name: 'Rodinný pivovar Rampušák',
        style: 'Pilsner - Czech / Bohemian',
        abv: 4.9,
        global_rating: 3.45,
        brewery_alias: ['rampusak dobruska', 'starocesky pivovarek'],
        alias_alt: [],
        rating_count: 1941,
      },
    ]);
    const out = await lookupBeer({
      brewery: 'Dobrusska Brewery',
      name: 'Dobrusska 11°',
      abv: 4.4,
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#977 KAZIEMIERZ brewery typo: alcohol-free Pilsiwko', () => {
  const pilsiwko = {
    bid: 3237326,
    beer_name: 'Pilsiwko',
    brewery_name: 'Browar Kazimierz',
    style: 'Pilsner - German',
    abv: 4.4,
    global_rating: 3.32,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 1683,
  };
  const pilsiwko0 = {
    bid: 6213803,
    beer_name: 'Pilsiwko 0%',
    brewery_name: 'Browar Kazimierz',
    style: 'Pilsner - German',
    abv: null,
    global_rating: 3.32,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 50,
  };
  const koscierskie = {
    bid: 5943573,
    beer_name: 'Kościerskie Pilsiwko',
    brewery_name: 'Browar Kazimierz',
    style: 'Pilsner - Other',
    abv: 4.4,
    global_rating: null,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 9,
  };

  test('matches KAZIEMIERZ Brewery / Pilsiwko @ 0.0 to Browar Kazimierz Pilsiwko 0% (bid 6213803)', async () => {
    const search = fakeSearch(() => [pilsiwko, pilsiwko0, koscierskie]);
    const out = await lookupBeer({
      brewery: 'KAZIEMIERZ Brewery',
      name: 'Pilsiwko',
      abv: 0,
      style: 'BEZALKOHOLOWY PILS',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6213803 } });
  });

  test('does not match the alcohol-free tap to the 4.4% Pilsiwko when the 0% beer is absent', async () => {
    const search = fakeSearch(() => [pilsiwko, koscierskie]);
    const out = await lookupBeer({
      brewery: 'KAZIEMIERZ Brewery',
      name: 'Pilsiwko',
      abv: 0,
      style: 'BEZALKOHOLOWY PILS',
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});


describe('#1088 Polish hop fraction without local EXP', () => {
  const recraftExp320 = {
    bid: 5487910,
    beer_name: 'Polish Hazy IPA: Amora Preta & Exp 3/20',
    brewery_name: 'ReCraft',
    style: 'IPA - New England / Hazy',
    abv: 4.8,
    global_rating: 3.69,
    brewery_alias: ['browar recraft', 'recraft brewery'],
    alias_alt: [],
    rating_count: 261,
  };

  test('matches RECRAFT Brewery / Hazy Polish IPA Amora Preta & 3/20 14° to bid 5487910', async () => {
    const search = fakeSearch(() => [recraftExp320]);
    const out = await lookupBeer({
      brewery: 'RECRAFT Brewery',
      name: 'Hazy Polish IPA Amora Preta & 3/20 14°',
      abv: 4.8,
      style: 'Hazy Polish IPA',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5487910 } });
  });

  test('does not match when candidate carries a different Polish hop fraction (EXP 2/20)', async () => {
    const search = fakeSearch(() => [{
      ...recraftExp320,
      bid: 9999999,
      beer_name: 'Polish Hazy IPA: Amora Preta & Exp 2/20',
    }]);
    const out = await lookupBeer({
      brewery: 'RECRAFT Brewery',
      name: 'Hazy Polish IPA Amora Preta & 3/20 14°',
      abv: 4.8,
      style: 'Hazy Polish IPA',
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#511 initialism and style abbreviation lookup', () => {
  test('matches 30036 Moczybroda Brewery / LSD @ 3.5 to Light Sour Delicious (bid 3302091)', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, alias_alt: ['LSD'] , global_rating: null },
      { bid: 5692571, beer_name: 'Łódż K...!', brewery_name: 'Moczybroda', style: 'IPA', abv: 4.7, rating_count: 35 , global_rating: null },
      { bid: 6590813, beer_name: 'Lodoherbapa', brewery_name: 'Moczybroda', style: 'APA', abv: 3.0, rating_count: 5 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      style: 'Marakuja Sour Ale',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
  });

  test('matches 37448 Otwocki Brewery / AIPA 15,5° @ 6.3 to American IPA (bid 6846184)', async () => {
    const search = fakeSearch(() => [
      { bid: 6258021, beer_name: 'PINEAPPLE IN (PINE)FOREST HAZY APA', brewery_name: 'Browar Otwocki', style: 'Pale Ale', abv: 5.2, rating_count: 10 , global_rating: null },
      { bid: 6297210, beer_name: "Fruit's Paradise Hazy IPA", brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.2, rating_count: 10 , global_rating: null },
      { bid: 6136380, beer_name: 'West Coast IPA', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.8, rating_count: 10 , global_rating: null },
      { bid: 6429607, beer_name: 'West Coast IPA No3.', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.9, rating_count: 10 , global_rating: null },
      { bid: 6066149, beer_name: 'Double New Zealand IPA', brewery_name: 'Browar Otwocki', style: 'IPA - Imperial / Double', abv: 8.5, rating_count: 10 , global_rating: null },
      { bid: 6753878, beer_name: 'West Coast IPA No5', brewery_name: 'Browar Otwocki', style: 'IPA', abv: null, rating_count: 10 , global_rating: null },
      { bid: 6846184, beer_name: 'American IPA', brewery_name: 'Browar Otwocki', style: 'IPA - American', abv: 6.3, rating_count: 26 , global_rating: null },
      { bid: 7647046, beer_name: 'Hazy IPA', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.6, rating_count: 10 , global_rating: null },
      { bid: 7701095, beer_name: 'Rye IPA', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.6, rating_count: 10 , global_rating: null },
      { bid: 6584411, beer_name: 'West Coast IPA No4', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 6.5, rating_count: 10 , global_rating: null },
      { bid: 6690863, beer_name: 'Hazy Session IPA', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 5.4, rating_count: 10 , global_rating: null },
      { bid: 6687889, beer_name: 'Hazy Ipa Vol.2', brewery_name: 'Browar Otwocki', style: 'IPA', abv: 5.1, rating_count: 10 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Otwocki Brewery',
      name: 'AIPA 15,5°',
      abv: 6.3,
      style: 'American IPA',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6846184 } });
  });

  test('matches 37541 De facto Brewery / Ipa @ 4.7 to India Pale Ale (bid 5300111)', async () => {
    const search = fakeSearch(() => [
      { bid: 5062539, beer_name: 'DDH EXPERIMENTAL IPA', brewery_name: 'Browar De Facto', style: 'IPA', abv: 5.0, rating_count: 20 , global_rating: null },
      { bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 69 , global_rating: null },
      { bid: 5276164, beer_name: 'Guanabana IPA', brewery_name: 'Browar De Facto', style: 'IPA', abv: 5.8, rating_count: 20 , global_rating: null },
      { bid: 6022507, beer_name: 'Leśna Szyszka Black Elderberry Forest IPA', brewery_name: 'Browar De Facto', style: 'IPA', abv: 6.2, rating_count: 20 , global_rating: null },
      { bid: 6447752, beer_name: 'IPA Singe Hop Mosaic', brewery_name: 'Browar De Facto', style: 'IPA', abv: 5.6, rating_count: 20 , global_rating: null },
      { bid: 6022524, beer_name: 'IPA Single Hop Citra', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 36 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'De facto Brewery',
      name: 'Ipa',
      abv: 4.7,
      style: 'Ipa',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5300111 } });
  });

  test('abstains when input ABV is missing (abv: null)', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: null,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when candidate ABV is outside ABV_TOLERANCE (Luckymen IPA 4.8% vs India Pale Ale 5.5%)', async () => {
    const search = fakeSearch(() => [
      { bid: 9100001, beer_name: 'India Pale Ale', brewery_name: 'Luckymen', style: 'IPA', abv: 5.5, rating_count: 50 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Luckymen',
      name: 'IPA',
      abv: 4.8,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when an expansion competitor has unknown ABV (null)', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964 , global_rating: null },
      { bid: 3302092, beer_name: 'Lemon Sour Dream', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: null, rating_count: 10 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains on a truncated search page (15 results)', async () => {
    const fillers: SearchResult[] = Array.from({ length: 14 }, (_, i) => ({
      bid: 9200000 + i,
      beer_name: `Unrelated Lager ${String.fromCharCode(65 + i)}`,
      brewery_name: 'Moczybroda',
      style: 'Lager',
      abv: 5.0,
      rating_count: 5,
      global_rating: null,
    }));
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964 , global_rating: null },
      ...fillers,
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('protects STYLE_WORDS against arbitrary initialism expansion (IPA and Sour)', async () => {
    const ipaSearch = fakeSearch(() => [
      { bid: 9300001, beer_name: 'Intentionally Positive Affirmation', brewery_name: 'Cloudwater', style: 'IPA', abv: 6.5, rating_count: 100 , global_rating: null },
    ]);
    const ipaOut = await lookupBeer({
      brewery: 'Cloudwater',
      name: 'IPA',
      abv: 6.5,
      search: ipaSearch,
    });
    expect(ipaOut.kind).toBe('not_found');

    const sourSearch = fakeSearch(() => [
      { bid: 9300002, beer_name: 'Some Old Ugly Recipe', brewery_name: 'Cloudwater', style: 'Sour', abv: 5.0, rating_count: 100 , global_rating: null },
    ]);
    const sourOut = await lookupBeer({
      brewery: 'Cloudwater',
      name: 'Sour',
      abv: 5.0,
      search: sourSearch,
    });
    expect(sourOut.kind).toBe('not_found');
  });

  test('abstains across #271/#353 retries when headBeforeTail shortens the original name', async () => {
    const search = fakeSearch((q) => {
      if (q.includes('Raspberry')) return [];
      return [
        { bid: 6846184, beer_name: 'American IPA', brewery_name: 'Browar Otwocki', style: 'IPA - American', abv: 6.3, rating_count: 26 , global_rating: null },
      ];
    });
    const out = await lookupBeer({
      brewery: 'Otwocki Brewery',
      name: 'AIPA, Raspberry',
      abv: 6.3,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when two distinct bids match the same initialism and ABV', async () => {
    const search = fakeSearch(() => [
      { bid: 9400001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 50 , global_rating: null },
      { bid: 9400002, beer_name: 'Lime Sugar Dream', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 40 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains when a direct matching candidate is present alongside the expansion', async () => {
    const search = fakeSearch(() => [
      { bid: 9500001, beer_name: 'IPA', brewery_name: 'Browar De Facto', style: 'IPA', abv: 4.7, rating_count: 20 , global_rating: null },
      { bid: 9500002, beer_name: 'IPA', brewery_name: 'Browar De Facto', style: 'IPA', abv: 4.7, rating_count: 20 , global_rating: null },
      { bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 69 , global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'De facto Brewery',
      name: 'Ipa',
      abv: 4.7,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains on 2-letter tokens and SPEC_LABEL_WORDS (AB, IBU)', async () => {
    const abSearch = fakeSearch(() => [
      { bid: 9600001, beer_name: 'Amber Bock', brewery_name: 'Test Brewery', style: 'Bock', abv: 5.0, rating_count: 20 , global_rating: null },
    ]);
    const abOut = await lookupBeer({
      brewery: 'Test Brewery',
      name: 'AB',
      abv: 5.0,
      search: abSearch,
    });
    expect(abOut.kind).toBe('not_found');

    const ibuSearch = fakeSearch(() => [
      { bid: 9600002, beer_name: 'India Brown Union', brewery_name: 'Test Brewery', style: 'Brown Ale', abv: 5.0, rating_count: 20 , global_rating: null },
    ]);
    const ibuOut = await lookupBeer({
      brewery: 'Test Brewery',
      name: 'IBU',
      abv: 5.0,
      search: ibuSearch,
    });
    expect(ibuOut.kind).toBe('not_found');
  });

  test('abstains on alcohol-class mismatch (0.0% vs >= 2.0% and non-alcoholic style vs >= 2.0%)', async () => {
    const nonAlcoInputSearch = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964 , global_rating: null },
    ]);
    const nonAlcoInputOut = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 0.0,
      search: nonAlcoInputSearch,
    });
    expect(nonAlcoInputOut.kind).toBe('not_found');

    const nonAlcoCandSearch = fakeSearch(() => [
      { bid: 9700001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Non-Alcoholic - Sour', abv: 3.5, rating_count: 50 , global_rating: null },
    ]);
    const nonAlcoCandOut = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 3.5,
      search: nonAlcoCandSearch,
    });
    expect(nonAlcoCandOut.kind).toBe('not_found');
  });

  test('abstains on ABV boundary ambiguity when float rounding puts competitor at 0.3000000000000007 (7.6% vs 7.9%)', async () => {
    const search = fakeSearch(() => [
      { bid: 9800001, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.6, rating_count: 50, global_rating: null },
      { bid: 9800002, beer_name: 'Lemon Sour Dream', brewery_name: 'Moczybroda', style: 'Sour', abv: 7.9, rating_count: 40, global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Moczybroda Brewery',
      name: 'LSD',
      abv: 7.6,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  // PR #1135 review (round limit), finding 1: explicit alias claims refused on different pages, outside the
  // strict pool, still name two beers for this row — the rescue must not pick a third one.
  test('abstains when two distinct alias_alt identity hits were refused on separate pages', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q.includes('First')) {
        return [{ bid: 9990001, beer_name: 'Hoppy Thing', brewery_name: 'Unrelated Brewery', style: 'IPA', abv: 9.0, rating_count: 10, global_rating: null, alias_alt: ['First Ipa'] }];
      }
      if (q.includes('Second')) {
        return [{ bid: 9990002, beer_name: 'Other Thing', brewery_name: 'Another Brewery', style: 'IPA', abv: 9.0, rating_count: 10, global_rating: null, alias_alt: ['Second Ipa'] }];
      }
      return [{ bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 69, global_rating: null }];
    });
    const out = await lookupBeer({
      brewery: 'First Brewery / Second Brewery / De facto Brewery',
      name: 'Ipa',
      abv: 4.7,
      search,
    });
    expect(out.kind).toBe('not_found');
    expect(queries.some((q) => q.includes('First'))).toBe(true);
    expect(queries.some((q) => q.includes('Second'))).toBe(true);
  });

  test('still rescues when the alias_alt identity hits refused on separate pages are one bid', async () => {
    const search = fakeSearch((q) => {
      if (q.includes('First')) {
        return [{ bid: 9990001, beer_name: 'Hoppy Thing', brewery_name: 'Unrelated Brewery', style: 'IPA', abv: 9.0, rating_count: 10, global_rating: null, alias_alt: ['First Ipa'] }];
      }
      if (q.includes('Second')) {
        return [{ bid: 9990001, beer_name: 'Hoppy Thing', brewery_name: 'Unrelated Brewery', style: 'IPA', abv: 9.0, rating_count: 10, global_rating: null, alias_alt: ['Second Ipa'] }];
      }
      return [{ bid: 5300111, beer_name: 'India Pale Ale', brewery_name: 'Browar De Facto', style: 'IPA - American', abv: 4.7, rating_count: 69, global_rating: null }];
    });
    const out = await lookupBeer({
      brewery: 'First Brewery / Second Brewery / De facto Brewery',
      name: 'Ipa',
      abv: 4.7,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5300111 } });
  });

  // Finding 2: observations of one bid that tie on every compared field but global_rating.
  test('returns the same payload whichever order two observations differing only in global_rating arrive', async () => {
    const low: SearchResult = { bid: 9990010, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 20, global_rating: 3.61 };
    const high: SearchResult = { ...low, global_rating: 3.84 };
    const run = (first: SearchResult, second: SearchResult) => lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 3.5,
      search: fakeSearch((q) => [q.includes('First') ? first : second]),
    });
    const outA = await run(low, high);
    const outB = await run(high, low);
    expect(outA).toMatchObject({ kind: 'matched', result: { bid: 9990010, global_rating: 3.84 } });
    expect(outB).toMatchObject({ kind: 'matched', result: { bid: 9990010, global_rating: 3.84 } });
  });

  // PR #1135 review on 416fc1a, finding 4: NaN compares false both ways and would leave arrival order deciding.
  test('treats a NaN global_rating as absent, whichever order the observations arrive', async () => {
    const nan: SearchResult = { bid: 9990011, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 20, global_rating: NaN };
    const rated: SearchResult = { ...nan, global_rating: 3.84 };
    const run = (first: SearchResult, second: SearchResult) => lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 3.5,
      search: fakeSearch((q) => [q.includes('First') ? first : second]),
    });
    expect(await run(nan, rated)).toMatchObject({ kind: 'matched', result: { bid: 9990011, global_rating: 3.84 } });
    expect(await run(rated, nan)).toMatchObject({ kind: 'matched', result: { bid: 9990011, global_rating: 3.84 } });
  });

  // Finding 5: the last tie-break reads named fields, so adapter metadata (even a circular one) neither throws
  // nor decides; observations differing only in style still resolve the same way in both orders.
  test('breaks a style-only tie by named fields without serializing extra adapter metadata', async () => {
    const meta: Record<string, unknown> = {};
    meta.self = meta;
    const sour = { bid: 9990012, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 20, global_rating: 3.7, meta } as SearchResult;
    const fruited = { ...sour, style: 'Sour - Fruited' } as SearchResult;
    const run = (first: SearchResult, second: SearchResult) => lookupBeer({
      brewery: 'First Brewery / Moczybroda',
      name: 'LSD',
      abv: 3.5,
      search: fakeSearch((q) => [q.includes('First') ? first : second]),
    });
    expect(await run(sour, fruited)).toMatchObject({ kind: 'matched', result: { bid: 9990012, style: 'Sour' } });
    expect(await run(fruited, sour)).toMatchObject({ kind: 'matched', result: { bid: 9990012, style: 'Sour' } });
  });

  // Finding 1 on 416fc1a: punctuation inside the token is part of the name (`LSD+` is another edition), so only
  // whitespace and `/` split raw tokens.
  test('abstains on LSD+ when only the base Light Sour Delicious matches the ABV', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LSD+', abv: 3.5, search });
    expect(out.kind).toBe('not_found');
  });

  // Finding 3: a brewery prefix glued to the initialism with a slash.
  test('rescues Moczybroda/LSD where the brewery prefix is joined by a slash without spaces', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda', name: 'Moczybroda/LSD', abv: 3.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
  });

  // Finding 4: the same letters in decomposed (NFD) and precomposed (NFC) form decide the same way.
  test('treats a decomposed accented initialism (LS\\u0301D) like its precomposed form (LŚD)', async () => {
    const rows = (): SearchResult[] => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ];
    const decomposed = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LŚD', abv: 3.5, search: fakeSearch(rows) });
    const precomposed = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LŚD', abv: 3.5, search: fakeSearch(rows) });
    expect(decomposed).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
    expect(precomposed).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
  });

  // Review of d2ecf376, finding 5: a standalone `+` is a token of the name, not a separator to drop.
  test('abstains on spaced LSD + when only the base Light Sour Delicious matches the ABV', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LSD +', abv: 3.5, search });
    expect(out.kind).toBe('not_found');
  });

  // Finding 5, the separator a brewery prefix is written with still drops: `Moczybroda - LSD` is the plain LSD.
  test('rescues Moczybroda - LSD where a dash separates the brewery prefix', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda', name: 'Moczybroda - LSD', abv: 3.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
  });

  // Finding 4: a style abbreviation goes through the same raw-punctuation guard as an initialism.
  test('abstains on AIPA+ and AIPA + when only the base American IPA matches the ABV', async () => {
    const rows = (): SearchResult[] => [
      { bid: 6846184, beer_name: 'American IPA', brewery_name: 'Browar Otwocki', style: 'IPA - American', abv: 6.3, rating_count: 26, global_rating: null },
    ];
    const glued = await lookupBeer({ brewery: 'Otwocki Brewery', name: 'AIPA+', abv: 6.3, search: fakeSearch(rows) });
    const spaced = await lookupBeer({ brewery: 'Otwocki Brewery', name: 'AIPA +', abv: 6.3, search: fakeSearch(rows) });
    expect([glued.kind, spaced.kind]).toEqual(['not_found', 'not_found']);
  });

  // Finding 4, control: the bare AIPA against the same single row is rescued.
  test('rescues bare AIPA to American IPA against the same single row', async () => {
    const search = fakeSearch(() => [
      { bid: 6846184, beer_name: 'American IPA', brewery_name: 'Browar Otwocki', style: 'IPA - American', abv: 6.3, rating_count: 26, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Otwocki Brewery', name: 'AIPA', abv: 6.3, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6846184 } });
  });

  // Finding 3: an edition qualifier on the candidate vetoes it as the expansion, like one on the input does.
  test('abstains on LSD when the only ABV match is the Raspberry edition of Light Sour Delicious', async () => {
    const search = fakeSearch(() => [
      { bid: 3302092, beer_name: 'Light Sour Delicious (Raspberry)', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 50, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LSD', abv: 3.5, search });
    expect(out.kind).toBe('not_found');
  });

  // Finding 3, the one parenthetical that is not an edition: the initialism itself spelled out after the name.
  test('rescues LSD to Light Sour Delicious (LSD) whose parenthetical is the initialism itself', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious (LSD)', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LSD', abv: 3.5, search });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3302091 } });
  });

  // Finding 1: a bare alias_alt `LSD` on two beers of the input brewery is two explicit claims on the name.
  test('abstains on LSD when two beers of the brewery both carry the bare alias LSD', async () => {
    const search = fakeSearch(() => [
      { bid: 3302091, beer_name: 'Light Sour Delicious', brewery_name: 'Moczybroda', style: 'Sour - Fruited', abv: 3.5, rating_count: 1964, global_rating: null, alias_alt: ['LSD'] },
      { bid: 3302093, beer_name: 'Moczybroda Special', brewery_name: 'Moczybroda', style: 'Sour', abv: 3.5, rating_count: 40, global_rating: null, alias_alt: ['LSD'] },
    ]);
    const out = await lookupBeer({ brewery: 'Moczybroda Brewery', name: 'LSD', abv: 3.5, search });
    expect(out.kind).toBe('not_found');
  });
});

describe('#933 brewery tail split rescue', () => {
  test('rescues Amber Bezalkoholowe IPA Brewery / IPA 0% 12° (0.0%) to Browar Amber — Bezalkoholowe IPA (0.5%) despite Tropical sibling', async () => {
    const search = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 2123, global_rating: 3.12 },
      { bid: 6336959, beer_name: 'Bezalkoholowe Tropical IPA', brewery_name: 'Browar Amber', style: 'IPA - Other', abv: 0.5, rating_count: 357, global_rating: 3.28 },
    ]);
    const out = await lookupBeer({
      brewery: 'Amber Bezalkoholowe IPA Brewery',
      name: 'IPA 0% 12°',
      abv: 0.0,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3806345 } });
  });

  test('preserves raw brewery tail digits (spaced and hyphen-joined) so Galaxy #7 does not match Galaxy #4 IPA', async () => {
    const rows = () => [
      { bid: 9991001, beer_name: 'Galaxy #4 IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 6.0, rating_count: 100, global_rating: 3.7 },
    ];
    const spaced = await lookupBeer({
      brewery: 'Amber Galaxy #7 Brewery',
      name: 'IPA',
      abv: 6.0,
      search: fakeSearch(rows),
    });
    const glued = await lookupBeer({
      brewery: 'Amber-#7 Galaxy Brewery',
      name: 'IPA',
      abv: 6.0,
      search: fakeSearch(rows),
    });
    expect([spaced.kind, glued.kind]).toEqual(['not_found', 'not_found']);
  });

  test('abstains when seenCandidates contains a full-brewery match (Kykao - Handcrafted vs Kykao)', async () => {
    const search = fakeSearch(() => [
      { bid: 3965838, beer_name: 'Handcrafted Weizen', brewery_name: 'Kykao', style: 'Wheat Beer', abv: 4.5, rating_count: 150, global_rating: 3.6 },
      { bid: 6479503, beer_name: 'Sour Weizen #2', brewery_name: 'Kykao - Handcrafted', style: 'Wheat Beer', abv: 5.5, rating_count: 50, global_rating: 3.5 },
    ]);
    const out = await lookupBeer({
      brewery: 'Kykao - Handcrafted',
      name: 'Weizen',
      abv: 4.5,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains on collaboration brewery strings', async () => {
    const search = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 2123, global_rating: 3.12 },
    ]);
    const out = await lookupBeer({
      brewery: 'Amber Bezalkoholowe / Browar X',
      name: 'IPA 0% 12°',
      abv: 0.0,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('abstains on ABV contradiction outside non-alcoholic class and when non-alcoholic > 0.7%', async () => {
    const searchAlcoholic = fakeSearch(() => [
      { bid: 9991002, beer_name: 'Galaxy IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 6.0, rating_count: 50, global_rating: 3.8 },
    ]);
    const outAlcoholic = await lookupBeer({
      brewery: 'Amber Galaxy Brewery',
      name: 'IPA',
      abv: 5.0,
      search: searchAlcoholic,
    });
    expect(outAlcoholic.kind).toBe('not_found');

    const searchHighNa = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.8, rating_count: 100, global_rating: 3.1 },
    ]);
    const outHighNa = await lookupBeer({
      brewery: 'Amber Bezalkoholowe IPA Brewery',
      name: 'IPA 0% 12°',
      abv: 0.0,
      search: searchHighNa,
    });
    expect(outHighNa.kind).toBe('not_found');
  });

  test('requires at least two reconstructed name tokens when input ABV is null, and requires candidate ABV when input ABV is known', async () => {
    const searchSingle = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 2123, global_rating: 3.12 },
    ]);
    const outSingle = await lookupBeer({
      brewery: 'Amber Bezalkoholowe Brewery',
      name: 'IPA',
      abv: null,
      search: searchSingle,
    });
    expect(outSingle.kind).toBe('not_found');

    const searchMulti = fakeSearch(() => [
      { bid: 6336959, beer_name: 'Bezalkoholowe Tropical IPA', brewery_name: 'Browar Amber', style: 'IPA - Other', abv: 0.5, rating_count: 357, global_rating: 3.28 },
    ]);
    const outMulti = await lookupBeer({
      brewery: 'Amber Bezalkoholowe Tropical Brewery',
      name: 'IPA',
      abv: null,
      search: searchMulti,
    });
    expect(outMulti).toMatchObject({ kind: 'matched', result: { bid: 6336959 } });

    const searchNullCandAbv = fakeSearch(() => [
      { bid: 9991004, beer_name: 'Galaxy IPA', brewery_name: 'Browar Amber', style: 'IPA', abv: null, rating_count: 20, global_rating: null },
    ]);
    const outNullCandAbv = await lookupBeer({
      brewery: 'Amber Galaxy Brewery',
      name: 'IPA',
      abv: 6.0,
      search: searchNullCandAbv,
    });
    expect(outNullCandAbv.kind).toBe('not_found');
  });

  test('abstains on ambiguity across multiple distinct bids and on style-family contradiction in tail', async () => {
    const searchAmbiguous = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 2123, global_rating: 3.12 },
      { bid: 3806346, beer_name: 'Bezalkoholowe IPA (2025)', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 40, global_rating: 3.2 },
    ]);
    const outAmbiguous = await lookupBeer({
      brewery: 'Amber Bezalkoholowe IPA Brewery',
      name: 'IPA 0% 12°',
      abv: 0.0,
      search: searchAmbiguous,
    });
    expect(outAmbiguous.kind).toBe('not_found');

    const searchStyleMismatch = fakeSearch(() => [
      { bid: 9991003, beer_name: 'Galaxy Stout', brewery_name: 'Browar Amber', style: 'Stout', abv: 5.0, rating_count: 80, global_rating: 3.8 },
    ]);
    const outStyleMismatch = await lookupBeer({
      brewery: 'Amber Galaxy Pils Brewery',
      name: 'DDH',
      abv: 5.0,
      search: searchStyleMismatch,
    });
    expect(outStyleMismatch.kind).toBe('not_found');
  });

  test('preserves refusal when input name directly matches a candidate in the pool', async () => {
    const search = fakeSearch(() => [
      { bid: 9992001, beer_name: 'Galaxy', brewery_name: 'Browar Amber', style: 'IPA', abv: 5.0, global_rating: null },
      { bid: 9992002, beer_name: 'Galaxy', brewery_name: 'Browar Amber', style: 'IPA', abv: 6.0, global_rating: null },
      { bid: 9992003, beer_name: 'Tropical Galaxy', brewery_name: 'Browar Amber', style: 'IPA', abv: 5.0, global_rating: null },
    ]);
    const out = await lookupBeer({
      brewery: 'Amber Tropical Brewery',
      name: 'Galaxy',
      abv: 5.0,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('splits hyphenated brand-tail prefix with leading brewery noise', async () => {
    const search = fakeSearch(() => [
      { bid: 3806345, beer_name: 'Bezalkoholowe IPA', brewery_name: 'Browar Amber', style: 'IPA - American', abv: 0.5, rating_count: 2123, global_rating: 3.12 },
    ]);
    const out = await lookupBeer({
      brewery: 'Browar Amber-Bezalkoholowe IPA Brewery',
      name: 'IPA 0%',
      abv: 0.0,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3806345 } });
  });
});
describe('#483 breweryNoiseTypoRescue', () => {
  test('rescues BRAURIE KEESMANN Brewery / Bambergen Herren via cleaned brewery search', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'KEESMANN Bambergen Herren') {
        return [
          { bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner - German', abv: 4.8, rating_count: 16934, global_rating: 3.55 },
        ];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 4.8,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 1672 } });
    expect(queries).toEqual(['BRAURIE KEESMANN Bambergen Herren', 'KEESMANN Bambergen Herren']);
  });

  test('rescues BRAURIE KEESMANN Brewery / Bambergen Herren Niepasteryzowane after #353 retry returns not_found', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'KEESMANN Bambergen Herren') {
        return [
          { bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner - German', abv: 4.8, rating_count: 16934, global_rating: 3.55 },
        ];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren Niepasteryzowane',
      abv: 4.8,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 1672 } });
    expect(queries).toContain('KEESMANN Bambergen Herren');
  });

  test('rescues BRAURIE KEESMANN Brewery / HELL after unrelated first-search hit', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'BRAURIE KEESMANN HELL') {
        return [
          { bid: 3014076, beer_name: 'Jubiläumsbier 200 Jahre Altenburgverein', brewery_name: 'Brauerei Greifenklau', style: 'Lager - Helles', abv: 4.9, rating_count: 42, global_rating: 3.4 },
        ];
      }
      if (q === 'KEESMANN HELL') {
        return [
          { bid: 20175, beer_name: 'Hell', brewery_name: 'Keesmann Bräu', style: 'Lager - Helles', abv: 4.8, rating_count: 7679, global_rating: 3.48 },
        ];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'HELL',
      abv: 4.8,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 20175 } });
    expect(queries).toEqual(['BRAURIE KEESMANN HELL', 'KEESMANN HELL']);
  });

  test('rescues Brouweriij Bosteels Brewery / Kwak from seenCandidates without a second search', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      return [
        { bid: 358, beer_name: 'Pauwel Kwak', brewery_name: 'Brouwerij Bosteels', style: 'Belgian Strong Golden Ale', abv: 8.4, rating_count: 323951, global_rating: 3.79 },
      ];
    });
    const out = await lookupBeer({
      brewery: 'Brouweriij Bosteels Brewery',
      name: 'Kwak',
      abv: 8.4,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 358 } });
    expect(queries).toEqual(['Brouweriij Bosteels Kwak']);
  });

  test.each([
    ['Mad Brewger', 'Galaxy', 6.0, 'Mad Brewger Galaxy'],
    ['BREWERS Pub', 'House', 5.0, 'BREWERS Pub House'],
    ['Wrowar Brewing', 'Klasyczny', 5.0, 'Wrowar Klasyczny'],
    ['BrewDog Deutschland', 'Punk', 5.4, 'BrewDog Deutschland Punk'],
  ])('does not trigger noise-typo retry for %s', async (brewery, name, abv, expectedQuery) => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      return [];
    });
    const out = await lookupBeer({ brewery, name, abv, search });
    expect(out.kind).toBe('not_found');
    expect(queries).toEqual([expectedQuery]);
  });

  test('refuses ABV contradiction, null candidate ABV when input ABV is known, alcohol-class mismatch, and bareBrandTarget', async () => {
    const abvMismatch = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 4.8,
      search: fakeSearch((q) =>
        q === 'KEESMANN Bambergen Herren'
          ? [{ bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner', abv: 6.0, rating_count: 16934, global_rating: 3.55 }]
          : [],
      ),
    });
    expect(abvMismatch.kind).toBe('not_found');

    const nullAbv = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 4.8,
      search: fakeSearch((q) =>
        q === 'KEESMANN Bambergen Herren'
          ? [{ bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner', abv: null, rating_count: 16934, global_rating: 3.55 }]
          : [],
      ),
    });
    expect(nullAbv.kind).toBe('not_found');

    const alcoholClassMismatch = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 4.8,
      search: fakeSearch((q) =>
        q === 'KEESMANN Bambergen Herren'
          ? [{ bid: 999002, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Non-Alcoholic - Pilsner', abv: 0.5, rating_count: 100, global_rating: 3.0 }]
          : [],
      ),
    });
    expect(alcoholClassMismatch.kind).toBe('not_found');

    const bareBrand = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Keesmann',
      abv: 4.8,
      search: fakeSearch((q) =>
        q === 'KEESMANN Keesmann' || q === 'KEESMANN'
          ? [{ bid: 999001, beer_name: 'Bamberger Original', brewery_name: 'Keesmann Bräu', style: 'Lager', abv: 4.8, rating_count: 5000, global_rating: 3.5 }]
          : [],
      ),
    });
    expect(bareBrand.kind).toBe('not_found');

    const nullInputAbv = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: null,
      search: fakeSearch((q) =>
        q === 'KEESMANN Bambergen Herren'
          ? [{ bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner', abv: null, rating_count: 16934, global_rating: 3.55 }]
          : [],
      ),
    });
    expect(nullInputAbv).toMatchObject({ kind: 'matched', result: { bid: 1672 } });

    const nonAlcoPair = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 0.0,
      search: fakeSearch((q) =>
        q === 'KEESMANN Bambergen Herren'
          ? [{ bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Non-Alcoholic - Pilsner', abv: 0.5, rating_count: 100, global_rating: 3.2 }]
          : [],
      ),
    });
    expect(nonAlcoPair).toMatchObject({ kind: 'matched', result: { bid: 1672 } });
  });

  test('rescues hyphenated BRAURIE-KEESMANN Brewery and does not repeat queries already executed by #353 retry', async () => {
    const hyphenatedQueries: string[] = [];
    const hyphenatedOut = await lookupBeer({
      brewery: 'BRAURIE-KEESMANN Brewery',
      name: 'Bambergen Herren',
      abv: 4.8,
      search: fakeSearch((q) => {
        hyphenatedQueries.push(q);
        if (q === 'KEESMANN Bambergen Herren') {
          return [
            { bid: 1672, beer_name: 'Bamberger Herren Pils', brewery_name: 'Keesmann Bräu', style: 'Pilsner - German', abv: 4.8, rating_count: 16934, global_rating: 3.55 },
          ];
        }
        return [];
      }),
    });
    expect(hyphenatedOut).toMatchObject({ kind: 'matched', result: { bid: 1672 } });
    expect(hyphenatedQueries).toContain('KEESMANN Bambergen Herren');

    const collabQueries: string[] = [];
    const collabOut = await lookupBeer({
      brewery: 'BRAURIE KEESMANN Brewery / Other Brewery',
      name: 'Bambergen Herren Niepasteryzowane',
      abv: 4.8,
      search: fakeSearch((q) => {
        collabQueries.push(q);
        return [];
      }),
    });
    expect(collabOut.kind).toBe('not_found');
    expect(collabQueries.filter((q) => q === 'Other Bambergen Herren')).toHaveLength(1);
    expect(collabQueries.filter((q) => q === 'Other Bambergen Herren Niepasteryzowane')).toHaveLength(1);
  });
});

describe('#843 style-translation rescue', () => {
  test('rescues 39299 Primator Brewery / Psenicne 12° @ 4.8 to Primátor — Weizen (bid 30947)', async () => {
    const search = fakeSearch(() => [
      { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45, alias_alt: ['weizen psenicne'] },
    ]);
    const out = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      style: 'Weizen',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 30947 } });
  });

  test('rescues 68654 BROUWERIJ HOEGAARDEN Brewery / HOEGAARDEN WHITE 11,7° @ 4.9 to Hoegaarden Wit / Blanche (bid 6422)', async () => {
    const search = fakeSearch(() => [
      { bid: 6422, beer_name: 'Hoegaarden Wit / Blanche', brewery_name: 'Brouwerij Hoegaarden', style: 'Wheat Beer - Witbier / Blanche', abv: 4.9, rating_count: 497310, global_rating: 3.56, alias_alt: ['belgian white', 'white ale', 'wit blanche'] },
    ]);
    const out = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'HOEGAARDEN WHITE 11,7°',
      abv: 4.9,
      style: 'WITBIER',
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6422 } });
  });

  test('keeps hefeweizen and witbier groups separate and ignores non-group Blanc', async () => {
    const weissToWit = await lookupBeer({
      brewery: 'Kant Brewery',
      name: 'Weissbier',
      abv: 5.0,
      search: fakeSearch(() => [
        { bid: 980001, beer_name: 'Witbier', brewery_name: 'Kant', style: 'Wheat Beer - Witbier', abv: 5.0, rating_count: 100, global_rating: 3.5 },
      ]),
    });
    expect(weissToWit.kind).toBe('not_found');

    const blancheToWeizen = await lookupBeer({
      brewery: 'Kant Brewery',
      name: 'Blanche',
      abv: 5.0,
      search: fakeSearch(() => [
        { bid: 980002, beer_name: 'Weizen', brewery_name: 'Kant', style: 'Wheat Beer - Hefeweizen', abv: 5.0, rating_count: 100, global_rating: 3.5 },
      ]),
    });
    expect(blancheToWeizen.kind).toBe('not_found');

    const whiteToBlanc = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'HOEGAARDEN WHITE 11,7°',
      abv: 4.9,
      search: fakeSearch(() => [
        { bid: 980003, beer_name: 'HOEGAARDEN BLANC', brewery_name: 'Brouwerij Hoegaarden', style: 'Witbier', abv: 4.9, rating_count: 100, global_rating: 3.5 },
      ]),
    });
    expect(whiteToBlanc.kind).toBe('not_found');
  });

  test('abstains when ABV is null, zero, outside tolerance, or missing on a group competitor', async () => {
    const nullAbv = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'White',
      abv: null,
      search: fakeSearch(() => [
        { bid: 6422, beer_name: 'Hoegaarden Wit / Blanche', brewery_name: 'Brouwerij Hoegaarden', style: 'Witbier', abv: 4.9, rating_count: 497310, global_rating: 3.56 },
      ]),
    });
    expect(nullAbv.kind).toBe('not_found');

    const zeroAbv = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne',
      abv: 0,
      search: fakeSearch(() => [
        { bid: 980010, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 0.0, rating_count: 10, global_rating: 3.0 },
      ]),
    });
    expect(zeroAbv.kind).toBe('not_found');

    const abvDiff = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 980011, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 5.2, rating_count: 100, global_rating: 3.4 },
      ]),
    });
    expect(abvDiff.kind).toBe('not_found');

    const nullCompetitorAbv = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 },
        { bid: 980012, beer_name: 'Weissbier', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: null, rating_count: 10, global_rating: null },
      ]),
    });
    expect(nullCompetitorAbv.kind).toBe('not_found');
  });

  test('abstains on duplicate group bids, truncated pages, direct pool match, symbolic markers, and #353 retry', async () => {
    const twoBids = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 },
        { bid: 980020, beer_name: 'Weissbier', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 50, global_rating: 3.2 },
      ]),
    });
    expect(twoBids.kind).toBe('not_found');

    const fillers: SearchResult[] = Array.from({ length: 14 }, (_, i) => ({
      bid: 981000 + i,
      beer_name: `Unrelated Lager ${String.fromCharCode(65 + i)}`,
      brewery_name: 'Primátor',
      style: 'Lager',
      abv: 5.0,
      rating_count: 5,
      global_rating: null,
    }));
    const truncated = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 },
        ...fillers,
      ]),
    });
    expect(truncated.kind).toBe('not_found');

    const directMatchInPool = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Weizen 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 980030, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 6.0, rating_count: 50, global_rating: 3.2 },
        { bid: 980031, beer_name: 'Pszeniczne', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 50, global_rating: 3.2 },
      ]),
    });
    expect(directMatchInPool.kind).toBe('not_found');

    for (const [markerName, candName] of [
      ['White+', 'Hoegaarden Wit / Blanche'],
      ['White +', 'Hoegaarden Wit / Blanche'],
      ['Wit+', 'Hoegaarden Blanche'],
      ['White Hoegaarden+', 'Hoegaarden Wit / Blanche'],
      ['White Brewery+', 'Hoegaarden Wit / Blanche'],
      ['The+ Wit Blanche', 'Witbier'],
    ] as const) {
      const marked = await lookupBeer({
        brewery: 'BROUWERIJ HOEGAARDEN Brewery',
        name: markerName,
        abv: 4.9,
        search: fakeSearch(() => [
          { bid: 6422, beer_name: candName, brewery_name: 'Brouwerij Hoegaarden', style: 'Witbier', abv: 4.9, rating_count: 497310, global_rating: 3.56 },
        ]),
      });
      expect(marked.kind).toBe('not_found');
    }

    const retried353 = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne IPA 12°',
      abv: 4.8,
      search: fakeSearch((q) =>
        q.includes('IPA')
          ? []
          : [{ bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 }],
      ),
    });
    expect(retried353.kind).toBe('not_found');

    const foreignAliasClaim = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 },
        { bid: 980040, beer_name: 'Other Wheat', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 6.2, rating_count: 10, global_rating: null, alias_alt: ['Psenicne'] },
      ]),
    });
    expect(foreignAliasClaim.kind).toBe('not_found');

    const nonAlcoCandidate = await lookupBeer({
      brewery: 'Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch(() => [
        { bid: 980041, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Non-Alcoholic - Wheat Beer', abv: 0.5, rating_count: 10, global_rating: null },
      ]),
    });
    expect(nonAlcoCandidate.kind).toBe('not_found');

    const sameBidNullDuplicate = await lookupBeer({
      brewery: 'First Brewery / Primator Brewery',
      name: 'Psenicne 12°',
      abv: 4.8,
      search: fakeSearch((q) => {
        if (q.includes('First')) {
          return [{ bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: null, rating_count: 37037, global_rating: 3.45 }];
        }
        return [{ bid: 30947, beer_name: 'Weizen', brewery_name: 'Primátor', style: 'Wheat Beer - Hefeweizen', abv: 4.8, rating_count: 37037, global_rating: 3.45 }];
      }),
    });
    expect(sameBidNullDuplicate.kind).toBe('not_found');
  });
});

describe('#731 leading Flavoured Beer strip & X-mark alias', () => {
  const cannabisCand: SearchResult = {
    bid: 3397548,
    beer_name: 'X-Mark Cannabis Beer',
    brewery_name: 'United Dutch Breweries',
    style: 'Spiced / Herbed Beer',
    abv: 5.0,
    rating_count: 9786,
    global_rating: 2.9,
  };
  const mojitoCand: SearchResult = {
    bid: 3397424,
    beer_name: 'X-Mark Mojito Beer',
    brewery_name: 'United Dutch Breweries',
    style: 'Spiced / Herbed Beer',
    abv: 5.9,
    rating_count: 2086,
    global_rating: 2.8,
  };
  const agaveCand: SearchResult = {
    bid: 6786704,
    beer_name: 'X-mark Agave Flavoured Beer',
    brewery_name: 'X Marks The Hops',
    style: 'Flavored Malt Beverage',
    abv: null,
    rating_count: 29,
    global_rating: null,
  };

  test('rescues X-mark / Flavoured Beer Cannabis (25923) after 0 hits on full query', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Cannabis',
      abv: null,
      search: fakeSearch((q) => {
        queries.push(q);
        return q === 'X-mark Cannabis' ? [cannabisCand] : [];
      }),
    });
    expect(queries).toEqual(['X-mark Flavoured Beer Cannabis', 'X-mark Cannabis']);
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3397548 } });
  });

  test('chains #353 CAN strip then leading Flavoured Beer strip for Mojito CAN (25922) once', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Mojito CAN',
      abv: null,
      search: fakeSearch((q) => {
        queries.push(q);
        return q === 'X-mark Mojito' ? [mojitoCand] : [];
      }),
    });
    expect(queries).toEqual([
      'X-mark Flavoured Beer Mojito CAN',
      'X-mark Flavoured Beer Mojito',
      'X-mark Mojito',
    ]);
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3397424 } });
  });

  test('fires the stripped leading query once when all searches return empty', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Nonexistent CAN',
      abv: null,
      search: fakeSearch((q) => {
        queries.push(q);
        return [];
      }),
    });
    expect(out.kind).toBe('not_found');
    expect(queries).toEqual([
      'X-mark Flavoured Beer Nonexistent CAN',
      'X-mark Flavoured Beer Nonexistent',
      'X-mark Nonexistent',
    ]);
  });

  test('keeps 25924 (Flavoured Beer Agave CAN) on #353 without stripping leading descriptor', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Agave CAN',
      abv: 0.0,
      search: fakeSearch((q) => {
        queries.push(q);
        return q === 'X-mark Flavoured Beer Agave' ? [agaveCand] : [];
      }),
    });
    expect(queries).toEqual([
      'X-mark Flavoured Beer Agave CAN',
      'X-mark Flavoured Beer Agave',
    ]);
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6786704 } });
  });

  test('does not set noiseTypoRetried when retrying leading descriptor (allows null candidate ABV)', async () => {
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Cannabis',
      abv: 5.0,
      search: fakeSearch((q) =>
        q === 'X-mark Cannabis' ? [{ ...cannabisCand, abv: null }] : [],
      ),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 3397548 } });
  });

  test('does not run leading retry if #353 already returned rejected candidates', async () => {
    const queries: string[] = [];
    const wrongBrewery: SearchResult = {
      bid: 999001,
      beer_name: 'Flavoured Beer Cannabis',
      brewery_name: 'Unrelated Brewery',
      style: 'Lager',
      abv: 5.0,
      rating_count: 10,
      global_rating: 3.0,
    };
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Cannabis CAN',
      abv: null,
      search: fakeSearch((q) => {
        queries.push(q);
        if (q === 'X-mark Flavoured Beer Cannabis') return [wrongBrewery];
        if (q === 'X-mark Cannabis') return [cannabisCand];
        return [];
      }),
    });
    expect(queries).toEqual([
      'X-mark Flavoured Beer Cannabis CAN',
      'X-mark Flavoured Beer Cannabis',
    ]);
    expect(out.kind).toBe('not_found');
  });

  test('enforces alcohol-class and ABV tolerance guards on leading descriptor retry', async () => {
    const nonAlcoVsAlco = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Cannabis',
      abv: 0.0,
      search: fakeSearch((q) => (q === 'X-mark Cannabis' ? [cannabisCand] : [])),
    });
    expect(nonAlcoVsAlco.kind).toBe('not_found');

    const abvMismatch = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer Cannabis',
      abv: 8.0,
      search: fakeSearch((q) => (q === 'X-mark Cannabis' ? [cannabisCand] : [])),
    });
    expect(abvMismatch.kind).toBe('not_found');
  });

  test('refuses bare style word after leading prefix without extra search', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'X-mark',
      name: 'Flavoured Beer IPA',
      abv: null,
      search: fakeSearch((q) => {
        queries.push(q);
        return [];
      }),
    });
    expect(queries).toEqual(['X-mark Flavoured Beer IPA', 'X-mark Flavoured Beer']);
    expect(out.kind).toBe('not_found');
  });
});

describe('#1097 Kapittel -> Leroy Breweries brand alias rescue', () => {
  const kapittelHerfstbock = {
    bid: 6399527,
    beer_name: 'Kapittel Herfstbock',
    brewery_name: 'Leroy Breweries',
    style: 'Bock - Single / Traditional',
    abv: 7.8,
    global_rating: 3.28,
    brewery_alias: ['brewery van eecke', 'Brouwerij Leroy', 'brouwerij van ecke nj'],
    alias_alt: ['kapittel watou herfstbock'],
    rating_count: 2041,
  };
  const kapittelWatou2025 = {
    bid: 6542456,
    beer_name: 'Kapittel Watou Herfstbock (2025)',
    brewery_name: 'Leroy Breweries',
    style: 'Bock - Single / Traditional',
    abv: 6.5,
    global_rating: 3.29,
    brewery_alias: ['brewery van eecke', 'Brouwerij Leroy', 'brouwerij van ecke nj'],
    alias_alt: [],
    rating_count: 206,
  };
  const kapittelWatou2026 = {
    bid: 7704765,
    beer_name: 'Kapittel Watou Herfstbock 2026',
    brewery_name: 'Leroy Breweries',
    style: 'Bock - Single / Traditional',
    abv: null,
    global_rating: 3.34,
    brewery_alias: ['brewery van eecke', 'Brouwerij Leroy', 'brouwerij van ecke nj'],
    alias_alt: [],
    rating_count: 18,
  };
  const kapittelBlond = {
    bid: 12733,
    beer_name: 'Kapittel Blond',
    brewery_name: 'Leroy Breweries',
    style: 'Belgian Blonde',
    abv: 6.5,
    global_rating: 3.39,
    brewery_alias: ['brewery van eecke', 'Brouwerij Leroy', 'brouwerij van ecke nj'],
    alias_alt: [],
    rating_count: 14500,
  };

  test('matches Kapittel / 15° Herfstbock (null abv) to Leroy Breweries Kapittel Herfstbock (bid 6399527)', async () => {
    const search = fakeSearch(() => [kapittelHerfstbock, kapittelWatou2025, kapittelWatou2026]);
    const out = await lookupBeer({
      brewery: 'Kapittel',
      name: '15° Herfstbock',
      abv: null,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6399527 } });
  });

  test('does not match Kapittel / 15° Herfstbock to an unrelated Leroy Breweries beer when Herfstbock is absent', async () => {
    const search = fakeSearch(() => [kapittelBlond]);
    const out = await lookupBeer({
      brewery: 'Kapittel',
      name: '15° Herfstbock',
      abv: null,
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#985 same > year-fallback within the same series in lookupBeer', () => {
  const biterekSame: SearchResult = {
    bid: 6152766,
    beer_name: 'Biterek',
    brewery_name: 'Ziemia Obiecana',
    style: 'Bitter - Extra Special / Strong (ESB)',
    abv: 5.5,
    global_rating: 3.6,
    rating_count: 265,
  };
  const biterek2026: SearchResult = {
    bid: 7664168,
    beer_name: 'Biterek (2026)',
    brewery_name: 'Ziemia Obiecana',
    style: 'Bitter - Session / Ordinary',
    abv: 5.5,
    global_rating: 3.5,
    rating_count: 71,
  };

  test.each<[string, SearchResult[]]>([
    ['same-first', [biterekSame, biterek2026]],
    ['year-fallback-first', [biterek2026, biterekSame]],
  ])(
    'resolves #985 Ziemia Obiecana / Biterek 13° to base Biterek (6152766) (%s)',
    async (_order, hits) => {
      const out = await lookupBeer({
        brewery: 'Ziemia Obiecana Brewery',
        name: 'Biterek 13°',
        abv: 5.5,
        search: fakeSearch(() => hits),
      });
      expect(out).toMatchObject({ kind: 'matched', result: { bid: 6152766 } });
    },
  );

  const colourantBase: SearchResult = {
    bid: 5452613,
    beer_name: 'Colourant',
    brewery_name: 'Perennial Artisan Ales',
    style: 'Stout - Imperial / Double',
    abv: 14.0,
    global_rating: 4.3,
    rating_count: 450,
  };
  const colourant2026: SearchResult = {
    bid: 6710482,
    beer_name: 'Colourant (2026)',
    brewery_name: 'Perennial Artisan Ales',
    style: 'Stout - Imperial / Double',
    abv: 12.9,
    global_rating: 4.2,
    rating_count: 180,
  };
  const colourant2024: SearchResult = {
    bid: 6043482,
    beer_name: 'Colourant (2024)',
    brewery_name: 'Perennial Artisan Ales',
    style: 'Stout - Imperial / Double',
    abv: 13.5,
    global_rating: 4.2,
    rating_count: 300,
  };

  test.each<[string, SearchResult[]]>([
    ['base-first', [colourantBase, colourant2026, colourant2024]],
    ['2024-first', [colourant2024, colourant2026, colourantBase]],
  ])(
    'resolves #1156 Perennial / Colourant (2026) / Phase Three (null abv) to same-tier 2026 (6710482, %s)',
    async (_order, hits) => {
      const out = await lookupBeer({
        brewery: 'Perennial',
        name: 'Colourant (2026) / Phase Three',
        abv: null,
        search: fakeSearch(() => hits),
      });
      expect(out).toMatchObject({ kind: 'matched', result: { bid: 6710482 } });
    },
  );

  test('does not suppress year-fallback when same-tier candidate contradicts input ABV', async () => {
    const out = await lookupBeer({
      brewery: 'SPO Brewery',
      name: 'Petits Fruits Du Jardin',
      abv: 5.7,
      search: fakeSearch(() => [
        {
          bid: 9100001,
          beer_name: 'Petits Fruits Du Jardin',
          brewery_name: 'SPO Brewery',
          style: 'Sour - Fruited',
          abv: 6.4,
          global_rating: 3.9,
          rating_count: 120,
        },
        {
          bid: 9100002,
          beer_name: 'Petits Fruits Du Jardin (MMXXV)',
          brewery_name: 'SPO Brewery',
          style: 'Sour - Fruited',
          abv: 5.7,
          global_rating: 3.9,
          rating_count: 120,
        },
      ]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9100002 } });
  });

  test('keeps year-fallback in the pool when same-tier candidate has null ABV while year-fallback confirms input ABV', async () => {
    const out = await lookupBeer({
      brewery: 'Ziemia Obiecana Brewery',
      name: 'Biterek 13°',
      abv: 5.5,
      search: fakeSearch(() => [
        { ...biterekSame, abv: null },
        biterek2026,
      ]),
    });
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates.map((c) => c.bid)).toEqual([6152766, 7664168]);

    const multiTokenOut = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Foo Bar',
      abv: 5.5,
      search: fakeSearch(() => [
        {
          bid: 9300011,
          beer_name: 'Foo Bar',
          brewery_name: 'Browar Testowy',
          style: 'IPA - American',
          abv: null,
          global_rating: 3.7,
          rating_count: 50,
        },
        {
          bid: 9300012,
          beer_name: 'Foo Bar (2026)',
          brewery_name: 'Browar Testowy',
          style: 'IPA - American',
          abv: 5.5,
          global_rating: 3.8,
          rating_count: 60,
        },
      ]),
    });
    expect(multiTokenOut).toMatchObject({ kind: 'matched', result: { bid: 9300012 } });
  });

  test('does not suppress year-fallback when same-tier candidate is rejected by styleGate', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Katowice',
      name: 'Katowickie Pils 12°',
      abv: 5.0,
      search: fakeSearch(() => [
        {
          bid: 9200001,
          beer_name: 'Katowickie Weizen',
          brewery_name: 'Browar Katowice',
          style: 'Wheat Beer - Hefeweizen',
          abv: 5.0,
          global_rating: 3.5,
          rating_count: 100,
        },
        {
          bid: 9200002,
          beer_name: 'Katowickie Pils (2026)',
          brewery_name: 'Browar Katowice',
          style: 'Pilsner - Czech / Bohemian',
          abv: 5.0,
          global_rating: 3.5,
          rating_count: 100,
        },
      ]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9200002 } });
  });

  test('does not let unconfirmed style-less same-tier candidate suppress confirming year-fallback after styleGate veto', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Katowice',
      name: 'Katowickie Pils 12°',
      abv: 5.0,
      search: fakeSearch(() => [
        {
          bid: 9200011,
          beer_name: 'Katowickie',
          brewery_name: 'Browar Katowice',
          style: 'Lager - Pale',
          abv: 5.0,
          global_rating: 3.4,
          rating_count: 80,
        },
        {
          bid: 9200012,
          beer_name: 'Katowickie Weizen',
          brewery_name: 'Browar Katowice',
          style: 'Wheat Beer - Hefeweizen',
          abv: 5.0,
          global_rating: 3.5,
          rating_count: 100,
        },
        {
          bid: 9200013,
          beer_name: 'Katowickie Pils (2026)',
          brewery_name: 'Browar Katowice',
          style: 'Pilsner - Czech / Bohemian',
          abv: 5.0,
          global_rating: 3.5,
          rating_count: 100,
        },
      ]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9200013 } });
  });

  test('does not suppress year-fallback when same-tier candidate belongs to a different seriesKey', async () => {
    const out = await lookupBeer({
      brewery: 'Ziemia Obiecana Brewery',
      name: 'Biterek 13°',
      abv: 5.5,
      search: fakeSearch(() => [
        { ...biterekSame, beer_name: 'Biterek Dark' },
        biterek2026,
      ]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 7664168 } });
  });

  test('Stage 2a (>= 2 tokens) stably picks same-tier Foo Bar over Foo Bar (2026) regardless of Algolia order', async () => {
    const fooSame: SearchResult = {
      bid: 9300001,
      beer_name: 'Foo Bar',
      brewery_name: 'Browar Testowy',
      style: 'IPA - American',
      abv: 5.5,
      global_rating: 3.7,
      rating_count: 50,
    };
    const foo2026: SearchResult = {
      bid: 9300002,
      beer_name: 'Foo Bar (2026)',
      brewery_name: 'Browar Testowy',
      style: 'IPA - American',
      abv: 5.5,
      global_rating: 3.8,
      rating_count: 60,
    };
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Foo Bar',
      abv: 5.5,
      search: fakeSearch(() => [foo2026, fooSame]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9300001 } });
  });

  test('Stage 2a.5 picks same-tier Foo (200 ratings) over dominant year-fallback Foo (2026) (5000 ratings)', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Testowy',
      name: 'Foo',
      abv: 5.5,
      search: fakeSearch(() => [
        {
          bid: 9400002,
          beer_name: 'Foo (2026)',
          brewery_name: 'Browar Testowy',
          style: 'IPA - American',
          abv: 5.5,
          global_rating: 4.1,
          rating_count: 5000,
        },
        {
          bid: 9400001,
          beer_name: 'Foo',
          brewery_name: 'Browar Testowy',
          style: 'IPA - American',
          abv: 5.5,
          global_rating: 3.7,
          rating_count: 200,
        },
      ]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9400001 } });
  });
});

describe('#1206 Tennent Caledonian -> Tennent\'s Caledonian brewery alias rescue', () => {
  const tennentsAlias = ['tennants', 'tennent caedonian breweries uk ltd', 'well park', 'wellpark', 'Wellpark Brewery'];
  const indiaPaleAle = {
    bid: 1505908,
    beer_name: 'India Pale Ale',
    brewery_name: "Tennent's Caledonian Brewery",
    style: 'IPA - English',
    abv: 6.2,
    global_rating: 3.31,
    brewery_alias: tennentsAlias,
    alias_alt: ['ipa', 'tennents india pale ale'],
    rating_count: 13347,
  };
  const outpostIpa = {
    bid: 2005308,
    beer_name: 'Outpost IPA',
    brewery_name: "Tennent's Caledonian Brewery",
    style: 'IPA - English',
    abv: 5.0,
    global_rating: 3.19,
    brewery_alias: tennentsAlias,
    alias_alt: [],
    rating_count: 1208,
  };
  const caledoniaIpa = {
    bid: 1818309,
    beer_name: 'Caledonia IPA',
    brewery_name: "Tennent's Caledonian Brewery",
    style: 'IPA - Other',
    abv: 5.0,
    global_rating: 3.11,
    brewery_alias: tennentsAlias,
    alias_alt: [],
    rating_count: 132,
  };

  test('matches Tennent Caledonian Brewery / Tennent\'s IPA (6.2%) to Tennent\'s Caledonian Brewery India Pale Ale (bid 1505908)', async () => {
    const search = fakeSearch(() => [indiaPaleAle, outpostIpa, caledoniaIpa]);
    const out = await lookupBeer({
      brewery: 'Tennent Caledonian Brewery',
      name: "Tennent's IPA",
      style: 'Scottish IPA',
      abv: 6.2,
      search,
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 1505908 } });
  });

  // Without India Pale Ale the flagship stage (#487) still finds a rating-dominant candidate — Outpost IPA,
  // 1208 ratings, 9x the runner-up — so only the ABV veto (5.0% vs 6.2%) keeps this not_found.
  test('does not match Tennent\'s IPA (6.2%) to the rating-dominant Outpost IPA outside the ABV tolerance', async () => {
    const search = fakeSearch(() => [outpostIpa, caledoniaIpa]);
    const out = await lookupBeer({
      brewery: 'Tennent Caledonian Brewery',
      name: "Tennent's IPA",
      style: 'Scottish IPA',
      abv: 6.2,
      search,
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#1215 leading AB legal-form prefix zero-hit stage in lookupBeer', () => {
  const blancTarget = {
    bid: 3777934,
    beer_name: 'Blanc',
    brewery_name: 'Volfas Engelman',
    style: 'Wheat Beer - Witbier / Blanche',
    abv: 5.0,
    global_rating: 3.31,
    rating_count: 6998,
  };

  test('34005: retries without leading AB after zero hits and matches Volfas Engelman Blanc (3777934)', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'Volfas Engelman BLANC') return [blancTarget];
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'BLANC',
      abv: 5.0,
      search,
    });
    expect(queries).toEqual(['AB Volfas Engelman BLANC', 'Volfas Engelman BLANC']);
    expect(out).toEqual({ kind: 'matched', result: blancTarget });
  });

  test('bareBrandTarget regression: does not match flagship without exact name on AB legal-form retry', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'Northstar') {
        return [{
          bid: 9121501,
          beer_name: 'Golden Harvest',
          brewery_name: 'Northstar',
          style: 'Blonde / Golden Ale - Other',
          abv: 5.0,
          global_rating: 3.8,
          rating_count: 5000,
        }];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Northstar',
      name: 'Northstar',
      abv: 5.0,
      search,
    });
    expect(queries).toEqual(['AB Northstar', 'Northstar']);
    expect(out.kind).toBe('not_found');
  });

  test('rejects non-alcoholic class mismatch (5.0% vs 0.0% Non-Alcoholic) on AB legal-form retry', async () => {
    const search = fakeSearch((q) => {
      if (q === 'Volfas Engelman BLANC') {
        return [{
          bid: 9121502,
          beer_name: 'Blanc 0.0%',
          brewery_name: 'Volfas Engelman',
          style: 'Non-Alcoholic - Wheat',
          abv: 0,
          global_rating: 3.1,
          rating_count: 400,
        }];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'BLANC',
      abv: 5.0,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('accepts both-non-alcoholic boundary (0.0% vs 0.5%, both <= 0.7) on AB legal-form retry', async () => {
    const nonAlcoTarget = {
      ...blancTarget,
      bid: 9121508,
      beer_name: 'Blanc 0.0%',
      style: 'Non-Alcoholic - Wheat',
      abv: 0.5,
    };
    const search = fakeSearch((q) => {
      if (q === 'Volfas Engelman BLANC') return [nonAlcoTarget];
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'BLANC',
      abv: 0.0,
      search,
    });
    expect(out).toEqual({ kind: 'matched', result: nonAlcoTarget });
  });

  test('rejects candidate outside ABV_TOLERANCE (5.0% vs 7.0%) on AB legal-form retry', async () => {
    const search = fakeSearch((q) => {
      if (q === 'Volfas Engelman BLANC') {
        return [{
          ...blancTarget,
          bid: 9121503,
          abv: 7.0,
        }];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'BLANC',
      abv: 5.0,
      search,
    });
    expect(out.kind).toBe('not_found');
  });

  test('does not strip AB when no brand token of length >= 4 survives (AB Brewery / Pumpkin Beer)', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Brewery',
      name: 'Pumpkin Beer',
      abv: 5.0,
      search,
    });
    expect(queries).toEqual(['AB Pumpkin Beer']);
    expect(out.kind).toBe('not_found');
  });

  test('does not run AB legal-form retry when the primary query already returned a refused candidate', async () => {
    const queries: string[] = [];
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'AB InBev Efes Ukraine Chernigivske') {
        return [{
          bid: 9121504,
          beer_name: 'Completely Different Beer',
          brewery_name: 'AB InBev Efes Ukraine',
          style: 'Lager - Pale',
          abv: 4.8,
          global_rating: 3.0,
          rating_count: 1000,
        }];
      }
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB InBev Efes Ukraine',
      name: 'Chernigivske',
      abv: 4.8,
      search,
    });
    expect(queries).toEqual(['AB InBev Efes Ukraine Chernigivske']);
    expect(out.kind).toBe('not_found');
  });

  test('preserves refused candidate for triage and still runs #353 descriptor retry afterwards', async () => {
    const queries: string[] = [];
    const wrongAbv = {
      ...blancTarget,
      bid: 9121505,
      abv: 7.0,
    };
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'Volfas Engelman BLANC IPA') return [wrongAbv];
      if (q === 'AB Volfas Engelman BLANC') return [];
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'BLANC IPA',
      abv: 5.0,
      search,
    });
    expect(queries).toEqual([
      'AB Volfas Engelman BLANC IPA',
      'Volfas Engelman BLANC IPA',
      'AB Volfas Engelman BLANC',
    ]);
    expect(out.kind).toBe('not_found');
    assert(out.kind === 'not_found');
    expect(out.candidates).toEqual([wrongAbv]);
  });

  test('unresolved tie on AB legal-form retry is terminal and stops further name retries', async () => {
    const queries: string[] = [];
    const tieA = { ...blancTarget, bid: 9121506, beer_name: 'Blanc Mango One IPA', brewery_name: 'AB Volfas Engelman', rating_count: 100 };
    const tieB = { ...blancTarget, bid: 9121507, beer_name: 'Blanc Mango Two IPA', brewery_name: 'AB Volfas Engelman', rating_count: 100 };
    const search = fakeSearch((q) => {
      queries.push(q);
      if (q === 'Volfas Engelman Blanc Mango IPA') return [tieA, tieB];
      return [];
    });
    const out = await lookupBeer({
      brewery: 'AB Volfas Engelman Brewery',
      name: 'Blanc Mango IPA',
      abv: 5.0,
      search,
    });
    expect(queries).toEqual([
      'AB Volfas Engelman Blanc Mango IPA',
      'Volfas Engelman Blanc Mango IPA',
    ]);
    expect(out.kind).toBe('not_found');
  });
});

describe('#1216 zero-hit style-translation retry, ß->ss, and Hefe-Weizen', () => {
  const erdinger7420: SearchResult = {
    bid: 7420,
    beer_name: 'Erdinger Weißbier / Hefe-Weizen',
    brewery_name: 'Erdinger Weissbräu',
    style: 'Wheat Beer - Hefeweizen',
    abv: 5.3,
    rating_count: 423775,
    global_rating: 3.63,
    brewery_alias: ['erdinger brewery', 'erling brauerei'],
  };

  test('rescues 37340 Erdinger Brewery / Erdinger Pszeniczne 12.4° @ 5.3 via combined zero-hit pool even when merged unique bids > 15', async () => {
    const queries: string[] = [];
    const weissbierFillers: SearchResult[] = Array.from({ length: 8 }, (_, i) => ({
      bid: 9121600 + i,
      beer_name: `Erdinger Other ${i}`,
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 5.3,
      rating_count: 10,
      global_rating: 3.2,
    }));
    const weizenFillers: SearchResult[] = Array.from({ length: 8 }, (_, i) => ({
      bid: 9121620 + i,
      beer_name: `Erdinger Special ${i}`,
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 5.3,
      rating_count: 10,
      global_rating: 3.2,
    }));
    const byQuery = new Map<string, SearchResult[]>([
      ['Erdinger Pszeniczne', []],
      ['Erdinger Weissbier', [erdinger7420, ...weissbierFillers]],
      ['Erdinger Weizen', [erdinger7420, ...weizenFillers]],
      ['Erdinger Hefeweizen', [erdinger7420]],
    ]);
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => {
        queries.push(q);
        return byQuery.get(q) ?? [];
      }),
    });
    expect(queries).toEqual([
      'Erdinger Pszeniczne',
      'Erdinger Weissbier',
      'Erdinger Weizen',
      'Erdinger Hefeweizen',
    ]);
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(7420);
  });

  test('rescues bid 7420 without brewery_alias via leadingRun(candBreweryNorm, inputBreweryNorm)', async () => {
    const noAlias7420: SearchResult = {
      ...erdinger7420,
      brewery_alias: undefined,
    };
    const byQuery = new Map<string, SearchResult[]>([
      ['Erdinger Pszeniczne', []],
      ['Erdinger Weissbier', [noAlias7420]],
    ]);
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => byQuery.get(q) ?? []),
    });
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(7420);
  });

  test('does not run zero-hit style retry when abv is null, <= 0, collab brewery, non-empty primary pool, or qualified name', async () => {
    const nullAbvQueries: string[] = [];
    const nullAbv = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: null,
      search: fakeSearch((q) => {
        nullAbvQueries.push(q);
        return [];
      }),
    });
    expect(nullAbvQueries).toEqual(['Erdinger Pszeniczne']);
    expect(nullAbv.kind).toBe('not_found');

    const zeroAbvQueries: string[] = [];
    const zeroAbv = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne',
      abv: 0,
      search: fakeSearch((q) => {
        zeroAbvQueries.push(q);
        return [];
      }),
    });
    expect(zeroAbvQueries).toEqual(['Erdinger Pszeniczne']);
    expect(zeroAbv.kind).toBe('not_found');

    const collabQueries: string[] = [];
    const collab = await lookupBeer({
      brewery: 'Erdinger / Other',
      name: 'Pszeniczne',
      abv: 5.3,
      search: fakeSearch((q) => {
        collabQueries.push(q);
        return [];
      }),
    });
    expect(collabQueries).toEqual(['Erdinger Pszeniczne', 'Other Pszeniczne']);
    expect(collab.kind).toBe('not_found');

    const nonEmptyQueries: string[] = [];
    const nonEmpty = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne',
      abv: 5.3,
      search: fakeSearch((q) => {
        nonEmptyQueries.push(q);
        return q === 'Erdinger Pszeniczne'
          ? [{ bid: 9121640, beer_name: 'Erdinger Unrelated', brewery_name: 'Erdinger Weissbräu', style: 'Lager', abv: 5.0, rating_count: 100, global_rating: 3.1 }]
          : [];
      }),
    });
    expect(nonEmptyQueries).toEqual(['Erdinger Pszeniczne']);
    expect(nonEmpty.kind).toBe('not_found');

    const qualifiedQueries: string[] = [];
    const qualified = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Pszeniczne IPA',
      abv: 5.3,
      search: fakeSearch((q) => {
        qualifiedQueries.push(q);
        return [];
      }),
    });
    expect(qualifiedQueries).toEqual(['Erdinger Pszeniczne IPA', 'Erdinger Pszeniczne']);
    expect(qualified.kind).toBe('not_found');
  });

  test('refuses when any retry page is truncated (>= 15), when merged pool has two colliding bids within ABV_TOLERANCE, or on style/alcohol mismatch', async () => {
    const truncatedPage: SearchResult[] = Array.from({ length: 15 }, (_, i) => ({
      bid: 9121650 + i,
      beer_name: `Erdinger Filler ${i}`,
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 6.5,
      rating_count: 10,
      global_rating: 3.0,
    }));
    const truncated = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [erdinger7420]],
          ['Erdinger Weizen', truncatedPage],
          ['Erdinger Hefeweizen', []],
        ]).get(q) ?? [],
      ),
    });
    expect(truncated.kind).toBe('not_found');

    const volynWeizen: SearchResult = {
      bid: 1896077,
      beer_name: 'Weizen',
      brewery_name: 'Волинський Бровар',
      style: 'Wheat Beer - Hefeweizen',
      abv: 4.9,
      rating_count: 50,
      global_rating: 3.3,
    };
    const volynHefeWeizen: SearchResult = {
      bid: 2396147,
      beer_name: 'Hefe-Weizen',
      brewery_name: 'Волинський Бровар',
      style: 'Wheat Beer - Hefeweizen',
      abv: 4.9,
      rating_count: 60,
      global_rating: 3.4,
    };
    const collision = await lookupBeer({
      brewery: 'Волинський Бровар',
      name: 'Pszeniczne',
      abv: 4.9,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Волинський Бровар Pszeniczne', []],
          ['Волинський Бровар Weissbier', []],
          ['Волинський Бровар Weizen', [volynWeizen]],
          ['Волинський Бровар Hefeweizen', [volynHefeWeizen]],
        ]).get(q) ?? [],
      ),
    });
    expect(collision.kind).toBe('not_found');

    const mismatch = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [
            { ...erdinger7420, bid: 9121680, beer_name: 'Erdinger Dunkelweizen', style: 'Wheat Beer - Dunkelweizen', abv: 5.3 },
            { ...erdinger7420, bid: 9121681, beer_name: 'Erdinger Weißbier Alkoholfrei', style: 'Non-Alcoholic - Wheat Beer', abv: 0.4 },
          ]],
        ]).get(q) ?? [],
      ),
    });
    expect(mismatch.kind).toBe('not_found');
  });

  test('rescues witbier zero-hit row (Hoegaarden Białe 11° @ 4.9) via Witbier/Blanche/White retry', async () => {
    const queries: string[] = [];
    const byQuery = new Map<string, SearchResult[]>([
      ['HOEGAARDEN Białe', []],
      ['HOEGAARDEN Witbier', [{
        bid: 6422,
        beer_name: 'Hoegaarden Wit / Blanche',
        brewery_name: 'Brouwerij Hoegaarden',
        style: 'Wheat Beer - Witbier / Blanche',
        abv: 4.9,
        rating_count: 497310,
        global_rating: 3.56,
      }]],
    ]);
    const out = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'Hoegaarden Białe 11°',
      abv: 4.9,
      search: fakeSearch((q) => {
        queries.push(q);
        return byQuery.get(q) ?? [];
      }),
    });
    expect(queries).toEqual([
      'HOEGAARDEN Białe',
      'HOEGAARDEN Witbier',
      'HOEGAARDEN Blanche',
      'HOEGAARDEN White',
    ]);
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6422);
  });

  test('propagates blocked and transient errors during zero-hit style-translation retry', async () => {
    const blockedHandlers = new Map<string, () => SearchResult[]>([
      ['Erdinger Pszeniczne', () => []],
      ['Erdinger Weissbier', () => { throw new HttpError(403, 'forbidden'); }],
    ]);
    const blocked = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => (blockedHandlers.get(q) ?? (() => []))()),
    });
    expect(blocked.kind).toBe('blocked');

    const transientHandlers = new Map<string, () => SearchResult[]>([
      ['Erdinger Pszeniczne', () => []],
      ['Erdinger Weissbier', () => { throw new Error('network timeout'); }],
    ]);
    const transient = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => (transientHandlers.get(q) ?? (() => []))()),
    });
    expect(transient.kind).toBe('transient');
  });

  test('refuses ordinary/identity-alias match when another retry page is truncated (>= 15)', async () => {
    const aliasHit: SearchResult = {
      ...erdinger7420,
      bid: 9121691,
      beer_name: 'Erdinger Classic Wheat',
      alias_alt: ['Erdinger Pszeniczne'],
    };
    const truncatedPage: SearchResult[] = Array.from({ length: 15 }, (_, i) => ({
      bid: 9121700 + i,
      beer_name: `Erdinger Truncated ${i}`,
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 6.5,
      rating_count: 10,
      global_rating: 3.0,
    }));
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [aliasHit]],
          ['Erdinger Weizen', truncatedPage],
          ['Erdinger Hefeweizen', []],
        ]).get(q) ?? [],
      ),
    });
    expect(out.kind).toBe('not_found');
  });

  test('preserves multiple observations of the same bid across retry pages so late matching ABV still collides', async () => {
    const rivalFar: SearchResult = {
      bid: 9121692,
      beer_name: 'Weizen',
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 6.0,
      rating_count: 100,
      global_rating: 3.5,
    };
    const rivalNear: SearchResult = {
      ...rivalFar,
      abv: 5.3,
    };
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [erdinger7420, rivalFar]],
          ['Erdinger Weizen', [rivalNear]],
          ['Erdinger Hefeweizen', []],
        ]).get(q) ?? [],
      ),
    });
    expect(out.kind).toBe('not_found');
  });

  test('stops issuing retry queries immediately once a page is truncated (>= 15)', async () => {
    const queries: string[] = [];
    const truncatedPage: SearchResult[] = Array.from({ length: 15 }, (_, i) => ({
      bid: 9121720 + i,
      beer_name: `Erdinger Page ${i}`,
      brewery_name: 'Erdinger Weissbräu',
      style: 'Wheat Beer - Hefeweizen',
      abv: 6.5,
      rating_count: 10,
      global_rating: 3.0,
    }));
    const handlers = new Map<string, () => SearchResult[]>([
      ['Erdinger Pszeniczne', () => []],
      ['Erdinger Weissbier', () => truncatedPage],
      ['Erdinger Weizen', () => { throw new Error('must not be queried after truncation'); }],
    ]);
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => {
        queries.push(q);
        return (handlers.get(q) ?? (() => []))();
      }),
    });
    expect(queries).toEqual(['Erdinger Pszeniczne', 'Erdinger Weissbier']);
    expect(out.kind).toBe('not_found');
  });

  test('does not let truncated style-retry candidates match via #483 breweryNoiseTypoRescue seenOnly', async () => {
    const aliasHit: SearchResult = {
      ...erdinger7420,
      bid: 9121740,
      beer_name: 'Erdinger Wheat Alias',
      alias_alt: ['Erdinger Pszeniczne'],
    };
    const truncatedPage: SearchResult[] = [
      aliasHit,
      ...Array.from({ length: 14 }, (_, i) => ({
        bid: 9121741 + i,
        beer_name: `Erdinger Truncated ${i}`,
        brewery_name: 'Erdinger Weissbräu',
        style: 'Wheat Beer - Hefeweizen',
        abv: 6.5,
        rating_count: 10,
        global_rating: 3.0,
      })),
    ];
    const byQuery = new Map<string, SearchResult[]>([
      ['Erdinger Brewrey Pszeniczne', []],
      ['Erdinger Brewrey Weissbier', truncatedPage],
      ['Erdinger Pszeniczne', []],
    ]);
    const out = await lookupBeer({
      brewery: 'Erdinger Brewrey',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => byQuery.get(q) ?? []),
    });
    expect(out.kind).toBe('not_found');
  });

  test('preserves cross-page observations in pickUniqueByAbv so late ABV mismatch cannot hide identity-alias collision', async () => {
    const aliasOne: SearchResult = {
      ...erdinger7420,
      bid: 9121760,
      beer_name: 'Erdinger Alpha',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 5.3,
    };
    const aliasTwoCompat: SearchResult = {
      ...erdinger7420,
      bid: 9121761,
      beer_name: 'Erdinger Beta',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 5.3,
    };
    const aliasTwoMismatch: SearchResult = {
      ...aliasTwoCompat,
      abv: 6.0,
    };
    const byQuery = new Map<string, SearchResult[]>([
      ['Erdinger Pszeniczne', []],
      ['Erdinger Weissbier', [aliasOne, aliasTwoCompat]],
      ['Erdinger Weizen', [aliasTwoMismatch]],
      ['Erdinger Hefeweizen', []],
    ]);
    const out = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) => byQuery.get(q) ?? []),
    });
    expect(out.kind).toBe('not_found');
  });

  test('runs standalone witbier retries when multi-token input Witbier / Blanche / White returns zero hits', async () => {
    const queries: string[] = [];
    const byQuery = new Map<string, SearchResult[]>([
      ['HOEGAARDEN Witbier Blanche White', []],
      ['HOEGAARDEN Witbier', []],
      ['HOEGAARDEN Blanche', [{
        bid: 6422,
        beer_name: 'Hoegaarden Wit / Blanche',
        brewery_name: 'Brouwerij Hoegaarden',
        style: 'Wheat Beer - Witbier / Blanche',
        abv: 4.9,
        rating_count: 497310,
        global_rating: 3.56,
      }]],
      ['HOEGAARDEN White', []],
    ]);
    const out = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'Witbier / Blanche / White',
      abv: 4.9,
      search: fakeSearch((q) => {
        queries.push(q);
        return byQuery.get(q) ?? [];
      }),
    });
    expect(queries).toEqual([
      'HOEGAARDEN Witbier Blanche White',
      'HOEGAARDEN Witbier',
      'HOEGAARDEN Blanche',
      'HOEGAARDEN White',
    ]);
    expect(out.kind).toBe('matched');
    assert(out.kind === 'matched');
    expect(out.result.bid).toBe(6422);
  });

  test('skips case-only duplicate style retry when HOEGAARDEN WHITE already returned zero hits', async () => {
    const queries: string[] = [];
    const out = await lookupBeer({
      brewery: 'BROUWERIJ HOEGAARDEN Brewery',
      name: 'HOEGAARDEN WHITE',
      abv: 4.9,
      search: fakeSearch((q) => {
        queries.push(q);
        return [];
      }),
    });
    expect(queries).toEqual([
      'HOEGAARDEN WHITE',
      'HOEGAARDEN Witbier',
      'HOEGAARDEN Blanche',
    ]);
    expect(out.kind).toBe('not_found');
  });

  test('rejects multi-bid pickUniqueByAbv contradiction and boundary-margin 0.3 competitor across retry pages', async () => {
    const nativeHitCompat: SearchResult = {
      bid: 9121770,
      beer_name: 'Erdinger Pszeniczne',
      brewery_name: 'Parent Group',
      brewery_alias: ['Erdinger Brewery'],
      style: 'Wheat Beer - Hefeweizen',
      abv: 5.3,
      rating_count: 20,
      global_rating: 3.3,
    };
    const nativeHitContra: SearchResult = {
      ...nativeHitCompat,
      abv: 6.0,
    };
    const nativeHitOther: SearchResult = {
      ...nativeHitCompat,
      bid: 9121771,
      abv: 7.0,
    };
    const contraOut = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [nativeHitCompat, nativeHitOther]],
          ['Erdinger Weizen', [nativeHitContra]],
        ]).get(q) ?? [],
      ),
    });
    expect(contraOut.kind).toBe('not_found');

    const aliasExact76: SearchResult = {
      ...erdinger7420,
      bid: 9121772,
      beer_name: 'Erdinger Alpha',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 7.6,
    };
    const aliasBoundary79: SearchResult = {
      ...erdinger7420,
      bid: 9121773,
      beer_name: 'Erdinger Beta',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 7.9,
    };
    const aliasBoundary85: SearchResult = {
      ...aliasBoundary79,
      abv: 8.5,
    };
    const boundaryOut = await lookupBeer({
      brewery: 'Erdinger Brewery',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 7.6,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Pszeniczne', []],
          ['Erdinger Weissbier', [aliasExact76, aliasBoundary79]],
          ['Erdinger Weizen', [aliasBoundary85]],
        ]).get(q) ?? [],
      ),
    });
    expect(boundaryOut.kind).toBe('not_found');
  });

  test('preserves cross-page ABV observations in #483 breweryNoiseTypoRescue replay so alias collision still refuses', async () => {
    const aliasOne: SearchResult = {
      ...erdinger7420,
      bid: 9121780,
      beer_name: 'Erdinger Alpha',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 5.3,
    };
    const aliasTwoCompat: SearchResult = {
      ...erdinger7420,
      bid: 9121781,
      beer_name: 'Erdinger Beta',
      alias_alt: ['Erdinger Pszeniczne'],
      abv: 5.3,
    };
    const aliasTwoMismatch: SearchResult = {
      ...aliasTwoCompat,
      abv: 6.0,
    };
    const out = await lookupBeer({
      brewery: 'Erdinger Brewrey',
      name: 'Erdinger Pszeniczne 12.4°',
      abv: 5.3,
      search: fakeSearch((q) =>
        new Map<string, SearchResult[]>([
          ['Erdinger Brewrey Pszeniczne', []],
          ['Erdinger Brewrey Weissbier', [aliasOne, aliasTwoCompat]],
          ['Erdinger Brewrey Weizen', [aliasTwoMismatch]],
          ['Erdinger Pszeniczne', []],
        ]).get(q) ?? [],
      ),
    });
    expect(out.kind).toBe('not_found');
  });
});

describe('#1033 Nowy Browar Gdańsk <-> Nowy Browar Gdański brewery alias', () => {
  const kuter = {
    bid: 5714775,
    beer_name: 'Kuter',
    brewery_name: 'Nowy Browar Gdański',
    style: 'IPA - New England / Hazy',
    abv: 6.5,
    global_rating: 3.64,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 803,
  };
  const weizen = {
    bid: 4483511,
    beer_name: 'Weizen',
    brewery_name: 'Nowy Browar Gdański',
    style: 'Wheat Beer - Hefeweizen',
    abv: 5.0,
    global_rating: 3.35,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 466,
  };
  const katamaran = {
    bid: 6846061,
    beer_name: 'Katamaran',
    brewery_name: 'Nowy Browar Gdański',
    style: 'IPA - Cold',
    abv: 7.0,
    global_rating: 3.74,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 108,
  };
  const roRo = {
    bid: 6085372,
    beer_name: 'Ro-ro',
    brewery_name: 'Nowy Browar Gdański',
    style: 'IPA - Other',
    abv: 7.2,
    global_rating: 3.64,
    brewery_alias: [],
    alias_alt: [],
    rating_count: 244,
  };

  test('matches Nowy Browar Gdańsk Brewery / Kuter 15° (bid 5714775)', async () => {
    const out = await lookupBeer({
      brewery: 'Nowy Browar Gdańsk Brewery',
      name: 'Kuter 15°',
      abv: 6.5,
      search: fakeSearch(() => [kuter]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 5714775 } });
  });

  test('matches Nowy Browar Gdańsk Brewery / Weizen 12° (bid 4483511)', async () => {
    const out = await lookupBeer({
      brewery: 'Nowy Browar Gdańsk Brewery',
      name: 'Weizen 12°',
      abv: 5.0,
      search: fakeSearch(() => [weizen]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 4483511 } });
  });

  test('matches Nowy Browar Gdańsk Brewery / Katamaran 15° (bid 6846061)', async () => {
    const out = await lookupBeer({
      brewery: 'Nowy Browar Gdańsk Brewery',
      name: 'Katamaran 15°',
      abv: 7.0,
      search: fakeSearch(() => [katamaran]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6846061 } });
  });

  test('matches Nowy Browar Gdańsk Brewery / RO-RO 15° (bid 6085372)', async () => {
    const out = await lookupBeer({
      brewery: 'Nowy Browar Gdańsk Brewery',
      name: 'RO-RO 15°',
      abv: 7.2,
      search: fakeSearch(() => [roRo]),
    });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6085372 } });
  });

  test('does not match Nowy Browar Gdańsk Brewery / Kuter 15° to an unrelated Nowy Browar Gdański beer', async () => {
    const out = await lookupBeer({
      brewery: 'Nowy Browar Gdańsk Brewery',
      name: 'Kuter 15°',
      abv: 6.5,
      search: fakeSearch(() => [katamaran]),
    });
    expect(out.kind).toBe('not_found');
  });
});
