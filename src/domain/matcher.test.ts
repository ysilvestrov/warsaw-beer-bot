import { vi } from 'vitest';
import { matchBeer, breweryAliases, breweryAliasesMatch, breweryAliasContained, extractYear, prepareCatalog, matchPrepared, prepareBeer, nameTokensDiverge, nameKeys, intersects, stripBreweryFromName, leadingRun, hasCuratedAlias, createFallbackBudget, FULL_FALLBACK_BUDGET, type CatalogBeer } from './matcher';

const c = (over: Partial<CatalogBeer> & { id: number }): CatalogBeer => ({
  brewery: 'Pinta',
  name: 'Atak Chmielu',
  abv: null,
  ...over,
});

const catalog: CatalogBeer[] = [
  c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 }),
  c({ id: 2, brewery: 'Stu Mostów', name: 'Buty Skejta', abv: 5.0 }),
  c({ id: 3, brewery: 'Piwne Podziemie', name: 'Hopinka', abv: 6.0 }),
];

describe('breweryAliases', () => {
  test('plain brewery returns one alias', () => {
    expect(breweryAliases('Pinta')).toEqual(['pinta']);
  });

  test('drops noise words consistent with normalizeBrewery', () => {
    expect(breweryAliases('Piwne Podziemie Brewery')).toEqual(['piwne podziemie']);
  });

  test('slash form returns full + each half', () => {
    const out = breweryAliases('Piwne Podziemie / Beer Underground');
    expect(new Set(out)).toEqual(
      new Set(['piwne podziemie beer underground', 'piwne podziemie', 'beer underground']),
    );
  });

  test('paren form returns full + outer + inner', () => {
    const out = breweryAliases('Kemker Kultuur (Brauerei J. Kemker)');
    expect(new Set(out)).toEqual(
      new Set([
        'kemker kultuur j kemker',
        'kemker kultuur',
        'j kemker',
      ]),
    );
  });

  test('mixed slash + paren splits on both', () => {
    const out = breweryAliases('AleBrowar / Kemker Kultuur (Brauerei J. Kemker)');
    expect(new Set(out)).toEqual(
      new Set([
        'alebrowar kemker kultuur j kemker',
        'alebrowar',
        'kemker kultuur',
        'j kemker',
      ]),
    );
  });

  test('slash without spaces (Sady/Beer Bacon collab style) splits both halves', () => {
    const out = breweryAliases('Sady/Beer Bacon and Liberty Brewery');
    expect(new Set(out)).toEqual(
      new Set([
        'sady beer bacon and liberty',
        'sady',
        'beer bacon and liberty',
      ]),
    );
  });

  test('slash with right-side space only (Nieczajna/ Monsters style) splits both halves', () => {
    const out = breweryAliases('Nieczajna/ Monsters Brewery');
    expect(new Set(out)).toEqual(
      new Set(['nieczajna monsters', 'nieczajna', 'monsters']),
    );
  });

  test('slash with left-side space only (Stu Mostów /Ophiussa style) splits both halves', () => {
    const out = breweryAliases('Stu Mostów /Ophiussa Brewery');
    expect(new Set(out)).toEqual(
      new Set(['stu mostow ophiussa', 'stu mostow', 'ophiussa']),
    );
  });

  test('multi-slash collab (A/B/C) splits into all parts', () => {
    const out = breweryAliases('Nieczajna/Craftownia/Same Krafty Brewery');
    expect(new Set(out)).toEqual(
      new Set([
        'nieczajna craftownia same krafty',
        'nieczajna',
        'craftownia',
        'same krafty',
      ]),
    );
  });

  test('x-connector collab (lower case x) returns full + each side', () => {
    const out = breweryAliases('ZIEMIA OBIECANA x Weźże Krafta Brewery');
    // The 'ziemia obiecana' side also expands one hop to its curated-alias
    // partner 'ziemia obiacana' (the OBIACANA->OBIECANA typo pair, #329).
    expect(new Set(out)).toEqual(
      new Set(['ziemia obiecana x wezze krafta', 'ziemia obiecana', 'ziemia obiacana', 'wezze krafta']),
    );
  });

  test('X-connector collab (upper case X) returns full + each side', () => {
    const out = breweryAliases('HOPITO X SADY Brewery');
    expect(new Set(out)).toEqual(
      new Set(['hopito x sady', 'hopito', 'sady']),
    );
  });

  test('&-connector collab returns full + each side', () => {
    const out = breweryAliases('Moon Lark & AleBrowar Brewery');
    expect(new Set(out)).toEqual(
      new Set(['moon lark alebrowar', 'moon lark', 'alebrowar']),
    );
  });

  test('non-spaced & collab returns full + each side (#589)', () => {
    const out = breweryAliases('Stone&Garage Beer Co. Brewery');
    expect(new Set(out)).toEqual(
      new Set(['stone garage beer', 'stone', 'garage beer']),
    );
  });

  test('+ connector collab returns full + each side (#401)', () => {
    const out = breweryAliases('Nieczajna + Bistro Narożnik Brewery');
    expect(new Set(out)).toEqual(
      new Set(['nieczajna bistro naroznik', 'nieczajna', 'bistro naroznik']),
    );
  });

  test('acronym ampersand brand B&B does not decompose into single letter parts', () => {
    expect(breweryAliases('B&B Brewery')).toEqual(['b b']);
  });

  test('empty input returns empty array', () => {
    expect(breweryAliases('')).toEqual([]);
  });

  test('expands curated aliases one hop (#202)', () => {
    expect(breweryAliases('Nepomucen Brewery').sort()).toEqual(['nepo', 'nepomucen']);
    expect(breweryAliases('Nepo Brewing').sort()).toEqual(['napomucen', 'nepo', 'nepomucen']);
    expect(breweryAliases('Napomucen Brewery').sort()).toEqual(['napomucen', 'nepo']);
    expect(breweryAliases('Hopbrook Brewery').sort()).toEqual(['hop brook', 'hopbrook']);
    expect(breweryAliases('Starkaft Brewery').sort()).toEqual(['starkaft', 'starkraft']);
  });

  test('curated expansion leaves non-aliased breweries untouched', () => {
    expect(breweryAliases('Pinta')).toEqual(['pinta']);
  });

  test('expands Maryensztadt typo family via transitive safe hub (#775)', () => {
    expect(breweryAliases('Maryesztadt Brewery').sort()).toEqual(['maryensztadt', 'maryesztadt']);
    expect(breweryAliases('Maryensztad Brewery').sort()).toEqual(['maryensztad', 'maryensztadt']);
    expect(breweryAliases('Maryensztadt Brewery').sort()).toEqual(['maryensztad', 'maryensztadt', 'maryesztadt']);
    expect(breweryAliasesMatch(breweryAliases('Maryesztadt'), breweryAliases('Maryensztadt'))).toBe(true);
    expect(breweryAliasesMatch(breweryAliases('Maryensztad'), breweryAliases('Maryensztadt'))).toBe(true);
  });
});

describe('breweryAliasesMatch — Měšťanský pivovar', () => {
  const gateOpens = (shop: string, untappd: string) =>
    breweryAliasesMatch(breweryAliases(shop), breweryAliases(untappd));

  test('nominative place matches via noise strip', () => {
    expect(gateOpens('Kutna Hora Brewery', 'Měšťanský pivovar Kutná Hora')).toBe(true);
    expect(gateOpens('Kojetin Brewery', 'Měšťanský pivovar Kojetín')).toBe(true);
    expect(gateOpens('Havlickuv Brod Brewery', 'Měšťanský pivovar Havlíčkův Brod')).toBe(true);
  });

  test('Polička locative matches via curated alias (all shop spellings)', () => {
    expect(gateOpens('Polička Brewery', 'Měšťanský pivovar v Poličce')).toBe(true);
    expect(gateOpens('Pivovar Policka Brewery', 'Měšťanský pivovar v Poličce')).toBe(true);
    expect(gateOpens('Měšťanský Pivovar Polička Brewery', 'Měšťanský pivovar v Poličce')).toBe(true);
  });

  test('does not over-match a different Měšťanský place', () => {
    expect(gateOpens('Kutna Hora Brewery', 'Měšťanský pivovar Kojetín')).toBe(false);
  });
});

describe('breweryAliasesMatch — AleBrowar spaced/glued (#327)', () => {
  const gateOpens = (shop: string, untappd: string) =>
    breweryAliasesMatch(breweryAliases(shop), breweryAliases(untappd));

  test('spaced shop spellings gate against Untappd "AleBrowar"', () => {
    expect(gateOpens('ALE BROWAR Brewery', 'AleBrowar')).toBe(true);
    expect(gateOpens('Ale Browar Brewery', 'AleBrowar')).toBe(true);
    expect(gateOpens('AleBrowar Brewery', 'AleBrowar')).toBe(true);
  });

  test('does not open the gate for an unrelated "... ale" brewery', () => {
    expect(gateOpens('Real Ale Brewing', 'AleBrowar')).toBe(false);
  });
});

describe('St. James’s Gate ↔ Guinness alias (#327 comment)', () => {
  const catalog: CatalogBeer[] = [
    { id: 4473, brewery: 'Guinness', name: 'Guinness Draught', abv: null },
    { id: 800349, brewery: 'Guinness', name: 'West Indies Porter', abv: null },
  ];
  test('St. James’s Gate Brewery / Guinness Draught matches the Guinness beer', () => {
    expect(matchBeer({ brewery: "St. James’s Gate Brewery", name: 'Guinness Draught' }, catalog))
      .toEqual({ id: 4473, confidence: 1, source: 'exact' });
  });
  test('does not open the gate for an unrelated brewery', () => {
    expect(breweryAliasesMatch(breweryAliases('Pinta'), breweryAliases('Guinness'))).toBe(false);
  });
});

test('exact normalized match is confidence 1', () => {
  const m = matchBeer({ brewery: 'PINTA', name: 'Atak Chmielu IPA' }, catalog);
  expect(m).toEqual({ id: 1, confidence: 1, source: 'exact' });
});

test('fuzzy match above the lowered 0.75 threshold returns < 1 confidence', () => {
  const m = matchBeer({ brewery: 'Stu Mostow', name: 'Buty Skejty' }, catalog);
  expect(m?.id).toBe(2);
  expect(m!.confidence).toBeGreaterThanOrEqual(0.75);
  expect(m!.confidence).toBeLessThan(1);
});

test('no match below threshold returns null', () => {
  expect(matchBeer({ brewery: 'Random', name: 'Xyz' }, catalog)).toBeNull();
});

describe('matchBeer — slash-alias breweries', () => {
  test('exact: ontap "Piwne Podziemie Brewery" hits Untappd row "Piwne Podziemie / Beer Underground"', () => {
    const catalog: CatalogBeer[] = [
      { id: 8396, brewery: 'Piwne Podziemie / Beer Underground', name: 'Juicilicious', abv: 6.0 },
    ];
    const m = matchBeer(
      { brewery: 'Piwne Podziemie Brewery', name: 'Juicilicious', abv: 6.0 },
      catalog,
    );
    expect(m).toEqual({ id: 8396, confidence: 1, source: 'exact' });
  });

  test('exact: reverse direction also works', () => {
    const catalog: CatalogBeer[] = [
      { id: 1, brewery: 'Piwne Podziemie Brewery', name: 'X', abv: null },
    ];
    const m = matchBeer(
      { brewery: 'Piwne Podziemie / Beer Underground', name: 'X' },
      catalog,
    );
    expect(m?.id).toBe(1);
    expect(m?.source).toBe('exact');
  });

  test('exact: collab — ontap shows left brewery, Untappd has "A / B"', () => {
    const catalog: CatalogBeer[] = [
      { id: 42, brewery: 'AleBrowar / Poppels Bryggeri', name: 'Son Of The Son', abv: 8.0 },
    ];
    const m = matchBeer(
      { brewery: 'AleBrowar', name: 'Son Of The Son', abv: 8.0 },
      catalog,
    );
    expect(m).toEqual({ id: 42, confidence: 1, source: 'exact' });
  });

  test('exact: collab — ontap shows right brewery', () => {
    const catalog: CatalogBeer[] = [
      { id: 42, brewery: 'AleBrowar / Poppels Bryggeri', name: 'Son Of The Son', abv: 8.0 },
    ];
    const m = matchBeer(
      { brewery: 'Poppels Bryggeri Brewery', name: 'Son Of The Son', abv: 8.0 },
      catalog,
    );
    expect(m?.id).toBe(42);
    expect(m?.source).toBe('exact');
  });

  test('negative: brewery alias does not bridge unrelated names', () => {
    const catalog: CatalogBeer[] = [
      { id: 1, brewery: 'Piwne Podziemie / Beer Underground', name: 'Different Beer', abv: null },
    ];
    const m = matchBeer(
      { brewery: 'Piwne Podziemie Brewery', name: 'Juicilicious' },
      catalog,
    );
    // Name doesn't match; alias overlap alone is not enough.
    expect(m).toBeNull();
  });

  test('negative: completely different brewery — no alias overlap', () => {
    const catalog: CatalogBeer[] = [
      { id: 1, brewery: 'Piwne Podziemie / Beer Underground', name: 'Juicilicious', abv: null },
    ];
    const m = matchBeer(
      { brewery: 'Browar Stu Mostów', name: 'Juicilicious' },
      catalog,
    );
    expect(m).toBeNull();
  });
});

describe('matchBeer — bare-slash (insert-time prevention)', () => {
  test('ontap "Sady/Beer Bacon and Liberty Brewery Midnight Mass" hits canonical Untappd row "Browar Sady Midnight Mass"', () => {
    const canon: CatalogBeer[] = [
      c({ id: 100, brewery: 'Browar Sady', name: 'Midnight Mass', abv: 10.9 }),
    ];
    const m = matchBeer(
      { brewery: 'Sady/Beer Bacon and Liberty Brewery', name: 'Midnight Mass', abv: 10.9 },
      canon,
    );
    expect(m).toEqual({ id: 100, confidence: 1, source: 'exact' });
  });
});

describe('vintage handling', () => {
  const vintages: CatalogBeer[] = [
    c({ id: 10, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy 2024', abv: 8.0 }),
    c({ id: 11, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy 2025', abv: 8.5 }),
    c({ id: 12, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy 2026', abv: 9.5 }),
  ];

  test('picks the latest vintage when ABV not provided', () => {
    const m = matchBeer({ brewery: 'Harpagan', name: 'Buzdygan Rozkoszy' }, vintages);
    expect(m?.id).toBe(12); // highest id = newest
    expect(m?.source).toBe('exact');
  });

  test('picks ABV-matching vintage when ABV provided', () => {
    const m = matchBeer(
      { brewery: 'Harpagan', name: 'Buzdygan Rozkoszy', abv: 8.5 },
      vintages,
    );
    expect(m?.id).toBe(11); // 2025 matches ABV 8.5
  });

  test('falls back to latest when no ABV in catalog matches input', () => {
    const m = matchBeer(
      { brewery: 'Harpagan', name: 'Buzdygan Rozkoszy', abv: 12.0 },
      vintages,
    );
    expect(m?.id).toBe(12); // none match — return latest anyway
  });

  test('ABV tolerance: 0.3 absolute', () => {
    const m = matchBeer(
      { brewery: 'Harpagan', name: 'Buzdygan Rozkoszy', abv: 8.7 },
      vintages,
    );
    expect(m?.id).toBe(11); // 8.5 within 0.3 of 8.7
  });

  test('ignores catalog ABV nulls when picking by ABV', () => {
    const mixed: CatalogBeer[] = [
      c({ id: 20, brewery: 'X', name: 'Foo', abv: null }),
      c({ id: 21, brewery: 'X', name: 'Foo', abv: 5.0 }),
    ];
    const m = matchBeer({ brewery: 'X', name: 'Foo', abv: 5.0 }, mixed);
    expect(m?.id).toBe(21);
  });
});

describe('decimal release identifiers', () => {
  const releases: CatalogBeer[] = [
    c({ id: 11185, brewery: 'FUNKY FLUID', name: 'Ambrosia 8.0', abv: 6.5 }),
    c({ id: 10615, brewery: 'FUNKY FLUID', name: 'Ambrosia 7.0', abv: 6.7 }),
    c({ id: 9859, brewery: 'FUNKY FLUID', name: 'Ambrosia 2025', abv: 6.5 }),
    c({ id: 387, brewery: 'FUNKY FLUID', name: 'Ambrosia 5.0', abv: 6.8 }),
  ];

  test('does not match an unknown release to an older catalog row without ABV', () => {
    expect(matchBeer({ brewery: 'FUNKY FLUID', name: 'Ambrosia 9.0' }, releases)).toBeNull();
  });
});

test('ontap-style raw beer_ref + ABV maps to clean Untappd entry', () => {
  // Real-world scenario from issue #18: ontap parser used to leave
  // "Buzdygan Rozkoszy 24°·8,5% — Caribbean Imperial Stout" in beer_ref,
  // but with the fix beer_ref is clean.
  const m = matchBeer(
    { brewery: 'Harpagan Brewery', name: 'Buzdygan Rozkoszy', abv: 8.5 },
    [c({ id: 99, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy', abv: 8.5 })],
  );
  expect(m?.id).toBe(99);
});

describe('extractYear', () => {
  test('finds 4-digit year in parentheses', () => {
    expect(extractYear('Affection (2025)')).toBe(2025);
  });
  test('finds bare 4-digit year', () => {
    expect(extractYear('AFFECTION 2023')).toBe(2023);
  });
  test('returns null when no 4-digit year present', () => {
    expect(extractYear('Affection')).toBeNull();
  });
  test('ignores abbreviated 2-digit year form', () => {
    expect(extractYear("Farm to Glass '25: Citra")).toBeNull();
  });
  test('1900-range year is detected', () => {
    expect(extractYear('Vintage 1998')).toBe(1998);
  });
  test('number outside 19xx/20xx range is not a year', () => {
    expect(extractYear('Tripel 888')).toBeNull();
  });
});

describe('matchBeer — vintage year disambiguation', () => {
  const pinta = (id: number, name: string, abv: number | null): CatalogBeer =>
    ({ id, name, brewery: 'PINTA Barrel Brewing', abv });

  test('year match + ABV ok → returns yearMatch candidate', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 7.1),
      pinta(9,  'Affection (2024)', 6.8),
      pinta(8,  'Affection',        7.0),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, catalog);
    expect(m?.id).toBe(10);
    expect(m?.source).toBe('exact');
  });

  test('year match + ABV mismatch → noYear ABV hit wins', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 9.9),
      pinta(8,  'Affection',        7.0),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, catalog);
    expect(m?.id).toBe(8);
  });

  test('year match + ABV mismatch + no noYear → same-year row kept, another vintage never taken (#636)', () => {
    // Was: the 2024 row with a fitting ABV won. A listing ABV typo is cheaper than another vintage's
    // rating and drunk state (spec 2026-09-16-636, «Свідома зміна поведінки»).
    const catalog = [
      pinta(10, 'Affection (2025)', 9.9),
      pinta(9,  'Affection (2024)', 7.0),
      pinta(7,  'Affection (2022)', 7.0),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, catalog);
    expect(m?.id).toBe(10);
  });

  test('year match + ABV mismatch + no alternatives → accept ABV error, return yearMatch', () => {
    const catalog = [pinta(10, 'Affection (2025)', 9.9)];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, catalog);
    expect(m?.id).toBe(10);
  });

  test('year match + no input ABV → returns yearMatch without ABV check', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 9.9),
      pinta(8,  'Affection',        7.0),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025' }, catalog);
    expect(m?.id).toBe(10);
  });

  test('no same-year entry → noYear fallback, ABV applied', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 7.1),
      pinta(9,  'Affection (2024)', 6.8),
      pinta(8,  'Affection',        7.0),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2023', abv: 7.0 }, catalog);
    expect(m?.id).toBe(8);
  });

  test('no same-year entry → noYear fallback, most-recent when no ABV', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 7.1),
      pinta(9,  'Affection (2024)', 6.8),
      pinta(8,  'Affection',        7.0),
      pinta(6,  'Affection',        6.5),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2023' }, catalog);
    expect(m?.id).toBe(8);
  });

  test('only wrong-year candidates → null (no cross-vintage match)', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 7.1),
      pinta(9,  'Affection (2024)', 6.8),
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2023', abv: 7.0 }, catalog);
    expect(m).toBeNull();
  });

  test('no year in input → existing behavior (ABV then most-recent)', () => {
    const catalog = [
      pinta(10, 'Affection (2025)', 8.5),  // outside 0.3 tolerance of 6.8
      pinta(9,  'Affection (2024)', 6.8),  // exact ABV match
    ];
    const m = matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection', abv: 6.8 }, catalog);
    expect(m?.id).toBe(9);
  });
});

test('brewery hard-gate: Czech Pivovar prefix overlaps tap label', () => {
  const tap = new Set(breweryAliases('Cerna Hora Brewery'));
  const untappd = breweryAliases('Pivovar Černá Hora');
  expect(untappd.some((a) => tap.has(a))).toBe(true);
});

describe('breweryAliasesMatch (token-boundary prefix)', () => {
  test('shorter token list is a leading prefix of the longer', () => {
    expect(breweryAliasesMatch(['harpagan'], ['harpagan contracts'])).toBe(true);
    expect(breweryAliasesMatch(['harpagan'], ['harpagan craft beer'])).toBe(true);
    expect(breweryAliasesMatch(['harpagan contracts'], ['harpagan'])).toBe(true);
  });

  test('exact equality still matches', () => {
    expect(breweryAliasesMatch(['pinta'], ['pinta'])).toBe(true);
  });

  test('mid-token prefixes do NOT match (Harp vs Harpagan)', () => {
    expect(breweryAliasesMatch(['harp'], ['harpagan'])).toBe(false);
  });

  test('non-leading shared token does NOT match (Project vs Side Project)', () => {
    expect(breweryAliasesMatch(['project'], ['side project'])).toBe(false);
  });

  test('disjoint breweries do not match', () => {
    expect(breweryAliasesMatch(['pinta'], ['stu mostow'])).toBe(false);
  });
});

describe('curated brewery-alias gate (#202)', () => {
  const passes = (shop: string, untappd: string) =>
    breweryAliasesMatch(breweryAliases(shop), breweryAliases(untappd));

  test('known-alias pairs now pass the brewery gate', () => {
    expect(passes('Nepomucen Brewery', 'Nepo Brewing')).toBe(true);
    expect(passes('Brouwerij Van Honsebrouck Brewery', 'Kasteel Brouwerij Vanhonsebrouck')).toBe(true);
    expect(passes('Bacchus Brewery', 'Kasteel Brouwerij Vanhonsebrouck')).toBe(true);
    expect(passes('Weihenstephaner Brewery', 'Bayerische Staatsbrauerei Weihenstephan')).toBe(true);
    expect(passes('Hopbrook Brewery', 'Hop Brook')).toBe(true);
    expect(passes('Starkaft Brewery', 'Starkraft')).toBe(true);
    expect(passes('Stern Scheubel Brewery', 'Stern-Bräu Günter Scheubel')).toBe(true);
  });

  test('non-transitive: van honsebrouck does not gate-match a bacchus brewery', () => {
    expect(passes('Brouwerij Van Honsebrouck Brewery', 'Bacchus Brewery')).toBe(false);
  });

  test('unrelated breweries still rejected', () => {
    expect(passes('Pinta', 'Harpagan')).toBe(false);
    expect(passes('Nepomucen Brewery', 'Pinta')).toBe(false);
    expect(passes('Stern Scheubel Brewery', 'Scheubel Family Brewing')).toBe(false);
  });
});

describe('breweryAliasContained', () => {
  test('trailing token matches (#120 Staropolski)', () => {
    expect(breweryAliasContained(['kultowy staropolski'], ['staropolski'])).toBe(true);
  });
  test('leading prefix is also a contiguous sublist (in lookupBeer such a brewery is strict, not relaxed)', () => {
    expect(breweryAliasContained(['harpagan craft'], ['harpagan'])).toBe(true);
  });
  test('contiguous middle run matches', () => {
    expect(breweryAliasContained(['pure project park brewing'], ['project park'])).toBe(true);
  });
  test('non-contiguous tokens do not match', () => {
    expect(breweryAliasContained(['pure project park'], ['pure park'])).toBe(false);
  });
  test('unrelated breweries do not match', () => {
    expect(breweryAliasContained(['stu mostow'], ['pinta'])).toBe(false);
  });
  test('exact equality counts as contained', () => {
    expect(breweryAliasContained(['staropolski'], ['staropolski'])).toBe(true);
  });
  test('empty-string alias never matches', () => {
    expect(breweryAliasContained(['kultowy staropolski'], [''])).toBe(false);
  });
  test('empty alias list never matches', () => {
    expect(breweryAliasContained([], ['staropolski'])).toBe(false);
  });
});

describe('leadingRun', () => {
  test('full brewery at front of title is a leading run', () => {
    expect(leadingRun('pastry mastery schwarzbrot', 'pastry mastery')).toBe(true);
  });
  test('whole-string equality is a leading run', () => {
    expect(leadingRun('pastry mastery', 'pastry mastery')).toBe(true);
  });
  test('non-leading occurrence is not a run', () => {
    expect(leadingRun('pastry mastery schwarzbrot', 'mastery')).toBe(false);
  });
  test('partial token never matches (boundary)', () => {
    expect(leadingRun('pastry mastery', 'past')).toBe(false);
  });
  test('prefix longer than haystack is false', () => {
    expect(leadingRun('pastry mastery', 'pastry mastery schwarzbrot')).toBe(false);
  });
  test('empty operands are false', () => {
    expect(leadingRun('schwarzbrot', '')).toBe(false);
    expect(leadingRun('', 'schwarzbrot')).toBe(false);
  });
});

describe('matchBeer with official-suffix brewery', () => {
  test('matches ontap brand-only brewery to catalog official-suffix brewery', () => {
    const cat: CatalogBeer[] = [
      c({ id: 42, brewery: 'Harpagan Contracts', name: 'Buzdygan Rozkoszy', abv: 8.5 }),
    ];
    const result = matchBeer(
      { brewery: 'Harpagan Brewery', name: 'Buzdygan Rozkoszy', abv: 8.5 },
      cat,
    );
    expect(result).toEqual({ id: 42, confidence: 1, source: 'exact' });
  });
});

describe('prepareBeer', () => {
  it('precomputes nameNorm, breweryNorm and aliases', () => {
    const p = prepareBeer({ id: 7, brewery: 'Piwne Podziemie Brewery', name: 'Hopinka IPA', abv: 6 });
    expect(p.id).toBe(7);
    expect(p.nameNorm).toBe('hopinka');            // STYLE_WORD "ipa" stripped
    expect(p.breweryNorm).toBe('piwne podziemie');  // noise word "brewery" stripped
    expect(p.aliases).toEqual(['piwne podziemie']);
  });
});

describe('prepareCatalog — lazy/memoized fullSearcher', () => {
  const cat: CatalogBeer[] = [
    c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 }),
    c({ id: 2, brewery: 'Stu Mostów', name: 'Buty Skejta', abv: 5.0 }),
  ];

  it('does not build any Searcher when every beer matches exactly', () => {
    const build = vi.fn((rows) => prepareCatalog(rows).searcherFor(rows));
    const prepared = prepareCatalog(cat, build);
    matchPrepared({ brewery: 'Pinta', name: 'Atak Chmielu' }, prepared);
    expect(build).not.toHaveBeenCalled();
  });

  it('builds the full-catalog Searcher at most once across empty-pool fallbacks', () => {
    const build = vi.fn((rows) => prepareCatalog(rows).searcherFor(rows));
    const prepared = prepareCatalog(cat, build);
    // Two unknown breweries → empty pool → full-catalog fallback, twice.
    matchPrepared({ brewery: 'Nowhere', name: 'Mystery One' }, prepared);
    matchPrepared({ brewery: 'Elsewhere', name: 'Mystery Two' }, prepared);
    expect(build).toHaveBeenCalledTimes(1);
  });
});

describe('prepareCatalog — breweryCandidates index', () => {
  // A catalog with several first-token collisions and collab/paren aliases so the
  // first-token bucket holds a mix of true matches and same-prefix near-misses.
  const cat: CatalogBeer[] = [
    c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu' }),
    c({ id: 2, brewery: 'Pinta Barrel', name: 'Koniec Świata' }),
    c({ id: 3, brewery: 'Pinto', name: 'Different Brewery' }),
    c({ id: 4, brewery: 'Stu Mostów', name: 'Buty Skejta' }),
    c({ id: 5, brewery: 'Piwne Podziemie / Beer Underground', name: 'Hopinka' }),
    c({ id: 6, brewery: 'Beer Bros', name: 'Lager' }),
  ];
  const prepared = prepareCatalog(cat);

  const indexed = (brewery: string) =>
    prepared
      .breweryCandidates(breweryAliases(brewery))
      .map((c) => c.id)
      .sort();

  test.each([
    ['Pinta', [1, 2]],                                  // token-prefix matches 'Pinta' + 'Pinta Barrel', not 'Pinto'
    ['Pinta Barrel', [1, 2]],
    ['Pinto', [3]],
    ['Beer Underground', [5]],                       // matches the collab inner alias of id 5
    ['Piwne Podziemie / Beer Underground', [5]],
    ['Beer Bros', [6]],
    ['Nowhere', []],                                // no bucket → empty
  ])('returns expected candidate IDs for %s', (brewery, expectedIds) => {
    expect(indexed(brewery)).toEqual(expectedIds);
  });

  test('returns no duplicate rows when a row has multiple same-first-token aliases', () => {
    const ids = prepared.breweryCandidates(breweryAliases('Pinta')).map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('nameTokensDiverge', () => {
  test('diverges on different flavour variants', () => {
    expect(nameTokensDiverge('vanilla mind over matter', 's mores mind over matter')).toBe(true);
  });
  test('tolerates a Polish inflection (skejty vs skejta)', () => {
    expect(nameTokensDiverge('buty skejty', 'buty skejta')).toBe(false);
  });
  test('tolerates a typo (chmiel vs chmielu)', () => {
    expect(nameTokensDiverge('atak chmiel', 'atak chmielu')).toBe(false);
  });
  test('subset names do not diverge, either direction', () => {
    expect(nameTokensDiverge('clementine passionfruit', 'clementine')).toBe(false);
    expect(nameTokensDiverge('clementine', 'clementine passionfruit')).toBe(false);
  });
  test('equal names do not diverge', () => {
    expect(nameTokensDiverge('atak chmielu', 'atak chmielu')).toBe(false);
  });
  test('ignores sub-2-char fragments', () => {
    expect(nameTokensDiverge('s mores', 'mores')).toBe(false);
  });
  test('empty / one-sided names never diverge', () => {
    expect(nameTokensDiverge('', '')).toBe(false);
    expect(nameTokensDiverge('', 'mind over matter')).toBe(false);
    expect(nameTokensDiverge('mind over matter', '')).toBe(false);
  });
});

describe('matchBeer — divergence guard', () => {
  test('rejects a different flavour variant with no exact entry', () => {
    const cat = [c({ id: 50, brewery: 'Magnify Brewing Company', name: "S'mores Mind Over Matter" })];
    expect(matchBeer({ brewery: 'Magnify', name: 'Double Vanilla Mind Over Matter' }, cat)).toBeNull();
  });
  test('still matches when the input name is a subset of the candidate', () => {
    const cat = [c({ id: 51, brewery: 'Magnify', name: 'Mind Over Matter' })];
    expect(matchBeer({ brewery: 'Magnify', name: 'Vanilla Mind Over Matter' }, cat)?.id).toBe(51);
  });
});

describe('nameKeys (#117)', () => {
  test('order-insensitive: reordered tokens produce the same key', () => {
    expect(nameKeys('TAP04 FESTWEISSE', 'Schneider'))
      .toEqual(nameKeys('Festweisse (TAP04)', 'Schneider Weisse'));
  });
  test('collab split: each "/"-side is its own key', () => {
    expect([...nameKeys('Fast Talking / North Park', 'Root + Branch')])
      .toEqual(expect.arrayContaining(['fast talking', 'north park']));
  });
  test('multi-token guard: single-token sides are dropped', () => {
    // "Finback" (1 token) dropped; "Globe Coagulant" (2) kept and sorted
    expect([...nameKeys('Globe Coagulant / Finback', 'Messorem')]).toEqual(['coagulant globe']);
  });
  test('single-token whole name → empty key set (falls through to fuzzy)', () => {
    expect(nameKeys('Kanelbullar', 'Omnipollo').size).toBe(0);
  });
  test('strips brewery duplicated into the name', () => {
    expect([...nameKeys('PRIMÁTOR FREE MOTHER IN LAW', 'Primator')]).toEqual(['free in law mother']);
  });
  test('bilingual canonical: English side matches the deduped input', () => {
    const input = nameKeys('PRIMÁTOR FREE MOTHER IN LAW', 'Primator');
    const canon = nameKeys('Free Tchyně / Free Mother In Law', 'Primátor');
    expect([...input].some((k) => canon.has(k))).toBe(true);
  });
  test('FP: superset input does not match a shorter single-token canonical', () => {
    // "Hazy Mango" (2-token key) vs "Hazy" (1-token, dropped) → no shared key
    expect(intersects(nameKeys('Hazy Mango', 'Foo'), nameKeys('Hazy', 'Foo'))).toBe(false);
  });
  test('regression: Fifty/Fifty Clementine keys only the 2-token side, not "fifty"', () => {
    const input = nameKeys('Fifty/Fifty Clementine & Passionfruit', 'Magic Road');
    expect(intersects(input, nameKeys('Fifty / Fifty Clementine & Passionfruit', 'Magic Road'))).toBe(true);
    expect(intersects(input, nameKeys('Fifty / Fifty - Pineapple', 'Magic Road'))).toBe(false);
  });
  test('unspaced ampersand in beer name is not split into collab sides (Salt&Vinegar)', () => {
    expect([...nameKeys('Salt&Vinegar Chips', 'Magic Road')]).toEqual(['chips salt vinegar']);
  });
});

describe('matchPrepared key-intersection (#117)', () => {
  const cat: CatalogBeer[] = [
    c({ id: 10, brewery: 'Schneider Weisse', name: 'Festweisse (TAP04)' }),
    c({ id: 11, brewery: 'Root + Branch', name: 'Fast Talking' }),
  ];
  test('reordered name matches as exact (source=exact, confidence 1)', () => {
    const m = matchBeer({ brewery: 'Schneider', name: 'TAP04 FESTWEISSE' }, cat);
    expect(m).toEqual({ id: 10, confidence: 1, source: 'exact' });
  });
  test('collab partner in input name matches the base beer as exact', () => {
    const m = matchBeer({ brewery: 'Root + Branch', name: 'Fast Talking / North Park' }, cat);
    expect(m).toEqual({ id: 11, confidence: 1, source: 'exact' });
  });
});

describe('candidatesByFirstToken', () => {
  const cat: CatalogBeer[] = [
    c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu' }),
    c({ id: 2, brewery: 'Pastry Mastery', name: 'Schwarzbrot Porter' }),
  ];
  test('returns rows whose brewery-alias first token equals the key', () => {
    const ids = prepareCatalog(cat).candidatesByFirstToken('pastry').map((b) => b.id);
    expect(ids).toEqual([2]);
  });
  test('unknown token returns empty array', () => {
    expect(prepareCatalog(cat).candidatesByFirstToken('zzz')).toEqual([]);
  });
});

describe('split-invariant anchored second try (#169)', () => {
  const cat: CatalogBeer[] = [
    c({ id: 12544, brewery: 'Pastry Mastery', name: 'Schwarzbrot Porter', abv: 8.0 }),
    c({ id: 300, brewery: 'Mad Brew', name: 'Galaxy Juice', abv: 6.0 }),
    c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 }),
  ];

  test('all three brewery/name splits resolve to the same exact id', () => {
    const inputs = [
      { brewery: '', name: 'Pastry Mastery Schwarzbrot Porter' },
      { brewery: 'Pastry', name: 'Mastery Schwarzbrot Porter' },
      { brewery: 'Pastry Mastery', name: 'Schwarzbrot Porter' },
    ];
    for (const input of inputs) {
      expect(matchBeer(input, cat)).toEqual({ id: 12544, confidence: 1, source: 'exact' });
    }
  });

  test('two-word brewery split mid-title (Mad Brew) → exact', () => {
    expect(matchBeer({ brewery: 'Mad', name: 'Brew Galaxy Juice' }, cat))
      .toEqual({ id: 300, confidence: 1, source: 'exact' });
  });

  test('brewery genuinely absent does NOT anchor onto Pastry Mastery', () => {
    // No brewery tokens in the title → the leading-token bucket has no candidate.
    expect(matchBeer({ brewery: '', name: 'Schwarzbrot Porter' }, cat)?.source)
      .not.toBe('exact');
  });

  test('same brewery, different name remainder → no false exact', () => {
    expect(matchBeer({ brewery: 'Pastry', name: 'Mastery Hazelnut Stout' }, cat)?.source)
      .not.toBe('exact');
  });

  test('anchored hit still respects ABV disambiguation across vintages', () => {
    const vintages: CatalogBeer[] = [
      c({ id: 200, brewery: 'Pastry Mastery', name: 'Schwarzbrot Porter', abv: 8.0 }),
      c({ id: 201, brewery: 'Pastry Mastery', name: 'Schwarzbrot Porter', abv: 5.0 }),
    ];
    // Mis-split input with abv 5.0 must pick the matching-abv row, not just newest id.
    expect(matchBeer({ brewery: 'Pastry', name: 'Mastery Schwarzbrot Porter', abv: 5.0 }, vintages))
      .toEqual({ id: 201, confidence: 1, source: 'exact' });
  });

  test('anchors via a collab-brewery alias when the second partner leaks into the name', () => {
    // Catalog brewery is a collab "Pinta / Mad Crow"; the adapter kept only "Pinta" as the
    // brewery and leaked "Mad Crow" into the name. The full-collab alias "pinta mad crow"
    // is a leading run of the combined title, so the anchored try must still hit exact.
    const collab: CatalogBeer[] = [
      c({ id: 700, brewery: 'Pinta / Mad Crow', name: 'Schwarzbrot', abv: 6.0 }),
    ];
    expect(matchBeer({ brewery: 'Pinta', name: 'Mad Crow Schwarzbrot' }, collab))
      .toEqual({ id: 700, confidence: 1, source: 'exact' });
  });
});

describe('stripBreweryFromName', () => {
  test('strips a leading run', () => {
    expect(stripBreweryFromName('primator weizen', 'primator')).toBe('weizen');
  });
  test('strips a trailing run (#155 Trzech Kumpli)', () => {
    expect(stripBreweryFromName('baltycki zytnio orkiszowy trzech kumpli', 'trzech kumpli')).toBe(
      'baltycki zytnio orkiszowy',
    );
  });
  test('strips a mid run', () => {
    expect(stripBreweryFromName('cydr chyliczki stary sad', 'chyliczki')).toBe('cydr stary sad');
  });
  test('trims a stranded trailing brewery-noise token after the run', () => {
    expect(stripBreweryFromName('kosmaty trzech kumpli brewery', 'trzech kumpli')).toBe('kosmaty');
  });
  test('removes multiple non-adjacent runs', () => {
    expect(stripBreweryFromName('trzech kumpli kosmaty trzech kumpli', 'trzech kumpli')).toBe(
      'kosmaty',
    );
  });
  test('never strips the name to empty (name == brewery)', () => {
    expect(stripBreweryFromName('trzech kumpli', 'trzech kumpli')).toBe('trzech kumpli');
  });
  test('keeps one run when the name is nothing but repeated brewery (≥1-token guard)', () => {
    expect(stripBreweryFromName('trzech kumpli trzech kumpli', 'trzech kumpli')).toBe('trzech kumpli');
  });
  test('passthrough when brewery is empty (keeps #138B brand path intact)', () => {
    expect(stripBreweryFromName('murphy s irish stout', '')).toBe('murphy s irish stout');
  });
  test('#653 strips leading "the" when remaining tokens >= 2 after brewery stripped', () => {
    expect(stripBreweryFromName('brooklyn the stonewall inn', 'brooklyn')).toBe('stonewall inn');
    expect(stripBreweryFromName('the stonewall inn', 'other brewery')).toBe('stonewall inn');
    expect(stripBreweryFromName('the stonewall inn', '')).toBe('stonewall inn');
    expect(stripBreweryFromName('the good cider pear', '')).toBe('good cider pear');
    expect(stripBreweryFromName('the real hr frederiksen', '')).toBe('real hr frederiksen');
  });
  test('#653 preserves leading "the" when remaining tokens < 2 after brewery stripped', () => {
    expect(stripBreweryFromName('brooklyn the alchemist', 'brooklyn')).toBe('the alchemist');
    expect(stripBreweryFromName('the alchemist', 'other brewery')).toBe('the alchemist');
    expect(stripBreweryFromName('the alchemist', '')).toBe('the alchemist');
    expect(stripBreweryFromName('the end', '')).toBe('the end');
    expect(stripBreweryFromName('the abyss', '')).toBe('the abyss');
  });
  test('#653 preserves "the" in the middle of phrases', () => {
    expect(stripBreweryFromName('eye of the tiger', '')).toBe('eye of the tiger');
    expect(stripBreweryFromName('pinta eye of the tiger', 'pinta')).toBe('eye of the tiger');
    expect(stripBreweryFromName('son of the son', '')).toBe('son of the son');
  });
  test('#653 correctly strips breweries starting with "The" without corruption', () => {
    expect(stripBreweryFromName('the bruery barrel pie', 'the bruery')).toBe('barrel pie');
    expect(stripBreweryFromName('the bruery the barrel pie', 'the bruery')).toBe('barrel pie');
    expect(stripBreweryFromName('the bruery the wanderer', 'the bruery')).toBe('the wanderer');
  });
});

describe('hasCuratedAlias', () => {
  it('true for breweries with a curated alias pair', () => {
    expect(hasCuratedAlias('Nepomucen Brewery')).toBe(true);
    expect(hasCuratedAlias('Starkaft Brewery')).toBe(true);
  });
  it('false for plain collabs and unrelated breweries', () => {
    expect(hasCuratedAlias('Stu Mostów / Ophiussa')).toBe(false);
    expect(hasCuratedAlias('Pinta')).toBe(false);
  });
});

describe('matchPrepared — full-catalog fallback budget (#279)', () => {
  const cat: CatalogBeer[] = [c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 })];

  // A fake searcher (injected via the build seam) makes the full-catalog hit
  // deterministic without depending on fast-fuzzy's exact scoring. `as never` matches
  // the repo's test-cast convention (e.g. src/config/env.test.ts).
  const hitBuild = () =>
    ({ search: () => [{ item: prepareBeer(c({ id: 1, brewery: 'Pinta', name: 'Atak Chmielu' })), score: 0.9 }] }) as never;

  it('default budget constant is 20', () => {
    expect(FULL_FALLBACK_BUDGET).toBe(20);
    expect(createFallbackBudget().remaining).toBe(20);
  });

  it('counts a full-catalog attempt and hit', () => {
    const prepared = prepareCatalog(cat, hitBuild);
    const budget = createFallbackBudget();
    // Unknown brewery → empty pool → full-catalog fallback.
    const m = matchPrepared({ brewery: 'Nowhere', name: 'Atak Chmielu' }, prepared, budget);
    expect(m?.id).toBe(1);
    expect(budget.attempts).toBe(1);
    expect(budget.hits).toBe(1);
    expect(budget.budgetSkipped).toBe(0);
    expect(budget.remaining).toBe(19);
  });

  it('returns null and records budgetSkipped once the budget is exhausted', () => {
    const prepared = prepareCatalog(cat, hitBuild);
    const budget = createFallbackBudget(1);
    const first = matchPrepared({ brewery: 'Nowhere', name: 'Atak Chmielu' }, prepared, budget);
    const second = matchPrepared({ brewery: 'Elsewhere', name: 'Atak Chmielu' }, prepared, budget);
    expect(first?.id).toBe(1);
    expect(second).toBeNull();
    expect(budget.attempts).toBe(2);
    expect(budget.hits).toBe(1);
    expect(budget.budgetSkipped).toBe(1);
    expect(budget.remaining).toBe(0); // not driven negative
  });

  it('brewery-bucket fuzzy path does not touch the budget', () => {
    const prepared = prepareCatalog(cat);
    const budget = createFallbackBudget();
    // 'Pinta' (typo 'Atak Chmiel') still buckets under first token 'pinta' → non-empty pool.
    matchPrepared({ brewery: 'Pinta', name: 'Atak Chmiel' }, prepared, budget);
    expect(budget.attempts).toBe(0);
    expect(budget.budgetSkipped).toBe(0);
  });

  it('consumes budget but records no hit when the divergence guard rejects the full-catalog candidate', () => {
    // Fake full-catalog searcher returns a candidate whose name diverges on content tokens,
    // so nameTokensDiverge rejects it → null, but the attempt/decrement still happened.
    const divergentBuild = () =>
      ({ search: () => [{ item: prepareBeer(c({ id: 9, brewery: 'Pinta', name: 'Vanilla Imperial Stout' })), score: 0.9 }] }) as never;
    const prepared = prepareCatalog(cat, divergentBuild);
    const budget = createFallbackBudget();
    const m = matchPrepared({ brewery: 'Nowhere', name: 'Grapefruit IPA' }, prepared, budget);
    expect(m).toBeNull();
    expect(budget.attempts).toBe(1);
    expect(budget.hits).toBe(0);
    expect(budget.remaining).toBe(19);
  });

  it('omitting the budget leaves the full fallback ungated (matchBeer path)', () => {
    // matchBeer never passes a budget; unknown-brewery fuzzy still works as today.
    const m = matchBeer({ brewery: 'Stu Mostow', name: 'Buty Skejty' }, [
      c({ id: 2, brewery: 'Stu Mostów', name: 'Buty Skejta', abv: 5.0 }),
    ]);
    expect(m?.id).toBe(2);
  });
});

describe('makePreparedCatalog — add (#278)', () => {
  const mk = (id: number, brewery: string, name: string) =>
    prepareBeer({ id, brewery, name, abv: null });

  it('add() makes a row exact-matchable and present in both indexes', () => {
    const prepared = prepareCatalog([{ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: null }]);
    expect(matchPrepared({ brewery: 'Stu Mostów', name: 'Buty Skejta' }, prepared)).toBeNull();
    prepared.add(mk(2, 'Stu Mostów', 'Buty Skejta'));
    expect(matchPrepared({ brewery: 'Stu Mostów', name: 'Buty Skejta' }, prepared))
      .toEqual({ id: 2, confidence: 1, source: 'exact' });
    expect(prepared.candidatesByFirstToken('stu').map((b) => b.id)).toContain(2);
    expect(prepared.breweryCandidates(breweryAliases('Stu Mostów')).map((b) => b.id)).toContain(2);
  });

  it('add() does not rebuild the memoized full searcher', () => {
    const build = vi.fn((rows) => prepareCatalog(rows).searcherFor(rows));
    const prepared = prepareCatalog([{ id: 1, brewery: 'Pinta', name: 'Atak Chmielu', abv: null }], build);
    // First empty-pool fallback builds the full searcher once.
    matchPrepared({ brewery: 'Nowhere', name: 'Mystery' }, prepared);
    expect(build).toHaveBeenCalledTimes(1);
    prepared.add(mk(2, 'Elsewhere', 'Another Thing'));
    // add() must not build; a further empty-pool fallback reuses the memoized searcher.
    matchPrepared({ brewery: 'Faraway', name: 'Third Thing' }, prepared);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('add() buckets a collab row under each alias first token and dedupes', () => {
    const prepared = prepareCatalog([]);
    prepared.add(mk(5, 'Alpha / Beta', 'Shared Brew'));
    expect(prepared.candidatesByFirstToken('alpha').map((b) => b.id)).toEqual([5]);
    expect(prepared.candidatesByFirstToken('beta').map((b) => b.id)).toEqual([5]);
  });
});

describe('#329 gate-miss alias batch — end to end', () => {
  const passes = (shop: string, untappd: string) =>
    breweryAliasesMatch(breweryAliases(shop), breweryAliases(untappd));

  test('new pairs pass the brewery gate', () => {
    expect(passes('ZIEMIA OBIACANA Brewery', 'Ziemia Obiecana')).toBe(true);
    expect(passes('BERGQELL Brewery', 'Bergquell Brauerei Löbau')).toBe(true);
    expect(passes('Bracki Browar Zamkowy w Cieszynie Brewery', 'Arcyksiążęcy Browar Zamkowy Cieszyn')).toBe(true);
    expect(passes('Tank Busters Brewery', 'TankBusters.Co')).toBe(true);
  });

  // Catalog carries the authoritative Untappd brewery/name; input is the shop label.
  const cat: CatalogBeer[] = [
    c({ id: 101, brewery: 'Ziemia Obiecana', name: 'Bryła' }),
    c({ id: 102, brewery: 'Ziemia Obiecana', name: 'Beach Hut' }),
    c({ id: 103, brewery: 'Ziemia Obiecana', name: 'Padel Boys' }),
    c({ id: 104, brewery: 'Ziemia Obiecana', name: 'Prole Juice' }),
    c({ id: 105, brewery: 'Bergquell Brauerei Löbau', name: 'Erdbeer Porter' }),
    c({ id: 106, brewery: 'Arcyksiążęcy Browar Zamkowy Cieszyn', name: 'Cieszyn Pilsner' }),
    c({ id: 107, brewery: 'TankBusters.Co', name: 'Paranormal Activity' }),
  ];

  test.each([
    ['ZIEMIA OBIACANA Brewery', 'BRYŁA', 101],
    ['ZIEMIA OBIACANA Brewery', 'BEACH HUT', 102],
    ['ZIEMIA OBIACANA Brewery', 'PADEL BOYS', 103],
    ['ZIEMIA OBIACANA Brewery', 'Prole Juice', 104],
    ['BERGQELL Brewery', 'Erdbeer', 105],
    ['Bracki Browar Zamkowy w Cieszynie Brewery', 'CIESZYN PILSNER', 106],
    ['Tank Busters Brewery', 'Paranormal Activity', 107],
  ] as const)('%s / %s matches catalog id %i', (brewery, name, id) => {
    expect(matchBeer({ brewery, name }, cat)).toEqual({ id, confidence: 1, source: 'exact' });
  });
});

describe('#295 period-delete stays out of matching normalization', () => {
  test('a glued Vol.30 catalog record still matches a shop "Vol. 30" name', () => {
    const catalog = [
      {
        id: 1,
        brewery: 'Upslope Brewing Company',
        name: 'Lee Hill Series Vol.30  Wild Christmas Ale With Tropical Fruit',
        abv: 7.5,
      },
    ];
    const hit = matchBeer(
      { brewery: 'Upslope', name: 'Lee Hill Vol. 30 Wild Christmas Ale With Tropical Fruit', abv: 7.5 },
      catalog,
    );
    expect(hit?.id).toBe(1);
  });
});

describe('#306 bare-brand guard', () => {
  const cat: CatalogBeer[] = [
    { id: 1, brewery: 'Holba', name: 'Holba Šerák', abv: 4.7 },
    { id: 2, brewery: 'Litovel', name: 'Litovel Dark', abv: 4.5 },
    { id: 3, brewery: 'Umorušany Janíček Brewery', name: 'Umorušany Janíček', abv: 4.5 },
  ];

  test('a name that is only the brand never fuzzy-matches a specific product', () => {
    const prepared = prepareCatalog(cat);
    expect(matchPrepared({ brewery: 'Holba Brewery', name: 'Holba', abv: null }, prepared)).toBeNull();
    expect(matchPrepared({ brewery: 'Litovel Brewery', name: 'Litovel', abv: null }, prepared)).toBeNull();
  });

  test('an exact match on the same input still wins', () => {
    const m = matchPrepared(
      { brewery: 'Umorušany Janíček Brewery', name: 'Umorušany Janíček', abv: null },
      prepareCatalog(cat),
    );
    expect(m).toMatchObject({ id: 3, source: 'exact' });
  });

  test('a style or numeral beyond the brand keeps the fuzzy stage available', () => {
    const cat: CatalogBeer[] = [
      { id: 1, brewery: "Murphy's Brewery", name: "Murphy's Irish Stout", abv: 4.0 },
    ];
    const m = matchPrepared({ brewery: "Murphy's Brewery", name: "Murphy's Stout", abv: null }, prepareCatalog(cat));
    expect(m).toMatchObject({ id: 1 });
  });

  test('a bare brand is blocked even when the catalog has one obvious product', () => {
    const cat: CatalogBeer[] = [
      { id: 1, brewery: 'Brouwerij Hoegaarden', name: 'Hoegaarden Witbier', abv: 4.9 },
    ];
    expect(matchPrepared({ brewery: 'Brouwerij Hoegaarden Brewery', name: 'Hoegaarden', abv: null }, prepareCatalog(cat)))
      .toBeNull();
  });
});

describe('#347 alias hubs', () => {
  test('the portfolio label expands to every group brewery', () => {
    expect(breweryAliases('Lobkowicz Brewery').sort()).toEqual(['jihlava', 'lobkowicz', 'rychtar']);
  });

  test('a spoke does not expand back to the hub', () => {
    expect(breweryAliases('Pivovar Rychtář')).toEqual(['rychtar']);
  });

  test('the portfolio label reaches each group brewery at match time', () => {
    expect(breweryAliasesMatch(breweryAliases('Pivovar Rychtář'), breweryAliases('Lobkowicz Brewery')))
      .toBe(true);
    expect(breweryAliasesMatch(breweryAliases('Pivovar Jihlava'), breweryAliases('Lobkowicz Brewery')))
      .toBe(true);
  });

  // Holds because `rychtar` is a pure spoke (one neighbour), while `jihlava` is both a
  // spoke of `lobkowicz` and a hub over `jezek kwasnicowy`, so only `jihlava` expands
  // upward. If a later batch makes `rychtar` a hub it will inherit `lobkowicz` and this
  // WILL fail — that failure is real (the two group breweries would cross-match), so do
  // not relax the assertion. For the same reason the sorted `toEqual` above is a
  // membership snapshot to extend when a fourth Lobkowicz-group brewery is curated, not
  // a fixed invariant — the group has around ten real breweries.
  test('group breweries do not become equivalent to each other', () => {
    expect(breweryAliasesMatch(breweryAliases('Pivovar Rychtář'), breweryAliases('Pivovar Jihlava')))
      .toBe(false);
  });

  test('a series name reaches its brewer through the hub', () => {
    expect(breweryAliasesMatch(breweryAliases('Mad Brew'), breweryAliases('Tomatol')))
      .toBe(true);
  });

  test('two Mad Brew series do not become equivalent to each other', () => {
    expect(breweryAliasesMatch(breweryAliases('Tomatol'), breweryAliases('SmoothieMaker')))
      .toBe(false);
  });

  test('pre-existing jezek path survives jihlava becoming a hub', () => {
    expect(breweryAliasesMatch(breweryAliases('Pivovar Jihlava'), breweryAliases('Ježek Kwasnicowy')))
      .toBe(true);
  });

  test('pre-existing smoothiemaker path survives mad brew becoming a hub', () => {
    expect(breweryAliasesMatch(breweryAliases('Mad Brew'), breweryAliases('SmoothieMaker')))
      .toBe(true);
  });

  test('pre-existing bracki path survives the Cieszyn brewery becoming a hub', () => {
    expect(breweryAliasesMatch(
      breweryAliases('Arcyksiążęcy Browar Zamkowy Cieszyn'),
      breweryAliases('Bracki Browar Zamkowy w Cieszynie'),
    )).toBe(true);
  });

  test('the bare-town label reaches the full brewery name', () => {
    expect(breweryAliasesMatch(
      breweryAliases('Arcyksiążęcy Browar Zamkowy Cieszyn'),
      breweryAliases('Cieszyn Brewery'),
    )).toBe(true);
  });

  test('the two Cieszyn shop labels do not become equivalent to each other', () => {
    expect(breweryAliasesMatch(
      breweryAliases('Cieszyn Brewery'),
      breweryAliases('Bracki Browar Zamkowy w Cieszynie'),
    )).toBe(false);
  });
});

describe('Cluster 5 brewery alias matching', () => {
  test('new pairs pass the brewery gate', () => {
    expect(breweryAliasesMatch(
      breweryAliases('Racbórz Brewery'),
      breweryAliases('Browar Zamkowy Racibórz'),
    )).toBe(true);
    expect(breweryAliasesMatch(
      breweryAliases('Bayerischer Banhof Brewery'),
      breweryAliases('Bayerischer Bahnhof Gasthaus & Gosebrauerei'),
    )).toBe(true);
  });

  test('Racbórz Brewery / Raciborskie Klasyczne matches catalog id 386 (exact)', () => {
    const cat: CatalogBeer[] = [
      { id: 386, brewery: 'Browar Zamkowy Racibórz', name: 'Raciborskie Klasyczne', abv: 5.0 },
    ];
    expect(matchBeer({ brewery: 'Racbórz Brewery', name: 'Raciborskie Klasyczne', abv: 5.0 }, cat))
      .toMatchObject({ id: 386, source: 'exact' });
  });
});

describe('Curated brewery alias matching for cider makers and spelling variants (#485, #814)', () => {
  test('cider makers and spelling variants pass breweryAliasesMatch', () => {
    expect(breweryAliasesMatch(breweryAliases('Chyliczki'), breweryAliases('Cydr Chyliczki'))).toBe(true);
    expect(breweryAliasesMatch(breweryAliases('Cydr polski Brewery'), breweryAliases('Cydrownia'))).toBe(true);
    expect(breweryAliasesMatch(breweryAliases('Magick road Brewery'), breweryAliases('Magic Road'))).toBe(true);
    expect(breweryAliasesMatch(breweryAliases('Maddriver Brewery'), breweryAliases('Mad Driver'))).toBe(true);
  });

  test('rejects unrelated breweries without curated aliases', () => {
    expect(breweryAliasesMatch(breweryAliases('Cydr polski Brewery'), breweryAliases('Cydr Smykan'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Magick road Brewery'), breweryAliases('Magic Rock'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Chyliczki'), breweryAliases('Cydrownia'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Maddriver Brewery'), breweryAliases('Mad Monk'))).toBe(false);
  });

  test('matches catalog beers under curated aliases', () => {
    const cat: CatalogBeer[] = [
      c({ id: 101, brewery: 'Cydr Chyliczki', name: 'Japoński Sad' }),
      c({ id: 102, brewery: 'Cydrownia', name: 'Dzik', abv: 4.5 }),
      c({ id: 103, brewery: 'Magic Road', name: 'Cherry & dark grapes' }),
      c({ id: 104, brewery: 'Mad Driver', name: 'Vermont IPA' }),
    ];
    expect(matchBeer({ brewery: 'Chyliczki', name: 'Japoński Sad' }, cat))
      .toMatchObject({ id: 101, source: 'exact' });
    expect(matchBeer({ brewery: 'Cydr polski Brewery', name: 'DZIK', abv: 4.5 }, cat))
      .toMatchObject({ id: 102, source: 'exact' });
    expect(matchBeer({ brewery: 'Magick road Brewery', name: 'Cherry & dark grapes' }, cat))
      .toMatchObject({ id: 103, source: 'exact' });
    expect(matchBeer({ brewery: 'Maddriver Brewery', name: 'Vermont IPA' }, cat))
      .toMatchObject({ id: 104, source: 'exact' });
  });

  test('resolves vintage ABV tiebreak for catalog matching under curated alias (#485)', () => {
    const cat: CatalogBeer[] = [
      c({ id: 101, brewery: 'Cydr Chyliczki', name: 'Japoński Sad', abv: 7.0 }),
      c({ id: 102, brewery: 'Cydr Chyliczki', name: 'Japoński Sad', abv: 8.5 }),
    ];
    // 7.2% selects 101 (delta 0.2 <= 0.3) over 102 (delta 1.3)
    expect(matchBeer({ brewery: 'Chyliczki', name: 'Japoński Sad', abv: 7.2 }, cat))
      .toMatchObject({ id: 101, source: 'exact' });
  });
});

describe('Curated brewery alias matching for cider producers Vinkon and Cydr Royal (#826, #832)', () => {
  test('cider producers pass breweryAliasesMatch', () => {
    expect(breweryAliasesMatch(breweryAliases('Vinkon'), breweryAliases('Potęga Tradycji'))).toBe(true);
    expect(breweryAliasesMatch(breweryAliases('CYDR ROYAL'), breweryAliases('Royal Apple'))).toBe(true);
  });

  test('rejects unrelated breweries without curated aliases', () => {
    expect(breweryAliasesMatch(breweryAliases('Vinkon'), breweryAliases('Royal Apple'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('CYDR ROYAL'), breweryAliases('Potęga Tradycji'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Vinkon'), breweryAliases('Cydrownia'))).toBe(false);
  });

  test('rejects confusable cider producers (#826, #832)', () => {
    // CYDR ROYAL must not match Royal Fruit Garden (Cidre Royal producer)
    expect(breweryAliasesMatch(breweryAliases('CYDR ROYAL'), breweryAliases('Royal Fruit Garden'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('CYDR ROYAL'), breweryAliases('Cidre Royal'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Cidre Royal'), breweryAliases('Royal Apple'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Vinkon'), breweryAliases('Royal Apple'))).toBe(false);
    expect(breweryAliasesMatch(breweryAliases('Vinkon'), breweryAliases('Royal Fruit Garden'))).toBe(false);
  });

  test('matches catalog beers under curated aliases', () => {
    const cat: CatalogBeer[] = [
      c({ id: 201, brewery: 'Potęga Tradycji', name: 'Cydr Bursztynowy', abv: 4.5 }),
      c({ id: 202, brewery: 'Royal Apple', name: 'Cydr Jabłkowy', abv: 4.5 }),
    ];
    expect(matchBeer({ brewery: 'Vinkon', name: 'Cydr Bursztynowy', abv: 4.5 }, cat))
      .toMatchObject({ id: 201, source: 'exact' });
    expect(matchBeer({ brewery: 'CYDR ROYAL', name: 'Cydr Jabłkowy', abv: 4.5 }, cat))
      .toMatchObject({ id: 202, source: 'exact' });
  });
});

describe('#636 fuzzy stage: the best hit must not carry different digits', () => {
  const przetwornia = (id: number, name: string) => c({ id, brewery: 'Przetwórnia Chmielu', name });
  const cat = [przetwornia(233, 'Przetwór #3'), przetwornia(900, 'Modernizm')];

  test('another number of the series is refused', () => {
    // Before #636: { id: 233, source: 'fuzzy' } — "przetwor mango" fuzzes onto "przetwor" at 0.82.
    expect(matchBeer({ brewery: 'Przetwórnia Chmielu Brewery', name: 'Przetwór #4 Mango' }, cat)).toBeNull();
  });

  test('control: the same number still fuzzes', () => {
    expect(matchBeer({ brewery: 'Przetwórnia Chmielu Brewery', name: 'Przetwór #3 Mango' }, cat))
      .toMatchObject({ id: 233, source: 'fuzzy' });
  });

  test('another vintage is refused', () => {
    const vintages = [
      c({ id: 10, brewery: 'PINTA Barrel Brewing', name: 'Affection (2025)', abv: 7.1 }),
      c({ id: 9, brewery: 'PINTA Barrel Brewing', name: 'Affection (2024)', abv: 6.8 }),
    ];
    // Before #636: { id: 10, source: 'fuzzy' }.
    expect(matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2023 Mango' }, vintages)).toBeNull();
  });

  test('an undated row is still an acceptable fuzzy hit for a dated input', () => {
    const undated = [c({ id: 8, brewery: 'PINTA Barrel Brewing', name: 'Affection', abv: 7.0 })];
    expect(matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2023 Mango' }, undated))
      .toMatchObject({ id: 8, source: 'fuzzy' });
  });

  test('a Czech grade that disagrees with the only row is refused', () => {
    const konrad = [c({ id: 45, brewery: 'Pivovar Konrad', name: 'Konrad Svetlé Výčepní 10', abv: 4.2 })];
    // Before #636: { id: 45, source: 'fuzzy' } for both spellings.
    expect(matchBeer({ brewery: 'Konrad Brewery', name: 'KONRAD 12°' }, konrad)).toBeNull();
    expect(matchBeer({ brewery: 'Konrad Brewery', name: 'Konrad 12' }, konrad)).toBeNull();
  });
});

describe('#636 exact stage: rows with different digits are not this beer', () => {
  const przetwornia = (id: number, name: string) => c({ id, brewery: 'Przetwórnia Chmielu', name });

  test('its own number wins even when another number has the newer id', () => {
    // Before #636: 233 — the newest id among rows sharing the digit-free key.
    expect(matchBeer(
      { brewery: 'Przetwórnia Chmielu Brewery', name: 'Przetwór #4 16°' },
      [przetwornia(233, 'Przetwór #3'), przetwornia(200, 'Przetwór #4')],
    )).toEqual({ id: 200, confidence: 1, source: 'exact' });
  });

  test('its number absent: no link, and the fuzzy stage does not re-link the same row', () => {
    // Before #636: { id: 233, source: 'exact' }.
    expect(matchBeer(
      { brewery: 'Przetwórnia Chmielu Brewery', name: 'Przetwór #4 16°' },
      [przetwornia(233, 'Przetwór #3')],
    )).toBeNull();
  });

  test('control: the same number is still an exact match', () => {
    expect(matchBeer({ brewery: 'Przetwórnia Chmielu Brewery', name: 'Przetwór #3' }, [przetwornia(233, 'Przetwór #3')]))
      .toEqual({ id: 233, confidence: 1, source: 'exact' });
  });

  test('a mis-split title obeys the same gate', () => {
    // Before #636: { id: 233, source: 'exact' }.
    expect(matchBeer({ brewery: 'Przetwórnia', name: 'Chmielu Przetwór #4' }, [przetwornia(233, 'Przetwór #3')]))
      .toBeNull();
    expect(matchBeer({ brewery: 'Przetwórnia', name: 'Chmielu Przetwór #3' }, [przetwornia(233, 'Przetwór #3')]))
      .toEqual({ id: 233, confidence: 1, source: 'exact' });
  });

  test('a dated input with no same-year row picks the undated row whose ABV fits, not the newest', () => {
    expect(matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, [
      c({ id: 12, brewery: 'PINTA Barrel Brewing', name: 'Affection', abv: 9.9 }),
      c({ id: 8, brewery: 'PINTA Barrel Brewing', name: 'Affection', abv: 7.0 }),
    ])).toEqual({ id: 8, confidence: 1, source: 'exact' });
  });

  test('a same-year row with no ABV is not "contradicting" — it is kept over an undated ABV fit', () => {
    expect(matchBeer({ brewery: 'PINTA Barrel Brewing', name: 'Affection 2025', abv: 7.0 }, [
      c({ id: 12, brewery: 'PINTA Barrel Brewing', name: 'Affection (2025)', abv: null }),
      c({ id: 8, brewery: 'PINTA Barrel Brewing', name: 'Affection', abv: 7.0 }),
    ])).toEqual({ id: 12, confidence: 1, source: 'exact' });
  });

  test('no year in the input still takes the newest vintage over an older undated row', () => {
    expect(matchBeer({ brewery: 'Harpagan', name: 'Buzdygan Rozkoszy' }, [
      c({ id: 5, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy', abv: 8.0 }),
      c({ id: 12, brewery: 'Harpagan', name: 'Buzdygan Rozkoszy 2026', abv: 9.5 }),
    ])).toEqual({ id: 12, confidence: 1, source: 'exact' });
  });
});

describe('#636 asymmetry: a number only the catalog row carries is the weakest acceptable tier', () => {
  test('a tap without a number takes the only numbered row of its name', () => {
    // Symmetric rule: null. Untappd names the series number the tap leaves out.
    expect(matchBeer(
      { brewery: 'Zakładowy Brewery', name: 'Owocowa Fantazja 24°' },
      [c({ id: 50, brewery: 'Zakładowy Brewery', name: 'Owocowa Fantazja #1' })],
    )).toEqual({ id: 50, confidence: 1, source: 'exact' });
  });

  test('an unnumbered row beats a newer numbered one', () => {
    expect(matchBeer({ brewery: 'Piwne Podziemie', name: 'Juicy Trap' }, [
      c({ id: 10, brewery: 'Piwne Podziemie', name: 'Juicy Trap' }),
      c({ id: 30, brewery: 'Piwne Podziemie', name: 'Juicy Trap #20' }),
    ])).toEqual({ id: 10, confidence: 1, source: 'exact' });
  });

  test('a dated input with only a numbered row of its year takes that row (search-link shape, Batch 7)', () => {
    expect(matchBeer(
      { brewery: 'Equilibrium', name: 'Life After Death Star 2025' },
      [c({ id: 7, brewery: 'Equilibrium', name: 'Life After Death Star (Batch 7) 2025' })],
    )).toEqual({ id: 7, confidence: 1, source: 'exact' });
  });

  test('a row of the year tier beats a numbered row for an undated input', () => {
    expect(matchBeer({ brewery: 'Piwne Podziemie', name: 'Juicy Trap' }, [
      c({ id: 10, brewery: 'Piwne Podziemie', name: 'Juicy Trap (2024)' }),
      c({ id: 30, brewery: 'Piwne Podziemie', name: 'Juicy Trap #20' }),
    ])).toEqual({ id: 10, confidence: 1, source: 'exact' });
  });

  test('among numbered rows only, ABV picks before the newest id', () => {
    expect(matchBeer({ brewery: 'Piwne Podziemie', name: 'Juicy Trap', abv: 6.0 }, [
      c({ id: 30, brewery: 'Piwne Podziemie', name: 'Juicy Trap #20', abv: 7.5 }),
      c({ id: 20, brewery: 'Piwne Podziemie', name: 'Juicy Trap #19', abv: 6.0 }),
    ])).toEqual({ id: 20, confidence: 1, source: 'exact' });
  });

  test('a number only the tap carries still refuses the unnumbered row', () => {
    expect(matchBeer(
      { brewery: "Hop'n Monkey Brewery", name: 'Funky Monkey #2 12°' },
      [c({ id: 70, brewery: "Hop'n Monkey", name: 'Funky Monkey' })],
    )).toBeNull();
  });

  test('the fuzzy stage accepts a candidate-only number (Few More Beer, live fuzzy link 0.96)', () => {
    expect(matchBeer(
      { brewery: 'Tankbusters Brewery', name: 'Few More Beers 19°' },
      [c({ id: 35283, brewery: 'TankBusters.Co', name: 'Few More Beer 004/108', abv: 8.4 })],
    )).toMatchObject({ id: 35283 });
  });

  test('the fuzzy stage prefers a tied unnumbered row over a numbered row ranked first (PR #662 AI review)', () => {
    // Both rows score the same on the digit-free key; the searcher returns catalog order, so #20 came first.
    const rows = [
      c({ id: 30, brewery: 'Piwne Podziemie', name: 'Juicy Trap #20' }),
      c({ id: 10, brewery: 'Piwne Podziemie', name: 'Juicy Trap' }),
    ];
    expect(matchBeer({ brewery: 'Piwne Podziemie', name: 'Juicy Trap Mango' }, rows))
      .toMatchObject({ id: 10, source: 'fuzzy' });
  });
});

describe('#663 style-only tap names: gate exact matching and forbid fuzzy', () => {
  test('matches when candidate has identical style name identity and compatible ABV', () => {
    expect(matchBeer(
      { brewery: 'Zakładowy', name: 'Pils 12°', abv: 4.8 },
      [c({ id: 101, brewery: 'Zakładowy', name: 'Pils', abv: 4.8 })],
    )).toEqual({ id: 101, confidence: 1, source: 'exact' });
  });

  test('matches weizen tap to style-named candidate', () => {
    expect(matchBeer(
      { brewery: 'Trzech Kumpli', name: 'Weizen 12,5°', abv: 5.0 },
      [c({ id: 102, brewery: 'Trzech Kumpli', name: 'Weizen', abv: 5.0 })],
    )).toEqual({ id: 102, confidence: 1, source: 'exact' });
  });

  test('refuses candidate with different style even in exact stage', () => {
    expect(matchBeer(
      { brewery: 'Magic Road', name: 'Stout', abv: 4.5 },
      [c({ id: 103, brewery: 'Magic Road', name: 'LAGER', abv: 4.3 })],
    )).toBeNull();
  });

  test('refuses numeric candidate for style-only tap', () => {
    expect(matchBeer(
      { brewery: 'Funky Fluid', name: 'LAGER 10.5°', abv: 4.5 },
      [c({ id: 104, brewery: 'Funky Fluid', name: '21', abv: 4.5 })],
    )).toBeNull();
  });

  test('refuses fuzzy fallback when name normalizes to empty (IPA 13,5° vs Black IPA)', () => {
    expect(matchBeer(
      { brewery: 'Brovarnia Gdańsk', name: 'IPA 13,5°', abv: 6.0 },
      [c({ id: 105, brewery: 'Brovarnia Gdańsk', name: 'Black IPA', abv: 6.0 })],
    )).toBeNull();
  });

  test('refuses fuzzy fallback for Session IPA vs Wild Imperial Stout', () => {
    expect(matchBeer(
      { brewery: 'Browar Nieczajna', name: 'Session IPA 12°', abv: 4.5 },
      [c({ id: 106, brewery: 'Browar Nieczajna', name: 'Wild Imperial Stout', abv: 11.0 })],
    )).toBeNull();
  });

  test('refuses Pils vs WEIZEN from same brewery', () => {
    expect(matchBeer(
      { brewery: 'Remeslo', name: 'Pils 12,0°', abv: 4.8 },
      [c({ id: 107, brewery: 'Remeslo', name: 'WEIZEN', abv: 5.0 })],
    )).toBeNull();
  });

  test('refuses style candidate when ABV exceeds tolerance', () => {
    expect(matchBeer(
      { brewery: 'Zakładowy', name: 'Pils 12°', abv: 4.0 },
      [c({ id: 108, brewery: 'Zakładowy', name: 'Pils', abv: 5.2 })],
    )).toBeNull();
  });
});


describe('#665 Czech grade conflicts cannot preempt an eligible row', () => {
  const ten = c({ id: 45, brewery: 'Pivovar Konrad Brewery',
    name: 'Konrad Svetlé Výčepní 10', style: 'Lager - Světlé (Czech Pale)', abv: 4 });
  const twelve = c({ id: 37334, brewery: 'KONRAD Brewery',
    name: 'Konrad 12°', style: 'Svetlý Ležák', abv: 5.2 });
  const demon = c({ id: 99, brewery: 'KONRAD Brewery',
    name: 'Konrad Démon', style: 'Lager - Strong', abv: 7.2 });

  test.each([[twelve, demon, ten], [ten, demon, twelve]])(
    'after a grade veto the supported ten beats a shorter grade-less sibling, order %#', (...rows) => {
      expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, rows))
        .toEqual({ id: 45, confidence: 1, source: 'fuzzy' });
    },
  );

  test('after a grade veto a grade-less sibling alone cannot supply the ten', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [twelve, demon])).toBeNull();
  });

  test('multiple conflicting grades do not establish a grade-less sibling as the ten', () => {
    const eleven = c({ id: 11, brewery: 'KONRAD Brewery', name: 'Konrad 11°', style: 'Czech Lager' });
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [eleven, twelve, demon])).toBeNull();
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [eleven, twelve, demon, ten]))
      .toEqual({ id: 45, confidence: 1, source: 'fuzzy' });
  });

  test('without a Czech grade veto the existing fuzzy selection remains unchanged', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [demon, ten]))
      .toEqual({ id: 99, confidence: 1, source: 'fuzzy' });
  });

  test('an unrelated below-threshold grade conflict does not activate the selection guard', () => {
    const unrelated = c({ id: 12, brewery: 'KONRAD Brewery',
      name: 'Banana Dragonfruit 12°', style: 'Czech Lager' });
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [unrelated, demon, ten]))
      .toEqual({ id: 99, confidence: 1, source: 'fuzzy' });
  });

  test('an exact veto requires evidence even if that row is absent from fuzzy results', () => {
    const unsupported = prepareBeer(demon);
    const supported = prepareBeer(ten);
    const build = () => ({ search: () => [
      { item: unsupported, score: 0.98 }, { item: supported, score: 0.9 },
    ] }) as never;
    expect(matchPrepared({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' },
      prepareCatalog([twelve, demon, ten], build)))
      .toEqual({ id: 45, confidence: 0.9, source: 'fuzzy' });
  });

  test('an anchor veto requires evidence even if that row is absent from fuzzy results', () => {
    const bad = c({ id: 12, brewery: 'Konrad Liberec', name: 'Konrad 12°', style: 'Czech Lager' });
    const unsupported = prepareBeer(c({ id: 99, brewery: 'Other Brewery', name: 'Konrad Démon' }));
    const supported = prepareBeer(c({ id: 10, brewery: 'Other Brewery', name: 'Konrad 10°' }));
    const build = () => ({ search: () => [
      { item: unsupported, score: 0.98 }, { item: supported, score: 0.9 },
    ] }) as never;
    const budget = createFallbackBudget(1);
    expect(matchPrepared({ brewery: '', name: 'Konrad Liberec Konrad 10°' },
      prepareCatalog([bad, unsupported, supported], build), budget))
      .toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
    expect(budget).toEqual({ remaining: 0, attempts: 1, hits: 1, budgetSkipped: 0 });
  });

  test.each([
    'Alpha', 'Alpha 10%', 'Alpha 2026', 'Alpha #10', 'Alpha 10.0',
    'Alpha 10° 11°', 'Alpha 10.5°', 'Alpha 10° 11',
  ])('a fuzzy veto excludes unsupported evidence in %s before selecting a lower score', (name) => {
    const unsupported = prepareBeer(c({ id: 99, brewery: 'Czech Brew', name, style: 'Czech Lager' }));
    const bad = prepareBeer(c({ id: 12, brewery: 'Czech Brew', name: 'Alpha 12°', style: 'Czech Lager' }));
    const good = prepareBeer(c({ id: 10, brewery: 'Czech Brew', name: 'Alpha 10°', style: 'Czech Lager' }));
    const build = () => ({ search: () => [
      { item: unsupported, score: 0.98 }, { item: bad, score: 0.95 }, { item: good, score: 0.9 },
    ] }) as never;
    expect(matchPrepared({ brewery: 'Unknown', name: 'Alpha 10°' },
      prepareCatalog([unsupported, bad, good], build)))
      .toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
  });

  test.each(['Alpha 10', 'Alpha 10.0°', 'Alpha 10,0°', 'Alpha 10*', 'Alpha 10° 10'])
    ('a fuzzy veto accepts unambiguous matching grade evidence in %s', (name) => {
      const bad = prepareBeer(c({ id: 12, brewery: 'Czech Brew', name: 'Alpha 12°', style: 'Czech Lager' }));
      const good = prepareBeer(c({ id: 10, brewery: 'Czech Brew', name, style: 'Czech Lager' }));
      const build = () => ({ search: () => [
        { item: bad, score: 0.95 }, { item: good, score: 0.9 },
      ] }) as never;
      expect(matchPrepared({ brewery: 'Unknown', name: 'Alpha 10°' }, prepareCatalog([bad, good], build)))
        .toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
    });

  test.each([[ten, twelve], [twelve, ten]])('the ten-degree input selects id 45 for order %#', (a, b) => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, [a, b]))
      .toEqual({ id: 45, confidence: 1, source: 'fuzzy' });
  });

  test('the only known-brewery row has the wrong grade: miss without a full-catalog attempt', () => {
    const prepared = prepareCatalog([twelve]);
    const budget = createFallbackBudget(1);
    expect(matchPrepared({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°' }, prepared, budget)).toBeNull();
    expect(budget).toEqual({ remaining: 1, attempts: 0, hits: 0, budgetSkipped: 0 });
  });

  test('matching twelve-degree input retains the existing exact selection', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 12°' }, [ten, twelve]))
      .toEqual({ id: 37334, confidence: 1, source: 'exact' });
  });

  test('the split-invariant anchor cannot restore the rejected twelve-degree row', () => {
    const row = c({ id: 37334, brewery: 'Konrad Liberec', name: 'Konrad 12°',
      style: 'Czech Lager' });
    const prepared = prepareCatalog([row]);
    expect(prepared.breweryCandidates(breweryAliases(''))).toEqual([]);
    expect(prepared.candidatesByFirstToken('konrad').map((beer) => beer.id)).toEqual([37334]);
    expect(matchPrepared({ brewery: '', name: 'Konrad Liberec Konrad 10°' }, prepared)).toBeNull();
  });

  test('full search removes a higher-scoring conflicting grade before picking a lower score', () => {
    const bad = prepareBeer(c({ id: 12, brewery: 'Czech Brew', name: 'Alpha 12°', style: 'Czech Lager' }));
    const good = prepareBeer(c({ id: 10, brewery: 'Czech Brew', name: 'Alpha 10°', style: 'Czech Lager' }));
    const build = vi.fn(() => ({ search: () => [
      { item: bad, score: 0.95 }, { item: good, score: 0.9 },
    ] }) as never);
    const prepared = prepareCatalog([bad, good], build);
    const budget = createFallbackBudget(2);
    const input = { brewery: 'Unknown', name: 'Alpha 10°' };
    expect(matchPrepared(input, prepared, budget)).toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
    expect(matchPrepared(input, prepared, budget)).toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
    expect(build.mock.calls.length).toBe(1);
    expect(budget).toEqual({ remaining: 0, attempts: 2, hits: 2, budgetSkipped: 0 });
  });

  test('input-only Czech style supplies context when a catalog row has no style', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'KONRAD 10°', style: 'Czech Lager' }, [
      c({ id: 37334, brewery: 'KONRAD Brewery', name: 'Konrad 12°', style: null }),
    ])).toBeNull();
  });

  test('existing style-only and hard-number guards remain in effect', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'LAGER 10°' }, [ten])).toBeNull();
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'Konrad #4' }, [
      c({ id: 3, brewery: 'KONRAD Brewery', name: 'Konrad #3' }),
    ])).toBeNull();
  });
  test('a vetoed anchor proceeds to the existing full fuzzy path', () => {
    const bad = c({ id: 12, brewery: 'Konrad Liberec', name: 'Konrad 12°', style: 'Czech Lager' });
    const good = prepareBeer(c({ id: 10, brewery: 'Other Czech Brewery', name: 'Konrad 10°', style: 'Czech Lager' }));
    const build = vi.fn(() => ({ search: () => [{ item: good, score: 0.9 }] }) as never);
    const prepared = prepareCatalog([bad, good], build);
    const budget = createFallbackBudget(1);
    expect(matchPrepared({ brewery: '', name: 'Konrad Liberec Konrad 10°' }, prepared, budget))
      .toEqual({ id: 10, confidence: 0.9, source: 'fuzzy' });
    expect(build.mock.calls.length).toBe(1);
    expect(budget).toEqual({ remaining: 0, attempts: 1, hits: 1, budgetSkipped: 0 });
  });
});


describe('#665 canonical Konrad after duplicate recovery', () => {
  const ten = c({ id: 45, brewery: 'Pivovar Konrad Brewery', name: 'Konrad Svetlé Výčepní 10',
    style: 'Lager - Světlé (Czech Pale)', abv: 4 });
  const twelve = c({ id: 31849, brewery: 'Pivovar Vratislavice nad Nisou', name: 'Konrad 12°',
    style: 'Pilsner - Czech / Bohemian', abv: 5.2 });
  test('the twelve-degree tap reaches its authoritative brewery', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'Konrad 12°' }, [ten, twelve]))
      .toEqual({ id: 31849, confidence: 1, source: 'exact' });
  });
  test('the new brewery alias cannot change the ten into the twelve', () => {
    expect(matchBeer({ brewery: 'KONRAD Brewery', name: 'Konrad 10°' }, [ten, twelve]))
      .toEqual({ id: 45, confidence: 1, source: 'fuzzy' });
    expect(breweryAliasesMatch(breweryAliases('KONRAD Brewery'), breweryAliases('Svijany'))).toBe(false);
  });
});


describe('#665 Polish wheat replay control', () => {
  test('Litovel wheat input keeps its pre-existing selection after an unrelated Czech grade candidate', () => {
    const rows = [
      c({ id: 256, brewery: 'Litovel', name: 'Litovel Dark', style: 'Lager - Tmavé (Czech Dark)', abv: 3.8 }),
      c({ id: 419, brewery: 'Litovel', name: 'Litovel Pšeničné pivo', style: 'Wheat Beer - Hefeweizen', abv: 4.7 }),
      c({ id: 30255, brewery: 'Litovel', name: 'Litovel Gustav 13°', style: 'Lager - Polotmavé (Czech Amber)', abv: 6.1 }),
      c({ id: 35306, brewery: 'Litovel', name: 'Litovel Bohatá 12', style: 'Lager - Světlé (Czech Pale)', abv: 5 }),
    ];
    // This pins preservation of the baseline result, not a claim that Dark is wheat beer.
    expect(matchBeer({ brewery: 'Litovel Brewery', name: 'Litovel 12°', style: 'Pszeniczne', abv: 4.7 }, rows))
      .toEqual({ id: 256, confidence: 1, source: 'fuzzy' });
  });
});


describe('#664 contextual consumer identity', () => {
  test('LAB8 stays hard on the normalized exact path', () => {
    expect(matchBeer({ brewery: 'Pracownia Piwa', name: 'LAB 8 Porter', abv: 6 }, [
      c({ id: 1, brewery: 'Pracownia Piwa', name: 'LAB Porter', abv: 6 }),
    ])).toBeNull();
  });
  test('different compact CF codes cannot win the fuzzy path', () => {
    expect(matchBeer({ brewery: 'Charles Faram', name: 'Hop Heats CF317', abv: 6 }, [
      c({ id: 1, brewery: 'Charles Faram', name: 'Hop Heats CF338', abv: 6 }),
    ])).toBeNull();
  });
  test('adding a catalogue collaborator explains only its full brand span', () => {
    const prepared = prepareCatalog([c({ id: 1, brewery: 'Imprint', name: 'Blurries North', abv: 6 })]);
    const input = { brewery: 'Imprint', name: 'Blurries / 450 North', abv: 6 };
    expect(matchPrepared(input, prepared)).toBeNull();
    prepared.add(prepareBeer(c({ id: 2, brewery: '450 North', name: 'Other Beer' })));
    expect(matchPrepared(input, prepared)?.id).toBe(1);
    expect(matchPrepared({ ...input, name: 'Blurries #450' }, prepared)).toBeNull();
  });
  test('a brewery fragment cannot hide the series number beside it', () => {
    expect(matchBeer({ brewery: '3 Fonteinen', name: '3 Fonteinen Oude Geuze #3', abv: 6 }, [
      c({ id: 1, brewery: '3 Fonteinen', name: 'Oude Geuze', abv: 6 }),
    ])).toBeNull();
  });
});

describe('style-family veto (#1064)', () => {
  const wrclw: CatalogBeer[] = [
    { id: 27, brewery: 'Stu Mostów Brewery', name: 'WRCLW Baltic Porter Nitro', abv: null, style: 'Porter - Baltic' },
    { id: 18042, brewery: 'WRCLW', name: 'WRCLW Pils', abv: 5.0, style: 'Pilsner' },
    { id: 13614, brewery: 'WRCLW', name: 'WRCLW Pszeniczny', abv: 5.0, style: 'Hefeweizen' },
  ];

  test('fuzzy: a brand-plus-Pils tap does not take the brand Baltic Porter', () => {
    expect(matchBeer({ brewery: 'Stu Mostów Brewery', name: 'WRCLW Pils 12,5°' }, wrclw)).toBeNull();
  });

  test('exact: a Stout tap does not take the Pils that shares its brand-only key', () => {
    expect(matchBeer({ brewery: 'WRCLW', name: 'WRCLW Stout' }, wrclw)).toBeNull();
  });

  test('exact: with the Stout row present, the Stout row wins over the newer Pils', () => {
    const catalog = [...wrclw, { id: 500, brewery: 'WRCLW', name: 'WRCLW Stout', abv: 6.0, style: 'Stout' }];
    expect(matchBeer({ brewery: 'WRCLW', name: 'WRCLW Stout' }, catalog)).toEqual({ id: 500, confidence: 1, source: 'exact' });
  });

  test('anchored: a mis-split Stout title does not anchor on the Pils', () => {
    expect(matchBeer({ brewery: '', name: 'WRCLW Stout' }, wrclw)).toBeNull();
  });

  test('the same-family tap still matches exactly', () => {
    expect(matchBeer({ brewery: 'WRCLW', name: 'WRCLW Pils' }, wrclw)).toEqual({ id: 18042, confidence: 1, source: 'exact' });
  });

  test('after a veto, the brand beer without a style word does not take the place (exact → fuzzy)', () => {
    const catalog: CatalogBeer[] = [
      { id: 61042, brewery: 'AleBrowar', name: 'Bałtycki Basior Pils', abv: 5, style: 'Pilsner - Other' },
      { id: 10718, brewery: 'AleBrowar', name: 'Bałtycki Basior Bezalkoholowe', abv: 0.5, style: 'Non-Alcoholic' },
    ];
    expect(matchBeer({ brewery: 'ALEBROWAR Brewery', name: 'Bałtycki Basior Weizen 12°' }, catalog)).toBeNull();
  });

  test('after a veto, a same-family candidate still wins', () => {
    const catalog: CatalogBeer[] = [
      { id: 47615, brewery: 'ReCraft', name: 'New Zealand NEIPA', abv: 6, style: 'IPA - New Zealand' },
      { id: 292, brewery: 'RECRAFT Brewery', name: 'New Zeland pils', abv: 5, style: 'Pilsner' },
    ];
    expect(matchBeer({ brewery: 'RECRAFT Brewery', name: 'New Zealand Pils 13°' }, catalog)?.id).toBe(292);
  });

  test('a tap without a style word is not vetoed', () => {
    const catalog: CatalogBeer[] = [{ id: 7, brewery: 'Uwaga Piwo Brewery', name: 'UWAGA PILS', abv: 5, style: 'Pilsner' }];
    expect(matchBeer({ brewery: 'Uwaga Piwo Brewery', name: 'Uwaga' }, catalog)).toEqual({ id: 7, confidence: 1, source: 'exact' });
    expect(matchBeer({ brewery: 'Uwaga Piwo', name: 'Uwaga Pils' }, catalog)).toEqual({ id: 7, confidence: 1, source: 'exact' });
  });
});

describe('#953 abbreviated <N>Y anniversary tokens in matchPrepared', () => {
  test('matches 10Y Recovery 40° to 10 Years: Recovery and rejects 12 Years: Recovery', () => {
    const catalog10: CatalogBeer[] = [
      { id: 6728577, brewery: 'Moersleutel Craft Brewery', name: '10 Years: Recovery', abv: 14.0, style: 'Stout - Imperial / Double' },
    ];
    expect(matchBeer({ brewery: 'Moersleutel Brewery', name: '10Y Recovery 40°', abv: 14.0 }, catalog10))
      .toEqual({ id: 6728577, confidence: 1, source: 'exact' });

    const catalog12: CatalogBeer[] = [
      { id: 9999999, brewery: 'Moersleutel Craft Brewery', name: '12 Years: Recovery', abv: 14.0, style: 'Stout - Imperial / Double' },
    ];
    expect(matchBeer({ brewery: 'Moersleutel Brewery', name: '10Y Recovery 40°', abv: 14.0 }, catalog12))
      .toBeNull();
  });

  test('rejects cross-grade year overlap (3Y Recovery 5° vs 5 Years: Recovery 3°)', () => {
    const catalog: CatalogBeer[] = [
      { id: 8888888, brewery: 'Moersleutel Craft Brewery', name: '5 Years: Recovery 3°', abv: 10.0 },
    ];
    expect(matchBeer({ brewery: 'Moersleutel Brewery', name: '3Y Recovery 5°', abv: 10.0 }, catalog))
      .toBeNull();
  });
});

describe('Roman calendar years and SPO alias (#961)', () => {
  test('extractYear reads MMX–MMXXIX and ignores MMXXX / #MMXXV', () => {
    expect(extractYear('Petits Fruits Rouges Du Jardin MMXXV')).toBe(2025);
    expect(extractYear('BrewDog MMXXX')).toBeNull();
    expect(extractYear('Series #MMXXV')).toBeNull();
  });

  test('SPO Brewery matches Nano Brasserie SPO via curated alias', () => {
    expect(breweryAliases('SPO Brewery')).toContain('nano spo');
    expect(breweryAliasesMatch(breweryAliases('SPO Brewery'), breweryAliases('Nano Brasserie SPO'))).toBe(true);
  });
});
