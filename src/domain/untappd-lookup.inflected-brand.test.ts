import { lookupBeer, isInflectedBrandForm } from './untappd-lookup';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

// #1225: the input name opens with an inflected (adjectival) form of the brewery's own name
// ('Kamienne' for 'Kamienna'); Untappd lists the beer without that word. Every test answers every
// query with the same fixed candidates, so the outcome depends on matching alone.
function fixedSearch(results: SearchResult[]): BeerSearch {
  return { search: async () => results };
}

function cand(bid: number, beer_name: string, brewery_name: string, abv: number | null): SearchResult {
  return { bid, beer_name, brewery_name, style: 'IPA - New England / Hazy', abv, global_rating: 3.6 };
}

// The live #1225 answer (spec П2): the only hit for 'Kamienna Kamienne NEIPA'.
const KAMIENNA_NEIPA = cand(6718431, 'NEIPA', 'Browar Kamienna', 5.6);

describe('#1225 inflected brewery form opening the name', () => {
  test('rescues the live row 71128 on the live answer', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6718431 } });
  });

  test('refuses when the ABV is outside tolerance', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA 15°', abv: 6.5, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });

  test('refuses when the ABV is unknown: the extra identity "neipa 15" is restored and not equal to "neipa"', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA 15°', search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });

  test('refuses for a foreign brewery: the word is not a form of its name', async () => {
    const out = await lookupBeer({ brewery: 'Kowalski Brewery', name: 'Kamienne NEIPA 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });

  test('the exact brewery token keeps matching as before', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamienna NEIPA 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 6718431 } });
  });

  test('an ending outside the inflection list adds no target', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamiennik NEIPA 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });

  test('a four-letter brewery token adds no target', async () => {
    const out = await lookupBeer({
      brewery: 'Browar Lwow', name: 'Lwowe NEIPA', abv: 5.6,
      search: fixedSearch([cand(501, 'NEIPA', 'Browar Lwow', 5.6)]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('the form in a later position adds no target', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'NEIPA Kamienne 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });

  test('the extra target does not make the name itself count as restored (alias match kept as on main)', async () => {
    const aliasHit: SearchResult = { ...cand(1, 'Foo Bar', 'Browar Kamienna', 7.0), alias_alt: ['Kamienna Kamienne NEIPA 15°'] };
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA 15°', abv: 5.6, search: fixedSearch([aliasHit]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 1 } });
  });

  test('a relaxed-brewery hit on the stripped style word needs ABV agreement', async () => {
    const out = await lookupBeer({
      brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA', abv: 5.6,
      search: fixedSearch([cand(701, 'NEIPA', 'Warsaw Kamienna', 7.0)]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('a candidate-native brewery alias does not match the stripped reading without input ABV', async () => {
    const out = await lookupBeer({
      brewery: 'Kamienna Brewery', name: 'Kamienne NEIPA 15°',
      search: fixedSearch([{ ...cand(702, 'NEIPA', 'Zupełnie Inny Browar', 5.6), brewery_alias: ['Kamienna'] }]),
    });
    expect(out.kind).toBe('not_found');
  });

  test('a collab side opening with the form adds no target', async () => {
    const out = await lookupBeer({ brewery: 'Kamienna Brewery', name: 'Hopito x Kamienne NEIPA 15°', abv: 5.6, search: fixedSearch([KAMIENNA_NEIPA]) });
    expect(out.kind).toBe('not_found');
  });
});

// Spec П7: pairs where stripping the form from both sides lost correct matches. The extra target only adds,
// so each keeps exactly the outcome of main.
describe('#1225 existing matches are unchanged (spec П7)', () => {
  const karlovacko = cand(601, 'Karlovačko', 'Karlovačka Pivovara', 5.0);
  test.each(['Karlovačko Svijetlo', 'Karlovačko Lager', 'Karlovačko Lager 12°', 'Karlovačko'])('Karlovačka / %s -> Karlovačko', async (name) => {
    const out = await lookupBeer({ brewery: 'Karlovačka pivovara', name, abv: 5.0, search: fixedSearch([karlovacko]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 601 } });
  });

  const grodziskie = cand(602, 'Grodziskie', 'Browar Grodzisk', 3.1);
  test.each(['Grodziskie Piwo', 'Grodziskie Klasyczne'])('Grodzisk / %s -> Grodziskie', async (name) => {
    const out = await lookupBeer({ brewery: 'Browar Grodzisk', name, abv: 3.1, search: fixedSearch([grodziskie]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 602 } });
  });

  test('Otwock / Otwockie Pils -> Otwockie', async () => {
    const out = await lookupBeer({ brewery: 'Browar Otwock', name: 'Otwockie Pils', abv: 5.0, search: fixedSearch([cand(603, 'Otwockie', 'Browar Otwock', 5.0)]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 603 } });
  });

  const jasne = cand(604, 'Jasne', 'Mazurski Browar', 5.0);
  const mazurskieJasne = cand(605, 'Mazurskie Jasne', 'Mazurski Browar', 5.6);
  test('Mazurski / Jasne -> Jasne beside Mazurskie Jasne', async () => {
    const out = await lookupBeer({ brewery: 'Mazurski Browar', name: 'Jasne', abv: 5.0, search: fixedSearch([jasne, mazurskieJasne]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 604 } });
  });
  test.each([5.6, null])('Mazurski / Mazurskie Jasne (ABV %s) -> Mazurskie Jasne beside Jasne', async (abv) => {
    const out = await lookupBeer({ brewery: 'Mazurski Browar', name: 'Mazurskie Jasne', abv, search: fixedSearch([jasne, mazurskieJasne]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 605 } });
  });
  test('Mazurski / Mazurskie Jasne without ABV -> Jasne when it is the only hit', async () => {
    const out = await lookupBeer({ brewery: 'Mazurski Browar', name: 'Mazurskie Jasne', search: fixedSearch([jasne]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 604 } });
  });

  const zniwiarz = cand(606, 'Żniwiarz', 'Stara Szkoła', 8.0);
  const staryZniwiarz = cand(607, 'Stary Żniwiarz', 'Stara Szkoła', 5.0);
  test.each([8.0, null])('Stara Szkoła / Żniwiarz (ABV %s) -> Żniwiarz beside Stary Żniwiarz', async (abv) => {
    const out = await lookupBeer({ brewery: 'Stara Szkoła', name: 'Żniwiarz', abv, search: fixedSearch([zniwiarz, staryZniwiarz]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 606 } });
  });
  test.each([5.0, null])('Stara Szkoła / Stary Żniwiarz (ABV %s) -> Stary Żniwiarz beside Żniwiarz', async (abv) => {
    const out = await lookupBeer({ brewery: 'Stara Szkoła', name: 'Stary Żniwiarz', abv, search: fixedSearch([zniwiarz, staryZniwiarz]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 607 } });
  });
  test.each([8.0, null])('Stara Szkoła / Stary Żniwiarz (ABV %s) -> Żniwiarz when it is the only hit', async (abv) => {
    const out = await lookupBeer({ brewery: 'Stara Szkoła', name: 'Stary Żniwiarz', abv, search: fixedSearch([zniwiarz]) });
    expect(out).toMatchObject({ kind: 'matched', result: { bid: 606 } });
  });
});

describe('#1225 isInflectedBrandForm', () => {
  test.each([
    ['kamienne', 'kamienna'],
    ['kamienny', 'kamienna'],
    ['grodziskie', 'grodzisk'],
    ['mazurskie', 'mazurski'],
    ['karlovacko', 'karlovacka'],
    ['kamiennej', 'kamienna'],
  ])('%s is a form of %s', (token, brand) => {
    expect(isInflectedBrandForm(token, brand)).toBe(true);
  });

  test.each([
    ['kamienna', 'kamienna'], // equal: stripBreweryFromName owns it
    ['lwowe', 'lwow'], // brewery token shorter than 5 letters
    ['kamie', 'kamienna'], // stem lacks more than the last brewery letter
    ['kamiennik', 'kamienna'], // name ending outside the list
    ['kamiennes', 'kamienna'], // name ending outside the list
    ['kamienne', 'kamiennu'], // brewery ending outside the list
    ['kamienne neipa', 'kamienna'], // a token never holds a space
    ['abc1e', 'abc1a'], // a digit is not a letter: four letters each
    ['abcdx', 'abcdy'], // stem of 4, but the name ending x is outside the list
  ])('%s is not a form of %s', (token, brand) => {
    expect(isInflectedBrandForm(token, brand)).toBe(false);
  });
});
