import { stripContainerTail, stripSearchNoise, baseNormalize, BREWERY_NOISE } from './normalize';

/**
 * Strip a brewery duplicated into a normalized name (e.g. title "PRIMÁTOR Free Mother
 * In Law" with brewery "Primátor", or a trailing "… Trzech Kumpli"). Removes every
 * non-overlapping contiguous run of the brewery tokens — at ANY position — but never
 * strips the name to empty, then trims any leftover leading/trailing BREWERY_NOISE.
 */
export function stripBreweryFromName(nameNorm: string, breweryNorm: string): string {
  const nt = nameNorm.split(' ').filter(Boolean);
  if (breweryNorm) {
    const bt = breweryNorm.split(' ').filter(Boolean);
    if (bt.length) {
      for (let i = 0; i + bt.length <= nt.length; ) {
        if (nt.length - bt.length >= 1 && bt.every((t, j) => nt[i + j] === t)) {
          nt.splice(i, bt.length);
        } else {
          i++;
        }
      }
      while (nt.length > 1 && BREWERY_NOISE.has(nt[0])) nt.shift();
      while (nt.length > 1 && BREWERY_NOISE.has(nt[nt.length - 1])) nt.pop();
    }
  }
  // #653: normalize leading grammatical article "the" when the remaining name has
  // at least 2 tokens (e.g. "The Stonewall Inn IPA" vs "Stonewall Inn IPA").
  // Preserves 2-token names ("The Alchemist", "The End") to protect their key identity,
  // while equating 3+-token variants where one source drops/adds the article.
  // Catalog scan of 35k rows confirmed 0 colliding distinct beers under the same brewery.
  if (nt.length >= 3 && nt[0] === 'the') nt.shift();
  return nt.join(' ');
}

/**
 * #663 — clean style identity for names that normalize to empty (`normalizeName(name) === ''`).
 *
 * `normalizeName` removes style words, degree grades, spec labels, and numeric noise.
 * When a tap name consists only of those tokens (`Pils 12°`, `Stout`, `LAGER 10.5°`),
 * `normalizeName` collapses it to `''`.
 *
 * `styleNameIdentity` extracts the underlying style representation by:
 * 1. Stripping search noise (grades like `12°`, `10.5%`, packaging/brackets like `(MBC)`);
 * 2. Base-normalizing the remaining text (lowercase, ASCII transliteration);
 * 3. Stripping any brewery brand echo.
 */
export function styleNameIdentity(rawName: string, breweryNorm: string): string {
  const clean = baseNormalize(stripSearchNoise(rawName));
  return stripBreweryFromName(clean, breweryNorm).trim();
}

/**
 * Extract surviving raw tokens after stripping search noise and brewery echo.
 * Splits only on whitespace and `/` (dropping standalone `-`/`|`/`·`/`•`/`∙`/`:` separators)
 * so symbolic edition markers such as `White+` or `White +` stay visible to callers.
 */
export function survivingRawNameTokens(rawName: string, breweryNorm: string): string[] {
  const tokens = stripSearchNoise(rawName.normalize('NFC'))
    .split(/[\s/]+/u)
    .filter(Boolean)
    .filter((raw) => !/^[\p{Pd}|·•∙:]+$/u.test(raw))
    .map((raw) => ({ raw, norm: baseNormalize(raw) }));
  if (breweryNorm) {
    const bt = breweryNorm.split(' ').filter(Boolean);
    const isPlainRawToken = (raw: string): boolean => /^[\p{L}\p{N}'’.]+:?$/u.test(raw);
    if (bt.length) {
      for (let i = 0; i + bt.length <= tokens.length; ) {
        if (
          tokens.length - bt.length >= 1 &&
          bt.every((t, j) => isPlainRawToken(tokens[i + j].raw) && tokens[i + j].norm === t)
        ) {
          tokens.splice(i, bt.length);
        } else {
          i++;
        }
      }
      while (tokens.length > 1 && isPlainRawToken(tokens[0].raw) && BREWERY_NOISE.has(tokens[0].norm)) tokens.shift();
      while (tokens.length > 1 && isPlainRawToken(tokens[tokens.length - 1].raw) && BREWERY_NOISE.has(tokens[tokens.length - 1].norm)) tokens.pop();
    }
  }
  if (tokens.length >= 3 && /^\p{L}+$/u.test(tokens[0].raw) && tokens[0].norm === 'the') tokens.shift();
  return tokens.map((t) => t.raw);
}

/**
 * Keep non-numeric parentheticals, bracketed adjuncts, and series prefixes that
 * `stripSearchNoise` drops, so an edition qualifier on either side vetoes rescue;
 * only specs, quotes, trailing punctuation and a container tail (#1164) are removed.
 */
export function qualifiedNameIdentity(rawName: string, breweryNorm: string): string {
  return stripBreweryFromName(
    baseNormalize(
      stripContainerTail(rawName)
        .replace(/\d+(?:[.,]\d+)?\s*°(?:\s*[·•∙]\s*[<>]?\s*\d+(?:[.,]\d+)?\s*%?)?/gu, ' ')
        .replace(/[<>]?\s*\d+(?:[.,]\d+)?\s*%/g, ' ')
        .replace(/\b(?:alc|abv|ibu)\b/gi, ' ')
        .replace(/["“”„]/g, ' ')
        .replace(/\s*[.!?,;:]+\s*$/, '')
        .trim(),
    ),
    breweryNorm,
  );
}

const STYLE_TRANSLATION_GROUPS: ReadonlyMap<string, string> = new Map([
  ['weizen', 'hefeweizen'],
  ['hefeweizen', 'hefeweizen'],
  ['weissbier', 'hefeweizen'],
  ['weissen', 'hefeweizen'],
  ['weizenbier', 'hefeweizen'],
  ['psenicne', 'hefeweizen'],
  ['pszeniczne', 'hefeweizen'],
  ['pszenica', 'hefeweizen'],
  ['pszeniczny', 'hefeweizen'],
  ['psenicny', 'hefeweizen'],
  ['white', 'witbier'],
  ['wit', 'witbier'],
  ['witbier', 'witbier'],
  ['blanche', 'witbier'],
  ['biale', 'witbier'],
  ['bila', 'witbier'],
  ['bile', 'witbier'],
]);

/**
 * #843 — classify pure, unqualified style-word beer names into a finite
 * translation group (`hefeweizen` or `witbier`), or `null` if any qualifier,
 * non-letter edition marker, or non-group token is present.
 */
export function styleTranslationGroup(rawName: string, breweryNorm: string): string | null {
  const clean = styleNameIdentity(rawName, breweryNorm);
  if (!clean || qualifiedNameIdentity(rawName, breweryNorm) !== clean) return null;
  const cleanTokens = clean.split(' ').filter(Boolean);
  const rawTokens = survivingRawNameTokens(rawName, breweryNorm);
  if (cleanTokens.length === 0 || rawTokens.length === 0) return null;
  if (rawTokens.some((tok) => !/^\p{L}+(?:[-\u2010\u2011]\p{L}+)*$/u.test(tok))) return null;
  const foldedRawTokens = rawTokens.flatMap((tok) => baseNormalize(tok).split(' ').filter(Boolean));
  if (
    foldedRawTokens.length !== cleanTokens.length ||
    foldedRawTokens.some((tok, idx) => tok !== cleanTokens[idx])
  ) {
    return null;
  }
  let group: string | null = null;
  for (let i = 0; i < cleanTokens.length; ) {
    let tokGroup: string | undefined;
    if (cleanTokens[i] === 'hefe' && cleanTokens[i + 1] === 'weizen') {
      tokGroup = 'hefeweizen';
      i += 2;
    } else {
      tokGroup = STYLE_TRANSLATION_GROUPS.get(cleanTokens[i]);
      i += 1;
    }
    if (!tokGroup) return null;
    if (group === null) group = tokGroup;
    else if (group !== tokGroup) return null;
  }
  return group;
}
