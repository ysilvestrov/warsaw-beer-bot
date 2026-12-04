// #732: a curated list of brewery-field "series banners" — a brand followed by series words that pubs
// write into the brewery field (`Pinta Miesiaca Grudzień 2026 Brewery`). Algolia ANDs the banner words
// with the beer name and returns nothing, so the lookup retries with the bare brand on a zero result.
//
// Curated, never heuristic: a wrong link is worse than none. Each entry must be proven by a live probe
// (the banner query returns nothing, the brand query returns the same beer), like an ALIAS_PAIRS entry.
// Patterns match the WHOLE brewery part, lower-cased and with diacritics removed.

const PL_MONTHS = '(?:styczen|luty|marzec|kwiecien|maj|czerwiec|lipiec|sierpien|wrzesien|pazdziernik|listopad|grudzien)';

const SERIES_BANNERS: ReadonlyArray<readonly [RegExp, string]> = [
  // PINTA "Pinta Miesiąca" (beer of the month): optional Polish month, optional year, optional suffix.
  [new RegExp(`^pinta miesiaca(?: ${PL_MONTHS})?(?: \\d{4})?(?: (?:brewery|browar))?$`), 'PINTA'],
];

function foldBanner(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** The brand behind a curated series banner, or null when `brewery` is not exactly such a banner. */
export function seriesBannerBrand(brewery: string): string | null {
  const folded = foldBanner(brewery);
  if (folded === '') return null;
  for (const [pattern, brand] of SERIES_BANNERS) {
    if (pattern.test(folded)) return brand;
  }
  return null;
}
