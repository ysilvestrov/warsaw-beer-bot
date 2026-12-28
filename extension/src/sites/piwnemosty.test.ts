import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { piwnemosty } from './piwnemosty';

const html = readFileSync(resolve(__dirname, '../../tests/fixtures/piwnemosty.html'), 'utf8');
const nonBeerHtml = readFileSync(resolve(__dirname, '../../tests/fixtures/piwnemosty.nonbeer.html'), 'utf8');
const VIEW_ITEM_LIST_RE = /gtag\("event", "view_item_list", /;

function withoutItemMetadata(source: string): string {
  expect(source).toMatch(VIEW_ITEM_LIST_RE);
  return source.replace(VIEW_ITEM_LIST_RE, 'gtag("event", "disabled_item_list", ');
}

function withVisibleTitle(source: string, productId: string, title: string): string {
  const doc = new DOMParser().parseFromString(source, 'text/html');
  const card = doc.querySelector(`.product[data-product_id="${productId}"]`);
  if (!card) throw new Error(`Missing Piwne Mosty fixture card for product ${productId}`);

  const link = card.querySelector('.product__name');
  if (!link) throw new Error(`Missing Piwne Mosty title link for product ${productId}`);
  link.textContent = title;
  link.setAttribute('title', title);
  return doc.documentElement.outerHTML;
}

function productHtml({
  id,
  title,
  brand,
}: {
  id: string;
  title: string;
  brand: string;
}): string {
  return `
    <div id="search" class="products">
      <div class="product" data-product_id="${id}">
        <a class="product__name" title="${title}">${title}</a>
      </div>
    </div>
    <script>
      gtag("event", "view_item_list", {
        "items": [
          {
            "item_id": "${id}",
            "item_name": "${title}",
            "item_brand": "${brand}",
            "item_category": "Piwo"
          }
        ]
      });
    </script>
  `;
}

let cards: ReturnType<typeof piwnemosty.parseCards>;
beforeAll(() => {
  cards = piwnemosty.parseCards(new DOMParser().parseFromString(html, 'text/html'));
});

describe('piwnemosty adapter', () => {
  it.each(['', ', "item_category": "  ", "item_category2": ""'])(
    'keeps identity-only analytics metadata silent until a beer category is published (%s)',
    (categories) => {
      const source = productHtml({ id: '623', title: 'PINTA: Hazy Morning', brand: 'PINTA' })
        .replace(',\n            "item_category": "Piwo"', categories);
      const doc = new DOMParser().parseFromString(source, 'text/html');
      expect(piwnemosty.parseCards(doc)).toEqual([]);

      const beerSource = productHtml({ id: '623', title: 'PINTA: Hazy Morning', brand: 'PINTA' })
        .replace('"item_category": "Piwo"', '"item_category": "Piwo kraftowe"');
      const beerDoc = new DOMParser().parseFromString(beerSource, 'text/html');
      expect(piwnemosty.parseCards(beerDoc)).toEqual([
        { el: beerDoc.querySelector('.product'), brewery: 'PINTA', name: 'Hazy Morning' },
      ]);
    },
  );

  it.each(['Chipsy', 'Gift set'])('keeps the local non-beer title rule affirmative without categories: %s', (title) => {
    const source = productHtml({ id: '623', title, brand: 'PINTA' })
      .replace(',\n            "item_category": "Piwo"', '');
    const doc = new DOMParser().parseFromString(source, 'text/html');
    expect(piwnemosty.parseCards(doc)).toEqual([
      { el: doc.querySelector('.product'), brewery: '', name: '', nonBeer: true },
    ]);
  });

  it('marks an accessory subcategory even when its parent category says beer', () => {
    const source = productHtml({ id: '623', title: 'PINTA: Hazy Morning', brand: 'PINTA' })
      .replace('"item_category": "Piwo"', '"item_category": "Piwo", "item_category2": "Akcesoria"');
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([
      { el: doc.querySelector('.product'), brewery: '', name: '', nonBeer: true },
    ]);
  });

  it.each(['item_category3', 'item_category4', 'item_category5'])(
    'marks an accessory in %s even when its parent category says beer',
    (categoryField) => {
      const source = productHtml({ id: '623', title: 'PINTA: Hazy Morning', brand: 'PINTA' })
        .replace('"item_category": "Piwo"', `"item_category": "Piwo", "${categoryField}": "Akcesoria"`);
      const doc = new DOMParser().parseFromString(source, 'text/html');

      expect(piwnemosty.parseCards(doc)).toEqual([
        { el: doc.querySelector('.product'), brewery: '', name: '', nonBeer: true },
      ]);
    },
  );

  it('matches Piwne Mosty hosts', () => {
    expect(piwnemosty.hostMatch(new URL('https://piwnemosty.pl/pol_m_PIWO-KRAFTOWE-100.html'))).toBe(true);
    expect(piwnemosty.hostMatch(new URL('https://www.piwnemosty.pl/pol_m_PIWO-KRAFTOWE-100.html'))).toBe(true);
    expect(piwnemosty.hostMatch(new URL('https://example.com/'))).toBe(false);
  });

  it('parses beer cards from the fixture', () => {
    expect(cards).toHaveLength(24);
    expect(cards[0]).toMatchObject({
      brewery: 'Browar Magic Road',
      name: 'Szpont',
    });
    expect(cards[cards.length - 1]).toMatchObject({
      brewery: 'Browar Funky Fluid',
      name: 'Funky On Tour Islay',
    });
  });

  it('uses embedded item metadata for brewery and title', () => {
    const doc = new DOMParser().parseFromString(withVisibleTitle(html, '12051', 'Wrong Visible Brewery: Wrong Beer'), 'text/html');
    const parsed = piwnemosty.parseCards(doc);

    expect(parsed[0]).toMatchObject({
      brewery: 'Browar Magic Road',
      name: 'Szpont',
    });
  });

  it('falls back to visible DOM title when embedded item metadata is unavailable', () => {
    const doc = new DOMParser().parseFromString(withoutItemMetadata(html), 'text/html');
    const parsed = piwnemosty.parseCards(doc);

    expect(parsed).toHaveLength(24);
    expect(parsed[0]).toMatchObject({
      brewery: 'Magic Road',
      name: 'Szpont',
    });
  });

  it('keeps collaborator brewery in the beer name after the primary brewery prefix', () => {
    expect(cards).toContainEqual(
      expect.objectContaining({
        brewery: 'Browar Magic Road',
        name: 'x Upside Down: Road to Upside',
      }),
    );
  });

  it('skips cards that only contain out-of-stock placeholders', () => {
    const doc = new DOMParser().parseFromString(
      productHtml({
        id: '31622',
        title: 'Wypite',
        brand: 'Chwilowy Brak:( Brewery',
      }),
      'text/html',
    );

    expect(piwnemosty.parseCards(doc)).toEqual([]);
  });

  it('strips out-of-stock placeholders while keeping the real beer title', () => {
    const doc = new DOMParser().parseFromString(
      productHtml({
        id: '30931',
        title: 'Guinness Chwilowy brak:(',
        brand: '-',
      }),
      'text/html',
    );

    expect(piwnemosty.parseCards(doc)).toEqual([
      expect.objectContaining({
        brewery: '',
        name: 'Guinness',
      }),
    ]);
  });

  it('strips multiple out-of-stock placeholders from a real beer title', () => {
    const doc = new DOMParser().parseFromString(
      productHtml({
        id: '30933',
        title: 'Guinness Chwilowy brak:( Wypite',
        brand: '-',
      }),
      'text/html',
    );

    expect(piwnemosty.parseCards(doc)).toEqual([
      expect.objectContaining({
        brewery: '',
        name: 'Guinness',
      }),
    ]);
  });

  it('keeps an exact Brewery brand when it did not come from an out-of-stock placeholder', () => {
    const doc = new DOMParser().parseFromString(
      productHtml({
        id: '30934',
        title: 'Brewery: House Lager',
        brand: 'Brewery',
      }),
      'text/html',
    );

    expect(piwnemosty.parseCards(doc)).toEqual([
      expect.objectContaining({
        brewery: 'Brewery',
        name: 'House Lager',
      }),
    ]);
  });

  it('keeps valid titles that only contain one out-of-stock marker word', () => {
    const doc = new DOMParser().parseFromString(
      productHtml({
        id: '30932',
        title: 'Chwilowy Porter: Brak Point',
        brand: 'Browar Chwilowy',
      }),
      'text/html',
    );

    expect(piwnemosty.parseCards(doc)).toEqual([
      expect.objectContaining({
        brewery: 'Browar Chwilowy',
        name: 'Porter: Brak Point',
      }),
    ]);
  });

  it('treats the issue-listed snack and merch categories as whole non-beer pages', () => {
    expect(piwnemosty.isNonBeerPage?.(new URL('https://www.piwnemosty.pl/pol_m_PRZEKASKI-160.html'))).toBe(true);
    expect(piwnemosty.isNonBeerPage?.(new URL('https://www.piwnemosty.pl/pol_m_PRZEKASKI_Chipsy-161.html'))).toBe(true);
    expect(piwnemosty.isNonBeerPage?.(new URL('https://www.piwnemosty.pl/pol_m_SZKLO-I-MERCH-167.html'))).toBe(true);
    expect(piwnemosty.isNonBeerPage?.(new URL('https://www.piwnemosty.pl/pol_m_SZKLO-I-MERCH_Bony-podarunkowe-293.html'))).toBe(true);
    expect(piwnemosty.isNonBeerPage?.(new URL('https://www.piwnemosty.pl/pol_m_PIWO-KRAFTOWE-100.html'))).toBe(false);
  });

  it('parses beer in kategoria tymczasowa when packaging suffix is present (#848)', () => {
    const source = productHtml({
      id: '12459',
      title: 'PINTA Barrel Brewing: Grove - butelka 375 ml',
      brand: 'Browar PINTA Barrel Brewing',
    }).replace('"item_category": "Piwo"', '"item_category": "kategoria tymczasowa"');
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([
      {
        el: doc.querySelector('.product'),
        brewery: 'Browar PINTA Barrel Brewing',
        name: 'Grove',
      },
    ]);
  });

  it('parses beer in kategoria tymczasowa with can packaging suffix', () => {
    const source = productHtml({
      id: '12460',
      title: 'Moon Lark: Snap - puszka 500 ml',
      brand: 'Browar Moon Lark',
    }).replace('"item_category": "Piwo"', '"item_category": "kategoria tymczasowa"');
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([
      {
        el: doc.querySelector('.product'),
        brewery: 'Browar Moon Lark',
        name: 'Snap',
      },
    ]);
  });

  it('skips item in kategoria tymczasowa without packaging suffix as unknown (#848)', () => {
    const source = productHtml({
      id: '12461',
      title: 'PINTA Barrel Brewing: Grove',
      brand: 'Browar PINTA Barrel Brewing',
    }).replace('"item_category": "Piwo"', '"item_category": "kategoria tymczasowa"');
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([]);
  });

  it('still marks non-beer title in kategoria tymczasowa as non-beer', () => {
    const source = productHtml({
      id: '9231',
      title: 'Beer Geek Madness: Plecak festiwalowy 2025',
      brand: 'Beer Geek Madness',
    }).replace('"item_category": "Piwo"', '"item_category": "kategoria tymczasowa"');
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([
      { el: doc.querySelector('.product'), brewery: '', name: '', nonBeer: true },
    ]);
  });

  it.each([
    ['Piwo kraftowe', 'Nepo Brewing: Clara - 500 ml can', 'Clara'],
    ['Piwo kraftowe', 'Nepo Brewing: Clara - 330 ml bottle', 'Clara'],
    ['temporary category', 'Nepo Brewing: Clara - 500 ml can', 'Clara'],
  ])('parses an English listing in %s: %s (#1164)', (category, title, name) => {
    const source = productHtml({ id: '12470', title, brand: 'Nepo Brewing' })
      .replace('"item_category": "Piwo"', `"item_category": "${category}"`);
    const doc = new DOMParser().parseFromString(source, 'text/html');

    expect(piwnemosty.parseCards(doc)).toEqual([
      { el: doc.querySelector('.product'), brewery: 'Nepo Brewing', name },
    ]);
  });

  it('strips the English packaging from the visible title without metadata', () => {
    const doc = new DOMParser().parseFromString(
      '<div id="search"><div class="product" data-product_id="1"><a class="product__name">Nepo Brewing: Clara - 500 ml can</a></div></div>',
      'text/html',
    );
    expect(piwnemosty.parseCards(doc)).toEqual([
      { el: doc.querySelector('.product'), brewery: 'Nepo Brewing', name: 'Clara' },
    ]);
  });

  it('skips a snack in the English temporary category without calling it beer', () => {
    const source = productHtml({ id: '12471', title: 'Salysol: Salted peanuts - 150g can', brand: 'Salysol' })
      .replace('"item_category": "Piwo"', '"item_category": "temporary category"');
    expect(piwnemosty.parseCards(new DOMParser().parseFromString(source, 'text/html'))).toEqual([]);
  });

  it.each([
    ['https://piwnemosty.pl/eng_m_FOOD-SNACKS-160.html', true],
    ['https://piwnemosty.pl/eng_m_FOOD-SNACKS_Chips-161.html', true],
    ['https://piwnemosty.pl/eng_m_MERCHANDISE-167.html', true],
    ['https://piwnemosty.pl/eng_m_CRAFT-BEER-100.html', false],
  ])('English section %s is a non-beer page: %s', (url, expected) => {
    expect(piwnemosty.isNonBeerPage?.(new URL(url))).toBe(expected);
  });

  it('returns confirmed non-beer products from the non-beer fixture', () => {
    const doc = new DOMParser().parseFromString(nonBeerHtml, 'text/html');
    const cards = piwnemosty.parseCards(doc);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.every((card) => card.nonBeer)).toBe(true);
  });
});
