import { containerTail, dropContainerTwins, normalizeName, stripContainerTail } from './normalize';
import { digitIdentity, readNameDigits } from './digit-identity';
import { matchBeer } from './matcher';
import { nameIdentity } from './name-identity';
import { lookupBeer } from './untappd-lookup';
import { evaluateCandidate } from './web-fallback';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #1164/#1172: a shop writes the container into the beer's name (`Origo - 500 ml can`).

const BREWERY = 'Goat Patch Brewing';

function result(bid: number, beer_name: string, brewery_name = BREWERY, abv: number | null = null): SearchResult {
  return { bid, beer_name, brewery_name, style: 'Other', abv, global_rating: 3.5 };
}

function recording(answer: (query: string) => SearchResult[]): { search: BeerSearch; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    search: {
      search: async (query) => {
        queries.push(query);
        return answer(query);
      },
    },
  };
}

async function lookupBid(name: string, candidates: SearchResult[], brewery = BREWERY, abv: number | null = null) {
  const out = await lookupBeer({ brewery, name, abv, search: recording(() => candidates).search });
  return out.kind === 'matched' ? out.result.bid : out.kind;
}

function matchId(name: string, rows: { id: number; name: string; abv?: number }[]): number | null {
  return matchBeer({ brewery: BREWERY, name }, rows.map((r) => ({ brewery: BREWERY, abv: null, ...r })))?.id ?? null;
}

describe('containerTail', () => {
  test.each([
    ['Origo - 500 ml can', 'Origo', 500],
    ['Origo can 500 ml', 'Origo', 500],
    ['Oak Porter - 500ml Bottle', 'Oak Porter', 500],
    ['Hazy 0,5l', 'Hazy', 500],
    ['Hazy 0.5 L', 'Hazy', 500],
    ['Hazy 33 cl', 'Hazy', 330],
    ['Hazy 0,473 l', 'Hazy', 473],
    ['Hazy 1.5 l', 'Hazy', 1500],
    ['Hazy keg 30 l', 'Hazy', 30000],
    ['Juicy Trap 19,500 ml can', 'Juicy Trap 19', 500],
    ['Biting the Wood - keg 30l', 'Biting the Wood', 30000],
    ['Senor Lucas 2026 - 500 ml can', 'Senor Lucas 2026', 500],
    ['1664 - 500 ml can', '1664', 500],
    ['F.D.W. - 500 ml can', 'F.D.W.', 500],
    ['Origo - 500 ml can.', 'Origo', 500],
    ['Origo - 500 ml, ', 'Origo', 500],
  ])('%s → %s', (name, base, ml) => {
    expect(containerTail(name)).toEqual({ base, ml });
    expect(stripContainerTail(name)).toBe(base);
  });

  test.each([
    '330ml Do Nieba',
    'Flanders Red Ale (750 Ml Bottle)',
    'Mosaic Lager CAN',
    '500 ml can',
    '- 500 ml can',
    'Origo 4x500 ml can',
    'Origo 500',
    'Hazy 1,000 ml',
    'Vol. 3 L',
    'Motor Oil 2 L',
    '',
  ])('leaves %j as it is', (name) => {
    expect(containerTail(name)).toBeNull();
    expect(stripContainerTail(name)).toBe(name);
  });

  test('the matching key and the digits ignore the tail', () => {
    expect(normalizeName('Origo - 500 ml can')).toBe('origo');
    expect(readNameDigits('Origo - 500 ml can').numbers).toEqual([]);
    const card = readNameDigits('Juicy Trap #19 - 500 ml can');
    expect(digitIdentity(card, readNameDigits('Juicy Trap #19'))).toBe('same');
    expect(digitIdentity(card, readNameDigits('Juicy Trap #20'))).toBe('different');
  });
});

test.each([
  ['Porter 500ml', 'porter'],
  ['1664 - 500 ml can', '1664'],
])('the unfiltered identity of %s is %s', (name, value) => {
  expect(nameIdentity(name, 'birbant')).toEqual({ value, restored: true });
});

test.each([
  ['Oak Porter - 500 ml can', 'Oak Porter', 'same'],
  ['Oak Porter - 500 ml can', 'Oak Porter - 0,5l', 'same'],
  ['Oak Porter - 500 ml can', 'Oak Porter - 330 ml can', 'different'],
  ['Oak Porter', 'Oak Porter - 500 ml can', 'number-fallback'],
  ['Oak Porter 2024', 'Oak Porter - 500 ml can', 'number-fallback'],
  ['Oak Porter #7', 'Oak Porter - 500 ml can', 'different'],
])('digitIdentity: %s against %s is %s', (input, candidate, expected) => {
  expect(digitIdentity(readNameDigits(input), readNameDigits(candidate))).toBe(expected);
  expect(
    digitIdentity(readNameDigits(input), readNameDigits(candidate), {
      input: { name: input, brewery: BREWERY },
      candidate: { name: candidate, brewery: BREWERY },
    }),
  ).toBe(expected);
});

test('the web fallback refuses an entry of another volume', () => {
  const candidate = { bid: 1, beer_name: 'Bolke Lager - 330 Ml', brewery_name: BREWERY, abv: 5, style: 'Lager' };
  expect(evaluateCandidate({ brewery: BREWERY, name: 'Bolke Lager - 500 ml can', abv: 5 }, candidate)).toBe('reject:digits');
  expect(evaluateCandidate({ brewery: BREWERY, name: 'Bolke Lager - 330 ml can', abv: 5 }, candidate)).toBe('accept');
});

describe('lookupBeer with a container tail', () => {
  test.each([
    ['Nepo Brewing', 'Origo - 500 ml can', 'Origo'],
    ['Moon Lark', 'Moloch - 500 ml can', 'HRR: Moloch'],
    ['Birbant', 'F.D.W. - 500 ml can', 'F.D.W.'],
    ['Pinta', 'Senor Lucas 2026 - 500 ml can', 'Señor Lucas'],
    ['Birbant', 'Porter 500ml', 'Porter'],
    ['Birbant', 'Pils - keg 30l', 'Pils'],
    ['Kronenbourg', '1664 - 500 ml can', '1664'],
    ['Birbant', 'Birbant - 500 ml can', 'Birbant'],
  ])('%s / %s → %s', async (brewery, name, untappdName) => {
    expect(await lookupBid(name, [result(7, untappdName, brewery)], brewery)).toBe(7);
  });

  test.each([
    ['Juicy Trap #19 - 500 ml can', 'Juicy Trap #20'],
    ['Juicy Trap 500 - 500 ml can', 'Juicy Trap 330'],
    ['Porter - 500 ml can', 'Pils'],
  ])('%s is not %s', async (name, untappdName) => {
    expect(await lookupBid(name, [result(7, untappdName)])).toBe('not_found');
  });

  test('stages that read the raw name see it without the tail', async () => {
    const collab = { ...result(7, 'Collab X', 'Other Side Brewing', 5), alias_alt: ['Northstar Mosaic'] };
    expect(await lookupBid('Mosaic - 500 ml can', [collab], 'Northstar', 5)).toBe(7);
    expect(await lookupBid('IPA - 500 ml can', [result(8, 'India Pale Ale', 'Birbant', 5)], 'Birbant', 5)).toBe(8);
  });

  test('#1172: the first query already goes without the tail', async () => {
    const { search, queries } = recording((q) => (q === 'Lwówek Jankes' ? [result(9, 'Jankes', 'Browar Lwówek')] : []));
    const out = await lookupBeer({ brewery: 'Lwówek', name: 'Jankes - 500 ml bottle', search });
    expect(queries).toEqual(['Lwówek Jankes']);
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 9 } });
  });
});

describe('Untappd entries that differ only by the container', () => {
  const plain = { id: 1, name: 'Oak Porter', abv: 9 };
  const bottle = { id: 2, name: 'Oak Porter - 500ml Bottle', abv: 10.9 };

  test.each(['Oak Porter', 'Oak Porter - 500 ml bottle'])('%s takes the plain entry in either order', async (name) => {
    const found = [result(1, plain.name, BREWERY, 9), result(2, bottle.name, BREWERY, 10.9)];
    expect(await lookupBid(name, found)).toBe(1);
    expect(await lookupBid(name, [found[1], found[0]])).toBe(1);
    expect(matchId(name, [plain, bottle])).toBe(1);
    expect(matchId(name, [{ ...plain, id: 2 }, { ...bottle, id: 1 }])).toBe(2);
  });

  test('the plain entry wins even when the bottle has the closer ABV', async () => {
    const found = [result(2, bottle.name, BREWERY, 10.9), result(1, plain.name, BREWERY, 9)];
    expect(await lookupBid('Oak Porter', found, BREWERY, 10.9)).toBe(1);
  });

  test('a tailed entry is taken when there is no plain one', async () => {
    expect(await lookupBid('Oak Porter', [result(2, bottle.name)])).toBe(2);
    expect(matchId('Oak Porter', [bottle])).toBe(2);
  });

  const small = { id: 1, name: 'Bolke Lager - 330 Ml' };
  const large = { id: 2, name: 'Bolke Lager - 750 Ml' };

  test.each([
    ['Bolke Lager - 0,33l', 1],
    ['Bolke Lager - 750 ml bottle', 2],
  ])('%s takes the entry of its own volume in either order', async (name, id) => {
    const found = [result(1, small.name), result(2, large.name)];
    expect(await lookupBid(name, found)).toBe(id);
    expect(await lookupBid(name, [found[1], found[0]])).toBe(id);
    expect(matchId(name, [small, large])).toBe(id);
    expect(matchId(name, [{ ...small, id: 20 }, { ...large, id: 10 }])).toBe({ 1: 20, 2: 10 }[id]);
  });

  test('a zero-hit retry still knows the volume of the original name', async () => {
    const found = [result(2, large.name), result(1, small.name)];
    const { search, queries } = recording((q) => (q === 'Goat Patch Bolke Lager' ? found : []));
    const out = await lookupBeer({ brewery: BREWERY, name: 'Bolke Lager CAN - 330 ml', search });
    expect(queries).toEqual(['Goat Patch Bolke Lager CAN', 'Goat Patch Bolke Lager']);
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 1 } });
  });

  test('a misspelled name still takes the entry of its own volume', () => {
    const garden330 = 'Forgotten Tropical Garden - 330 Ml';
    const garden750 = 'Forgotten Tropical Garden - 750 Ml';
    const card = 'Forgoten Tropical Garden - 750 ml bottle';
    expect(matchId(card, [{ id: 1, name: garden330 }, { id: 2, name: garden750 }])).toBe(2);
    expect(matchId(card, [{ id: 1, name: garden750 }, { id: 2, name: garden330 }])).toBe(1);
  });

  test('a lone entry of another volume is refused', async () => {
    expect(await lookupBid('Bolke Lager - 500 ml can', [result(1, small.name)])).toBe('not_found');
    expect(matchId('Bolke Lager - 500 ml can', [small])).toBeNull();
  });

  test('a translated style name matches an entry with a container tail', async () => {
    const weissbier = [result(5, 'Weissbier - 500 ml bottle', 'Birbant', 5)];
    expect(await lookupBid('Hefeweizen', weissbier, 'Birbant', 5)).toBe(5);
  });

  test('exact-name stages read the candidate without its tail too', async () => {
    const kultowe = [result(3, 'Kultowe Mocne 500ml', 'Browar Jan')];
    expect(await lookupBid('Mocne 500ml', kultowe, 'Kultowe')).toBe(3);
    const badger = [result(4, 'Smoky Badger - 500 ml bottle', 'Browar Trzebnicky')];
    expect(await lookupBid('Smoky Badger - 500 ml bottle', badger, 'Browar Trzebnicki')).toBe(4);
  });

  test('a plain row that matches weaker does not displace the row with a container', () => {
    const rows = [{ id: 1, name: 'Oak Porter 2024 - 500 ml can' }, { id: 2, name: 'Oak Porter #2024' }];
    expect(matchId('Oak Porter 2024 - 500 ml can', rows)).toBe(1);
    const garden = [
      { id: 1, name: 'Forgoten Tropical Garden 2024 - 500 ml can' },
      { id: 2, name: 'Forgoten Tropical Garden #2024' },
    ];
    expect(matchId('Forgotten Tropical Garden 2024 - 500 ml can', garden)).toBe(1);
  });

  test('a bare brand with a container does not reach the fuzzy stage', () => {
    const holba = [{ id: 1, brewery: 'Holba', name: 'Holba Šerák', abv: null }];
    expect(matchBeer({ brewery: 'Holba', name: 'Holba' }, holba)).toBeNull();
    expect(matchBeer({ brewery: 'Holba', name: 'Holba - 500 ml can' }, holba)).toBeNull();
  });

  test('an identity alias on the container twin alone still links it', async () => {
    const plainMosaic = result(1, 'Mosaic', 'Other Side Brewing', 5);
    const canMosaic = { ...result(2, 'Mosaic - 500 ml can', 'Other Side Brewing', 5), alias_alt: ['Northstar Mosaic'] };
    expect(await lookupBid('Mosaic - 500 ml can', [plainMosaic, canMosaic], 'Northstar', 5)).toBe(2);
    expect(await lookupBid('Mosaic - 500 ml can', [plainMosaic, canMosaic], 'Other Side Brewing', 5)).toBe(1);
  });

  test('the brewery-typo rescue takes the twin whose ABV fits', async () => {
    const twins = (plainAbv: number) => [
      result(1, 'Smoky Badger', 'Browar Trzebnicky', plainAbv),
      result(2, 'Smoky Badger - 500 ml bottle', 'Browar Trzebnicky', 5),
    ];
    expect(await lookupBid('Smoky Badger - 500 ml bottle', twins(8), 'Browar Trzebnicki', 5)).toBe(2);
    expect(await lookupBid('Smoky Badger - 500 ml bottle', twins(5), 'Browar Trzebnicki', 5)).toBe(1);
  });

  test('the brewery-typo rescue finds an alternative name for a card with a container (#1128)', async () => {
    const found = [{ ...result(6, 'Midnight Mole', 'Browar Trzebnicky', 5), alias_alt: ['Smoky Badger'] }];
    expect(await lookupBid('Smoky Badger - 500 ml bottle', found, 'Browar Trzebnicki', 5)).toBe(6);
  });

  test('an alternative name on a displaced container twin still needs every ABV of its bid (#1128)', async () => {
    const twin = { ...result(2, 'Midnight Mole - 500 ml bottle', 'Browar Trzebnicky', 5), alias_alt: ['Smoky Badger'] };
    const plain = { ...result(1, 'Midnight Mole', 'Browar Trzebnicky', 8), alias_alt: ['Smoky Badger'] };
    expect(await lookupBid('Smoky Badger - 500 ml bottle', [plain, twin], 'Browar Trzebnicki', 5)).toBe(2);
    const twinOtherAbv = { ...result(2, 'Midnight Mole - 500 ml bottle', 'Browar Trzebnicky', 8) };
    expect(await lookupBid('Smoky Badger - 500 ml bottle', [plain, twin, twinOtherAbv], 'Browar Trzebnicki', 5)).toBe('not_found');
  });

  test('an unrelated beer of the card brewery does not hide the identity alias of a container twin', async () => {
    const plainMosaic = result(1, 'Mosaic', 'Other Side Brewing', 5);
    const canMosaic = { ...result(2, 'Mosaic - 500 ml can', 'Other Side Brewing', 5), alias_alt: ['Northstar Mosaic'] };
    const unrelated = result(3, 'Winter Porridge', 'Northstar', 5);
    expect(await lookupBid('Mosaic - 500 ml can', [plainMosaic, canMosaic, unrelated], 'Northstar', 5)).toBe(2);
  });

  test('an identity alias written with a container counts for the same volume only', async () => {
    const collab = { ...result(7, 'Collab X', 'Other Side Brewing', 5), alias_alt: ['Northstar Mosaic - 500 ml can'] };
    expect(await lookupBid('Mosaic - 0,5l', [collab], 'Northstar', 5)).toBe(7);
    expect(await lookupBid('Mosaic - 330 ml can', [collab], 'Northstar', 5)).toBe('not_found');
    const typo = { ...result(6, 'Midnight Mole', 'Browar Trzebnicky', 5), alias_alt: ['Smoky Badger - 500 ml bottle'] };
    expect(await lookupBid('Smoky Badger - 500 ml can', [typo], 'Browar Trzebnicki', 5)).toBe(6);
    expect(await lookupBid('Smoky Badger - 330 ml can', [typo], 'Browar Trzebnicki', 5)).toBe('not_found');
  });

  test('the brewery-typo rescue prefers a twin with a confirmed ABV to a plain entry without one', async () => {
    const found = [
      result(1, 'IPA', 'Browar Trzebnicky', null),
      result(2, 'IPA - 500 ml can', 'Browar Trzebnicky', 5),
    ];
    expect(await lookupBid('IPA - 500 ml can', found, 'Browar Trzebnicki', 5)).toBe(2);
  });

  test('the brewery-typo rescue stays ambiguous when another brewery has the same name', async () => {
    const found = [
      result(1, 'Smoky Badger', 'Browar Trzebnicky', 8),
      result(2, 'Smoky Badger - 500 ml bottle', 'Browar Trzebnicky', 5),
      result(3, 'Smoky Badger', 'Browar Trzebnicka', 7),
    ];
    expect(await lookupBid('Smoky Badger - 500 ml bottle', found, 'Browar Trzebnicki', 5)).toBe('not_found');
  });

  test('an alternative name is refused when its bid also comes back alcohol-free (#1128)', async () => {
    const row = { ...result(6, 'Midnight Mole', 'Browar Trzebnicky', 5), alias_alt: ['Smoky Badger'] };
    const found = [row, { ...row, abv: 0.5 }];
    expect(await lookupBid('Smoky Badger - 500 ml bottle', found, 'Browar Trzebnicki', 5)).toBe('not_found');
  });

  test('a third volume is neither of the two', async () => {
    expect(await lookupBid('Bolke Lager - 500 ml can', [result(1, small.name), result(2, large.name)])).toBe('not_found');
    expect(matchId('Bolke Lager - 500 ml can', [small, large])).toBeNull();
  });

  test('only the same brewery and the same rest of the name make twins', () => {
    const rows = [
      { name: 'Oak Porter - 500 ml can', brewery: 'Goat Patch Brewing' },
      { name: 'Oak Porter', brewery: 'Other Side Brewing' },
      { name: 'Oak Porter 2024', brewery: 'Goat Patch Brewing' },
    ];
    expect(dropContainerTwins(rows, (r) => r.name, (r) => r.brewery)).toEqual(rows);
    expect(dropContainerTwins([], () => '', () => '')).toEqual([]);
    const numbered = [
      { name: 'Oak Porter', brewery: 'Northstar 42' },
      { name: 'Oak Porter - 500 ml can', brewery: 'Northstar 43' },
    ];
    expect(dropContainerTwins(numbered, (r) => r.name, (r) => r.brewery)).toEqual(numbered);
  });
});
