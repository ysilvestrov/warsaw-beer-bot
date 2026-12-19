import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { winetime } from './winetime';

const html = readFileSync(resolve(__dirname, '../../tests/fixtures/winetime.html'), 'utf8');
const CATEGORY_ASSIGNMENT_RE = /window\.initialData\.category\s*=/;

function withoutInitialData(source: string): string {
  expect(source).toMatch(CATEGORY_ASSIGNMENT_RE);
  return source.replace(CATEGORY_ASSIGNMENT_RE, 'window.initialData.disabledCategory =');
}

function withVisibleBrewery(source: string, productKey: string, brewery: string): string {
  const doc = new DOMParser().parseFromString(source, 'text/html');
  const card = doc.querySelector(`[data-productkey="${productKey}"]`)?.closest('a.product-micro');
  if (!card) throw new Error(`Missing WineTime fixture card for product key ${productKey}`);

  const rows = Array.from(card.querySelectorAll('.j-grow-1-xs.j-size-0\\.75-xs'));
  const row = rows[rows.length - 1];
  if (!row) throw new Error(`Missing visible brewery row for product key ${productKey}`);

  row.textContent = brewery;
  return doc.documentElement.outerHTML;
}

function cardDoc(id: number, title: string, manufacturerTitle: string | null, visibleBrewery = manufacturerTitle ?? ''): Document {
  const productJson = JSON.stringify({
    id,
    title,
    manufacturer: manufacturerTitle === null ? null : { title: manufacturerTitle },
  });
  return new DOMParser().parseFromString(
    `
      <a class="product-micro">
        <span data-productkey="${id}"></span>
        <div class="product-micro--title">${title}</div>
        <div class="j-grow-1-xs j-size-0.75-xs">${visibleBrewery}</div>
      </a>
      <script>
        window.initialData = {};
        window.initialData.category = { "products": [${productJson}] };
      </script>
    `,
    'text/html',
  );
}

let cards: ReturnType<typeof winetime.parseCards>;
beforeAll(() => {
  cards = winetime.parseCards(new DOMParser().parseFromString(html, 'text/html'));
});

describe('winetime adapter', () => {
  it('matches WineTime hosts', () => {
    expect(winetime.hostMatch(new URL('https://winetime.com.ua/ua/napoyi-slaboalkogolni/pyvo'))).toBe(true);
    expect(winetime.hostMatch(new URL('https://www.winetime.com.ua/ua/napoyi-slaboalkogolni/pyvo'))).toBe(true);
    expect(winetime.hostMatch(new URL('https://example.com/'))).toBe(false);
  });

  it('parses WineTime product cards from the fixture', () => {
    expect(cards.length).toBeGreaterThan(20);
    for (const card of cards) {
      expect(card.el).toBeInstanceOf(HTMLElement);
      if (card.nonBeer) {
        // #648: `skip` on a non-beer card was dead weight — the overlay checks `nonBeer`
        // first and draws the shop's verdict; a second flag only invited a second answer.
        expect(card.skip).toBeUndefined();
      } else {
        expect(card.name.length).toBeGreaterThan(0);
      }
    }
  });

  it('uses embedded manufacturer metadata for brewery', () => {
    const doc = new DOMParser().parseFromString(withVisibleBrewery(html, '10469', 'Wrong Visible Brewery'), 'text/html');
    const parsed = winetime.parseCards(doc);

    expect(parsed).toContainEqual(
      expect.objectContaining({
        brewery: 'Meteor',
        name: 'Pils',
      }),
    );
  });

  it('cleans Ukrainian category descriptors conservatively', () => {
    expect(cards).toContainEqual(
      expect.objectContaining({
        brewery: 'Underwood Brewery',
        name: 'Ukrainian Tomato Gose',
      }),
    );
  });

  it('keeps packaging words that are part of the product label', () => {
    expect(cards).toContainEqual(
      expect.objectContaining({
        brewery: 'Meteor',
        name: 'IPA CAN',
      }),
    );
  });

  it('marks shared-name non-beer products from published and visible titles', () => {
    const published = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="120"></span>
          <div class="product-micro--title">Fallback beer title</div>
        </a>
        <script>
          window.initialData = {};
          window.initialData.category = {
            "products": [{ "id": 120, "title": "Gift Set", "manufacturer": null }]
          };
        </script>
      `,
      'text/html',
    );
    const visible = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="121"></span>
          <div class="product-micro--title">Gift Set</div>
        </a>
      `,
      'text/html',
    );

    for (const doc of [published, visible]) {
      const cards = winetime.parseCards(doc);
      expect(cards.length).toBeGreaterThan(0);
      expect(cards.every((card) => card.nonBeer)).toBe(true);
    }
  });

  it('removes a repeated trailing brewery from embedded product titles', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="119"></span>
          <div class="product-micro--title">Пиво Varvar Blanche de Blanche Varvar світле фільтроване 0,33 л</div>
          <div class="j-grow-1-xs j-size-0.75-xs">Varvar</div>
        </a>
        <script>
          window.initialData = {};
          window.initialData.category = {
            "products": [{
              "id": 119,
              "title": "Пиво Varvar Blanche de Blanche Varvar світле фільтроване 0,33 л",
              "manufacturer": { "title": "Varvar" }
            }]
          };
        </script>
      `,
      'text/html',
    );

    expect(winetime.parseCards(doc)).toContainEqual(
      expect.objectContaining({
        brewery: 'Varvar',
        name: 'Blanche de Blanche',
      }),
    );
  });

  it('falls back to visible DOM text when embedded product metadata is unavailable', () => {
    const doc = new DOMParser().parseFromString(withoutInitialData(html), 'text/html');
    const parsed = winetime.parseCards(doc);

    expect(parsed.length).toBeGreaterThan(20);
    expect(parsed).toContainEqual(
      expect.objectContaining({
        brewery: 'Meteor',
        name: 'Pils',
      }),
    );
  });

  it('strips an orphaned leading Brewery token left after the brand prefix', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="201"></span>
          <div class="product-micro--title">Пиво ДІДЬКО Brewery Double Trouble</div>
          <div class="j-grow-1-xs j-size-0.75-xs">ДІДЬКО</div>
        </a>
        <script>
          window.initialData = {};
          window.initialData.category = {
            "products": [{
              "id": 201,
              "title": "Пиво ДІДЬКО Brewery Double Trouble",
              "manufacturer": { "title": "ДІДЬКО" }
            }]
          };
        </script>
      `,
      'text/html',
    );
    expect(winetime.parseCards(doc)).toContainEqual(
      expect.objectContaining({ brewery: 'ДІДЬКО', name: 'Double Trouble' }),
    );
  });

  it('strips a leading Brewery token for a Latin brand too', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="202"></span>
          <div class="product-micro--title">Пиво TEN MEN Brewery RUBIS</div>
          <div class="j-grow-1-xs j-size-0.75-xs">TEN MEN</div>
        </a>
        <script>
          window.initialData = {};
          window.initialData.category = {
            "products": [{
              "id": 202,
              "title": "Пиво TEN MEN Brewery RUBIS",
              "manufacturer": { "title": "TEN MEN" }
            }]
          };
        </script>
      `,
      'text/html',
    );
    expect(winetime.parseCards(doc)).toContainEqual(
      expect.objectContaining({ brewery: 'TEN MEN', name: 'RUBIS' }),
    );
  });

  it('does not over-strip a normal name after the brand prefix (FP guard)', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="203"></span>
          <div class="product-micro--title">Пиво Brewdog Punk IPA</div>
          <div class="j-grow-1-xs j-size-0.75-xs">Brewdog</div>
        </a>
        <script>
          window.initialData = {};
          window.initialData.category = {
            "products": [{
              "id": 203,
              "title": "Пиво Brewdog Punk IPA",
              "manufacturer": { "title": "Brewdog" }
            }]
          };
        </script>
      `,
      'text/html',
    );
    expect(winetime.parseCards(doc)).toContainEqual(
      expect.objectContaining({ brewery: 'Brewdog', name: 'Punk IPA' }),
    );
  });

  it('strips the янтарне (amber) descriptor', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="204"></span>
          <div class="product-micro--title">Femme Fatale янтарне</div>
          <div class="j-grow-1-xs j-size-0.75-xs">De Leite</div>
        </a>
      `,
      'text/html',
    );
    expect(winetime.parseCards(doc)).toContainEqual(
      expect.objectContaining({ brewery: 'De Leite', name: 'Femme Fatale' }),
    );
  });

  it('promotes brand to name with empty brewery when remaining title has only generic pale/filtered/pasteurized words (#416)', () => {
    const cases: Array<[number, string, string]> = [
      [301, 'Пиво Blanche de Bruxelles світле 0,5 л', 'Blanche de Bruxelles'],
      [302, 'Пиво Tripel Karmeliet світле фільтроване 0,33 л', 'Tripel Karmeliet'],
      [303, 'Пиво BUD світле 0,5 л', 'BUD'],
      [304, 'Пиво Tripel Karmeliet світле пастеризоване 0,5 л', 'Tripel Karmeliet'],
    ];

    for (const [id, title, brand] of cases) {
      const parsed = winetime.parseCards(cardDoc(id, title, brand));
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toEqual(expect.objectContaining({ brewery: '', name: brand }));
    }
  });

  it('promotes visible brand to name without embedded category metadata (#416)', () => {
    const doc = new DOMParser().parseFromString(
      `
        <a class="product-micro">
          <span data-productkey="305"></span>
          <div class="product-micro--title">Пиво Blanche de Bruxelles світле 0,5 л</div>
          <div class="j-grow-1-xs j-size-0.75-xs">Blanche de Bruxelles</div>
        </a>
      `,
      'text/html',
    );

    const parsed = winetime.parseCards(doc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual(expect.objectContaining({ brewery: '', name: 'Blanche de Bruxelles' }));
  });

  it('fixes Pilsner Urquell (13) and Corona Extra (3089) in the WineTime fixture without emptying brewery on the other 27 beer cards (#416)', () => {
    const byKey = new Map(
      cards.map((card) => [card.el.querySelector<HTMLElement>('[data-productkey]')?.dataset.productkey ?? '', card]),
    );

    expect(byKey.get('13')).toEqual(expect.objectContaining({ brewery: '', name: 'Pilsner Urquell' }));
    expect(byKey.get('3089')).toEqual(expect.objectContaining({ brewery: '', name: 'Corona Extra' }));

    const otherBeers = Array.from(byKey.entries())
      .filter(([key, card]) => key !== '13' && key !== '3089' && !card.nonBeer)
      .map(([, card]) => card);

    expect(otherBeers).toHaveLength(27);
    expect(otherBeers.every((card) => card.brewery.length > 0 && card.name !== 'світле')).toBe(true);
  });

  it('does not promote brand when remaining title has non-alcoholic, dark, amber, or unfiltered words (FP guard, #416)', () => {
    const guards: Array<[number, string, string, string]> = [
      [306, 'Пиво Stella Artois безалкогольне 0,5 л', 'Stella Artois', 'безалкогольне'],
      [307, 'Пиво Guinness темне 0,44 л', 'Guinness', 'темне'],
      [308, 'Пиво Kozel напівтемне 0,5 л', 'Kozel', 'напівтемне'],
      [309, 'Пиво De Leite янтарне 0,33 л', 'De Leite', 'янтарне'],
      [310, 'Пиво Weihenstephaner нефільтроване 0,5 л', 'Weihenstephaner', 'нефільтроване'],
      [311, 'Пиво Weihenstephaner світле нефільтроване 0,5 л', 'Weihenstephaner', 'світле'],
    ];

    for (const [id, title, brewery, expectedName] of guards) {
      const parsed = winetime.parseCards(cardDoc(id, title, brewery));
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toEqual(expect.objectContaining({ brewery, name: expectedName }));
    }
  });

  it('keeps style word when brewery is empty (boundary, #416)', () => {
    const parsed = winetime.parseCards(cardDoc(312, 'світле', null, ''));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual(expect.objectContaining({ brewery: '', name: 'світле' }));
  });

  it('does not define waitForGrid because WineTime renders cards in SSR HTML', () => {
    expect(winetime.waitForGrid).toBeUndefined();
  });
});

