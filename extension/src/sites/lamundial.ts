import type { Card, SiteAdapter } from './types';
import { isNonBeerName } from './non-beer';

function text(el: Element | null | undefined): string {
  return el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

/**
 * Non-beer brand tokens for La Mundial (gift cards, packs, tastings, merch).
 * Checked strictly against the first title segment so beer names that merely
 * contain "Pack" or "Vino" ("Wolf Pack", "Grape Ale / Vino") stay beers.
 */
const ES_NON_BEER_BRAND_RE =
  /^(?:pack\b|tarjeta\s+(?:de\s+)?regalo\b|regala\b|suscripci[oó]n\b|caja\s+sorpresa\b|club\s+cervecero\b|cata\b|abridor\b|vaso\b|camiseta\b|gorra\b)/i;

/**
 * Whole pages without beer cards: wines, tastings, landing pages, account/checkout.
 * `/product-category/packs/` and `/product-category/regalos/` are deliberately absent —
 * their cards get a per-card ✕ instead.
 */
const NON_BEER_PAGE_RE =
  /^\/(?:vinos-naturales|product-category\/vinos-naturales|product-category\/vino-ancestral|catas-y-eventos-cerveza-artesana|product-category\/catas-y-eventos|cerveza-artesana-eventos-bodas|club-cerveza-artesana|regala-cerveza-artesana|pack-cervezas-artesanas|blog-cervezas-artesanas|faqs|nosotros|contactanos|request-quote|gracias-suscripcion|aviso-legal|politica-privacidad|politica-de-cookies|condiciones-de-venta-y-envios|tienda-online-cerveza\/checkout|checkout|cart|carrito|finalizar-compra|mi-cuenta(?:-\d+)?|my-account)(?:\/|$)/i;

const NON_BEER_CLASSES = [
  'product_cat-packs',
  'product_cat-regalos',
  'product_cat-catas-y-eventos',
  'product_cat-vinos-naturales',
  'product_cat-vino-ancestral',
];

const NON_BEER_CATEGORY_HREF_RE =
  /\/product-category\/(?:packs|regalos|catas-y-eventos|vinos-naturales|vino-ancestral)(?:\/|$)/i;

/**
 * Shop spelling → Untappd brewery name, only where the server's brewery gate fails
 * on the shop spelling (spec 2026-12-03, §Проби 2). Keys are lower-case and are looked
 * up both by title/category text and by the `/product-category/cervecera/<slug>/` slug
 * with `-` replaced by a space. `SOMA` is deliberately absent: "SOMA Beer" turns a safe
 * miss into a false fuzzy match.
 */
const CANONICAL_BREWERIES: Readonly<Record<string, string>> = {
  cloudwater: 'Cloudwater Brew Co.',
  'la rulles': 'Brasserie Artisanale de Rulles',
  'rio azul': 'RIOAZUL',
  'río azul': 'RIOAZUL',
  'san frutos': 'Cerveza SanFrutos',
  sanfrutos: 'Cerveza SanFrutos',
  tilquin: 'Gueuzerie Tilquin',
  'trappistes rochefort': 'Abbaye Notre-Dame de Saint-Rémy',
};

const SLUG_OVERRIDES: Readonly<Record<string, { brewery?: string; name?: string; skip?: boolean }>> = {
  // Untappd bid 34507: the title names neither the brewery nor the Untappd name.
  'tripel-de-garre': {
    brewery: 'Brouwerij Van Steenberge',
    name: 'De Garre',
  },
  // Untappd bid 15215: without it the server picks a barrel-selection variant.
  'oud-beersel-oude-geuze-vieille-lambica': {
    name: 'Oude Geuze (Vieille)',
  },
  // Untappd bid 4788026: the shop title doubles "OUDE OUDE".
  'oude-oude-rhubarbe-tilquin-a-lancienne-2021-2022-fruit-lambic': {
    name: "Oude Rhubarbe Tilquin à l'ancienne (2021-2022)",
  },
  // Untappd bid 7615396: the shop name splits on "x" server-side and matched
  // "TDH Mosaic Cryo x Enigma DIPA" exactly; the Untappd name returns a safe miss.
  // Revisit once #1082 is closed: the shop name may then match safely on its own.
  'arpus-tdh-cryo-mosaic-x-nectaron-x-krush-hazy-ipa': {
    brewery: 'Ārpus Brewing Co.',
    name: 'Alus Ārpus TDH Cryo Mosaic X Nectaron X Krush IPA',
  },
  // Untappd bid 7615410. TEMPORARY: even the exact Untappd name is split on "x" by the
  // server's NAME_COLLAB_SEP and matches "TDH Galaxy X Citra X Nelson Sauvin DIPA"
  // (bid 6791133). Remove once #1082 is closed.
  'arpus-tdh-cryo-citra-x-riwaka-x-superdelic-x-nelson-sauvin-x-hyperboost-strata-hazy-dipa': {
    skip: true,
  },
  // Untappd bid 7678206. TEMPORARY: false fuzzy match on La Quince "RAGE" (bid 3138271)
  // even with the canonical brewery. Remove once #1014 is closed.
  'la-quince-double-damage-nedipa': {
    skip: true,
  },
  // Untappd bid 3636297. TEMPORARY: "The IPA" normalises to "the" and fuzzy-matches
  // "The Nine Hour Rauchwein" (bid 3163194). Remove once #1014 is closed.
  'anspach-hobday-the-ipa-english-ipa': {
    skip: true,
  },
};

const TITLE_SEPARATOR_RE = /\s+[\u2013\u2014]\s*|\s*[\u2013\u2014]\s+|\s+-\s*|\s*-\s+/;

const COLLAB_SEPARATOR_RE = /\s+(?:c\/|x|\+)\s+/i;
const BREWERY_SUFFIX_RE =
  /\b(?:brewing|brewery|brew|beer|co|company|cerveceria|cervezas|cerveza|brasserie|brouwerij)\b/g;

interface Cervecera {
  slug: string;
  label: string;
}

function lookupCanonical(raw: string): string | undefined {
  return CANONICAL_BREWERIES[raw.replace(/\s+/g, ' ').trim().toLowerCase()];
}

function canonicalBrewery(rawBrewery: string): string {
  const trimmed = rawBrewery.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const direct = lookupCanonical(trimmed);
  if (direct) return direct;

  const primary = firstParticipant(trimmed);
  return lookupCanonical(primary) ?? primary;
}

function firstParticipant(raw: string): string {
  return raw.split(COLLAB_SEPARATOR_RE).map((p) => p.trim()).find(Boolean) ?? '';
}

function stripVolume(text: string): string {
  return text.replace(/\s*\b\d+(?:[.,]\d+)?\s*(?:cl|ml|l)\s*$/i, '').trim();
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Accent-free lower-case alphanumerics, for strict brewery equality. */
function foldAlnum(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function withoutBrewerySuffixes(value: string): string {
  const words = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  return words.replace(BREWERY_SUFFIX_RE, ' ').replace(/\s+/g, '');
}

function sameBrewery(a: string, b: string): boolean {
  const fa = foldAlnum(a);
  const fb = foldAlnum(b);
  if (fa && fa === fb) return true;
  const sa = withoutBrewerySuffixes(a);
  const sb = withoutBrewerySuffixes(b);
  return Boolean(sa) && sa === sb;
}

/**
 * La Mundial is a Spanish store; browser auto-translation may rewrite the visible
 * headline. In-stock simple products carry the untranslated title inside «...» on the
 * add-to-cart button; the headline link's `title` attribute is the next-best source.
 */
function extractOriginalTitle(el: HTMLElement): string {
  const msg = el.querySelector<HTMLElement>('.add_to_cart_button')?.getAttribute('data-success_message')?.trim() ?? '';
  const quoted = msg.match(/«([^»]+)»/);
  if (quoted && quoted[1].trim()) {
    return quoted[1].replace(/\s+/g, ' ').trim();
  }
  const titleAttr = el.querySelector<HTMLElement>('.bt_bb_headline_content a[title]')?.getAttribute('title')?.trim() ?? '';
  if (titleAttr) {
    return titleAttr.replace(/\s+/g, ' ').trim();
  }
  const link = el.querySelector<HTMLElement>('.bt_bb_headline_content a');
  return link ? text(link) : text(el.querySelector<HTMLElement>('h2'));
}

function productPath(el: HTMLElement): string {
  const href = el.querySelector<HTMLAnchorElement>('.bt_bb_headline_content a[href]')?.getAttribute('href') ?? '';
  return href.split(/[?#]/)[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
}

/** Last non-empty path segment: beers also live under `/tienda-online-cerveza/pais/<country>/<slug>/`. */
function productSlug(path: string): string {
  const segments = path.split('/').filter(Boolean);
  const last = segments[segments.length - 1];
  return last ? decodeSafe(last).toLowerCase() : '';
}

function cerveceras(el: HTMLElement): Cervecera[] {
  const links = Array.from(
    el.querySelectorAll<HTMLAnchorElement>('.btArticleCategories a[href*="/product-category/cervecera/"]'),
  );
  const out: Cervecera[] = [];
  for (const a of links) {
    const match = (a.getAttribute('href') ?? '').match(/\/product-category\/cervecera\/([^/?#]+)/i);
    if (!match) continue;
    out.push({ slug: decodeSafe(match[1]).toLowerCase(), label: text(a) });
  }
  return out;
}

function primaryCervecera(list: Cervecera[], path: string): Cervecera | undefined {
  const match = path.match(/\/cervecera\/([^/]+)/i);
  if (match) {
    const urlSlug = decodeSafe(match[1]).toLowerCase();
    return list.find((c) => c.slug === urlSlug);
  }
  return list.length === 1 ? list[0] : undefined;
}

function canonicalCervecera(c: Cervecera): string {
  const fromSlug = c.slug.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  return lookupCanonical(fromSlug) ?? fromSlug;
}

function foldAccents(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function sliceAfterFoldedPrefix(title: string, prefixLen: number): string {
  let foldedCount = 0;
  let i = 0;
  while (i < title.length && foldedCount < prefixLen) {
    const cp = title.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    foldedCount += foldAccents(ch).length;
    i += ch.length;
  }
  while (i < title.length) {
    const cp = title.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (!/\p{M}/u.test(ch)) break;
    i += ch.length;
  }
  return title.slice(i);
}

function stripLeadingBrewery(title: string, prefixes: string[]): string {
  const foldedTitle = foldAccents(title);
  for (const prefix of prefixes) {
    const p = foldAccents(prefix).replace(/\s+/g, ' ').trim();
    if (!p || !foldedTitle.startsWith(p)) continue;
    const rest = sliceAfterFoldedPrefix(title, p.length);
    if (!rest || /^[\s\-–—:]/.test(rest)) {
      return rest.replace(/^[-–—:\s]+/, '').trim();
    }
  }
  return title;
}

function parseTitle(
  rawTitle: string,
  list: Cervecera[],
  primary: Cervecera | undefined,
): { brewery: string; name: string; style?: string } {
  const trimmed = rawTitle.replace(/\s+/g, ' ').trim();
  const parts = trimmed.split(TITLE_SEPARATOR_RE).map((p) => p.trim());
  while (parts.length > 1) {
    const tail = parts[parts.length - 1];
    if (!tail || stripVolume(tail)) break;
    parts.pop();
  }

  if (parts.length >= 3) {
    if (!parts[0] || !parts[1]) return { brewery: '', name: '' };
    const style = parts.slice(2).map(stripVolume).filter(Boolean).join(' – ');
    return {
      brewery: canonicalBrewery(parts[0]),
      name: stripVolume(parts[1]),
      ...(style ? { style } : {}),
    };
  }

  if (parts.length === 2) {
    if (!parts[0] || !parts[1]) return { brewery: '', name: '' };
    const participant = firstParticipant(parts[0]);
    const namesBrewery =
      list.length === 0 || list.some((c) => sameBrewery(participant, c.label) || sameBrewery(participant, c.slug));
    if (namesBrewery) {
      return { brewery: canonicalBrewery(parts[0]), name: stripVolume(parts[1]) };
    }
    if (!primary) return { brewery: '', name: '' };
    const style = stripVolume(parts[1]);
    return {
      brewery: canonicalCervecera(primary),
      name: stripVolume(parts[0]),
      ...(style ? { style } : {}),
    };
  }

  if (!primary) return { brewery: '', name: '' };
  const rest = stripLeadingBrewery(parts[0], [primary.slug.replace(/-/g, ' '), primary.label]);
  return { brewery: canonicalCervecera(primary), name: stripVolume(rest) };
}

function isNonBeerCard(el: HTMLElement, rawTitle: string): boolean {
  if (isNonBeerName(rawTitle)) return true;
  if (NON_BEER_CLASSES.some((cls) => el.classList.contains(cls))) return true;
  const categoryLinks = Array.from(el.querySelectorAll<HTMLAnchorElement>('.btArticleCategories a[href]'));
  if (categoryLinks.some((a) => NON_BEER_CATEGORY_HREF_RE.test(a.getAttribute('href') ?? ''))) return true;
  const firstSegment = rawTitle.split(TITLE_SEPARATOR_RE)[0].trim();
  return ES_NON_BEER_BRAND_RE.test(firstSegment);
}

export const lamundial: SiteAdapter = {
  id: 'lamundial',
  hostMatch: (url) => url.hostname === 'lamundial.es' || url.hostname.endsWith('.lamundial.es'),
  reRenderContainerSelector: 'ul.products',

  isNonBeerPage(url) {
    return NON_BEER_PAGE_RE.test(url.pathname);
  },

  parseCards(root) {
    const cards: Card[] = [];
    const items = Array.from(root.querySelectorAll<HTMLElement>('li.product'));

    for (const el of items) {
      const rawTitle = extractOriginalTitle(el);
      if (!rawTitle) continue;

      if (isNonBeerCard(el, rawTitle)) {
        cards.push({ el, brewery: '', name: '', nonBeer: true });
        continue;
      }

      const path = productPath(el);
      const slug = productSlug(path);
      const override = slug ? SLUG_OVERRIDES[slug] : undefined;
      if (override?.skip) {
        cards.push({ el, brewery: '', name: rawTitle, skip: true, skipReason: 'unparsed' });
        continue;
      }

      const list = cerveceras(el);
      const parsed = parseTitle(rawTitle, list, primaryCervecera(list, path));
      const brewery = override?.brewery ?? parsed.brewery;
      const name = override?.name ?? parsed.name;

      if (!brewery || !name) {
        cards.push({ el, brewery: '', name: rawTitle, skip: true, skipReason: 'unparsed' });
        continue;
      }

      cards.push({
        el,
        brewery,
        name,
        ...(parsed.style ? { style: parsed.style } : {}),
      });
    }

    return cards;
  },
};
