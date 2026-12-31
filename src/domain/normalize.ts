export const STYLE_WORDS = new Set([
  'ipa', 'apa', 'neipa', 'dipa', 'tipa', 'aipa', 'neneipa',
  'imperial', 'double', 'triple', 'session', 'dry', 'hopped', 'dh', 'ddh',
  'pils', 'pilsner', 'lager', 'stout', 'porter', 'weizen', 'wheat',
  'saison', 'sour', 'gose', 'lambic', 'barleywine', 'bock',
]);
export const SPEC_LABEL_WORDS = new Set(['alc', 'abv', 'ibu']);
export const BREWERY_NOISE = new Set([
  // English / Polish
  'browar', 'browary', 'brewery', 'brewing', 'co', 'company', 'contracts',
  'collab', 'collaboration',
  // Czech / Slovak, German, French, Italian, Dutch/Flemish,
  // Scandinavian (+ definite form), Spanish (post-diacritic-strip form)
  'pivovar', 'pivovary', 'brauerei', 'brasserie', 'birrificio',
  'brouwerij', 'bryggeri', 'bryggeriet', 'cerveceria',
  // "Měšťanský pivovar <place>" = burgher's/civic brewery — a generic Czech
  // brewery-type descriptor (~15 breweries on Untappd). Stripping the leading
  // token lets the bare shop "<place>" pass the leading-prefix brewery gate.
  'mestansky',
  // Compound "nano-brewery" descriptors only (a single glued token). Bare "nano"
  // is deliberately NOT noise — it's a separate word or brand fragment in
  // "Nano Cinco"/"Mandrill Nano Brewing", which stripping would corrupt (#228).
  'nanobrowar', 'nanobrowary', 'nanobryggeri', 'minipivovar',
  // Descriptor in "<brand> Family Brewery"; never the load-bearing brand token (#309).
  'family',
  // Polish venue-type prefix ("Restauracja Tabun" -> "Tabun", #919).
  'restauracja',
]);

// Brands whose Untappd-registered name glues together a token that BREWERY_NOISE
// would otherwise strip, collapsing the brand to a generic word. Shops write the
// brand spaced ("ALE BROWAR"), so `browar` becomes a droppable token and the
// brewery falls to the bare style word "ale" — derailing both the search query
// and the brewery gate against Untappd's single token "AleBrowar" (#327). Glue
// the spaced form to the Untappd token BEFORE tokenization so the load-bearing
// token survives. `\bale\s+browar\b` is specific to this brand: Polish "browar"
// (brewery) otherwise leads the name ("Browar Stu Mostów"), never trailing "ale".
const BRAND_CANONICALIZATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bale\s+browar\b/giu, 'AleBrowar'],
  [/\bpanipani\b/giu, 'Pan IPAni'],
];

export function canonicalizeBreweryBrand(s: string): string {
  let out = s;
  for (const [re, replacement] of BRAND_CANONICALIZATIONS) out = out.replace(re, replacement);
  return out;
}

// Separator for collab/bilingual brewery names. Untappd uses:
//   "A / B"  — slash with any spacing (bilingual or collab)
//   "A x B"  — " x "/" X " connector (collab, case-insensitive)
//   "A + B"  — " + " connector (collab)
//   "A & B"  — " & " connector (collab, with spaces or unspaced between words of length >= 2, e.g. Stone&Garage)
// String.split() applies this to every occurrence regardless of the global flag.
export const BREWERY_COLLAB_SEP = /\s*\/\s*|\s+[Xx+]\s+|\s+&\s*|\s*&\s+|(?<=\p{L}{2,})&(?=\p{L}{2,})/u;

// Separator for collab/bilingual beer titles in the catalog/shop.
// Unlike breweries, beer titles often use "&" and "+" for flavours/adjuncts
// ("Salt&Vinegar", "Gin & Tonic", "Mango + Passionfruit"), which must never
// be split into alternate beer names. Title collaborations use "/" or " x ".
export const NAME_COLLAB_SEP = /\s*\/\s*|\s+[Xx]\s+/;

// Backward-compatible default alias for name/collab splitting (preserves & and +).
export const COLLAB_SEP = NAME_COLLAB_SEP;

// NFD decomposes most Polish diacritics (ą ć ę ń ó ś ź ż and their
// uppercase forms) into a base letter + a combining mark from the
// U+0300–U+036F block, which the regex then strips. Ł/ł is the one
// Polish letter that is NOT canonically decomposable — it's a base
// letter with an inherent stroke (U+0141 / U+0142), so NFD leaves it
// intact and we replace it explicitly, along with German ß/ẞ → ss/SS.
function stripDiacritics(s: string): string {
  return s.normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l').replace(/Ł/g, 'L')
    .replace(/ß/g, 'ss').replace(/ẞ/g, 'SS');
}

// Cyrillic ↔ Latin homoglyph pairs: characters that render identically in the fonts
// shops and Untappd use. Both sides of the pipeline carry tokens typed in the wrong
// script — `NEІРА` is `NEIPA` with Cyrillic І/Р/А, `Свiтле` is a Cyrillic word carrying
// a Latin `i` (#382). Such a token is doubly harmful: it sends query characters no index
// entry contains, and it blocks a name match Algolia already found, because
// `Belgian Сhristmas Ale` can never normalize onto `Belgian Christmas Ale`.
//
// The map is restricted to visually identical pairs. Lowercase к/м/т/в/н are deliberately
// absent: they are not reliably confusable with k/m/t/b/h. Excluding them costs exactly one
// legitimate repair in the whole catalogue (`Enкel`) and prevents a false one — adding в→b
// would corrupt `CowКава` into `CowKaba`.
const CYRILLIC_TO_LATIN = new Map<string, string>(Object.entries({
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P',
  'С': 'C', 'Т': 'T', 'У': 'Y', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i',
  'ј': 'j', 'ѕ': 's',
}));
const LATIN_TO_CYRILLIC = new Map<string, string>(
  [...CYRILLIC_TO_LATIN].map(([cyrillic, latin]) => [latin, cyrillic]),
);

const HAS_CYRILLIC = /\p{Script=Cyrillic}/u;
const HAS_LATIN = /[A-Za-z]/;

function repairToken(tok: string): string {
  const chars = [...tok];
  const cyrillic = chars.filter((c) => HAS_CYRILLIC.test(c));
  const latin = chars.filter((c) => HAS_LATIN.test(c));
  if (cyrillic.length === 0 || latin.length === 0) return tok;
  // Latin is tried FIRST and this ordering is load-bearing, not a tie-break: `NEІРА`
  // is Cyrillic-majority (3 vs 2) yet wants Latin, so a majority rule yields `НЕІРА`.
  if (cyrillic.every((c) => CYRILLIC_TO_LATIN.has(c))) {
    return chars.map((c) => CYRILLIC_TO_LATIN.get(c) ?? c).join('');
  }
  if (latin.every((c) => LATIN_TO_CYRILLIC.has(c))) {
    return chars.map((c) => LATIN_TO_CYRILLIC.get(c) ?? c).join('');
  }
  return tok;
}

// Repair mixed-script tokens. Only tokens containing BOTH scripts are touched; a token
// written wholly in one script is never transliterated (that is #320, a different job).
export function repairHomoglyphs(s: string): string {
  // Fast path. normalizeName runs on every candidate inside the fuzzy loop and the
  // catalogue is overwhelmingly single-script, so the common case must cost two regex
  // tests and no allocation.
  if (!HAS_CYRILLIC.test(s) || !HAS_LATIN.test(s)) return s;
  return s
    .split(/(\s+)/)
    .map((part) => (/^\s*$/.test(part) ? part : repairToken(part)))
    .join('');
}

// Private-use sentinel survives baseNormalize's punctuation pass, then becomes a
// canonical dot. Percentage/strength suffixes deliberately bypass this protection.
const DECIMAL_SEPARATOR = '\uE000';

function preserveDecimalIdentifiers(s: string): string {
  return s.replace(
    /\b(\d+)[.,](\d+)\b(?!\s*(?:%|°|abv\b))/gi,
    `$1${DECIMAL_SEPARATOR}$2`,
  );
}

export function baseNormalize(s: string): string {
  return stripDiacritics(repairHomoglyphs(s)).toLowerCase()
    .replace(/[^\p{L}\p{N}\s\uE000]/gu, ' ')
    .replaceAll(DECIMAL_SEPARATOR, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

// Strip pure-digit tokens — covers ontap noise like "24" / "8" / "5"
// (left over after baseNormalize splits "24°·8,5%") and Untappd vintage
// suffixes like "2024"/"2026". Trade-off: legitimate numeric beer names
// ("Pinta 555") collapse too — acceptable for now.
const isNumericNoise = (t: string): boolean => /^\d+$/.test(t);

// Some shop labels append a Unicode superscript footnote directly to the brewery
// token (for example `Nepomucen⁸`). Remove only that marker shape; ordinary
// ASCII digits remain part of a glued brand token such as `Studio54`.
const SUPERSCRIPT_FOOTNOTE = /[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?=\s|\/|$)/gu;

// Legal-entity suffixes carry no brand meaning. Stripped from the RAW brewery
// string before tokenization so we never denylist the bare letters they
// decompose into (z, o, a). Finite, conservative set; dots are required for the
// S.A. form to avoid eating a real "S A" token.
const LEGAL_FORM_RES = [
  /\bsp\.?\s*z\s*o\.?\s*o\.?/gi, // Sp. z o.o. + dotted/spacing variants
  /\bs\.\s*a\.?/gi,             // S.A.
];

export function stripLegalForm(s: string): string {
  let out = s;
  for (const re of LEGAL_FORM_RES) out = out.replace(re, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

// #953: Expand abbreviated anniversary year token `<N>Y` (1..99) to `<N> years` so
// shop labels like `10Y Recovery 40°` match Untappd's `10 Years: Recovery` in both
// `normalizeName` and `digitIdentity` without altering `cleanSearchQuery`.
const ANNIV_BOUNDARY_BEFORE = '(?<![\\p{L}\\p{N}]|\\p{L}\\p{M}+|\\p{N}[.,])';
const ANNIV_BOUNDARY_AFTER_CORE = '(?![\\p{L}\\p{N}]|(?![\\uFE00-\\uFE0F])\\p{M})';
const ANNIV_BOUNDARY_AFTER = `(?![\\p{L}\\p{N}]|(?![\\uFE00-\\uFE0F])\\p{M}|[.,]\\p{N}(?!\\d*\\s*(?:years?|y)${ANNIV_BOUNDARY_AFTER_CORE}))`;
const ANNIVERSARY_YEAR_ABBREV = new RegExp(`${ANNIV_BOUNDARY_BEFORE}([1-9]\\d?)y${ANNIV_BOUNDARY_AFTER}`, 'giu');
const ANNIVERSARY_YEAR = new RegExp(`${ANNIV_BOUNDARY_BEFORE}([1-9]\\d?)\\s*(?:years?|y)${ANNIV_BOUNDARY_AFTER}`, 'giu');

export function expandAnniversaryYearAbbrev(s: string): string {
  return s.replace(ANNIVERSARY_YEAR_ABBREV, ' $1 years ');
}

export function extractAnniversaryYears(s: string): string[] {
  return [...new Set([...s.matchAll(ANNIVERSARY_YEAR)].map((m) => m[1]))].sort();
}

// #961: Standalone Roman calendar year tokens in MMX–MMXXIX (2010–2029).
// MMXXX (2030) and beyond are deliberately excluded because non-year beer names use them.
const ROMAN_CALENDAR_YEAR_TOKEN = /^mm(x|xx)(ix|iv|v?i{0,3})$/i;
export const ROMAN_CALENDAR_YEAR = /(?<![\p{L}\p{N}])(mm(?:xx|x)(?:ix|iv|v?i{0,3})?)(?![\p{L}\p{N}])/giu;

/** Parses a standalone Roman calendar year token in MMX–MMXXIX (2010–2029) to a 4-digit year string. */
export function parseRomanCalendarYear(token: string): string | null {
  const m = ROMAN_CALENDAR_YEAR_TOKEN.exec(token);
  if (!m) return null;
  const tens = m[1].length === 1 ? 10 : 20;
  const onesStr = m[2].toLowerCase();
  const ones =
    onesStr === 'ix' ? 9
      : onesStr === 'iv' ? 4
        : onesStr.startsWith('v') ? 5 + onesStr.length - 1
          : onesStr.length;
  return String(2000 + tens + ones);
}

export const HASH_MARKER_BEFORE = /(?:#|\b(?:no|nr)\.?)\s*$/i;

/** Removes unmarked standalone Roman calendar year tokens (MMX–MMXXIX) from raw text, preserving #/no./nr. and hyphenated tokens. */
export function stripUnmarkedRomanCalendarYears(raw: string): string {
  return raw.replace(ROMAN_CALENDAR_YEAR, (match, _group, offset: number, str: string) => {
    const before = str.slice(0, offset);
    const after = str.slice(offset + match.length);
    if (HASH_MARKER_BEFORE.test(before) || before.endsWith('-') || after.startsWith('-')) return match;
    return ' ';
  });
}

const CONTAINER_WORD = '(?:cans?|bottles?|keg)';
// `19,500 ml` is `19` and 500 ml, never 19.5: a decimal has one or two digits, three only after a zero (`0,473 l`).
const VOLUME_NUMBER = '0[.,]\\d{1,3}|[1-9]\\d*(?:[.,]\\d{1,2})?';
const CONTAINER_TAIL = new RegExp(
  `(?<=[\\p{L}\\p{N}\\p{P}])(?:\\s*[-–—,:]\\s*|\\s+)(${CONTAINER_WORD}\\s+)?(${VOLUME_NUMBER})(\\s*)(ml|cl|l)(\\s+${CONTAINER_WORD})?[\\s.!?,;:]*$`,
  'iu',
);
const ML_PER_UNIT: Record<string, number> = { ml: 1, cl: 10, l: 1000 };

// #1164: a shop writes the container into the name (`Origo - 500 ml can`). Read as part of the name, the volume is
// a hard number like `#7`, and the right beer is refused as another one. Only the very end counts: a leading volume
// can be the name itself (`330ml Do Nieba`), and a bracketed one marks a separate Untappd entry (`(750 Ml Bottle)`).
export function containerTail(name: string): { base: string; ml: number } | null {
  const match = CONTAINER_TAIL.exec(name);
  if (!match) return null;
  const [, wordBefore, amount, gap, rawUnit, wordAfter] = match;
  const unit = rawUnit.toLowerCase();
  // `Vol. 3 L` may be a number and an initial; whole litres written apart need a container word.
  if (unit === 'l' && gap !== '' && /^\d+$/.test(amount) && !wordBefore && !wordAfter) return null;
  const base = name.slice(0, match.index).trim();
  if (!/[\p{L}\p{N}]/u.test(base)) return null;
  return { base, ml: Math.round(Number(amount.replace(',', '.')) * ML_PER_UNIT[unit]) };
}

export function stripContainerTail(name: string): string {
  return containerTail(name)?.base ?? name;
}

// Same brewery, same name once the container is cut. normalizeBrewery drops numbers, but `Northstar 42` and
// `Northstar 43` are two breweries, so the brewery's digits stay in the key.
export function containerTwinKey(name: string, brewery: string): string {
  const breweryDigits = (brewery.match(/\d+/g) ?? []).join(' ');
  return `${normalizeBrewery(brewery)}|${breweryDigits}|${baseNormalize(stripContainerTail(name))}`;
}

// Untappd sometimes lists the same name both plain and with a container tail, as separate beers. A card with a tail
// reads as `same` against either, so without this they would tie; the plain entry wins. Pass only rows of
// one digit-identity tier: the key drops markers (`#2024` / `2024`), and a weaker plain row must not displace a better one.
export function dropContainerTwins<T>(
  rows: readonly T[],
  nameOf: (row: T) => string,
  breweryOf: (row: T) => string,
): T[] {
  const read = rows.map((row) => ({
    row,
    tailed: containerTail(nameOf(row)) !== null,
    key: containerTwinKey(nameOf(row), breweryOf(row)),
  }));
  if (!read.some((r) => r.tailed)) return [...rows];
  const plain = new Set(read.filter((r) => !r.tailed).map((r) => r.key));
  return read.filter((r) => !r.tailed || !plain.has(r.key)).map((r) => r.row);
}

export function normalizeName(s: string): string {
  const tokens = baseNormalize(expandAnniversaryYearAbbrev(preserveDecimalIdentifiers(stripSearchNoise(s))))
    .split(' ')
    .filter((t) => t && !STYLE_WORDS.has(t) && !SPEC_LABEL_WORDS.has(t) && !isNumericNoise(t));
  return tokens.join(' ');
}

const LONG_BREWERY_NOISE = [...BREWERY_NOISE].filter((n) => n.length >= 6);

const consonantsWithY = (s: string): string => s.replace(/[aeiou]/g, '');

function optimalStringAlignment(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = d;
    }
  }
  return dp[m][n];
}

function isBreweryNoiseTypo(token: string): boolean {
  if (token.length < 6 || BREWERY_NOISE.has(token) || isNumericNoise(token)) return false;
  for (const noise of LONG_BREWERY_NOISE) {
    if (token[0] !== noise[0]) continue;
    if (Math.abs(token.length - noise.length) > 2) continue;
    const distance = optimalStringAlignment(token, noise);
    if (distance === 1 || (distance === 2 && consonantsWithY(token) === consonantsWithY(noise))) {
      return true;
    }
  }
  return false;
}

const LEADING_LEGAL_FORM_PREFIXES = new Set(['ab']);

/**
 * Strips a leading legal-form token (`AB`) from a brewery part for a zero-hit
 * lookup retry when at least one brand token of length >= 4 survives `normalizeBrewery`.
 * Leaves `normalizeBrewery`, `cleanSearchQuery`, and `LEGAL_FORM_RES` untouched.
 */
export function stripLeadingLegalFormPrefix(part: string): string | null {
  const trimmed = part.trim();
  if (!trimmed) return null;
  const match = /^([\p{L}\p{N}]+)\s+(.+)$/iu.exec(trimmed);
  if (!match) return null;
  const [, prefix, rest] = match;
  if (!LEADING_LEGAL_FORM_PREFIXES.has(prefix.toLowerCase())) return null;
  const stripped = rest.trim();
  const survivingTokens = normalizeBrewery(stripped).split(' ').filter(Boolean);
  return survivingTokens.some((token) => token.length >= 4) ? stripped : null;
}

/**
 * Strips tokens that are bounded typos of `BREWERY_NOISE` words (length >= 6,
 * same leading letter, OSA 1 or OSA 2 with identical consonant skeleton) when
 * at least one brand token of length >= 4 survives `normalizeBrewery`.
 */
export function stripBreweryNoiseTypos(part: string): string | null {
  const normalizedTokens = baseNormalize(
    stripLegalForm(canonicalizeBreweryBrand(part)).replace(SUPERSCRIPT_FOOTNOTE, ''),
  )
    .split(' ')
    .filter(Boolean);
  const typoTokens = new Set(normalizedTokens.filter(isBreweryNoiseTypo));
  if (typoTokens.size === 0) return null;

  const chunks = part.trim().split(/([^\p{L}\p{N}⁰¹²³⁴⁵⁶⁷⁸⁹]+)/u).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (/^[\p{L}\p{N}⁰¹²³⁴⁵⁶⁷⁸⁹]+$/u.test(chunk)) {
      const norm = baseNormalize(chunk.replace(SUPERSCRIPT_FOOTNOTE, ''));
      if (typoTokens.has(norm)) {
        // Drop an immediately preceding connector-only separator (e.g. "Keesmann-Braurie")
        // or wait to drop an immediately following connector (e.g. "Braurie-Keesmann").
        if (kept.length > 0 && /^[-–—,:]+$/u.test(kept[kept.length - 1].trim())) {
          kept.pop();
        } else if (i + 1 < chunks.length && /^[-–—,:]+\s*$/u.test(chunks[i + 1])) {
          i += 1;
        }
        kept.push(' ');
        continue;
      }
    }
    kept.push(chunk);
  }
  const cleaned = kept.join('').replace(/\s+/g, ' ').trim();

  if (!cleaned || cleaned === part.trim()) return null;
  const survivingTokens = normalizeBrewery(cleaned).split(' ').filter(Boolean);
  return survivingTokens.some((token) => token.length >= 4) ? cleaned : null;
}

export function normalizeBrewery(s: string): string {
  const tokens = baseNormalize(
    stripLegalForm(canonicalizeBreweryBrand(s)).replace(SUPERSCRIPT_FOOTNOTE, ''),
  )
    .split(' ')
    .filter((t) => t && !BREWERY_NOISE.has(t) && !isNumericNoise(t));
  return tokens.join(' ');
}

// Remove brewery noise words ("Browar", "Brewery", "Brewing", "Co", "Company")
// from a brewery label while preserving the original case and diacritics of the
// remaining tokens. Used to build Untappd search queries: the raw ontap label
// often appends "Brewery", which Untappd's term-AND search does not find in the
// real brewery name (e.g. "JBW Brewery" vs the registered "JBW Browar").
export function stripBreweryNoise(brewery: string): string {
  return stripLegalForm(brewery)
    .split(BREWERY_COLLAB_SEP)     // collapse "/", " x ", " & " so glued junk ("collab/") detaches
    .join(' ')
    .split(/\s+/)
    .filter((tok) => tok && !BREWERY_NOISE.has(tok.toLowerCase()))
    .join(' ')
    .trim();
}

// Fold a token for noise/dedup comparison: strip diacritics (incl. ł→l, via the shared
// helper), lowercase, drop non-alphanumerics (so "Co." -> "co", "Bałtycki" -> "baltycki").
function foldToken(tok: string): string {
  return stripDiacritics(tok).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Strip structural search noise from a raw brewery/name string before it becomes an
// Untappd (Algolia) query. Algolia ANDs every term, so bracketed adjunct lists, collab
// parentheticals, and ABV/spec strings over-constrain the search to zero hits (#236).
// The helper is shared by query and match normalization, so structural noise removed
// from the search query cannot be reintroduced by downstream name matching.
export function stripSearchNoise(s: string): string {
  return stripContainerTail(s)
    // Drop a leading "<label> Series:" collection prefix that otherwise ANDs the
    // Algolia query to zero hits (#303). Anchored on the word "series" + a
    // separator, so names without a labelled series ("Time Series IPA") are kept.
    .replace(/^.*?\bseries\b\s*[:\-–—]\s*/iu, '')
    .replace(/\[[^\]]*\]/g, ' ')                     // [adjunct, lists]
    .replace(/\(([^)]*)\)/g, (_group, content: string) =>
      /^(?=[\p{L}\p{N}]*\d)[\p{L}\p{N}]+$/u.test(content) ? ` ${content} ` : ' ')
    // Keep compact digit-bearing identifiers such as (TAP04); drop (BBA), (collab …).
    .replace(/[[\](){}]/g, ' ')                      // stray/unbalanced brackets
    // Degree/Plato spec, optionally followed by a mid-dot ABV tail: "24°",
    // "12,5°·4", "24°·8,5%", "7°·<0,5%". The mid-dot (·/•/∙) fragment survived
    // the bare "°" strip and leaked into the query, zeroing it (#326). Runs
    // before the standalone "%" strip so the whole block is consumed at once.
    .replace(/\d+(?:[.,]\d+)?\s*°(?:\s*[·•∙]\s*[<>]?\s*\d+(?:[.,]\d+)?\s*%?)?/gu, ' ')
    .replace(/[<>]?\s*\d+(?:[.,]\d+)?\s*%/g, ' ')    // <0,5%  4.5%  0,5 %
    .replace(/\b(?:alc|abv|ibu)\b/gi, ' ')           // spec labels
    .replace(/["“”„]/g, ' ')                        // wrapping display/straight quotes
    .replace(/\s*[.!?,;:]+\s*$/, '')                  // trailing punctuation
    .replace(/\s+/g, ' ')
    .trim();
}

// Query-only token cleanup. NOT used by normalizeName, so matching normalization is unchanged
// (keeping it out of stripSearchNoise is deliberate — see the #295 design doc). Three rules:
//  1. Delete a period unless it sits between two digits: "Vol." -> "Vol", "V.S.O.J." -> "VSOJ",
//     while "3.0" is preserved. Deleting (not spacing) is required — Algolia zeroes "V S O J"
//     but matches "VSOJ"; and a glued Untappd record like "Vol.30" only matches once the query
//     drops the period so the standalone number can align.
//  2. Strip a standalone calendar-year token (19xx/20xx). Algolia ANDs terms and Untappd stores
//     vintages parenthetically, so a bare year over-constrains the search to zero. Mirrors
//     extractYear's year definition; the matcher already treats years as non-identity.
//  3. #896: split a digit glued to a letter-prefixed `%` (`Turbo%2` -> `Turbo% 2`). `%` is part of a brand
//     (Birbant's non-alcoholic `Turbo%`, `HERO%`) and Algolia returns nothing for the glued token; a lone digit
//     then leaves the query (#350) and the digit filter tells the series apart.
export function stripQueryTokenNoise(s: string): string {
  return stripUnmarkedRomanCalendarYears(s)
    .replace(/(?<!\d)\.|\.(?!\d)/g, '')
    .replace(/(?<!#)\b(?:19|20)\d{2}\b/g, ' ')

    .replace(/(\p{L})%(?=\d)/gu, '$1% ')
    .replace(/\s+/g, ' ')
    .trim();
}

// #350: Algolia does not match a one-character token — `Elch Brau n Helles` returns 0 hits while
// `Elch Brau Pork Helles` and `Elch Brau Roll Helles` both return the target `Pork'N'Roll Helles`.
// Sending such a token therefore ANDs the whole query to nothing. The name stage already ignores
// them (`nameTokens` in untappd-lookup.ts keeps length >= 2), so dropping them here removes a
// query ↔ name-normalisation asymmetry and can only widen the candidate pool, never narrow it.
const MIN_QUERY_TOKEN_LENGTH = 2;
const SEARCH_SERIES_MARKER = /(?:#\s*|\b(?:no|nr)\.\s*)(\d+)(?![\p{L}\p{N}]|[.,]\d)/giu;

// Retention fold for the narrow rung. Identical to foldToken except that it keeps every
// Unicode letter and digit instead of `[a-z0-9]`, so a Cyrillic token measures its real
// length instead of collapsing to ''. MIN_QUERY_TOKEN_LENGTH still applies — #350's
// finding (Algolia does not match a one-character token) is script-independent; the gate
// simply stops mistaking "not written in Latin" for "one character" (#382).
function unicodeFoldToken(tok: string): string {
  return stripDiacritics(tok).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// Build an Untappd search query from a shop brewery+name without doubling the brewery.
// Cleans the COMBINED "brewery name" string: strip legal-entity forms from the brewery
// (as stripBreweryNoise did), drop BREWERY_NOISE tokens, and dedup repeated tokens (by
// fold), keeping survivors in their original raw form. Fixes #126: a name that repeats
// the brewery ("Track Brewing Company Taking Shape" + "Track Brewing Co.") otherwise
// AND-searches duplicated terms and returns nothing. The raw name is used only as a
// last-resort non-empty fallback when cleaning removes everything and no brewery survives.
function buildSearchQuery(
  breweryRaw: string,
  nameRaw: string,
  fold: (tok: string) => string,
): string {
  const brewery = repairHomoglyphs(breweryRaw);
  const name = repairHomoglyphs(nameRaw);
  const cleanBrewery = stripQueryTokenNoise(
    stripSearchNoise(stripLegalForm(canonicalizeBreweryBrand(brewery)))
      .replace(SUPERSCRIPT_FOOTNOTE, ''),
  );
  const markedName = name.replace(SEARCH_SERIES_MARKER, (_, digits: string) => ` #${digits} `);
  const cleanName = stripQueryTokenNoise(stripSearchNoise(markedName));

  // Brewery brand tokens: split collab separators (defensive — detaches glued junk like
  // "collab/"), then whitespace; drop BREWERY_NOISE and empty folds; dedup by fold.
  const brandTokens: string[] = [];
  const brandFolds = new Set<string>();
  for (const tok of cleanBrewery.split(BREWERY_COLLAB_SEP).join(' ').split(/\s+/)) {
    const f = fold(tok);
    if (!f || f.length < MIN_QUERY_TOKEN_LENGTH || Array.from(tok.replace(/[^\p{L}\p{N}]/gu, '')).length < MIN_QUERY_TOKEN_LENGTH || BREWERY_NOISE.has(f) || brandFolds.has(f)) continue;
    brandFolds.add(f);
    brandTokens.push(tok);
  }

  // Name tokens: whitespace split, "/" -> space (unambiguous collab slash); drop one-character
  // folds (incl. the lone collab connector "x"), empty folds, and BREWERY_NOISE anywhere. The name
  // is NEVER split on " x " (#270): a name beginning "x <partner>:" is a shop artifact, not a
  // collab-brewery separator.
  const nameTokens: string[] = [];
  for (const tok of cleanName.replace(/\//g, ' ').split(/\s+/)) {
    const f = fold(tok);
    const markedNumber = /^#\d+$/.test(tok);
    if (!f || (!markedNumber && (f.length < MIN_QUERY_TOKEN_LENGTH || Array.from(tok.replace(/[^\p{L}\p{N}]/gu, '')).length < MIN_QUERY_TOKEN_LENGTH)) || BREWERY_NOISE.has(f)) continue;
    nameTokens.push(tok);
  }

  // Strip only the leading and trailing runs of name tokens that duplicate a brewery brand token
  // (the "name restates the brewery" case: #126 leading, #155 trailing). Mid-name duplicates are
  // KEPT (#270 "Road"/"Upside") — Algolia collapses a repeated identical term to one, so keeping
  // them is harmless while dropping them destroyed the beer name.
  let start = 0;
  let end = nameTokens.length;
  while (start < end && !/^#\d+$/.test(nameTokens[start]) && brandFolds.has(fold(nameTokens[start]))) start++;
  while (end > start && !/^#\d+$/.test(nameTokens[end - 1]) && brandFolds.has(fold(nameTokens[end - 1]))) end--;

  const out = [...brandTokens, ...nameTokens.slice(start, end)];
  // Last resort: never emit an empty query.
  return out.length ? out.join(' ') : (cleanName || cleanBrewery || name.trim());
}

export function cleanSearchQuery(brewery: string, name: string): string {
  return buildSearchQuery(brewery, name, foldToken);
}

// The rungs of the #382 query ladder, narrowest first. The narrow rung's term set is a
// superset of the wide rung's, so its result set is a subset: a caller that widens ONLY on
// a zero result can never see fewer candidates than it sees today. Rungs collapse to one
// entry whenever the folds agree, which is every all-Latin input — the Latin majority of
// the catalogue therefore pays nothing.
export function searchQueryLadder(brewery: string, name: string): string[] {
  const narrow = buildSearchQuery(brewery, name, unicodeFoldToken);
  const wide = cleanSearchQuery(brewery, name);
  return narrow === wide ? [narrow] : [narrow, wide];
}

// Packaging tokens of the #353 retry. #862: `tuba` (gift tube) and `keg <letter>` (the keg-type
// marker in `keg K 20l`) are curated entries, each proven by a live probe; `keg\s+[a-z]` stands
// before bare `keg` so the letter goes too. The #731 leading-descriptor check keeps the
// pre-#862 list (`LEADING_DESCRIPTOR_PACKAGING_PATTERN`): the #862 spec changes only #353.
const PACKAGING_PATTERN = /\b(?:can|cans|bottle|bottles|pack|\d+-?pack|tuba|keg\s+[a-z]|keg|\d+(?:[.,]\d+)?\s*(?:ml|cl|l))\b/gi;
const LEADING_DESCRIPTOR_PACKAGING_PATTERN = /\b(?:can|cans|bottle|bottles|pack|\d+-?pack|keg|\d+(?:[.,]\d+)?\s*(?:ml|cl|l))\b/gi;

const TRAILING_PACKAGING_SERIES = new RegExp('(?:\\s+' + PACKAGING_PATTERN.source + ')+\\s*$', 'iu');

function stripTrailingPackagingSeries(name: string): string {
  let out = name;
  let prev = '';
  while (prev !== out) {
    prev = out;
    out = out.replace(TRAILING_PACKAGING_SERIES, '').trim();
  }
  return out;
}

const TRAILING_SEPARATORS = /[\s\-–—:,]+$/;

// #862: rung A of the #353 retry — the trailing packaging series only, without the style
// descriptor cut that rung B (`stripDescriptorAndPackaging`) makes. Null when nothing is cut
// or nothing would be left.
export function stripTrailingPackaging(rawName: string): string | null {
  const originalClean = stripSearchNoise(rawName);
  const name = stripTrailingPackagingSeries(originalClean).replace(TRAILING_SEPARATORS, '').trim();
  return name.length > 0 && name !== originalClean ? name : null;
}

const STYLE_DESCRIPTOR_PATTERN = new RegExp(
  '^(.+?)\\s+(?:' +
  '(?:west\\s+coast|new\\s+england|hazy|american|double|imperial|triple|session|baltic|foreign\\s+extra)\\s+(?:ipa|apa|dipa|neipa|stout|porter|lager|pils|pilsner|gose|sour|ale)|' +
  '(?:pale|blonde|red|amber|dark|golden|brown)\\s+ale|' +
  '(?:tomato\\s+vegetable|tomato)\\s+gose|' +
  '(?:malt\\s+beer\\s+kvas|malt\\s+beer|hard\\s+seltzer)|' +
  '(?:flavoured\\s+beer|kwas\\s+chlebowy\\s+jasny|kwas\\s+chlebowy|piwo\\s+aromatyzowane)|' +
  '(?:jasny|jasne|ciemne|ciemny)\\s+(?:lager|pils|pelne)|' +
  '(?:světlý\\s+ležák|svetly\\s+lezak)|' +
  'niepasteryzowane|pasteryzowane|bezalkoholowe|alkofrei|alkoholfrei|nealko|' +
  'special\\s+edition|limited\\s+edition|edycja\\s+specjalna|' +
  'ipa|apa|dipa|neipa|tipa|stout|porter|lager|pils|pilsner|gose|sour|tripel|dubbel|quadrupel|kvas' +
  ')$',
  'iu',
);

// #353: Strip trailing generic style descriptors and packaging/format tokens
// when an Algolia query returns 0 candidates due to token over-constraint.
export function stripDescriptorAndPackaging(rawName: string): string | null {
  let name = stripTrailingPackagingSeries(stripSearchNoise(rawName));
  const styleMatch = STYLE_DESCRIPTOR_PATTERN.exec(name);
  if (styleMatch) {
    name = styleMatch[1].trim();
  }
  name = stripTrailingPackagingSeries(name);
  name = name.replace(TRAILING_SEPARATORS, '').trim();
  const originalClean = stripSearchNoise(rawName);
  return name.length > 0 && name !== originalClean ? name : null;
}

const LEADING_CATEGORY_DESCRIPTOR_PATTERN = /^(?:flavoured\s+beer|flavored\s+beer|piwo\s+aromatyzowane)(?:\s*[:\-\u2013\u2014]\s*|\s+)(.+)$/iu;

// #731: Strip a leading category descriptor ("Flavoured Beer Cannabis") only after #353
// leaves 0 candidates, and never when the remainder collapses to bare style/noise/digits.
export function stripLeadingCategoryDescriptor(rawName: string): string | null {
  const clean = stripSearchNoise(rawName);
  const match = LEADING_CATEGORY_DESCRIPTOR_PATTERN.exec(clean);
  if (!match) return null;
  const rest = match[1].trim();
  if (rest.length === 0 || rest === clean || normalizeName(rest) === '') return null;
  const withoutPackaging = rest.replace(LEADING_DESCRIPTOR_PACKAGING_PATTERN, '').trim();
  return normalizeName(withoutPackaging) !== '' ? rest : null;
}
