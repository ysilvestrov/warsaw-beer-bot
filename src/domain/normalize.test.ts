import { baseNormalize, normalizeName, normalizeBrewery, stripBreweryNoise, stripLegalForm, cleanSearchQuery, stripSearchNoise, stripQueryTokenNoise, parseRomanCalendarYear, stripUnmarkedRomanCalendarYears, repairHomoglyphs, searchQueryLadder, stripDescriptorAndPackaging, stripTrailingPackaging, stripBreweryNoiseTypos, stripLeadingCategoryDescriptor, stripLeadingLegalFormPrefix, COLLAB_SEP, BREWERY_COLLAB_SEP, NAME_COLLAB_SEP } from './normalize';

test('lowercases and strips diacritics', () => {
  expect(normalizeName('Atak Chmielu — Imperial')).toBe('atak chmielu');
  expect(normalizeName('Łyso Pysk')).toBe('lyso pysk');
});

test('removes common style noise', () => {
  expect(normalizeName('Piwo IPA (session)')).toBe('piwo');
  expect(normalizeName('Double Dry Hopped NEIPA Hopinka')).toBe('hopinka');
});

test('normalizes brewery the same way, no style stripping', () => {
  expect(normalizeBrewery('Browar Stu Mostów')).toBe('stu mostow');
});

test('strips a superscript brewery footnote without touching glued ASCII digits', () => {
  expect(normalizeBrewery('Nepomucen⁸ Brewery')).toBe('nepomucen');
  expect(normalizeBrewery('Studio54 Brewery')).toBe('studio54');
});

test('strips Měšťanský (burgher-brewery descriptor) so only the place remains', () => {
  expect(normalizeBrewery('Měšťanský pivovar Kutná Hora')).toBe('kutna hora');
  expect(normalizeBrewery('Měšťanský pivovar Kojetín')).toBe('kojetin');
  expect(normalizeBrewery('Měšťanský pivovar Havlíčkův Brod')).toBe('havlickuv brod');
  // A real brand token next to it is untouched.
  expect(normalizeBrewery('Měšťanský pivovar Polička Brewery')).toBe('policka');
});

test('strips numeric tokens (ABV / strength / years)', () => {
  // Real ontap-style raw string after baseNormalize splits punctuation.
  expect(normalizeName('Buzdygan Rozkoszy 24°·8,5%')).toBe('buzdygan rozkoszy');
  expect(normalizeName('NoLo – Hemperor <0,5% alc <0,5%')).toBe('nolo hemperor');
  expect(normalizeName('Light Lager 4.5% ABV 20 IBU')).toBe('light');
  // Year-only tokens — vintages of the same beer collapse to one key.
  expect(normalizeName('Buzdygan Rozkoszy 2026')).toBe('buzdygan rozkoszy');
  expect(normalizeName('Buzdygan Rozkoszy 2024')).toBe('buzdygan rozkoszy');
  // Brewery normalizer follows the same rule.
  expect(normalizeBrewery('Browar Stu 8,5%')).toBe('stu');
});

test('preserves decimal release identifiers in beer names', () => {
  expect(normalizeName('Ambrosia 9.0')).toBe('ambrosia 9.0');
  expect(normalizeName('Ambrosia 8.0')).toBe('ambrosia 8.0');
  expect(normalizeName(' Ambrosia 9,0 ')).toBe('ambrosia 9.0');
  expect(normalizeName('Ambrosia 9.0 — IPA')).toBe('ambrosia 9.0');
});

describe('normalizeName structural search noise', () => {
  test.each([
    ['Nonalco Matcha IPA (puszka)', 'nonalco matcha'],
    ['Free Pan Da (puszka)', 'free pan da'],
    ['Ole! (puszka)', 'ole'],
    ['Jubilance (Pure Bedlam Collab)', 'jubilance'],
    ['Wonders [passionfruit, banana]', 'wonders'],
    ['NoLo – Hemperor <0,5% alc <0,5%', 'nolo hemperor'],
    ['“Jubilance”.', 'jubilance'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeName(raw)).toBe(expected);
  });

  test('preserves internal punctuation and decimal release identifiers', () => {
    expect(normalizeName('Dynaboost: Mosaic 9.0')).toBe('dynaboost mosaic 9.0');
  });
});

test('strips every Polish diacritic', () => {
  expect(normalizeBrewery('ąćęłńóśźż')).toBe('acelnoszz');
  expect(normalizeBrewery('ĄĆĘŁŃÓŚŹŻ')).toBe('acelnoszz');
  expect(normalizeBrewery('Żywiec')).toBe('zywiec');
  expect(normalizeBrewery('Średnica')).toBe('srednica');
  expect(normalizeBrewery('Księżyc')).toBe('ksiezyc');
  expect(normalizeBrewery('Piąte')).toBe('piate');
});

describe('stripBreweryNoise', () => {
  test('drops a trailing "Brewery" suffix', () => {
    expect(stripBreweryNoise('JBW Brewery')).toBe('JBW');
  });
  test('drops "Browar" in any position', () => {
    expect(stripBreweryNoise('Browar Pinta')).toBe('Pinta');
  });
  test('preserves case and diacritics of non-noise tokens', () => {
    expect(stripBreweryNoise('Gościszewo Brewery')).toBe('Gościszewo');
  });
  test('multi-word brewery keeps all non-noise words', () => {
    expect(stripBreweryNoise('Trzech Kumpli Brewery')).toBe('Trzech Kumpli');
  });
  test('all-noise brewery collapses to empty string', () => {
    expect(stripBreweryNoise('Browar')).toBe('');
  });
  test('brewery with no noise words is unchanged', () => {
    expect(stripBreweryNoise('Magic Road')).toBe('Magic Road');
  });
});

describe('collab-aware stripBreweryNoise (#117 Omnipollo)', () => {
  test('drops the "collab" descriptor glued to a slash and joins collab parts', () => {
    expect(stripBreweryNoise('Omnipollo collab/ Trillium Brewing Company')).toBe('Omnipollo Trillium');
  });
  test('drops bare "collab"/"collaboration" tokens', () => {
    expect(stripBreweryNoise('Foo collab Bar')).toBe('Foo Bar');
    expect(stripBreweryNoise('Foo Collaboration Bar')).toBe('Foo Bar');
  });
  test('collapses x- and &-connectors to space', () => {
    expect(stripBreweryNoise('Alpha x Beta')).toBe('Alpha Beta');
    expect(stripBreweryNoise('Alpha & Beta')).toBe('Alpha Beta');
  });
  test('leaves a non-collab " - " brewery intact', () => {
    expect(stripBreweryNoise('Kykao - Handcrafted')).toBe('Kykao - Handcrafted');
  });
});

describe('multilingual brewery descriptors', () => {
  test('normalizeBrewery strips foreign brewery words', () => {
    expect(normalizeBrewery('Pivovar Černá Hora')).toBe('cerna hora');
    // 'měšťanský' ("burgher's/civic") is now a brewery-type descriptor too, so only
    // the place survives (2026-07-21).
    expect(normalizeBrewery('Měšťanský Pivovary Polička')).toBe('policka');
    expect(normalizeBrewery('Brauerei Aying')).toBe('aying');
    expect(normalizeBrewery('Brasserie Dupont')).toBe('dupont');
    expect(normalizeBrewery('Birrificio Italiano')).toBe('italiano');
    expect(normalizeBrewery('Brouwerij Bosteels')).toBe('bosteels');
    expect(normalizeBrewery('Stigbergets Bryggeri')).toBe('stigbergets');
    expect(normalizeBrewery('Nya Carnegie Bryggeriet')).toBe('nya carnegie');
    expect(normalizeBrewery('Cervecería Maier')).toBe('maier');
    expect(normalizeBrewery('Browary Regionalne')).toBe('regionalne');
  });

  test('stripBreweryNoise drops Pivovar in any position (case-insensitive)', () => {
    expect(stripBreweryNoise('Pivovar Polička')).toBe('Polička');
    expect(stripBreweryNoise('Cerna Hora Pivovar')).toBe('Cerna Hora');
  });
});

describe('compound nano-brewery noise tokens', () => {
  test('strips compound "Nanobrowar"/"Nanobryggeri" descriptors (#228)', () => {
    // "Nanobrowar" is Polish for "nano-brewery" — a single compound token that
    // normalizeBrewery must strip so the brand survives and hits its curated alias.
    expect(normalizeBrewery('Nanobrowar Starkraft Brewery')).toBe('starkraft');
    expect(normalizeBrewery('Kamfjord Nanobryggeri')).toBe('kamfjord');
  });

  test('does NOT strip bare "nano" — it can be part of a brand', () => {
    // Negative guard: bare "nano" is a separate word or brand fragment, never noise.
    expect(normalizeBrewery('Nano Cinco')).toBe('nano cinco');
    expect(normalizeBrewery('Mandrill Nano Brewing Co.')).toBe('mandrill nano');
  });
});

describe('contracts noise word', () => {
  test('drops "contracts" so official-suffix collapses to the brand', () => {
    expect(normalizeBrewery('Harpagan Contracts')).toBe('harpagan');
  });
});

describe('stripLegalForm', () => {
  test('removes Sp. z o.o. and dotted/spacing variants', () => {
    expect(stripLegalForm('Browar X Sp. z o.o.')).toBe('Browar X');
    expect(stripLegalForm('Browar X Sp.z o.o.')).toBe('Browar X');
    expect(stripLegalForm('Browar X Sp. z o. o.')).toBe('Browar X');
  });

  test('removes S.A.', () => {
    expect(stripLegalForm('Żywiec S.A.')).toBe('Żywiec');
  });

  test('leaves non-legal text untouched', () => {
    expect(stripLegalForm('Harpagan Contracts')).toBe('Harpagan Contracts');
  });
});

describe('normalizeBrewery with legal forms', () => {
  test('strips legal form before tokenizing', () => {
    expect(normalizeBrewery('Browar X Sp. z o.o.')).toBe('x'); // "browar" is noise
  });

  test('does not clobber standalone z / o tokens', () => {
    expect(normalizeBrewery('Pinta z Warszawy')).toBe('pinta z warszawy');
    expect(normalizeBrewery('Browar O Beczki')).toBe('o beczki');
  });
});

describe('cleanSearchQuery', () => {
  test('removes a superscript footnote from the brewery search token', () => {
    expect(cleanSearchQuery('Nepomucen⁸ Brewery', 'Forest')).toBe('Nepomucen Forest');
  });

  test('removes a superscript footnote before a collaboration separator', () => {
    expect(cleanSearchQuery('Nepomucen⁸/Trillium Brewery', 'Forest'))
      .toBe('Nepomucen Trillium Forest');
  });

  test('dedups brewery repeated in the name and drops noise incl. "Co." (#126 Track)', () => {
    expect(cleanSearchQuery('TRACK BREWING CO.', 'Track Brewing Company Taking Shape')).toBe(
      'TRACK Taking Shape',
    );
  });
  test('dedups a trailing brewery duplication (#155 Trzech Kumpli)', () => {
    expect(
      cleanSearchQuery('TRZECH KUMPLI Brewery', 'Porter Bałtycki Żytnio-Orkiszowy Trzech Kumpli'),
    ).toBe('TRZECH KUMPLI Porter Bałtycki Żytnio-Orkiszowy');
  });
  test('non-duplicated beer is unchanged (no regression)', () => {
    expect(cleanSearchQuery('Pinta', 'Atak Chmielu')).toBe('Pinta Atak Chmielu');
  });
  test('preserves non-year digits and original casing in surviving tokens', () => {
    expect(cleanSearchQuery('Pinta', 'Many Hops 100')).toBe('Pinta Many Hops 100');
  });
  test('glues a Vol. period so Algolia can match a glued Vol.30 record (#295)', () => {
    expect(cleanSearchQuery('Upslope', 'Lee Hill Vol. 30 Wild Christmas Ale With Tropical Fruit'))
      .toBe('Upslope Lee Hill Vol 30 Wild Christmas Ale With Tropical Fruit');
  });
  test('glues a dotted abbreviation (#295)', () => {
    expect(cleanSearchQuery('Revolution', 'Peach Brandy Barrel D.B.V.S.O.J.'))
      .toBe('Revolution Peach Brandy Barrel DBVSOJ');
  });
  test('strips a trailing vintage year from the query (#295)', () => {
    expect(cleanSearchQuery('Perennial', 'Vanilla Bean Abraxas 2025'))
      .toBe('Perennial Vanilla Bean Abraxas');
  });
  test('strips a parenthetical vintage year from the query (#295)', () => {
    expect(cleanSearchQuery('Revolution', 'Mineshaft Gap (2026)'))
      .toBe('Revolution Mineshaft Gap');
  });
  test('leaves a clean name unchanged (#295)', () => {
    expect(cleanSearchQuery('Almanac', 'Sunshine Sherbet')).toBe('Almanac Sunshine Sherbet');
  });
  test('strips a legal-form brewery suffix (Sp. z o.o.) instead of leaking it into the query', () => {
    expect(cleanSearchQuery('Pinta Sp. z o.o.', 'Atak Chmielu')).toBe('Pinta Atak Chmielu');
  });
  test('all-noise input falls back to the raw name (never an empty query)', () => {
    expect(cleanSearchQuery('Brewing Co', 'Company')).toBe('Company');
  });
  test('collapses a collab connector so "x" does not leak into the query', () => {
    expect(cleanSearchQuery('Alpha x Beta', 'Some Beer')).toBe('Alpha Beta Some Beer');
  });
  test('collapses non-spaced & and + collab connectors (#401, #589)', () => {
    expect('Stone&Garage Beer Co.'.split(BREWERY_COLLAB_SEP)).toEqual(['Stone', 'Garage Beer Co.']);
    expect('B&B Brewery'.split(BREWERY_COLLAB_SEP)).toEqual(['B&B Brewery']);
    expect('C&C group'.split(BREWERY_COLLAB_SEP)).toEqual(['C&C group']);
    expect('50&50'.split(BREWERY_COLLAB_SEP)).toEqual(['50&50']);
    expect('Nieczajna + Bistro Narożnik Brewery'.split(BREWERY_COLLAB_SEP)).toEqual(['Nieczajna', 'Bistro Narożnik Brewery']);
  });
  test('COLLAB_SEP and NAME_COLLAB_SEP split on / and x, but preserve & and + for adjuncts', () => {
    expect('Dutch Bargain/Brouwerij LOST'.split(COLLAB_SEP)).toEqual(['Dutch Bargain', 'Brouwerij LOST']);
    expect('Alpha x Beta'.split(COLLAB_SEP)).toEqual(['Alpha', 'Beta']);
    expect('Salt&Vinegar'.split(COLLAB_SEP)).toEqual(['Salt&Vinegar']);
    expect('Gin & Tonic'.split(COLLAB_SEP)).toEqual(['Gin & Tonic']);
    expect('Mango + Passionfruit'.split(COLLAB_SEP)).toEqual(['Mango + Passionfruit']);
    expect('Salt&Vinegar'.split(NAME_COLLAB_SEP)).toEqual(['Salt&Vinegar']);
  });
  test('strips a bracketed adjunct list from the query (#236 Magic Road 30888)', () => {
    expect(
      cleanSearchQuery('Magic Road Brewery', 'Wonders [passionfruit,banana, coconut cream]'),
    ).toBe('Magic Road Wonders');
  });
  test('drops a collab parenthetical (#236 Funky Fluid 31266/31267)', () => {
    expect(
      cleanSearchQuery('Funky Fluid', 'Dynaboost: Mosaic (collab Yakima Chief)'),
    ).toBe('Funky Fluid Dynaboost: Mosaic');
  });
  test('strips ABV/spec strings (#236 Piwne Podziemie 12082)', () => {
    expect(
      cleanSearchQuery('Piwne Podziemie Brewery', 'NoLo – Hemperor <0,5% alc <0,5%'),
    ).toBe('Piwne Podziemie NoLo Hemperor');
  });
  test('cleans a dangling/unbalanced paren without leaking the bracket char', () => {
    const q = cleanSearchQuery('Funky Fluid', 'Mosaic (collab Yakima Chief');
    expect(q).toBe('Funky Fluid Mosaic Yakima Chief');
    expect(q).not.toContain('(');
  });
  test('all-noise input never yields an empty query (fallback)', () => {
    expect(cleanSearchQuery('Brewing Co', '[only adjuncts]')).toBe('Brewing Co');
  });
  // #350: Algolia cannot match a one-character token, so sending it ANDs the query to zero even
  // though every other word is indexed (`Elch Brau n Helles` -> 0 hits, `Elch Brau Pork Roll
  // Helles` -> the target). The name stage already ignores these tokens (nameTokens keeps
  // length >= 2), so dropping them here only removes an asymmetry.
  test('#350 33791: drops a one-character name token that zeroes the query', () => {
    expect(cleanSearchQuery('Elch Brau Brewery', 'Pork ‚n’ Roll Helles'))
      .toBe('Elch Brau Pork Roll Helles');
  });
  test('#350 31450: drops a one-character brewery token (numeral spelled as a word upstream)', () => {
    expect(cleanSearchQuery('4 ściany Brewery', 'Trzebnica')).toBe('ściany Trzebnica');
  });
  test('#350: multi-character tokens around a dropped one are preserved', () => {
    expect(cleanSearchQuery('Pinta', 'Rock n Roll')).toBe('Pinta Rock Roll');
  });
  test('#350: a name of only one-character tokens still yields a non-empty query', () => {
    expect(cleanSearchQuery('Pinta Brewery', 'n')).toBe('Pinta');
  });
  test('uses the raw name only as a last resort when all cleaned input is empty', () => {
    expect(cleanSearchQuery('', '(only)')).toBe('(only)');
  });
  test('#270 31133: mid-name tokens repeating the brewery are kept, lone leading "x" dropped', () => {
    // Was destroyed to "Magic Road Upside Down: to" — Road/Upside dropped as dup-of-brewery.
    expect(
      cleanSearchQuery('Browar Magic Road', 'x Upside Down: Road to Upside'),
    ).toBe('Magic Road Upside Down: Road to Upside');
  });
  test('#270: mid-name token duplicating the brewery is kept (not deduped away)', () => {
    // OLD global dedup dropped the second "Milk" (part of the beer name) -> "Milk Coffee Stout".
    // NEW edge-run dedup keeps the mid-name "Milk"; a repeated identical Algolia term is harmless.
    expect(cleanSearchQuery('Milk Brewery', 'Coffee x Milk Stout')).toBe('Milk Coffee Milk Stout');
  });
  test('#270 31135: leading collab "x" dropped, rest of the name intact (regression guard)', () => {
    expect(cleanSearchQuery('Nepo Brewing', 'x Uncharted: Top-Tier')).toBe(
      'Nepo Uncharted: Top-Tier',
    );
  });
});

describe('stripSearchNoise', () => {
  test('removes balanced [..] and (..) groups', () => {
    expect(stripSearchNoise('Wonders [a, b] (collab X)')).toBe('Wonders');
  });
  test('removes stray/unbalanced brackets', () => {
    expect(stripSearchNoise('Mosaic (collab X')).toBe('Mosaic collab X');
  });
  test('removes ABV/spec strings and labels', () => {
    expect(stripSearchNoise('Hemperor <0,5% alc 4.5% abv 24°')).toBe('Hemperor');
  });
  test('leaves an ordinary name untouched', () => {
    expect(stripSearchNoise('Dynaboost: Mosaic')).toBe('Dynaboost: Mosaic');
  });
  test('removes wrapping quote marks and trailing punctuation', () => {
    expect(stripSearchNoise('“Jubilance”.')).toBe('Jubilance');
    expect(stripSearchNoise('"Jubilance"?!')).toBe('Jubilance');
    expect(stripSearchNoise('„Jubilance”   ;:')).toBe('Jubilance');
  });
  test('preserves token boundaries around quote marks', () => {
    expect(stripSearchNoise('Foo"Bar')).toBe('Foo Bar');
    expect(normalizeName('Foo"Bar')).toBe('foo bar');
  });
  test('preserves internal punctuation', () => {
    expect(stripSearchNoise('Dynaboost: Mosaic')).toBe('Dynaboost: Mosaic');
  });
  test('preserves digit-bearing compact identifiers but strips letter-only groups', () => {
    expect(stripSearchNoise('Festweisse (TAP04)')).toBe('Festweisse TAP04');
    expect(normalizeName('Festweisse (TAP04)')).toBe('festweisse tap04');
    expect(stripSearchNoise('Imperial Stout (BBA)')).toBe('Imperial Stout');
    expect(normalizeName('Imperial Stout (BBA)')).toBe('');
    expect(stripSearchNoise('Nonalco Matcha IPA (puszka)')).toBe('Nonalco Matcha IPA');
  });
  test('mixed valid name + noise: drops both bracket groups whole, keeps the name', () => {
    expect(stripSearchNoise('Brewery (Special Edition) [adjuncts]')).toBe('Brewery');
  });
});

describe('stripQueryTokenNoise (query-only cleanups)', () => {
  test('deletes a period unless between two digits (glue, do not space)', () => {
    expect(stripQueryTokenNoise('Vol. 30')).toBe('Vol 30');
    expect(stripQueryTokenNoise('D.B.V.S.O.J.')).toBe('DBVSOJ');
    expect(stripQueryTokenNoise('V.S.O.J.')).toBe('VSOJ');
  });
  test('preserves a decimal version/strength token', () => {
    expect(stripQueryTokenNoise('Stópka 3.0')).toBe('Stópka 3.0');
  });
  test('strips a standalone calendar year (19xx/20xx)', () => {
    expect(stripQueryTokenNoise('Vanilla Bean Abraxas 2025')).toBe('Vanilla Bean Abraxas');
    expect(stripQueryTokenNoise('Mineshaft Gap 2026')).toBe('Mineshaft Gap');
  });
  test('keeps a non-year number', () => {
    expect(stripQueryTokenNoise('Pinta 555')).toBe('Pinta 555');
    expect(stripQueryTokenNoise('Many Hops 100')).toBe('Many Hops 100');
  });
  test('handles a period and a year in one string, with no leftover whitespace', () => {
    expect(stripQueryTokenNoise('Vol. 30 and 2025')).toBe('Vol 30 and');
  });
});

describe('degree/ABV mid-dot spec residue (#326)', () => {
  // "<deg>°·<abv>" spec blocks: the "°" part was stripped but the "·<abv>"
  // tail (mid-dot + ABV fragment) leaked into the search query, zeroing it.
  test('strips a bare mid-dot ABV number with no % sign', () => {
    expect(stripSearchNoise('Plum Plum Plum 12,5°·4')).toBe('Plum Plum Plum');
  });
  test('strips a mid-dot ABV percentage tail', () => {
    expect(stripSearchNoise('Buzdygan Rozkoszy 24°·8,5%')).toBe('Buzdygan Rozkoszy');
  });
  test('strips a mid-dot <-prefixed ABV percentage tail', () => {
    expect(stripSearchNoise('Freeky Mango Ale 7°·<0,5%')).toBe('Freeky Mango Ale');
  });
  test('cleanSearchQuery drops the residue instead of zeroing the query', () => {
    expect(cleanSearchQuery('Inne Beczki', 'Plum Plum Plum 12,5°·4'))
      .toBe('Inne Beczki Plum Plum Plum');
  });
});

describe("'family' brewery noise (#309)", () => {
  test('family is dropped so X Family Brewery == X Brewery', () => {
    expect(normalizeBrewery('HOPPY HOG FAMILY BREWERY')).toBe('hoppy hog');
    expect(normalizeBrewery('Hoppy Hog Family Brewery')).toBe('hoppy hog');
    expect(normalizeBrewery('HOPPY HOG BREWERY')).toBe('hoppy hog');
  });
  test('family is dropped from the search query brand tokens', () => {
    expect(cleanSearchQuery('Hoppy Hog Family Brewery', 'Pale Ale')).toBe('Hoppy Hog Pale Ale');
  });
});

describe("'restauracja' venue-prefix noise (#919)", () => {
  test('restauracja is dropped so Restauracja Tabun == Tabun and Salio Browar & Restauracja == salio', () => {
    expect(normalizeBrewery('Restauracja Tabun')).toBe('tabun');
    expect(normalizeBrewery('Tabun')).toBe('tabun');
    expect(normalizeBrewery('Salio Browar & Restauracja')).toBe('salio');
  });
  test('restauracja is dropped from search query brand tokens', () => {
    expect(cleanSearchQuery('Restauracja Tabun', 'Angielski Sad')).toBe('Tabun Angielski Sad');
    expect(cleanSearchQuery('Salio Browar & Restauracja', 'Wild Horses: Malina')).toBe('Salio Wild Horses: Malina');
  });
  test('restauracja in beer name is also dropped by BREWERY_NOISE (documented trade-off)', () => {
    expect(cleanSearchQuery('Tabun', 'Restauracja Sad')).toBe('Tabun Sad');
  });
});

describe('AleBrowar brand glue (#327)', () => {
  // Untappd registers the brand as the single token "AleBrowar" (-> "alebrowar").
  // Shops write it spaced ("ALE BROWAR"), so `browar` becomes a droppable
  // BREWERY_NOISE token and the brand collapses to the bare style word "ale",
  // derailing both the search query and the brewery gate. Glue it back.
  test('spaced ALE BROWAR normalizes to the glued Untappd token', () => {
    expect(normalizeBrewery('ALE BROWAR Brewery')).toBe('alebrowar');
    expect(normalizeBrewery('Ale Browar Brewery')).toBe('alebrowar');
    expect(normalizeBrewery('ALE BROWAR')).toBe('alebrowar');
    // The already-glued form is unchanged.
    expect(normalizeBrewery('AleBrowar')).toBe('alebrowar');
    expect(normalizeBrewery('AleBrowar Brewery')).toBe('alebrowar');
  });
  test('the search query keeps the glued brand instead of a bare "ale"', () => {
    expect(cleanSearchQuery('ALE BROWAR Brewery', 'Hooded Pils')).toBe('AleBrowar Hooded Pils');
    expect(cleanSearchQuery('Ale Browar Brewery', 'Herr Axolotl Aronia'))
      .toBe('AleBrowar Herr Axolotl Aronia');
  });
  test('tolerates casing and collapsed/extra whitespace', () => {
    expect(normalizeBrewery('ALE  BROWAR')).toBe('alebrowar');   // double space (\s+)
    expect(normalizeBrewery('AlE Browar')).toBe('alebrowar');    // mixed case (i flag)
    expect(normalizeBrewery('ALE BROWAR ')).toBe('alebrowar');   // trailing space
  });
  test('negative guard: an unrelated "... ale" brewery is untouched', () => {
    expect(normalizeBrewery('Real Ale Brewing')).toBe('real ale');
    expect(normalizeBrewery('Browar Stu Mostów')).toBe('stu mostow');
  });
});

describe('PanIPAni brand unwelding (#660)', () => {
  test('welded PanIPAni unwelds to spaced Pan IPAni', () => {
    expect(normalizeBrewery('PanIPAni Brewery')).toBe('pan ipani');
    expect(normalizeBrewery('PanIPAni')).toBe('pan ipani');
    expect(normalizeBrewery('panipani')).toBe('pan ipani');
    expect(normalizeBrewery('Pan IPAni Brewery')).toBe('pan ipani');
  });
  test('search query preserves spaced Pan IPAni', () => {
    expect(cleanSearchQuery('PanIPAni Brewery', 'Trzech Kumpli')).toBe('Pan IPAni Trzech Kumpli');
  });
});

describe('minipivovar brewery noise (#318)', () => {
  test('minipivovar is stripped so it matches the bare brand', () => {
    expect(normalizeBrewery('Minipivovar Skřečoňský žabák')).toBe('skreconsky zabak');
    expect(normalizeBrewery('Skřečoňský žabák')).toBe('skreconsky zabak');
  });
});

describe("Series: label strip (#303)", () => {
  test('strips a leading "<label> Series:" prefix, keeping the tail', () => {
    expect(stripSearchNoise('Crazy Lines Series: Redwood')).toBe('Redwood');
    expect(stripSearchNoise('Gold Series: Blast')).toBe('Blast');
    expect(stripSearchNoise('WORLD CUP SERIES - 5 SPECIAL BEER')).toBe('5 SPECIAL BEER'); // uppercase
  });
  test('tolerates casing and whitespace around the separator', () => {
    expect(stripSearchNoise('gold series : blast')).toBe('blast'); // lowercase + space before colon
    expect(stripSearchNoise('Gold SERIES:Blast')).toBe('Blast');   // no space after colon
  });
  test('drops the Series label from the built search query', () => {
    expect(cleanSearchQuery('Nepomucen', 'Crazy Lines Series: Redwood')).toBe('Nepomucen Redwood');
  });
  test('negative guard: leaves names without a series label untouched', () => {
    expect(stripSearchNoise('Time Series IPA')).toBe('Time Series IPA');
    expect(stripSearchNoise('Double Dry Hopped Galaxy')).toBe('Double Dry Hopped Galaxy');
  });
});

describe('repairHomoglyphs', () => {
  test.each([
    ['Companу', 'Company'],
    ['Сherry', 'Cherry'],
    ['Сider', 'Cider'],
    ['Coоkies', 'Cookies'],
    ['СOMMA', 'COMMA'],
    ['Soаked', 'Soaked'],
    ['TOMATO+Сhipotle', 'TOMATO+Chipotle'],
    ['СINNAMON', 'CINNAMON'],
    ['СOCORITA', 'COCORITA'],
    ['СITRA+CITRA', 'CITRA+CITRA'],
    ['Сhristmas', 'Christmas'],
    ['NEІРА', 'NEIPA'],
  ])('repairs %s toward Latin', (input, expected) => {
    expect(repairHomoglyphs(input)).toBe(expected);
  });

  test.each([
    ['Свiтле)', 'Світле)'],
    ['Проскурiвське', 'Проскурівське'],
    ['ИмбирьOK', 'ИмбирьОК'],
    ['(Зiберт', '(Зіберт'],
    ['Aваддон', 'Аваддон'],
    ['Вiд', 'Від'],
    ['Класiчнае)', 'Класічнае)'],
    ['Премiум)', 'Преміум)'],
    ['(Львiвське', '(Львівське'],
    ['Бiлий', 'Білий'],
    ["Рiздв'яний", "Різдв'яний"],
  ])('repairs %s toward Cyrillic', (input, expected) => {
    expect(repairHomoglyphs(input)).toBe(expected);
  });

  test.each([
    'BeerЛога', 'Hellь', 'CowКава', 'Mozaїка', 'Enкel',
    'ZЁZЯ', 'ЭльFan', 'NEЗагравай', 'миcola', 'Trymaysя!',
  ])('leaves genuinely mixed token %s untouched', (input) => {
    expect(repairHomoglyphs(input)).toBe(input);
  });

  test('never transliterates a single-script token, even when every character has a homoglyph', () => {
    // `Аса` is pure Cyrillic and each of А/с/а has a Latin twin. The Latin `IPA`
    // elsewhere in the string gets the whole string past the fast path, so only the
    // per-token single-script guard stops `Аса` from being corrupted into `Aca`.
    expect(repairHomoglyphs('Аса IPA')).toBe('Аса IPA');
    // Mirror case: a pure-Latin token beside a Cyrillic one.
    expect(repairHomoglyphs('CAT Пиво')).toBe('CAT Пиво');
  });

  test('single-script strings pass through unchanged', () => {
    expect(repairHomoglyphs('Pinta Atak Chmielu')).toBe('Pinta Atak Chmielu');
    expect(repairHomoglyphs('Ципа Блонда')).toBe('Ципа Блонда');
  });

  test('repairs per token, preserving the original spacing', () => {
    expect(repairHomoglyphs('Malle  Belgian Сhristmas Ale'))
      .toBe('Malle  Belgian Christmas Ale');
  });

  test('a token mixing scripts across a word boundary is judged per token', () => {
    // "Ципа" is pure Cyrillic and "PERRY" pure Latin: neither token is mixed,
    // so nothing is repaired even though the string carries both scripts.
    expect(repairHomoglyphs('Ципа Сидр Грушевий PERRY')).toBe('Ципа Сидр Грушевий PERRY');
  });
});

describe('#382 homoglyph repair reaches name matching', () => {
  test('a Cyrillic С in a Latin word no longer blocks the match', () => {
    expect(normalizeName('Belgian Сhristmas Ale')).toBe('belgian christmas ale');
    expect(normalizeName('Belgian Christmas Ale')).toBe('belgian christmas ale');
  });

  test('a Latin i in a Cyrillic word no longer blocks the match', () => {
    expect(normalizeName('Львiвське Бiле')).toBe('львівське біле');
    expect(normalizeName('Львівське Біле')).toBe('львівське біле');
  });

  test('brewery normalization gets the same repair', () => {
    expect(normalizeBrewery('Проскурiвське')).toBe('проскурівське');
    expect(normalizeBrewery('Проскурівське')).toBe('проскурівське');
  });

  test('a genuinely mixed name is still not equated with either script', () => {
    expect(normalizeName('BeerЛога')).toBe('beerлога');
    expect(normalizeName('BeerLoga')).toBe('beerloga');
  });
});

describe('searchQueryLadder', () => {
  test('all-Latin input yields a single rung — no ladder, no extra request', () => {
    expect(searchQueryLadder('Pinta', 'Atak Chmielu')).toEqual(['Pinta Atak Chmielu']);
  });

  test('the last rung always equals cleanSearchQuery', () => {
    const rungs = searchQueryLadder('Ципа', 'Сидр Грушевий PERRY');
    expect(rungs[rungs.length - 1]).toBe(cleanSearchQuery('Ципа', 'Сидр Грушевий PERRY'));
  });

  test('the narrow rung keeps Cyrillic the ASCII fold deletes', () => {
    // Today's query is the bare style word `PERRY`, which matches thousands of
    // unrelated beers; the narrow rung carries the identity tokens.
    expect(searchQueryLadder('Ципа', 'Сидр Грушевий PERRY')).toEqual([
      'Ципа Сидр Грушевий PERRY',
      'PERRY',
    ]);
  });

  test('the narrow rung still drops one-character tokens (#350 is script-aware, not disabled)', () => {
    expect(searchQueryLadder('Pinta Brewery', 'Rock n Roll')).toEqual(['Pinta Rock Roll']);
    // `Шо` folds to two characters under the unicode fold and is therefore kept.
    expect(searchQueryLadder('SHO Brewery', 'Шо Забіяка')).toEqual(['SHO Шо Забіяка', 'SHO']);
  });

  test('the narrow rung drops a one-character BREWERY token too (#350 applies to both loops)', () => {
    // `X` folds to one character under either fold and must never reach Algolia — a
    // one-character term ANDs the whole query to zero (#350). `Брю` survives only on
    // the narrow rung, which is what makes this case able to see the brewery loop's gate.
    expect(searchQueryLadder('X Брю', 'Забіяка')).toEqual(['Брю Забіяка', 'Забіяка']);
  });

  test('the echo strip is no longer blind on Cyrillic', () => {
    // Both tokens fold to '' under the ASCII fold, so the reduced rung cannot tell
    // that the name restates the brewery; the narrow rung strips the leading echo.
    expect(searchQueryLadder('Ципа', 'Ципа Блонда')[0]).toBe('Ципа Блонда');
  });

  test('homoglyph repair reaches both rungs', () => {
    expect(searchQueryLadder('Malle', 'Belgian Сhristmas Ale'))
      .toEqual(['Malle Belgian Christmas Ale']);
  });
});

describe('stripDescriptorAndPackaging (#353)', () => {
  test('strips trailing multi-word and single-word style descriptors (#590, #533, #559)', () => {
    expect(stripDescriptorAndPackaging('16° Rainbow of Death West Coast IPA')).toBe('Rainbow of Death');
    expect(stripDescriptorAndPackaging('Rewolucje Warmińskie niepasteryzowane 12,5°')).toBe('Rewolucje Warmińskie');
    expect(stripDescriptorAndPackaging('Dark Roast Foreign Extra Stout')).toBe('Dark Roast');
    expect(stripDescriptorAndPackaging('Hawaiian Curry Gose')).toBe('Hawaiian Curry');
    expect(stripDescriptorAndPackaging('Kim-Yum Tomato Gose')).toBe('Kim-Yum');
    expect(stripDescriptorAndPackaging('Maltdrikke Malt Beer KVAS')).toBe('Maltdrikke');
    expect(stripDescriptorAndPackaging('Glød Frisk: Pink Guava, hard seltzer')).toBe('Glød Frisk: Pink Guava');
  });

  test('strips trailing packaging, container, and volume tokens (#388)', () => {
    expect(stripDescriptorAndPackaging('Extra CAN')).toBe('Extra');
    expect(stripDescriptorAndPackaging('Oranjeboom Lager CAN')).toBe('Oranjeboom');
    // #1164: a volume tail is not part of the name, so there is nothing left here for the retry to cut.
    expect(stripDescriptorAndPackaging('Mind Haze 473ml')).toBeNull();
    expect(stripDescriptorAndPackaging('O.J. Strong CAN')).toBe('O.J. Strong');
    expect(stripDescriptorAndPackaging('O.J. Blanche CAN')).toBe('O.J. Blanche');
    expect(stripDescriptorAndPackaging('IPA 4-pack')).toBe('IPA');
  });

  test('strips combined style descriptors and packaging tokens (#404)', () => {
    expect(stripDescriptorAndPackaging('Maz Non-Alcoholic Pale Ale')).toBe('Maz Non-Alcoholic');
    expect(stripDescriptorAndPackaging('PanIPAni 16.5° Special Edition')).toBe('PanIPAni');
  });

  test('returns null when no descriptors or packaging tokens are present', () => {
    expect(stripDescriptorAndPackaging('Atak Chmielu')).toBeNull();
    expect(stripDescriptorAndPackaging('Rainbow of Death')).toBeNull();
  });

  test('returns null when stripping would leave an empty name', () => {
    expect(stripDescriptorAndPackaging('IPA')).toBeNull();
    expect(stripDescriptorAndPackaging('CAN')).toBeNull();
  });
});

describe('#862 packaging tokens tuba and keg <letter>', () => {
  test('stripTrailingPackaging cuts only the trailing packaging series and the dash before it', () => {
    expect(stripTrailingPackaging('AGNUS TRIPEL TUBA')).toBe('AGNUS TRIPEL');
    expect(stripTrailingPackaging('Pie Eating Contest - keg K 20l')).toBe('Pie Eating Contest');
    expect(stripTrailingPackaging('Mosaic keg K')).toBe('Mosaic');
    expect(stripTrailingPackaging('Mosaic keg 20l')).toBeNull();
    expect(stripTrailingPackaging('Oranjeboom Lager CAN')).toBe('Oranjeboom Lager');
  });

  test('stripTrailingPackaging returns null when nothing is cut or nothing would be left', () => {
    expect(stripTrailingPackaging('Tuba')).toBeNull();
    expect(stripTrailingPackaging('Smoked Tuba Stout')).toBeNull();
    expect(stripTrailingPackaging('Atak Chmielu')).toBeNull();
    expect(stripTrailingPackaging('')).toBeNull();
  });

  test('stripDescriptorAndPackaging uses the same dictionary in both packaging passes', () => {
    expect(stripDescriptorAndPackaging('AGNUS TRIPEL TUBA')).toBe('AGNUS');
    expect(stripDescriptorAndPackaging('Pie Eating Contest - keg K 20l')).toBe('Pie Eating Contest');
    expect(stripDescriptorAndPackaging('Mosaic keg K')).toBe('Mosaic');
    expect(stripDescriptorAndPackaging('Mosaic keg 20l')).toBeNull();
    expect(stripDescriptorAndPackaging('Tuba')).toBeNull();
    // Side effect named in the spec: the second packaging pass now cuts a whole name word.
    expect(stripDescriptorAndPackaging('Smoked Tuba Stout')).toBe('Smoked');
    expect(stripDescriptorAndPackaging('Unity X KEG X Till English Porter')).toBe('Unity X KEG X Till English');
  });

  test('the #731 leading-descriptor check keeps the pre-#862 packaging list', () => {
    expect(stripLeadingCategoryDescriptor('Flavoured Beer Tuba')).toBe('Tuba');
    expect(stripLeadingCategoryDescriptor('Flavoured Beer Keg K')).toBe('Keg K');
  });
});


describe('#664 search series markers', () => {
  test.each<[string, string, string]>([
    ['Messorem', 'Temporalis #0061', 'Messorem Temporalis #0061'],
    ['Dziki Wschod', '10th Anniversary no.5', 'Dziki Wschod 10th Anniversary #5'],
    ['Dziki Wschod', '10th Anniversary nr.5', 'Dziki Wschod 10th Anniversary #5'],
    ['Dziki Wschod', 'ONLY TAPS #21', 'Dziki Wschod ONLY TAPS #21'],
    ['52 North', 'Beer #52', '52 North Beer #52'],
    ['Pinta', 'Beer #2024', 'Pinta Beer #2024'],
    ['Pinta', 'Beer#5 Mango', 'Pinta Beer #5 Mango'],
    ['Pinta', 'Beer #5.0', 'Pinta Beer #5.0'],
    ['Pinta', 'n Beer', 'Pinta Beer'],
  ])('%s / %s', (brewery, name, expected) => {
    expect(cleanSearchQuery(brewery, name)).toBe(expected);
  });
});

// #896: `%` is part of Birbant's non-alcoholic brand (`Turbo%`, `HERO%`); a series digit glued to it zeroes the
// Untappd query (`BIRBANT Turbo%2` → 0 hits, `BIRBANT Turbo%` → `TURBO% II`). Query only.
describe('#896 glued %<digit> in the query', () => {
  test('a digit glued to a letter-prefixed % is split off', () => {
    expect(stripQueryTokenNoise('Turbo%2')).toBe('Turbo% 2');
    expect(stripQueryTokenNoise('Turbo%12')).toBe('Turbo% 12');
  });
  test('the split-off single digit then leaves the query (#350)', () => {
    expect(searchQueryLadder('BIRBANT Brewery', 'Turbo%2')).toEqual(['BIRBANT Turbo%']);
    expect(searchQueryLadder('BIRBANT Brewery', 'Kolo%3 IPA')).toEqual(['BIRBANT Kolo% IPA']);
  });
  test('a two-digit series number stays in the query', () => {
    expect(searchQueryLadder('BIRBANT Brewery', 'Turbo%12')).toEqual(['BIRBANT Turbo% 12']);
  });
  test('% without a following digit, and a bare %<digit>, are unchanged', () => {
    expect(stripQueryTokenNoise('HERO% Hazy IPA')).toBe('HERO% Hazy IPA');
    expect(stripQueryTokenNoise('Mix %5')).toBe('Mix %5');
  });
  test('ABV is still removed before the query rule sees it', () => {
    expect(searchQueryLadder('BIRBANT Brewery', 'Turbo 4.5%')).toEqual(['BIRBANT Turbo']);
    expect(searchQueryLadder('BIRBANT Brewery', 'Turbo <0,5%')).toEqual(['BIRBANT Turbo']);
  });
  test('the matching normalizer is untouched', () => {
    expect(normalizeName('Turbo%2')).toBe('turbo');
  });
});

describe('<N>Y anniversary token expansion (#953)', () => {
  test('expands 1..99 Y tokens identically to Years in normalizeName', () => {
    expect(normalizeName('10Y Recovery 40°')).toBe('years recovery');
    expect(normalizeName('10 Years: Recovery')).toBe('years recovery');
    expect(normalizeName('(10Y) Recovery')).toBe('years recovery');
    expect(normalizeName('3Y Anniversary Beer')).toBe('years anniversary beer');
    expect(normalizeName('1Y')).toBe('years');
    expect(normalizeName('99Y')).toBe('years');
  });

  test('leaves boundary tokens untouched in normalizeName', () => {
    expect(normalizeName('0Y')).toBe('0y');
    expect(normalizeName('05Y')).toBe('05y');
    expect(normalizeName('100Y')).toBe('100y');
    expect(normalizeName('2024Y')).toBe('2024y');
    expect(normalizeName('WFP10Y')).toBe('wfp10y');
    expect(normalizeName('1.5y')).toBe('5y');
    expect(normalizeName('10y.5')).toBe('10y');
    expect(normalizeName('10yo')).toBe('10yo');
    expect(normalizeName('Café10Y')).toBe('cafe10y');
    expect(normalizeName('Cafe\u030110Y')).toBe('cafe10y');
  });

  test('expands <N>Y after non-decimal comma/period separators', () => {
    expect(normalizeName('Recovery,10Y')).toBe('recovery years');
    expect(normalizeName('Recovery,10 Years')).toBe('recovery years');
    expect(normalizeName('Recovery.10Y')).toBe('recovery years');
    expect(normalizeName('Recovery ❤️10Y')).toBe('recovery years');
    expect(normalizeName('Recovery,10Y,12Y')).toBe('recovery years years');
  });

  test('leaves cleanSearchQuery unchanged for <N>Y inputs', () => {
    expect(cleanSearchQuery('Moersleutel Brewery', '10Y Recovery 40°')).toBe('Moersleutel 10Y Recovery');
  });
});

describe('Roman calendar years MMX-MMXXIX (#961)', () => {
  test.each([
    ['MMX', '2010'],
    ['mmxvi', '2016'],
    ['MMXXV', '2025'],
    ['MMXXIX', '2029'],
  ])('parseRomanCalendarYear(%s) -> %s', (token, expected) => {
    expect(parseRomanCalendarYear(token)).toBe(expected);
  });

  test.each(['MMXXX', 'MM', 'IV', 'MMXXL', 'mmxxv-foo', '2025', ''])('parseRomanCalendarYear(%s) -> null', (token) => {
    expect(parseRomanCalendarYear(token)).toBeNull();
  });

  test('stripUnmarkedRomanCalendarYears drops only unmarked MMX-MMXXIX tokens', () => {
    expect(stripUnmarkedRomanCalendarYears('Petits Fruits Rouges Du Jardin MMXXV').trim()).toBe('Petits Fruits Rouges Du Jardin');
    expect(stripUnmarkedRomanCalendarYears('Series #MMXXV')).toBe('Series #MMXXV');
    expect(stripUnmarkedRomanCalendarYears('Series no. MMXXV')).toBe('Series no. MMXXV');
    expect(stripUnmarkedRomanCalendarYears('mmxxx')).toBe('mmxxx');
    expect(stripUnmarkedRomanCalendarYears('mmxxv-foo')).toBe('mmxxv-foo');
    expect(stripUnmarkedRomanCalendarYears('mmxxv').trim()).toBe('');
  });

  test('keeps normalizeName and normalizeBrewery unchanged (#961 spec)', () => {
    expect(normalizeName('Petits Fruits Rouges Du Jardin MMXXV')).toBe('petits fruits rouges du jardin mmxxv');
    expect(normalizeBrewery('MMXXV Brewery')).toBe('mmxxv');
  });

  test('stripQueryTokenNoise strips standalone MMX-MMXXIX without #, keeps MMXXX and #MMXXV', () => {
    expect(stripQueryTokenNoise('Petits Fruits Rouges Du Jardin MMXXV')).toBe('Petits Fruits Rouges Du Jardin');
    expect(stripQueryTokenNoise('BrewDog MMXXX')).toBe('BrewDog MMXXX');
    expect(stripQueryTokenNoise('Series #MMXXV')).toBe('Series #MMXXV');
    expect(stripQueryTokenNoise('mmxxv-foo')).toBe('mmxxv-foo');
  });
});

describe('stripBreweryNoiseTypos (#483)', () => {
  test.each([
    ['BRAURIE KEESMANN Brewery', 'KEESMANN Brewery'],
    ['Brouweriij Bosteels Brewery', 'Bosteels Brewery'],
    ['Braurei eichhorn Brewery', 'eichhorn Brewery'],
    ['Browaf Minister Brewery', 'Minister Brewery'],
    ['BRAURIE-KEESMANN Brewery', 'KEESMANN Brewery'],
    ['KEESMANN-BRAURIE Brewery', 'KEESMANN Brewery'],
  ])('strips typoed noise word in %s -> %s', (input, expected) => {
    expect(stripBreweryNoiseTypos(input)).toBe(expected);
  });

  test.each([
    'Brower',
    'Browars',
    'Wrowar Brewing',
    'BREWERS Pub',
    'BrewDog',
    'The Bruery',
    'Mad Brewger',
    'Pilsvar',
    '',
  ])('returns null for %s', (input) => {
    expect(stripBreweryNoiseTypos(input)).toBeNull();
  });
});

describe('stripLeadingCategoryDescriptor (#731)', () => {
  test.each([
    ['Flavoured Beer Cannabis', 'Cannabis'],
    ['Flavoured Beer Mojito', 'Mojito'],
    ['Flavoured Beer: Cannabis', 'Cannabis'],
    ['Flavored Beer - Mojito', 'Mojito'],
    ['Piwo Aromatyzowane Wi\u015bnia', 'Wi\u015bnia'],
  ])('strips leading category descriptor from %s -> %s', (input, expected) => {
    expect(stripLeadingCategoryDescriptor(input)).toBe(expected);
  });

  test.each([
    'Flavoured Beer',
    'Flavoured Beer IPA',
    'Flavoured Beer 12\u00b0',
    'Cannabis Flavoured Beer',
    'Flavoured Beer:CAN',
    'Flavoured Beer: 500ml',
    'Flavoured Beer: 4-pack',
    '',
  ])('returns null for %s', (input) => {
    expect(stripLeadingCategoryDescriptor(input)).toBeNull();
  });
});

describe('stripLeadingLegalFormPrefix (#1215)', () => {
  test.each([
    ['AB Volfas Engelman Brewery', 'Volfas Engelman Brewery'],
    ['ab Volfas Engelman', 'Volfas Engelman'],
    ['  AB   Volfas Engelman  ', 'Volfas Engelman'],
  ])('strips leading AB legal-form prefix in %s -> %s', (input, expected) => {
    expect(stripLeadingLegalFormPrefix(input)).toBe(expected);
  });

  test.each([
    'AB Brewery',
    'AB Co',
    'AB Foo',
    'Brännland Cider AB',
    'Volfas Engelman Brewery',
    'AB',
    '',
  ])('returns null for %s', (input) => {
    expect(stripLeadingLegalFormPrefix(input)).toBeNull();
  });

  test('keeps normalizeBrewery and cleanSearchQuery unchanged (#1215 spec)', () => {
    expect(normalizeBrewery('AB Brewery')).toBe('ab');
    expect(normalizeBrewery('AB Volfas Engelman Brewery')).toBe('ab volfas engelman');
    expect(cleanSearchQuery('AB Volfas Engelman Brewery', 'BLANC')).toBe('AB Volfas Engelman BLANC');
  });
});

describe('eszett folding in stripDiacritics / baseNormalize (#1216)', () => {
  test('baseNormalize and normalizeName fold ß and ẞ to ss', () => {
    expect(baseNormalize('Erdinger Weißbier')).toBe('erdinger weissbier');
    expect(baseNormalize('STRAẞE')).toBe('strasse');
    expect(normalizeName('Erdinger Weißbier')).toBe('erdinger weissbier');
    expect(normalizeName('Paulaner Hefe-Weißbier Dunkel')).toBe('paulaner hefe weissbier dunkel');
  });

  test('cleanSearchQuery and searchQueryLadder preserve raw tokens while deduplicating folded ß/ss in brewery', () => {
    expect(cleanSearchQuery('Erdinger Brewery', 'Erdinger Weißbier')).toBe('Erdinger Weißbier');
    expect(searchQueryLadder('Erdinger Brewery', 'Erdinger Weißbier')).toEqual(['Erdinger Weißbier']);
    expect(cleanSearchQuery('Weiß Weiss Brewery', 'Hefe')).toBe('Weiß Hefe');
    expect(cleanSearchQuery('Erdinger Brewery', 'Hefe ß')).toBe('Erdinger Hefe');
    expect(cleanSearchQuery('Erdinger Brewery', 'Hefe ß-')).toBe('Erdinger Hefe');
  });
});
