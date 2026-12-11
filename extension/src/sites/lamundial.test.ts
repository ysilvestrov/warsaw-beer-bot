import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lamundial } from './lamundial';

const fixture = (name: string) => readFileSync(resolve(__dirname, `../../tests/fixtures/${name}`), 'utf8');

interface CardOpts {
  /** Product permalink; defaults to a catalog URL built from `slug`. */
  href?: string;
  slug?: string;
  /** `[slug, label]` pairs rendered as `/product-category/cervecera/<slug>/` links. */
  cerveceras?: Array<[string, string]>;
  /** Extra category hrefs (country, style, packs, …). */
  categoryHrefs?: string[];
  classes?: string;
  /** `«…»` content of the add-to-cart button; `null` renders no button. */
  successTitle?: string | null;
  /** `title` attribute of the headline link; `null` omits it. */
  headlineTitle?: string | null;
  /** Visible headline text; defaults to the title. */
  visible?: string;
}

function card(title: string, opts: CardOpts = {}): string {
  const slug = opts.slug ?? 'some-beer';
  const urlBrewery = opts.cerveceras?.[0]?.[0] ?? 'brewery';
  const href = opts.href ?? `https://lamundial.es/tienda-online-cerveza/cervecera/${urlBrewery}/${slug}/`;
  const cats = [
    ...(opts.cerveceras ?? []).map(
      ([s, label]) => `<a href="https://lamundial.es/product-category/cervecera/${s}/" class="btArticleCategory ${s}">${label}</a>`,
    ),
    ...(opts.categoryHrefs ?? []).map((h) => `<a href="${h}" class="btArticleCategory">Cat</a>`),
  ].join('');
  const headlineTitle = opts.headlineTitle === undefined ? title : opts.headlineTitle;
  const titleAttr = headlineTitle === null ? '' : ` title="${headlineTitle}"`;
  const successTitle = opts.successTitle === undefined ? title : opts.successTitle;
  const button = successTitle === null
    ? ''
    : `<a href="?add-to-cart=1" class="button product_type_simple add_to_cart_button ajax_add_to_cart" data-success_message="«${successTitle}» se ha añadido a tu carrito">Añadir al carrito</a>`;
  return `
    <li class="product type-product instock ${opts.classes ?? ''}"><div class="btWooShopLoopItemInner">
      <div class="bt_bb_image"><a href="${href}" title="IMG_1234"><img src="x.jpeg" alt=""></a></div>
      <header class="bt_bb_headline"><h2 class="bt_bb_headline_tag">
        <span class="bt_bb_headline_superheadline"><span class="btArticleCategories">${cats}</span></span>
        <span class="bt_bb_headline_content"><span><a href="${href}"${titleAttr}>${opts.visible ?? title}</a></span></span>
      </h2></header>
      ${button}
    </div></li>`;
}

function parse(...cards: string[]) {
  const doc = new DOMParser().parseFromString(`<ul class="products">${cards.join('')}</ul>`, 'text/html');
  return lamundial.parseCards(doc).map(({ el: _el, ...rest }) => rest);
}

const UNPARSED = (rawTitle: string) => ({ brewery: '', name: rawTitle, skip: true, skipReason: 'unparsed' });

describe('lamundial adapter: host and pages', () => {
  it('matches the shop host and its subdomains only', () => {
    expect(lamundial.hostMatch(new URL('https://lamundial.es/tienda-online-cerveza/'))).toBe(true);
    expect(lamundial.hostMatch(new URL('https://www.lamundial.es/'))).toBe(true);
    expect(lamundial.hostMatch(new URL('https://notlamundial.es/'))).toBe(false);
    expect(lamundial.hostMatch(new URL('https://lamundial.es.example.com/'))).toBe(false);
  });

  it('skips whole wine, tasting, landing, cart and account pages', () => {
    for (const path of [
      '/vinos-naturales/',
      '/product-category/vinos-naturales/',
      '/product-category/vino-ancestral/',
      '/catas-y-eventos-cerveza-artesana/',
      '/product-category/catas-y-eventos/',
      '/club-cerveza-artesana/',
      '/regala-cerveza-artesana/',
      '/pack-cervezas-artesanas/',
      '/tienda-online-cerveza/checkout/',
      '/checkout',
      '/carrito/',
      '/mi-cuenta-2/',
      '/my-account/orders/',
    ]) {
      expect(lamundial.isNonBeerPage?.(new URL(`https://lamundial.es${path}`))).toBe(true);
    }
  });

  it('keeps beer listings, and the pack and gift-card categories that need a per-card ✕', () => {
    for (const path of [
      '/',
      '/tienda-online-cerveza/',
      '/tienda-online-cerveza/page/2/',
      '/tienda-online-cerveza/cervecera/soma/soma-c-messorem-hyperfocus-tipa/',
      '/product-category/cervecera/soma/',
      '/product-category/packs/',
      '/product-category/regalos/',
      '/checkouts-of-the-week/',
    ]) {
      expect(lamundial.isNonBeerPage?.(new URL(`https://lamundial.es${path}`))).toBe(false);
    }
  });
});

describe('lamundial adapter: live fixtures', () => {
  it('parses the first catalog page exactly', () => {
    const doc = new DOMParser().parseFromString(fixture('lamundial.html'), 'text/html');
    const cards = lamundial.parseCards(doc);
    expect(cards.map(({ el: _el, ...rest }) => rest)).toEqual([
      { brewery: 'SOMA', name: 'HYPERFOCUS', style: 'TIPA' },
      { brewery: 'FRAUGRUBER', name: 'INVISIBLE NARRATIVES', style: 'DDH IPA' },
      { brewery: 'FRAUGRUBER', name: 'SPACE GRAS', style: 'DDH HAZY IPA' },
      { brewery: 'PINTA', name: 'SEE YOU ON THE FLIPSIDE', style: 'NZ IPA' },
      { brewery: 'SUDDEN DEATH', name: 'EXTRA PREMIUM', style: 'HAZY IPA' },
      { brewery: 'SUDDEN DEATH', name: 'HYPER', style: 'HAZY IPA' },
      { brewery: 'ARPUS', name: 'DDH CASCADE X CENTENNIAL X NELSON X RIWAKA', style: 'WEST COAST DIPA' },
      UNPARSED('ARPUS – TDH CRYO CITRA X RIWAKA X SUPERDELIC X NELSON SAUVIN X HYPERBOOST STRATA - HAZY DIPA'),
      { brewery: 'Ārpus Brewing Co.', name: 'Alus Ārpus TDH Cryo Mosaic X Nectaron X Krush IPA', style: 'HAZY IPA' },
    ]);
  });

  it('marks every real pack and gift card as non-beer without a skip flag', () => {
    const doc = new DOMParser().parseFromString(fixture('lamundial.nonbeer.html'), 'text/html');
    expect(lamundial.parseCards(doc).map(({ el: _el, ...rest }) => rest)).toEqual(
      Array.from({ length: 7 }, () => ({ brewery: '', name: '', nonBeer: true })),
    );
  });
});

describe('lamundial adapter: title shapes', () => {
  it('reads 2-segment titles that name a brewery category as Brewery – Name', () => {
    expect(parse(
      card('THE KERNEL – EXPORT INDIA PORTER', { cerveceras: [['the-kernel', 'The Kernel']] }),
      card('ANSPACH & HOBDAY – THE ORDINARY BITTER', { cerveceras: [['anspach-hobday', 'Anspach &amp; Hobday']] }),
      card('OSO BREW CO. – MESA', { cerveceras: [['oso-brew', 'Oso Brew']] }),
      card('GARAGE – SOUP'),
    )).toEqual([
      { brewery: 'THE KERNEL', name: 'EXPORT INDIA PORTER' },
      { brewery: 'ANSPACH & HOBDAY', name: 'THE ORDINARY BITTER' },
      { brewery: 'OSO BREW CO.', name: 'MESA' },
      { brewery: 'GARAGE', name: 'SOUP' },
    ]);
  });

  it('reads other 2-segment titles as FullName – Style under the canonical brewery category', () => {
    expect(parse(
      card('TRAPPISTES ROCHEFORT 10 – Belgian Quadrupel', { cerveceras: [['trappistes-rochefort', 'Trappistes Rochefort']] }),
      card('TRAPPISTES ROCHEFORT  8 – Belgian Strong Dark Ale', { cerveceras: [['trappistes-rochefort', 'Trappistes Rochefort']] }),
      card('OUDE MÛRE TILQUIN À L’ANCIENNE (2020-2021) – FRUIT LAMBIC', { cerveceras: [['tilquin', 'Tilquin']] }),
    )).toEqual([
      { brewery: 'Abbaye Notre-Dame de Saint-Rémy', name: 'TRAPPISTES ROCHEFORT 10', style: 'Belgian Quadrupel' },
      { brewery: 'Abbaye Notre-Dame de Saint-Rémy', name: 'TRAPPISTES ROCHEFORT 8', style: 'Belgian Strong Dark Ale' },
      { brewery: 'Gueuzerie Tilquin', name: 'OUDE MÛRE TILQUIN À L’ANCIENNE (2020-2021)', style: 'FRUIT LAMBIC' },
    ]);
  });

  it('takes the primary brewery from the product URL, not from the alphabetical category order', () => {
    expect(parse(card('FULL NAME – IPA', {
      href: 'https://lamundial.es/tienda-online-cerveza/cervecera/soma/full-name-ipa/',
      cerveceras: [['messorem', 'Messorem'], ['soma', 'SOMA']],
    }))).toEqual([{ brewery: 'soma', name: 'FULL NAME', style: 'IPA' }]);
  });

  it('does not guess the alphabetically first brewery for multi-brewery /pais/ or unmatched URLs', () => {
    const collabHref = 'https://lamundial.es/tienda-online-cerveza/pais/espana/full-name-ipa/';
    const cerveceras: Array<[string, string]> = [['messorem', 'Messorem'], ['soma', 'SOMA']];
    expect(parse(
      card('FULL NAME – IPA', { href: collabHref, cerveceras }),
      card('FULL NAME – IPA', {
        href: 'https://lamundial.es/tienda-online-cerveza/cervecera/other/full-name-ipa/',
        cerveceras,
      }),
      card('SUPER BIER', { href: collabHref, cerveceras }),
      card('SOMA c/ MESSOREM – HYPERFOCUS – TIPA', { href: collabHref, cerveceras }),
      card('SOMA c/ MESSOREM – HYPERFOCUS', { href: collabHref, cerveceras }),
      card('ALGO – Lambic', {
        href: 'https://lamundial.es/tienda-online-cerveza/pais/belgica/cantillon-algo-lambic/',
        cerveceras: [['cantillon', 'Cantillon']],
      }),
    )).toEqual([
      UNPARSED('FULL NAME – IPA'),
      UNPARSED('FULL NAME – IPA'),
      UNPARSED('SUPER BIER'),
      { brewery: 'SOMA', name: 'HYPERFOCUS', style: 'TIPA' },
      { brewery: 'SOMA', name: 'HYPERFOCUS' },
      { brewery: 'cantillon', name: 'ALGO', style: 'Lambic' },
    ]);
  });

  it('ignores browser-translated category labels for canonical and non-canonical breweries alike', () => {
    expect(parse(
      card('THE KERNEL – EXPORT INDIA PORTER', { cerveceras: [['the-kernel', 'El Núcleo']] }),
      card('HIGHWAY DREAMS – IPA', { cerveceras: [['rio-azul', 'Blue River']] }),
      card('ALGO – IPA', { cerveceras: [['dos-pajaros', 'Two Birds']] }),
      card('CANTILLON Gueuze', { cerveceras: [['cantillon', 'Кантійон']] }),
    )).toEqual([
      { brewery: 'THE KERNEL', name: 'EXPORT INDIA PORTER' },
      { brewery: 'RIOAZUL', name: 'HIGHWAY DREAMS', style: 'IPA' },
      { brewery: 'dos pajaros', name: 'ALGO', style: 'IPA' },
      { brewery: 'cantillon', name: 'Gueuze' },
    ]);
  });

  it('reads 1-segment titles under the brewery category, dropping a leading brewery name even across accents', () => {
    expect(parse(
      card('CANTILLON Gueuze', { cerveceras: [['cantillon', 'Cantillon']] }),
      card('DOS PAJAROS Algo', { cerveceras: [['dos-pajaros', 'Dos Pájaros']] }),
      card('Ri\u0301o Azul Lager', { cerveceras: [['rio-azul', 'Rio Azul']] }),
      card('Cantillon', { cerveceras: [['cantillon', 'Cantillon']] }),
      card('Cantillon 75cl', { cerveceras: [['cantillon', 'Cantillon']] }),
      card('Cantillon – 75cl', { cerveceras: [['cantillon', 'Cantillon']] }),
      card('Mystery Beer'),
    )).toEqual([
      { brewery: 'cantillon', name: 'Gueuze' },
      { brewery: 'dos pajaros', name: 'Algo' },
      { brewery: 'RIOAZUL', name: 'Lager' },
      UNPARSED('Cantillon'),
      UNPARSED('Cantillon 75cl'),
      UNPARSED('Cantillon – 75cl'),
      UNPARSED('Mystery Beer'),
    ]);
  });

  it('marks titles with an empty brewery or name segment as unparsed', () => {
    expect(parse(
      card('Garage – – IPA'),
      card('– Soup – IPA'),
      card('Garage – 44cl – IPA'),
      card('Althaia – '),
    )).toEqual([
      UNPARSED('Garage – – IPA'),
      UNPARSED('– Soup – IPA'),
      UNPARSED('Garage – 44cl – IPA'),
      UNPARSED('Althaia –'),
    ]);
  });

  it('keeps unspaced en and em dashes inside names and ranges intact', () => {
    expect(parse(
      card('TILQUIN – OUDE MÛRE (2020–2021) – FRUIT LAMBIC'),
      card('Brewery – Batch 1–2 – Pale Ale'),
      card('Brewery — Batch 1—2 — Pale Ale'),
      card('Garage – PLURI-ELLE – Saison'),
    )).toEqual([
      { brewery: 'Gueuzerie Tilquin', name: 'OUDE MÛRE (2020–2021)', style: 'FRUIT LAMBIC' },
      { brewery: 'Brewery', name: 'Batch 1–2', style: 'Pale Ale' },
      { brewery: 'Brewery', name: 'Batch 1—2', style: 'Pale Ale' },
      { brewery: 'Garage', name: 'PLURI-ELLE', style: 'Saison' },
    ]);
  });

  it('drops trailing volume-only segments before deciding 2- vs 3-segment form', () => {
    expect(parse(
      card('TRAPPISTES ROCHEFORT 10 – Belgian Quadrupel – 33cl', {
        cerveceras: [['trappistes-rochefort', 'Trappistes Rochefort']],
      }),
      card('Garage – Soup – IPA – 33cl'),
      card('Garage – Soup 44cl – IPA'),
      card('Garage – 33cl of Happiness – IPA'),
    )).toEqual([
      { brewery: 'Abbaye Notre-Dame de Saint-Rémy', name: 'TRAPPISTES ROCHEFORT 10', style: 'Belgian Quadrupel' },
      { brewery: 'Garage', name: 'Soup', style: 'IPA' },
      { brewery: 'Garage', name: 'Soup', style: 'IPA' },
      { brewery: 'Garage', name: '33cl of Happiness', style: 'IPA' },
    ]);
  });

  it('sends the first collaborator as the brewery', () => {
    expect(parse(
      card('SOMA c/ MESSOREM – HYPERFOCUS – TIPA'),
      card('OSO BREW CO. C/ PÜHASTE – CHOC-A-BLOC – IMPERIAL STOUT'),
      card('Garage x Attik – Soup – IPA'),
      card('Garage + Attik – Soup – IPA'),
      card('RÍO AZUL c/ LA QUINCE – Giant – Stout'),
    )).toEqual([
      { brewery: 'SOMA', name: 'HYPERFOCUS', style: 'TIPA' },
      { brewery: 'OSO BREW CO.', name: 'CHOC-A-BLOC', style: 'IMPERIAL STOUT' },
      { brewery: 'Garage', name: 'Soup', style: 'IPA' },
      { brewery: 'Garage', name: 'Soup', style: 'IPA' },
      { brewery: 'RIOAZUL', name: 'Giant', style: 'Stout' },
    ]);
  });

  it('maps only the breweries the server gate rejects, and leaves SOMA alone', () => {
    expect(parse(
      card('RÍO AZUL – HIGHWAY DREAMS – IPA'),
      card('SANFRUTOS – NUBE – IPA'),
      card('SAN FRUTOS – NUBE – IPA'),
      card('LA RULLES – BRUNE – Belgian Dubbel'),
      card('CLOUDWATER – DIAR – DIPA'),
      card('SOMA – HYPERFOCUS – TIPA'),
    ).map((c) => c.brewery)).toEqual([
      'RIOAZUL',
      'Cerveza SanFrutos',
      'Cerveza SanFrutos',
      'Brasserie Artisanale de Rulles',
      'Cloudwater Brew Co.',
      'SOMA',
    ]);
  });
});

describe('lamundial adapter: title source', () => {
  it('prefers the untranslated add-to-cart title over the translated headline', () => {
    expect(parse(card('LA RULLES – BROWN – Belgian Dubbel', {
      successTitle: 'LA RULLES – BRUNE – Belgian Dubbel',
    }))).toEqual([{ brewery: 'Brasserie Artisanale de Rulles', name: 'BRUNE', style: 'Belgian Dubbel' }]);
  });

  it('falls back to the headline title attribute, then to its visible text', () => {
    expect(parse(
      card('GARAGE – SOUP – IPA', { successTitle: null, visible: 'GARAJE – SOPA – IPA' }),
      card('GARAGE – SOUP – IPA', { successTitle: null, headlineTitle: null }),
      card('', { successTitle: null, headlineTitle: null }),
    )).toEqual([
      { brewery: 'GARAGE', name: 'SOUP', style: 'IPA' },
      { brewery: 'GARAGE', name: 'SOUP', style: 'IPA' },
    ]);
  });
});

describe('lamundial adapter: non-beer', () => {
  const NON_BEER = { brewery: '', name: '', nonBeer: true };

  it('marks packs, gift cards, tastings and wines by class, category link or brand', () => {
    expect(parse(
      card('PACK CERVEZAS BELGAS'),
      card('Tarjeta Regalo 60€ para Cervezas Artesanas'),
      card('Regala 30€ de cerveza artesana – Tarjeta de regalo virtual'),
      card('Something Special', { classes: 'product_cat-regalos' }),
      card('Natural Wine', { classes: 'product_cat-vinos-naturales' }),
      card('Ancestral', { classes: 'product_cat-vino-ancestral' }),
      card('Tasting Session', { classes: 'product_cat-catas-y-eventos' }),
      card('Evening', { categoryHrefs: ['https://lamundial.es/product-category/catas-y-eventos/'] }),
      card('Ancestral Link', { categoryHrefs: ['https://lamundial.es/product-category/vinos-naturales/vino-ancestral/'] }),
      card('Bundle', { categoryHrefs: ['https://lamundial.es/product-category/packs/'] }),
      card('Garage – Mixed Pack'),
    )).toEqual(Array.from({ length: 11 }, () => NON_BEER));
  });

  it('keeps real beers whose names or WooCommerce tags mention wine, packs or tastings', () => {
    expect(parse(
      card('GARAGE – WOLF PACK – IPA', {
        cerveceras: [['garage', 'Garage']],
        categoryHrefs: ['https://lamundial.es/product-category/estilos-de-cerveza/ipas/'],
      }),
      card('ALTHAIA – GRAPE ALE / VINO – Grape Ale', { cerveceras: [['althaia', 'Althaia']] }),
      card('ALTHAIA – GRAPE ALE – Wild Ale', {
        classes: 'product_tag-vino',
        cerveceras: [['althaia', 'Althaia']],
      }),
      card('GARAGE – SPECIAL BATCH – IPA', {
        classes: 'product_tag-cata',
        cerveceras: [['garage', 'Garage']],
      }),
    )).toEqual([
      { brewery: 'GARAGE', name: 'WOLF PACK', style: 'IPA' },
      { brewery: 'ALTHAIA', name: 'GRAPE ALE / VINO', style: 'Grape Ale' },
      { brewery: 'ALTHAIA', name: 'GRAPE ALE', style: 'Wild Ale' },
      { brewery: 'GARAGE', name: 'SPECIAL BATCH', style: 'IPA' },
    ]);
  });
});

describe('lamundial adapter: slug overrides', () => {
  it('substitutes the Untappd identity for listed products', () => {
    expect(parse(
      card('TRIPEL DE GARRE', {
        href: 'https://lamundial.es/tienda-online-cerveza/pais/belgica/tripel-de-garre/',
        cerveceras: [['de-garre', 'De Garre']],
      }),
      card('OUD BEERSEL – OUDE GEUZE VIEILLE – LAMBICA', { slug: 'oud-beersel-oude-geuze-vieille-lambica' }),
      card('OUDE OUDE RHUBARBE TILQUIN À L’ANCIENNE (2021-2022) – FRUIT LAMBIC', {
        slug: 'oude-oude-rhubarbe-tilquin-a-lancienne-2021-2022-fruit-lambic',
        cerveceras: [['tilquin', 'Tilquin']],
      }),
    )).toEqual([
      { brewery: 'Brouwerij Van Steenberge', name: 'De Garre' },
      { brewery: 'OUD BEERSEL', name: 'Oude Geuze (Vieille)', style: 'LAMBICA' },
      { brewery: 'Gueuzerie Tilquin', name: "Oude Rhubarbe Tilquin à l'ancienne (2021-2022)", style: 'FRUIT LAMBIC' },
    ]);
  });

  it('temporarily skips the three products the server matches to another beer', () => {
    expect(parse(
      card('LA QUINCE – DOUBLE DAMAGE – NEDIPA', {
        href: 'https://lamundial.es/tienda-online-cerveza/cervecera/la-quince/la-quince-double-damage-nedipa/?ref=home#top',
      }),
      card('ANSPACH & HOBDAY – THE IPA – ENGLISH IPA', { slug: 'anspach-hobday-the-ipa-english-ipa' }),
      card('ARPUS – TDH CRYO CITRA X RIWAKA – HAZY DIPA', {
        slug: 'arpus-tdh-cryo-citra-x-riwaka-x-superdelic-x-nelson-sauvin-x-hyperboost-strata-hazy-dipa',
      }),
    )).toEqual([
      UNPARSED('LA QUINCE – DOUBLE DAMAGE – NEDIPA'),
      UNPARSED('ANSPACH & HOBDAY – THE IPA – ENGLISH IPA'),
      UNPARSED('ARPUS – TDH CRYO CITRA X RIWAKA – HAZY DIPA'),
    ]);
  });

  it('checks non-beer before a skip override', () => {
    expect(parse(card('PACK DOUBLE DAMAGE', { slug: 'la-quince-double-damage-nedipa' }))).toEqual([
      { brewery: '', name: '', nonBeer: true },
    ]);
  });
});
