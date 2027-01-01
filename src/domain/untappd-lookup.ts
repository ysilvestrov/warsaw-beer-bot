import { Searcher, fuzzy } from 'fast-fuzzy';
import {
  breweryAliases,
  breweryAliasesMatch,
  breweryAliasContained,
  ABV_TOLERANCE,
  COLLAB_SEP,
  BREWERY_COLLAB_SEP,
  NAME_COLLAB_SEP,
  extractYear,
  nameKeys,
  intersects,
  stripBreweryFromName,
  leadingRun,
} from './matcher';
import { baseNormalize, containerTail, containerTwinKey, dropContainerTwins, stripContainerTail, normalizeBrewery, normalizeName, searchQueryLadder, stripDescriptorAndPackaging, stripTrailingPackaging, stripLeadingCategoryDescriptor, stripBreweryNoiseTypos, stripLeadingLegalFormPrefix, stripSearchNoise, stripLegalForm, canonicalizeBreweryBrand, BREWERY_NOISE, STYLE_WORDS, SPEC_LABEL_WORDS } from './normalize';
import { styleNameIdentity, survivingRawNameTokens, qualifiedNameIdentity, styleTranslationGroup } from './style-identity';
import { extractGrade, isAleStyle, isDark, extraDescriptorCount } from './czech-grade';
import {
  buildSearchUrl,
  type SearchResult,
  type BeerSearch,
} from '../sources/untappd/search';
import { HttpError } from '../sources/http';
import { ALGOLIA_HITS_PER_PAGE } from '../sources/untappd/algolia';
import { isBlockStatus } from '../sources/untappd/block';
import { dominantCandidate } from './rating-dominance';
import { nameIdentity, candidateIdentity, identityAllowsApprox, type NameIdentity } from './name-identity';
import { isMovedLetterName } from './moved-letter';
import { isColonPrefixTailMatch, extractColonTails, extractColonHead } from './colon-prefix';
import { digitIdentity, readNameDigits, type NameDigits } from './digit-identity';
import { seriesBannerBrand } from './series-banner';
import { styleGateFor, styleFamiliesContradict } from './style-veto';

const NAME_FUZZY_THRESHOLD = 0.85;

const STYLE_RETRY_TERMS: Readonly<Record<string, readonly string[]>> = {
  hefeweizen: ['Weissbier', 'Weizen', 'Hefeweizen'],
  witbier: ['Witbier', 'Blanche', 'White'],
};
const NEAR_TOKEN_SIM = 0.75;
const LONG_TOKEN_LENGTH = 7;
const GENERIC_TYPO_RESCUE_NAMES = new Set([
  'ipa', 'apa', 'neipa', 'dipa', 'tipa', 'pils', 'pilsner', 'lager', 'hell', 'helles',
  'stout', 'porter', 'weizen', 'wheat', 'saison', 'sour', 'gose', 'lambic',
  'barleywine', 'bock',
]);

const STYLE_ABBR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['ipa', new Set(['india pale ale'])],
  ['apa', new Set(['american pale ale'])],
  ['aipa', new Set(['american ipa', 'american india pale ale'])],
  ['dipa', new Set(['double ipa', 'imperial ipa', 'double india pale ale', 'imperial india pale ale'])],
  ['tipa', new Set(['triple ipa', 'triple india pale ale'])],
  ['neipa', new Set(['new england ipa', 'new england india pale ale'])],
]);

interface FuzzyTarget {
  value: string;
  exactOnly: boolean;
  restored: boolean;
  /** #1225: the inflected-brand reading; a candidate may match it only with ABV agreement. */
  extra?: true;
}

export type LookupOutcome =
  | { kind: 'matched'; result: SearchResult }
  | { kind: 'not_found'; searchUrls: string[]; candidates: SearchResult[] }
  | { kind: 'transient'; error: unknown }
  | { kind: 'blocked'; searchUrl: string };

export interface LookupArgs {
  brewery: string;
  name: string;
  style?: string | null;
  abv?: number | null;
  search: BeerSearch;
}

// Split a brewery name into individual parts for search queries.
// For non-collab breweries ("Magic Road Brewery") returns [brewery] unchanged.
// For collab breweries ("TankBusters/Blech.Brut/Yeast Side Labs Brewery")
// returns ["TankBusters", "Blech.Brut", "Yeast Side Labs Brewery"] so each
// part is tried as a separate Untappd search query. This avoids an unregistered
// collab partner poisoning the combined query to zero results.
function brewerySearchParts(brewery: string): string[] {
  const parts = brewery.split(BREWERY_COLLAB_SEP).map((p) => p.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [brewery];
}

// #271: the head of a name up to the first bare adjunct/flavour-LIST delimiter — a comma or
// " #<n>". Deliberately EXCLUDES the " - " dash (often a real sub-edition) and any token cap, both
// of which risk truncating a legitimate name. Returns null when there is no such delimiter or the
// head is empty / equal to the whole name.
const TAIL_LIST_DELIMITER = /,(?!\d)|\s#\d/;
function headBeforeTail(name: string): string | null {
  const m = TAIL_LIST_DELIMITER.exec(name);
  if (!m) return null;
  const head = name.slice(0, m.index).trim();
  return head && head !== name.trim() ? head : null;
}

const SERIES_MARKER = /(?:#\s*|\b(?:no|nr)\.\s*)(\d+)(?![\p{L}\p{N}]|[.,]\d)/giu;
const HAS_SERIES_MARKER = /(?:#|\b(?:no|nr)\.)\s*\d/i;

function numberedSeriesHead(name: string, brewery: string): string | null {
  const markers = [...name.matchAll(SERIES_MARKER)];
  if (markers.length !== 1) return null;
  const marker = markers[0];
  const prefix = name.slice(0, marker.index).trim();
  const tail = name.slice(marker.index + marker[0].length).trim();
  if (!prefix || !tail) return null;
  const head = `${prefix} #${marker[1]}`;
  const tailDigits = readNameDigits(tail);
  if (tailDigits.numbers.length || tailDigits.soft.length || tailDigits.versions.length || tailDigits.years.length) return null;
  if (digitIdentity(readNameDigits(name), readNameDigits(head), {
    input: { name, brewery }, candidate: { name: head, brewery },
  }) !== 'same') return null;
  return head;
}

// #353 / #485: Guards across matchAgainst and descriptor-retry paths. An input with a
// non-alcoholic descriptor or ABV <= 0.7 must never match an alcoholic candidate (>= 2.0%)
// and vice versa. Lookaround prevents decimal strengths ("5.0%") and alphanumeric tokens ("v0.0beta")
// from matching zero-strength markers while allowing "0 %", "0.00", and sentence punctuation ("0.0.").
const NON_ALCOHOLIC_REGEX =
  /(?:\b(?:bezalkoholow\w*|non[- ]?alcoholic|alkofrei|alkoholfrei|nealko|zero)\b|(?<![\p{L}\d.,])0(?:[,.]0+)?\s*%|(?<![\p{L}\d.,])0[,.]0+(?![\p{L}\d]|[.,]\d))/iu;
// Candidate names with unknown ABV must not treat bare "zero" (e.g. "Zero Gravity Conehead", #484)
// as non-alcoholic, while still matching "0 %"/"0.0"/"0.00".
const NON_ALCOHOLIC_CANDIDATE_NAME_REGEX =
  /(?:\b(?:bezalkoholow\w*|non[- ]?alcoholic|alkofrei|alkoholfrei|nealko)\b|(?<![\p{L}\d.,])0(?:[,.]0+)?\s*%|(?<![\p{L}\d.,])0[,.]0+(?![\p{L}\d]|[.,]\d))/iu;

function isAlcoholClassMismatch(inputAbv: number | null | undefined, rawName: string, cand: SearchResult): boolean {
  const isInputNonAlco = (inputAbv != null && Number.isFinite(inputAbv) && inputAbv <= 0.7) || NON_ALCOHOLIC_REGEX.test(rawName);
  const isCandNonAlco =
    (cand.abv != null && Number.isFinite(cand.abv) && cand.abv > 0 && cand.abv <= 0.7) ||
    (cand.style != null && NON_ALCOHOLIC_REGEX.test(cand.style)) ||
    ((cand.abv == null || !Number.isFinite(cand.abv) || cand.abv <= 0) &&
      NON_ALCOHOLIC_CANDIDATE_NAME_REGEX.test(cand.beer_name));

  if (isInputNonAlco && cand.abv != null && Number.isFinite(cand.abv) && cand.abv >= 2.0) return true;
  if (!isInputNonAlco && inputAbv != null && Number.isFinite(inputAbv) && inputAbv >= 2.0 && isCandNonAlco) return true;
  return false;
}

function isDescriptorAbvMismatch(inputAbv: number | null | undefined, candAbv: number | null | undefined): boolean {
  if (
    inputAbv == null ||
    candAbv == null ||
    !Number.isFinite(inputAbv) ||
    !Number.isFinite(candAbv) ||
    candAbv <= 0
  ) return false;
  return Math.abs(inputAbv - candAbv) > ABV_TOLERANCE;
}

function isNoiseTypoRescueSafe(
  inputAbv: number | null | undefined,
  identityName: string,
  result: SearchResult,
): boolean {
  if (isAlcoholClassMismatch(inputAbv, identityName, result)) return false;
  if (inputAbv != null && Number.isFinite(inputAbv)) {
    if (result.abv == null || !Number.isFinite(result.abv)) return false;
    if (inputAbv <= 0.7 && result.abv <= 0.7) return true;
    return result.abv > 0 && !isDescriptorAbvMismatch(inputAbv, result.abv);
  }
  return !isDescriptorAbvMismatch(inputAbv, result.abv);
}

// #1225: inflection endings after the common stem — of the name word (Polish adjectival and case
// endings) and of the brewery token (its own nominative forms).
const NAME_FORM_ENDINGS = new Set(['', 'a', 'e', 'y', 'i', 'o', 'u', 'ej', 'ego', 'emu', 'ich', 'ych', 'im', 'ym', 'ie', 'iej', 'iego']);
const BREWERY_FORM_ENDINGS = new Set(['', 'a', 'e', 'y', 'i', 'o']);
const LETTERS_ONLY = /^\p{L}+$/u;

/**
 * #1225: is `token` an inflected form of the brewery token `breweryToken` ('kamienne' of 'kamienna')?
 * Both tokens have at least 5 letters; their common stem has at least 4 and lacks at most the brewery
 * token's last letter; what follows the stem is an ending from the lists above. Equal tokens are not a
 * form: `stripBreweryFromName` already removes them.
 */
export function isInflectedBrandForm(token: string, breweryToken: string): boolean {
  if (token === breweryToken || /\s/.test(token) || /\s/.test(breweryToken)) return false;
  const word = [...token];
  const brand = [...breweryToken];
  if (!LETTERS_ONLY.test(token) || !LETTERS_ONLY.test(breweryToken)) return false;
  if (word.length < 5 || brand.length < 5) return false;
  let stem = 0;
  while (stem < word.length && stem < brand.length && word[stem] === brand[stem]) stem++;
  if (stem < 4 || stem < brand.length - 1) return false;
  return NAME_FORM_ENDINGS.has(word.slice(stem).join('')) && BREWERY_FORM_ENDINGS.has(brand.slice(stem).join(''));
}

// #1225: the whole name without its first word, when that word is an inflected form of a token of the
// brewery ('Kamienne NEIPA 15°' of 'Kamienna Brewery' -> 'NEIPA 15°'); otherwise null.
function nameWithoutInflectedBrand(name: string, breweryNorm: string): string | null {
  const trimmed = name.trim();
  const match = /^(\S+)\s+(\S.*)$/su.exec(trimmed);
  if (!match) return null;
  const first = baseNormalize(match[1]);
  if (first === '' || first.includes(' ')) return null;
  const brandTokens = breweryNorm.split(' ').filter(Boolean);
  return brandTokens.some((brand) => isInflectedBrandForm(first, brand)) ? match[2] : null;
}

function fuzzyTargets(name: string, brewery: string): FuzzyTarget[] {
  const breweryNorm = normalizeBrewery(brewery);
  const targets = new Map<string, FuzzyTarget>();
  const collabSides = NAME_COLLAB_SEP.test(name) ? name.split(NAME_COLLAB_SEP) : [];
  for (const [index, raw] of [name, ...collabSides].entries()) {
    const ident = nameIdentity(raw, breweryNorm);
    const value = ident.value;
    if (!value) continue;
    const tokenCount = value.split(' ').filter(Boolean).length;
    const exactOnly = index > 0 && tokenCount < 2;
    const existing = targets.get(value);
    targets.set(value, {
      value,
      exactOnly: (existing?.exactOnly ?? true) && exactOnly,
      // Conservative in the same direction as exactOnly: once any raw contributing
      // to this collision needed restoration, treat the merged target as restored
      // rather than last-writer-wins (no reachable collision exercises this today,
      // but the unsafe direction — silently dropping restored — is free to close).
      restored: (existing?.restored ?? false) || ident.restored,
    });
  }
  return Array.from(targets.values());
}

/**
 * #1225: an extra target for the whole name (never a collab side) without its opening inflected brewery form,
 * appended only when its value is not already one of the name's own targets. It feeds the stages that look for a
 * candidate matching SOME target; the abstentions and whole-input flags keep reading the own targets alone, so
 * the extra reading only adds matches and never changes how the name's own reading is judged. The stripped
 * reading can be a bare style word ('neipa'), so it exists only for an input with a known ABV, and a candidate
 * may match it only within `ABV_TOLERANCE` of that ABV (`extraTargetFits`).
 */
function withInflectedBrandTarget(own: FuzzyTarget[], name: string, brewery: string, abv: number | null): FuzzyTarget[] {
  if (abv == null || !Number.isFinite(abv)) return own;
  const breweryNorm = normalizeBrewery(brewery);
  const rest = nameWithoutInflectedBrand(name, breweryNorm);
  if (rest === null) return own;
  const ident = nameIdentity(rest, breweryNorm);
  if (!ident.value || own.some((target) => target.value === ident.value)) return own;
  return [...own, { value: ident.value, exactOnly: false, restored: ident.restored, extra: true }];
}

// Candidates are re-read at several stages, so give the candidate-side identity one name.
const candIdent = (c: SearchResult): NameIdentity => candidateIdentity(c.beer_name, c.brewery_name);
const candIdentValue = (c: SearchResult): string => candIdent(c).value;

// Among equally-valid name matches, prefer one whose ABV is within tolerance of the
// input's; otherwise the first (results are latest-first from the search page).
// NOTE: Stage 2b uses a score-aware variant (topScore guard) instead; this helper is
// only for Stage 2a / relaxedExact, where all candidates are equally ranked.
function pickByAbv(results: SearchResult[], abv: number | null): SearchResult {
  if (abv != null) {
    const hit = results.find((r) => r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) <= ABV_TOLERANCE);
    if (hit) return hit;
  }
  return results[0];
}

// Evidence-only pools (native aliases and complete identity aliases) must never
// inherit Algolia's rank-1 ordering when more than one beer remains plausible.
function pickUniqueByAbv(
  results: SearchResult[],
  abv: number | null,
  rejectAbvContradiction = false,
): SearchResult | null {
  const byBid = new Map<number, SearchResult[]>();
  for (const result of results) {
    const group = byBid.get(result.bid);
    if (group) group.push(result);
    else byBid.set(result.bid, [result]);
  }
  if (byBid.size === 1) {
    const [obs] = byBid.values();
    if (
      rejectAbvContradiction &&
      abv != null &&
      obs.some((r) => r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) > ABV_TOLERANCE)
    ) return null;
    return pickByAbv(obs, abv);
  }
  if (abv == null) return null;
  const nearGroups = Array.from(byBid.values()).filter((obs) =>
    obs.some((r) => r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) <= ABV_TOLERANCE + 1e-9),
  );
  if (nearGroups.length !== 1) return null;
  const [winnerObs] = nearGroups;
  const winner = winnerObs.find((r) => r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) <= ABV_TOLERANCE);
  if (!winner) return null;
  if (
    rejectAbvContradiction &&
    winnerObs.some((r) => r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) > ABV_TOLERANCE)
  ) return null;
  return winner;
}

interface ScoredCandidate {
  result: SearchResult;
  score: number;
}

// Approximate scores identify the best evidence tier, but equal scores do not identify a
// beer. A unique top result keeps the existing behaviour; a tie needs popularity evidence,
// with ABV acting only as dominantCandidate's veto.
function pickScoredCandidate(
  matches: ScoredCandidate[],
  abv: number | null,
): SearchResult | null {
  const bestByBid = new Map<number, ScoredCandidate>();
  for (const match of matches) {
    const existing = bestByBid.get(match.result.bid);
    if (!existing || match.score > existing.score) bestByBid.set(match.result.bid, match);
  }

  const unique = Array.from(bestByBid.values());
  if (unique.length === 0) return null;

  const topScore = Math.max(...unique.map((match) => match.score));
  const top = unique
    .filter((match) => match.score === topScore)
    .map((match) => match.result);
  if (top.length === 1) return top[0];
  if (top.some((result) => result.rating_count === undefined)) return null;
  return dominantCandidate(top, abv);
}

// #964: the distinct candidates sharing the top score — the tie a terminal not_found ended on.
function topScoredResults(matches: ScoredCandidate[]): SearchResult[] {
  const bestByBid = new Map<number, ScoredCandidate>();
  for (const match of matches) {
    const existing = bestByBid.get(match.result.bid);
    if (!existing || match.score > existing.score) bestByBid.set(match.result.bid, match);
  }
  const unique = Array.from(bestByBid.values());
  if (unique.length === 0) return [];
  const topScore = Math.max(...unique.map((match) => match.score));
  return unique.filter((match) => match.score === topScore).map((match) => match.result);
}

// #964: a scored tie matchAgainst ended on, with the strict pool (after #636) and the raw response size of that query.
interface ScoredTie {
  tied: SearchResult[];
  strictPool: SearchResult[];
  rawCount: number;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let aIndex = 1; aIndex <= a.length; aIndex += 1) {
    const current = [aIndex];
    for (let bIndex = 1; bIndex <= b.length; bIndex += 1) {
      current[bIndex] = Math.min(
        current[bIndex - 1] + 1,
        previous[bIndex] + 1,
        previous[bIndex - 1] + (a[aIndex - 1] === b[bIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function hasBoundedBreweryTypo(input: string, candidate: string): boolean {
  const inputTokens = normalizeBrewery(input).split(' ').filter(Boolean);
  const candidateTokens = normalizeBrewery(candidate).split(' ').filter(Boolean);
  if (inputTokens.length === 0 || candidateTokens.length === 0) return false;

  const [shorter, longer] = inputTokens.length <= candidateTokens.length
    ? [inputTokens, candidateTokens]
    : [candidateTokens, inputTokens];

  if (
    longer.length > shorter.length &&
    longer.slice(0, shorter.length).some((_, index) =>
      longer.filter((__, longerIndex) => longerIndex !== index)
        .slice(0, shorter.length)
        .every((token, tokenIndex) => token === shorter[tokenIndex]),
    )
  ) return false;

  const changed = shorter
    .map((token, index) => [token, longer[index]] as const)
    .filter(([left, right]) => left !== right);
  if (changed.length !== 1) return false;

  const [left, right] = changed[0];
  if (left.length < 5 || right.length < 5) return false;
  const distance = editDistance(left, right);
  return distance >= 1 && distance <= 2;
}

function hasExactBrandRemainder(
  candidateName: string,
  inputBreweryAliases: string[],
  inputName: string,
): boolean {
  const target = baseNormalize(inputName);
  if (target.length === 0) return false;
  candidateName = stripContainerTail(candidateName);
  const numericTokens = (value: string) =>
    baseNormalize(value).split(' ').filter((token) => /\p{N}/u.test(token));
  if (numericTokens(candidateName).join(' ') !== numericTokens(inputName).join(' ')) return false;

  return candidateName.split(/\s*\/\s*/).some((part) => {
    const candidateTokens = baseNormalize(part).split(' ').filter(Boolean);
    return inputBreweryAliases.some((alias) => {
      const aliasTokens = alias.split(' ').filter(Boolean);
      if (aliasTokens.length === 0 || candidateTokens.length <= aliasTokens.length) return false;
      if (!aliasTokens.every((token, index) => candidateTokens[index] === token)) return false;
      return candidateTokens.slice(aliasTokens.length).join(' ') === target;
    });
  });
}

function nameTokens(norm: string): string[] {
  return norm.split(' ').filter((t) => t.length >= 2);
}

function singleTokenCollabParts(brewery: string): Set<string> {
  const parts = brewery.split(BREWERY_COLLAB_SEP).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return new Set();
  return new Set(
    parts
      .map(normalizeBrewery)
      .filter((part) => part !== '' && !part.includes(' ')),
  );
}

function differsOnlyByCollabTokenBoundary(
  inputTokens: readonly string[],
  candidateName: string,
  collabParts: ReadonlySet<string>,
): boolean {
  const candidateTokens = normalizeName(candidateName).split(' ').filter(Boolean);
  const splitLength = candidateTokens.length - inputTokens.length + 1;
  if (splitLength < 2) return false;

  return inputTokens.some((token, inputIndex) => {
    if (!collabParts.has(token)) return false;
    if (!inputTokens.slice(0, inputIndex).every(
      (prefixToken, index) => prefixToken === candidateTokens[index],
    )) return false;

    const split = candidateTokens.slice(inputIndex, inputIndex + splitLength);
    if (split.length !== splitLength || split.join('') !== token) return false;

    return inputTokens.slice(inputIndex + 1).every(
      (suffixToken, index) =>
        suffixToken === candidateTokens[inputIndex + splitLength + index],
    );
  });
}

function collabTokenBoundaryRescue(
  input: { brewery: string; name: string; abv: number | null },
  strictPool: SearchResult[],
): SearchResult | null {
  const inputYear = extractYear(input.name);
  const inputAbv = input.abv;
  if (inputYear === null || inputAbv === null) return null;

  const collabParts = singleTokenCollabParts(input.brewery);
  if (collabParts.size === 0) return null;
  const inputTokens = normalizeName(input.name).split(' ').filter(Boolean);

  const matches = strictPool.filter((candidate) =>
    extractYear(candidate.beer_name) === inputYear &&
    candidate.abv !== null &&
    Math.abs(candidate.abv - inputAbv) <= ABV_TOLERANCE &&
    differsOnlyByCollabTokenBoundary(inputTokens, candidate.beer_name, collabParts),
  );
  const unique = Array.from(new Map(matches.map((candidate) => [candidate.bid, candidate])).values());
  return unique.length === 1 ? unique[0] : null;
}

// #769: When top-scored candidates tie in Stage 2a.5 / Stage 2b and dominantCandidate cannot
// select a winner, disambiguate candidates from co-brewers of a collaboration brewery by ABV.
function collabCoBrewerTiebreak(
  input: { brewery: string; name: string; abv: number | null },
  matches: ScoredCandidate[],
): SearchResult | null {
  const inputAbv = input.abv;
  if (inputAbv == null || !Number.isFinite(inputAbv)) return null;

  const rawParts = input.brewery.split(BREWERY_COLLAB_SEP).map((p) => p.trim()).filter(Boolean);
  if (rawParts.length < 2) return null;
  const collabParts = rawParts.map(normalizeBrewery).filter(Boolean);
  if (collabParts.length < 2) return null;

  const bestByBid = new Map<number, ScoredCandidate>();
  for (const match of matches) {
    const existing = bestByBid.get(match.result.bid);
    if (!existing || match.score > existing.score) bestByBid.set(match.result.bid, match);
  }
  const unique = Array.from(bestByBid.values());
  if (unique.length < 2) return null;

  const topScore = Math.max(...unique.map((m) => m.score));
  const top = unique.filter((m) => m.score === topScore).map((m) => m.result);
  if (top.length < 2) return null;

  // All candidates in the tie must have identical candidate identity
  const firstIdent = candIdentValue(top[0]);
  if (!top.every((r) => candIdentValue(r) === firstIdent)) return null;

  // All candidates must have a known finite ABV
  if (top.some((r) => r.abv == null || !Number.isFinite(r.abv))) return null;

  // Pigeonhole principle & combinatorial bounds: distinct assignment is impossible
  // if there are more tied candidates than collaboration parts, and cap search space.
  if (top.length > collabParts.length || top.length > 5) return null;

  // Each candidate must strictly match a different collab part (injective assignment)
  const candidateParts = top.map((cand) => {
    const aliases = breweryAliases(cand.brewery_name);
    return collabParts.filter((part) => breweryAliasesMatch(aliases, [part]));
  });
  if (candidateParts.some((parts) => parts.length === 0)) return null;

  // Injective bipartite assignment via polynomial augmenting path (O(V * E))
  const partOwner = new Map<string, number>();
  const canAssignPart = (candIdx: number, visited: Set<string>): boolean => {
    for (const part of candidateParts[candIdx]) {
      if (visited.has(part)) continue;
      visited.add(part);
      const owner = partOwner.get(part);
      if (owner === undefined || canAssignPart(owner, visited)) {
        partOwner.set(part, candIdx);
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < top.length; i++) {
    if (!canAssignPart(i, new Set<string>())) return null;
  }

  // Calculate delta to input ABV for each candidate
  const candidatesWithDelta = top.map((cand) => ({
    cand,
    delta: Math.abs((cand.abv as number) - inputAbv),
  }));

  // Sort by delta ascending
  candidatesWithDelta.sort((a, b) => a.delta - b.delta);
  const best = candidatesWithDelta[0];
  const secondBest = candidatesWithDelta[1];

  // Best candidate must be within ABV_TOLERANCE and strictly closer than second best
  // (with epsilon tolerance for IEEE 754 float drift on equidistant values)
  if (best.delta > ABV_TOLERANCE) return null;
  if (secondBest.delta - best.delta <= 1e-6) return null;

  return best.cand;
}

function bestTokenScore(token: string, others: string[]): number {
  return Math.max(0, ...others.map((other) => fuzzy(token, other)));
}

function tokenCovered(token: string, others: string[]): boolean {
  return bestTokenScore(token, others) >= NEAR_TOKEN_SIM;
}

export function coverageScore(needles: string[], haystack: string[]): number | null {
  if (needles.length === 0 || !needles.every((token) => tokenCovered(token, haystack))) {
    return null;
  }
  const total = needles.reduce((sum, token) => sum + bestTokenScore(token, haystack), 0);
  return total / needles.length;
}

export function hasLongSharedToken(a: string[], b: string[]): boolean {
  return a.some((left) =>
    left.length >= LONG_TOKEN_LENGTH &&
    b.some((right) => right.length >= LONG_TOKEN_LENGTH && fuzzy(left, right) >= NEAR_TOKEN_SIM),
  );
}

const CIDER_CATEGORY_TOKENS = new Set(['cydr', 'cider']);
const CIDER_STYLE_REGEX = /^(?:cider|cydr)\b/i;
const CIDER_PRODUCER_REGEX = /\b(?:cider|cydr|cydrownia)\b/i;

function isCiderCandidate(cand: SearchResult, inputStyle?: string | null, inputBrewery?: string): boolean {
  const candStyle = cand.style?.trim() ?? '';
  if (candStyle !== '' && candStyle.toLowerCase() !== 'other') {
    return CIDER_STYLE_REGEX.test(candStyle);
  }
  if (inputStyle && CIDER_STYLE_REGEX.test(inputStyle.trim())) return true;
  return CIDER_PRODUCER_REGEX.test(cand.brewery_name) || (inputBrewery != null && CIDER_PRODUCER_REGEX.test(inputBrewery));
}

function stripCiderCategory(norm: string): string | null {
  const tokens = norm.split(' ').filter(Boolean);
  const kept = tokens.filter((t) => !CIDER_CATEGORY_TOKENS.has(t));
  if (kept.length === 0 || kept.length === tokens.length) return null;
  return kept.join(' ');
}

function addCandidateVariant(variants: Map<string, number>, value: string, strippedPenaltyTokens: number): void {
  const existing = variants.get(value);
  if (existing === undefined || strippedPenaltyTokens < existing) {
    variants.set(value, strippedPenaltyTokens);
  }
}

function nearNameScore(
  targetValue: string,
  candidate: SearchResult,
  singletonStrictPool: boolean,
  confirmedBrandAliases: readonly string[] = [],
  stripCider = false,
): number | null {
  if (nameTokens(targetValue).length === 0) return null;

  const targetVariants = [targetValue];
  if (stripCider) {
    const strippedTarget = stripCiderCategory(targetValue);
    if (strippedTarget && nameTokens(strippedTarget).length > 0) {
      targetVariants.push(strippedTarget);
    }
  }

  const candidateNameNorm = normalizeName(candidate.beer_name);
  const candidateBreweryNorm = normalizeBrewery(candidate.brewery_name);
  const candId = candIdentValue(candidate);
  const candidateVariants = new Map<string, number>();
  addCandidateVariant(candidateVariants, candidateNameNorm, 0);
  addCandidateVariant(candidateVariants, stripBreweryFromName(candidateNameNorm, candidateBreweryNorm), 0);
  addCandidateVariant(candidateVariants, candId, 0);

  if (confirmedBrandAliases.length > 0) {
    for (const base of new Set([candidateNameNorm, candId])) {
      const baseLen = nameTokens(base).length;
      for (const alias of confirmedBrandAliases) {
        const stripped = stripBreweryFromName(base, alias);
        if (stripped !== base) {
          const penaltyTokens = Math.max(1, baseLen - nameTokens(stripped).length);
          addCandidateVariant(candidateVariants, stripped, penaltyTokens);
        }
      }
    }
  }

  if (stripCider) {
    for (const [variant, penaltyTokens] of [...candidateVariants.entries()]) {
      const strippedCandidate = stripCiderCategory(variant);
      if (strippedCandidate) {
        addCandidateVariant(candidateVariants, strippedCandidate, penaltyTokens);
      }
    }
  }

  let best: number | null = null;
  for (const targetVariant of targetVariants) {
    const targetTokens = nameTokens(targetVariant);
    if (targetTokens.length === 0) continue;

    for (const [variant, strippedAliasTokens] of candidateVariants.entries()) {
      const candidateTokens = nameTokens(variant);
      if (candidateTokens.length === 0) continue;
      const aliasPenalty = strippedAliasTokens * 0.03;

      let targetCovered = coverageScore(targetTokens, candidateTokens);
      // #746: A single-token target must match its candidate counterpart exactly if the candidate has extra tokens;
      // a fuzzy typo combined with extra tokens (e.g. `jozsef` -> `10th Anniversary Collab: Josef`) is never a near-match.
      if (targetTokens.length === 1 && candidateTokens.length > 1 && targetCovered != null && targetCovered < 1.0) {
        targetCovered = null;
      }
      if (targetCovered != null) {
        const extraPenalty = Math.max(0, candidateTokens.length - targetTokens.length) * 0.03 + aliasPenalty;
        const score = targetCovered - extraPenalty;
        best = best == null ? score : Math.max(best, score);
      }

      const candidateCovered = coverageScore(candidateTokens, targetTokens);
      if (candidateCovered != null) {
        const extraPenalty = Math.max(0, targetTokens.length - candidateTokens.length) * 0.03 + aliasPenalty;
        const score = candidateCovered - extraPenalty;
        best = best == null ? score : Math.max(best, score);
      }

      // Last resort for reviewed one-candidate search results: the brewery gate is
      // strict and the names share a distinctive long token, but each side has one
      // extra descriptor ("Lagerbier ungespundet" vs "Schammelsdorfer Lagerbier").
      if (singletonStrictPool && hasLongSharedToken(targetTokens, candidateTokens)) {
        best = best == null ? 0.7 : Math.max(best, 0.7);
      }
    }
  }

  return best;
}

function nativeNameKeyMatches(candidate: SearchResult, inputKeys: Set<string>): boolean {
  return [candidate.beer_name, ...(candidate.alias_alt ?? [])].some((name) =>
    intersects(nameKeys(name, candidate.brewery_name), inputKeys),
  );
}

function nativeNearNameScore(
  targetValue: string,
  candidate: SearchResult,
  singletonNativePool: boolean,
): number | null {
  const scores = [candidate.beer_name, ...(candidate.alias_alt ?? [])]
    .map((beer_name) => nearNameScore(targetValue, { ...candidate, beer_name }, singletonNativePool))
    .filter((score): score is number => score != null);
  return scores.length > 0 ? Math.max(...scores) : null;
}

function aliasTokensCoveredBy(tokens: string[], aliases: string[]): boolean {
  return aliases.some((alias) => {
    const aliasTokens = nameTokens(alias);
    return aliasTokens.length > 0 && aliasTokens.every((token) => tokenCovered(token, tokens));
  });
}

function aliasTokensCoveredTwoWay(tokens: string[], aliases: string[]): boolean {
  return aliases.some((alias) => {
    const aliasTokens = nameTokens(alias);
    if (aliasTokens.length === 0 || tokens.length === 0) return false;
    return (
      aliasTokens.every((token) => tokenCovered(token, tokens)) &&
      tokens.every((token) => tokenCovered(token, aliasTokens))
    );
  });
}

function swappedBrandNameScore(
  targetValue: string,
  inputBreweryAliases: string[],
  candidate: SearchResult,
): number | null {
  const targetTokens = nameTokens(targetValue);
  if (targetTokens.length === 0) return null;
  const candidateCleanTokens = nameTokens(
    stripBreweryFromName(
      baseNormalize(stripSearchNoise(candidate.beer_name)),
      normalizeBrewery(candidate.brewery_name),
    ),
  );
  const candidateNameTokens = nameTokens(normalizeName(candidate.beer_name));
  const candidateBreweryAliases = breweryAliases(candidate.brewery_name);

  if (
    aliasTokensCoveredBy(candidateNameTokens, inputBreweryAliases) &&
    aliasTokensCoveredBy(targetTokens, candidateBreweryAliases)
  ) {
    if (aliasTokensCoveredTwoWay(candidateCleanTokens, inputBreweryAliases)) {
      return 0.74;
    }
    return 0.72;
  }
  return null;
}

function exactSwappedBrandNameScore(
  targetValue: string,
  inputBreweryAliases: string[],
  candidate: SearchResult,
): number | null {
  const targetTokens = nameTokens(targetValue);
  if (targetTokens.length === 0) return null;
  const candidateCleanName = stripBreweryFromName(
    baseNormalize(stripSearchNoise(candidate.beer_name)),
    normalizeBrewery(candidate.brewery_name),
  );
  const candidateNameTokens = nameTokens(candidateCleanName);
  const candidateBreweryAliases = breweryAliases(candidate.brewery_name);

  if (
    aliasTokensCoveredTwoWay(candidateNameTokens, inputBreweryAliases) &&
    aliasTokensCoveredTwoWay(targetTokens, candidateBreweryAliases)
  ) {
    return 0.72;
  }
  return null;
}

function normalizeIdentityAlias(s: string): string {
  const norm = baseNormalize(s);
  const parts = norm.split(' ');
  let i = 0;
  while (i < parts.length - 1 && BREWERY_NOISE.has(parts[i])) {
    i++;
  }
  return parts.slice(i).join(' ');
}


const SUPERSCRIPT_FOOTNOTE_RE = /[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?=\s|\/|$)/gu;

function extractBreweryRawTail(rawBrewery: string, candAlias: string): string | null {
  const aliasTokens = candAlias.split(' ').filter(Boolean);
  if (aliasTokens.length === 0) return null;

  const cleaned = stripLegalForm(canonicalizeBreweryBrand(rawBrewery))
    .replace(SUPERSCRIPT_FOOTNOTE_RE, '')
    .trim();
  if (!cleaned) return null;

  const rawTokens = cleaned.split(/\s+/).filter(Boolean);
  let aliasIdx = 0;
  const tailTokens: string[] = [];

  for (const rawTok of rawTokens) {
    if (aliasIdx === aliasTokens.length) {
      tailTokens.push(rawTok);
      continue;
    }

    const pieces = rawTok.split(/([^\p{L}\p{N}]+)/u).filter(Boolean);
    let pieceIdx = 0;
    while (pieceIdx < pieces.length && aliasIdx < aliasTokens.length) {
      const pieceNorms = baseNormalize(pieces[pieceIdx])
        .split(' ')
        .filter((t) => t && !BREWERY_NOISE.has(t) && !/^\d+$/.test(t));
      if (pieceNorms.length === 0) {
        pieceIdx++;
        continue;
      }
      if (
        pieceNorms.length <= aliasTokens.length - aliasIdx &&
        pieceNorms.every((t, j) => t === aliasTokens[aliasIdx + j])
      ) {
        aliasIdx += pieceNorms.length;
        pieceIdx++;
      } else {
        return null;
      }
    }

    if (aliasIdx === aliasTokens.length && pieceIdx < pieces.length) {
      const rem = pieces.slice(pieceIdx).join('').replace(/^[-–—/:,.\s]+/u, '').trim();
      if (rem) tailTokens.push(rem);
    }
  }

  if (aliasIdx < aliasTokens.length) return null;

  while (tailTokens.length > 0 && BREWERY_NOISE.has(baseNormalize(tailTokens[tailTokens.length - 1]))) {
    tailTokens.pop();
  }
  const rawTail = tailTokens.join(' ').trim();
  return rawTail || null;
}

export async function lookupBeer(
  rawArgs: LookupArgs,
  headRetried = false,
  descriptorRetried = false,
  // #636: the #271/#353 retries call back with a shortened name (` #N` tail cut, brackets and grades dropped); the
  // digit filter must keep judging by the digits of the ORIGINAL name, or `Juicy Trap #19` would match `Juicy Trap`.
  originalDigits?: NameDigits,
  // The same raw text supplies the ale-name veto even after retry stripping.
  originalName?: string,
  noiseTypoRetried = false,
  sharedQueryCache?: Map<string, SearchResult[]>,
  leadingDescriptorRetried = false,
): Promise<LookupOutcome> {
  // #1164: cut the container once, before any stage reads the raw name; the retries below inherit the clean name.
  const args: LookupArgs = { ...rawArgs, name: stripContainerTail(rawArgs.name) };
  const { brewery, name, abv = null } = args;
  const inputBreweryAliases = breweryAliases(brewery);
  const normalizedInputName = baseNormalize(name);
  const nameSides = (NAME_COLLAB_SEP.test(name) ? name.split(NAME_COLLAB_SEP) : [])
    .map((s) => s.trim())
    .filter(Boolean);
  // #465: drop empty candidate names so bare brewery brand is never admitted into inputIdentityAliases
  // #501, #401: normalize aliases without leading brewery noise, and include multi-token collab sides
  const inputIdentityAliases = new Set<string>();
  for (const alias of inputBreweryAliases) {
    const strippedName = stripBreweryFromName(normalizedInputName, alias);
    for (const candidateName of [normalizedInputName, strippedName]) {
      if (candidateName.trim() === '') continue;
      inputIdentityAliases.add(baseNormalize(`${alias} ${candidateName}`));
      const clean = normalizeIdentityAlias(`${alias} ${candidateName}`);
      if (clean) inputIdentityAliases.add(clean);
    }
  }
  if (inputBreweryAliases.length > 0 && nameSides.length > 1) {
    for (const side of nameSides) {
      // When input brewery is present, collab sides must still be anchored by input brewery alias
      for (const alias of inputBreweryAliases) {
        const strippedSide = stripBreweryFromName(baseNormalize(side), alias);
        for (const cand of [baseNormalize(side), strippedSide]) {
          if (cand.trim() === '') continue;
          inputIdentityAliases.add(baseNormalize(`${alias} ${cand}`));
          const clean = normalizeIdentityAlias(`${alias} ${cand}`);
          if (clean) inputIdentityAliases.add(clean);
        }
      }
    }
  }
  // #1225: `ownTargets` are the name's own readings; `targetNames` adds the inflected-brand reading for the
  // positive matching stages only (see withInflectedBrandTarget).
  const ownTargets = fuzzyTargets(name, brewery);
  const targetNames = withInflectedBrandTarget(ownTargets, name, brewery, abv);
  const extraTargetFits = (target: FuzzyTarget, result: SearchResult): boolean =>
    !target.extra ||
    (abv != null && result.abv != null && Number.isFinite(result.abv) && result.abv > 0 &&
      Math.abs(result.abv - abv) <= ABV_TOLERANCE);
  const inputDigits = originalDigits ?? readNameDigits(rawArgs.name);
  const identityName = originalName ?? name;
  const inputContext = { name: identityName, style: args.style, brewery: args.brewery };
  const hasExplicitSeriesMarker = HAS_SERIES_MARKER.test(identityName);
  const parts = brewerySearchParts(brewery);
  const triedUrls: string[] = [];
  const triedQueries = new Set<string>();
  const queryCache = sharedQueryCache ?? new Map<string, SearchResult[]>();
  const seenCandidates: SearchResult[] = [];
  const notFound = (): LookupOutcome => ({
    kind: 'not_found',
    searchUrls: triedUrls,
    candidates: seenCandidates,
  });

  // #659: the digit-filtered STRICT pool of the latest matchAgainst call, and every such pool this lookup
  // refused. The moved-letter rescue reads only these, so the brewery gate and #636 still apply.
  let lastStrictPool: SearchResult[] = [];
  const refusedStrictPools: SearchResult[] = [];
  // The rescue decides at most once per lookup: a match judge() proposed and a caller vetoed is not revived.
  let rescueDecided = false;
  // #511: true if any refused matchAgainst call saw a truncated Algolia page.
  let refusedTruncatedPage = false;
  // #511: distinct bids of every explicit identityHit (alias_alt) seen by a refused matchAgainst call, accumulated
  // across pages: two claims on separate pages, outside any strict pool, are as ambiguous as two on one page.
  const refusedIdentityBids = new Set<number>();
  let lastIdentityHitBids: number[] = [];
  // #964: the scored tie the latest matchAgainst call ended on with a terminal not_found, or null.
  let lastTie: ScoredTie | null = null;
  // #746: Untappd names with serial/line prefix through a colon (<prefix>: <tail>) when
  // the menu/tap gives only the tail. Refusal refinement on strict pools only.
  const colonPrefixRescue = (pool: SearchResult[]): SearchResult | null => {
    const cleanTargets = (NAME_COLLAB_SEP.test(name) ? name.split(NAME_COLLAB_SEP) : [name])
      .map((s) => baseNormalize(stripSearchNoise(s)))
      .filter(Boolean);
    const targetValues = new Set([
      ...cleanTargets,
      ...ownTargets.map((t) => t.value),
    ]);
    // If the pool contains a candidate whose clean name or identity directly equals the target,
    // the existing stages refused this pool for a reason the rescue must not overrule.
    if (pool.some((result) => {
      const candNorm = baseNormalize(stripSearchNoise(result.beer_name));
      const candId = candIdent(result).value;
      const stripped = stripBreweryFromName(candNorm, normalizeBrewery(result.brewery_name));
      return targetValues.has(candNorm) || targetValues.has(candId) || targetValues.has(stripped);
    })) {
      return null;
    }
    const hits = new Map<number, SearchResult>();
    for (const result of pool) {
      if (isAlcoholClassMismatch(abv, identityName, result)) continue;
      if (!isColonPrefixTailMatch(name, result.beer_name)) continue;
      if (abv != null) {
        if (result.abv == null || Math.abs(result.abv - abv) > ABV_TOLERANCE) continue;
      } else {
        // Without input ABV evidence, a single-token tail cannot discriminate.
        // Check whether the tail that actually matched the input has > 1 token.
        const tails = extractColonTails(result.beer_name);
        const hasMultiTokenMatch = tails.some((tail) => {
          const normTail = baseNormalize(stripSearchNoise(tail));
          return cleanTargets.some((t) => t === normTail && t.split(' ').filter(Boolean).length > 1);
        });
        if (!hasMultiTokenMatch) continue;
      }
      hits.set(result.bid, result);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
  };
  const movedLetterRescue = (pool: SearchResult[]): SearchResult | null => {
    if (abv == null) return null;
    const targets = ownTargets.filter((target) => !target.exactOnly && !target.restored);
    // An exact-identity candidate means the input is not a typo of a neighbour: abstain (the existing
    // stages refused this pool for a reason the rescue must not overrule).
    if (pool.some((result) => targets.some((target) => target.value === candIdent(result).value))) return null;
    const hits = new Map<number, SearchResult>();
    for (const result of pool) {
      if (result.abv == null || Math.abs(result.abv - abv) > ABV_TOLERANCE) continue;
      const cand = candIdent(result);
      if (cand.restored) continue;
      if (isAlcoholClassMismatch(abv, identityName, result)) continue;
      if (targets.some((target) => isMovedLetterName(target.value, cand.value))) hits.set(result.bid, result);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
  };
  // #927: Narrow refusal refinement for bare non-style stems (`Mango 15°` -> `Mango Fruit Ale`,
  // `Piernikowe 18°` -> `Piernikowe Ale`) when Stage 2a.5 ties or misses. Checks `identityName`
  // so an explicit stripped style word (`IPA`, `Lager`, ...) remains protected even after retries.
  const styleAleSuffixRescue = (pool: SearchResult[]): SearchResult | null => {
    if (abv == null || !Number.isFinite(abv)) return null;
    const breweryNorm = normalizeBrewery(brewery);
    const origIdent = nameIdentity(identityName, breweryNorm);
    if (origIdent.restored || origIdent.value === '') return null;
    const origClean = stripBreweryFromName(baseNormalize(stripSearchNoise(identityName)), breweryNorm);
    if (origClean !== origIdent.value) return null;

    const ident = nameIdentity(name, breweryNorm);
    if (ident.restored || ident.value === '') return null;
    const cleanInput = stripBreweryFromName(baseNormalize(stripSearchNoise(name)), breweryNorm);
    if (cleanInput !== ident.value || ident.value !== origIdent.value) return null;

    if (pool.some((result) => {
      const candNorm = baseNormalize(stripSearchNoise(result.beer_name));
      const candId = candIdent(result).value;
      const stripped = stripBreweryFromName(candNorm, normalizeBrewery(result.brewery_name));
      return candNorm === ident.value || candId === ident.value || stripped === ident.value;
    })) {
      return null;
    }

    const hits = new Map<number, SearchResult>();
    for (const result of pool) {
      if (isAlcoholClassMismatch(abv, identityName, result)) continue;
      if (
        result.abv == null ||
        !Number.isFinite(result.abv) ||
        result.abv <= 0 ||
        Math.abs(result.abv - abv) > ABV_TOLERANCE
      ) continue;
      const candClean = stripBreweryFromName(
        baseNormalize(stripSearchNoise(result.beer_name)),
        normalizeBrewery(result.brewery_name),
      );
      if (candClean !== `${ident.value} ale` && candClean !== `${ident.value} fruit ale`) continue;
      hits.set(result.bid, result);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
  };

  // #933: Terminal rescue when a shop appends a beer descriptor/style tail into the brewery field
  // (e.g. `Amber Bezalkoholowe IPA Brewery` / `IPA 0% 12°`). Reads only refusedStrictPools and seenCandidates.
  const breweryTailSplitRescue = (pool: SearchResult[]): SearchResult | null => {
    if (BREWERY_COLLAB_SEP.test(brewery)) return null;
    const inputBreweryNorm = normalizeBrewery(brewery);
    if (!inputBreweryNorm) return null;

    if (
      seenCandidates.some((c) =>
        breweryAliases(c.brewery_name).some(
          (ca) => ca === inputBreweryNorm || leadingRun(ca, inputBreweryNorm),
        ),
      )
    ) {
      return null;
    }

    const origClean = stripBreweryFromName(baseNormalize(stripSearchNoise(identityName)), inputBreweryNorm);
    const cleanInput = stripBreweryFromName(baseNormalize(stripSearchNoise(name)), inputBreweryNorm);
    const nonRestoredTargets = new Set(
      [...ownTargets, ...rowTargets].filter((t) => !t.restored).map((t) => t.value),
    );
    if (
      pool.some((result) => {
        const candNorm = baseNormalize(stripSearchNoise(result.beer_name));
        const candId = candIdent(result);
        const stripped = stripBreweryFromName(candNorm, normalizeBrewery(result.brewery_name));
        return (
          (cleanInput !== '' && (candNorm === cleanInput || stripped === cleanInput)) ||
          (origClean !== '' && (candNorm === origClean || stripped === origClean)) ||
          (!candId.restored && nonRestoredTargets.has(candId.value))
        );
      })
    ) {
      return null;
    }

    const hits = new Map<number, SearchResult>();
    for (const result of pool) {
      const matchingAliases = breweryAliases(result.brewery_name)
        .filter((ca) => leadingRun(inputBreweryNorm, ca) && inputBreweryNorm !== ca)
        .sort((a, b) => {
          const tokDiff = b.split(' ').filter(Boolean).length - a.split(' ').filter(Boolean).length;
          return tokDiff !== 0 ? tokDiff : b.length - a.length;
        });

      let matchedAlias: string | null = null;
      let rawTail: string | null = null;
      for (const ca of matchingAliases) {
        const tail = extractBreweryRawTail(brewery, ca);
        if (tail) {
          matchedAlias = ca;
          rawTail = tail;
          break;
        }
      }
      if (!matchedAlias || !rawTail) continue;

      const reconstructedRaw = `${rawTail} ${identityName}`;
      const reconNorm = stripBreweryFromName(normalizeName(reconstructedRaw), matchedAlias);
      const reconSet = new Set(reconNorm.split(' ').filter(Boolean));
      const candNormName = stripBreweryFromName(normalizeName(result.beer_name), normalizeBrewery(result.brewery_name));
      const candSet = new Set(candNormName.split(' ').filter(Boolean));
      if (reconSet.size === 0 || candSet.size === 0 || reconSet.size !== candSet.size) continue;
      if ([...reconSet].some((t) => !candSet.has(t))) continue;

      if (isAlcoholClassMismatch(abv, reconstructedRaw, result)) continue;
      if (styleFamiliesContradict(reconstructedRaw, result.brewery_name, result.beer_name, result.brewery_name)) continue;
      if (
        digitIdentity({ ...readNameDigits(reconstructedRaw), containerMl: inputDigits.containerMl }, readNameDigits(result.beer_name), {
          input: { name: reconstructedRaw, style: args.style, brewery: result.brewery_name },
          candidate: { name: result.beer_name, style: result.style, brewery: result.brewery_name },
        }) === 'different'
      ) continue;

      if (abv != null && Number.isFinite(abv)) {
        if (result.abv == null || !Number.isFinite(result.abv)) continue;
        const bothNonAlco = abv <= 0.7 && result.abv <= 0.7;
        if (!bothNonAlco && !(result.abv > 0 && Math.abs(result.abv - abv) <= ABV_TOLERANCE)) continue;
      } else if (reconSet.size < 2) {
        continue;
      }

      if (!hits.has(result.bid)) hits.set(result.bid, result);
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
  };

  // #964: a tie between variants of one series `<head>: <tail>` whose head is the input name. Popularity cannot
  // break it (#487), but the input ABV can when exactly one variant of that series in an untruncated response
  // carries it and that variant is in the tie. Runs last, after every other refusal refinement.
  const seriesHeadOf = (result: SearchResult): string | null => {
    const head = extractColonHead(result.beer_name);
    if (head === null) return null;
    const norm = baseNormalize(stripSearchNoise(head));
    return norm === '' ? null : norm;
  };
  // The row's own targets: a #271/#353 retry shortens `name`, and its head must not stand in for the row's name.
  const rowTargets = identityName === name ? ownTargets : fuzzyTargets(identityName, brewery);
  const seriesVariantAbvRescue = (tie: ScoredTie | null): SearchResult | null => {
    if (tie === null || tie.tied.length < 2) return null;
    if (abv == null || !Number.isFinite(abv)) return null;
    if (tie.rawCount >= ALGOLIA_HITS_PER_PAGE) return null;
    const heads = tie.tied.map(seriesHeadOf);
    const head = heads[0];
    if (head === null || heads.some((h) => h !== head)) return null;
    // One series is one brewery: the strict gate also admits leading-prefix brewery overlaps.
    const seriesBrewery = normalizeBrewery(tie.tied[0].brewery_name);
    if (tie.tied.some((result) => normalizeBrewery(result.brewery_name) !== seriesBrewery)) return null;
    if (!rowTargets.some((target) => !target.exactOnly && target.value === head)) return null;
    // Every beer of the pool whose name starts with the head is a possible variant, even when a code in its
    // tail (`AB:20`) hides the colon head; each must carry a known ABV, or uniqueness is not proven.
    const variants = tie.strictPool.filter((result) =>
      seriesHeadOf(result) === head || baseNormalize(stripSearchNoise(result.beer_name)).startsWith(`${head} `));
    if (variants.some((result) => result.abv == null || !Number.isFinite(result.abv) || result.abv <= 0)) return null;
    // A competitor counts with a float margin (`7.9 - 7.6` is 0.3000000000000007); the winner needs the plain tolerance.
    const near = new Map<number, SearchResult>();
    for (const result of variants) {
      if (Math.abs((result.abv as number) - abv) <= ABV_TOLERANCE + 1e-9) near.set(result.bid, result);
    }
    if (near.size !== 1) return null;
    const [winner] = near.values();
    if (Math.abs((winner.abv as number) - abv) > ABV_TOLERANCE) return null;
    if (!tie.tied.some((result) => result.bid === winner.bid)) return null;
    if (isAlcoholClassMismatch(abv, identityName, winner)) return null;
    return winner;
  };
  const collectExplicitAliasBids = (pool: SearchResult[], inputClean: string): Set<number> =>
    new Set([
      ...refusedIdentityBids,
      ...pool
        .filter((result) =>
          (result.alias_alt ?? []).some(
            (alias) =>
              inputIdentityAliases.has(baseNormalize(alias)) ||
              inputIdentityAliases.has(normalizeIdentityAlias(alias)) ||
              styleNameIdentity(alias, normalizeBrewery(result.brewery_name)) === inputClean,
          ),
        )
        .map((result) => result.bid),
    ]);

  const hasDirectPoolMatch = (pool: SearchResult[], inputClean: string): boolean =>
    pool.some(
      (result) =>
        styleNameIdentity(result.beer_name, normalizeBrewery(result.brewery_name)) === inputClean ||
        candIdent(result).value === inputClean,
    );

  const isBetterAbvObservation = (targetAbv: number, cand: SearchResult, prev: SearchResult): boolean => {
    const candDiff = Math.abs((cand.abv as number) - targetAbv);
    const prevDiff = Math.abs((prev.abv as number) - targetAbv);
    if (candDiff !== prevDiff) return candDiff < prevDiff;
    const num = (x: number | null | undefined): number => (typeof x === 'number' && Number.isFinite(x) ? x : -1);
    if (num(cand.rating_count) !== num(prev.rating_count)) return num(cand.rating_count) > num(prev.rating_count);
    if (num(cand.global_rating) !== num(prev.global_rating)) return num(cand.global_rating) > num(prev.global_rating);
    const keys = (r: SearchResult): string[] => [
      r.beer_name,
      r.brewery_name,
      r.style ?? '',
      (r.alias_alt ?? []).join('\u0000'),
      (r.brewery_alias ?? []).join('\u0000'),
    ];
    const candKeys = keys(cand);
    const prevKeys = keys(prev);
    const i = candKeys.findIndex((k, j) => k !== prevKeys[j]);
    return i !== -1 && candKeys[i] < prevKeys[i];
  };

  const pickSingleAbvRescueCandidate = (
    targetAbv: number,
    matches: SearchResult[],
    tie: ScoredTie | null,
    isMatch: (result: SearchResult) => boolean,
  ): SearchResult | null => {
    if (matches.some((result) => result.abv == null || !Number.isFinite(result.abv) || result.abv <= 0)) {
      return null;
    }
    // Count competitors with a float margin (7.9 - 7.6 is 0.3000000000000007) and pick the closest SearchResult deterministically.
    const nearBids = new Set<number>();
    const plainHits = new Map<number, SearchResult>();
    for (const result of matches) {
      const diff = Math.abs((result.abv as number) - targetAbv);
      if (diff <= ABV_TOLERANCE + 1e-9) {
        nearBids.add(result.bid);
        if (diff <= ABV_TOLERANCE) {
          const prev = plainHits.get(result.bid);
          if (!prev || isBetterAbvObservation(targetAbv, result, prev)) plainHits.set(result.bid, result);
        }
      }
    }
    if (nearBids.size !== 1 || plainHits.size !== 1) return null;
    const [winner] = plainHits.values();
    if (tie !== null && !tie.tied.some((r) => r.bid === winner.bid && isMatch(r))) return null;
    return winner;
  };

  // #511: Narrow refusal refinement for single-token initialisms (3..10 uppercase letters)
  // and finite style abbreviations (STYLE_ABBR) with corroborating ABV and untruncated Algolia pages.
  const initialismRescue = (pool: SearchResult[], tie: ScoredTie | null): SearchResult | null => {
    if (abv == null || !Number.isFinite(abv) || refusedTruncatedPage) return null;
    const breweryNorm = normalizeBrewery(brewery);
    const inputClean = styleNameIdentity(name, breweryNorm);
    const origFullClean = qualifiedNameIdentity(identityName, breweryNorm);
    if (origFullClean !== inputClean) return null;

    const inputLetterCount = Array.from(inputClean).length;
    if (inputLetterCount < 3 || inputLetterCount > 10 || !/^\p{L}+$/u.test(inputClean) || SPEC_LABEL_WORDS.has(inputClean)) {
      return null;
    }

    const isStyleToken = STYLE_WORDS.has(inputClean) || GENERIC_TYPO_RESCUE_NAMES.has(inputClean);
    const styleExpansions = isStyleToken ? STYLE_ABBR.get(inputClean) : undefined;
    if (isStyleToken && !styleExpansions) return null;

    // The raw name is one token of letters only: all uppercase for an initialism, any case for a style
    // abbreviation (`Ipa`); a mark glued on or spaced apart (`AIPA+`, `LSD +`) is another edition.
    const rawTokens = survivingRawNameTokens(name, breweryNorm);
    const rawShape = styleExpansions ? /^\p{L}{3,10}$/u : /^\p{Lu}{3,10}$/u;
    if (rawTokens.length !== 1 || !rawShape.test(rawTokens[0]) || baseNormalize(rawTokens[0]) !== inputClean) {
      return null;
    }

    const explicitAliasBids = collectExplicitAliasBids(pool, inputClean);
    if (explicitAliasBids.size > 1 || hasDirectPoolMatch(pool, inputClean)) {
      return null;
    }

    const isExpansionMatch = (result: SearchResult): boolean => {
      if (isAlcoholClassMismatch(abv, identityName, result)) return false;
      const candBreweryNorm = normalizeBrewery(result.brewery_name);
      const candClean = styleNameIdentity(result.beer_name, candBreweryNorm);
      if (candClean === inputClean) return false;
      // A qualifier on the candidate (`Light Sour Delicious (Raspberry)`) is another edition, unless it is
      // the initialism itself spelled out (`Light Sour Delicious (LSD)`).
      const candFull = qualifiedNameIdentity(result.beer_name, candBreweryNorm);
      if (candFull !== candClean && candFull !== `${candClean} ${inputClean}`) return false;
      if (styleExpansions) return styleExpansions.has(candClean);
      const candTokens = candClean.split(' ').filter(Boolean);
      if (candTokens.length !== inputLetterCount) return false;
      return candTokens.map((t) => Array.from(t)[0] ?? '').join('') === inputClean;
    };

    return pickSingleAbvRescueCandidate(abv, pool.filter(isExpansionMatch), tie, isExpansionMatch);
  };

  // #843 / #1216: Terminal rescue for pure, unqualified style-word names (`Psenicne 12°` vs `Weizen`,
  // `HOEGAARDEN WHITE 11,7°` vs `Hoegaarden Wit / Blanche`) within separate finite translation groups.
  const styleTranslationRescue = (pool: SearchResult[], tie: ScoredTie | null): SearchResult | null => {
    if (abv == null || !Number.isFinite(abv) || abv <= 0 || refusedTruncatedPage) return null;
    const breweryNorm = normalizeBrewery(brewery);
    const inputClean = styleNameIdentity(name, breweryNorm);
    const inputGroup = styleTranslationGroup(name, breweryNorm);
    if (
      !inputGroup ||
      styleTranslationGroup(identityName, breweryNorm) !== inputGroup ||
      styleNameIdentity(identityName, breweryNorm) !== inputClean
    ) {
      return null;
    }

    const candBreweryForms = (result: SearchResult): string[] => {
      const forms: string[] = [];
      const seen = new Set<string>();
      const add = (form: string) => {
        if (form && !seen.has(form)) {
          seen.add(form);
          forms.push(form);
        }
      };
      const candBreweryNorm = normalizeBrewery(result.brewery_name);
      add(candBreweryNorm);
      for (const alias of result.brewery_alias ?? []) {
        const ca = normalizeBrewery(alias);
        if (ca && breweryAliasesMatch([ca], inputBreweryAliases)) {
          add(ca);
        }
      }
      if (breweryNorm && candBreweryNorm && leadingRun(candBreweryNorm, breweryNorm)) {
        add(breweryNorm);
      }
      return forms.length > 0 ? forms : [''];
    };

    const explicitAliasBids = new Set([
      ...collectExplicitAliasBids(pool, inputClean),
      ...pool
        .filter((result) =>
          (result.alias_alt ?? []).some((alias) =>
            candBreweryForms(result).some((form) => styleNameIdentity(alias, form) === inputClean),
          ),
        )
        .map((result) => result.bid),
    ]);
    const hasDirectFormMatch = pool.some((result) =>
      candBreweryForms(result).some((form) => styleNameIdentity(result.beer_name, form) === inputClean),
    );
    if (explicitAliasBids.size > 1 || hasDirectPoolMatch(pool, inputClean) || hasDirectFormMatch) {
      return null;
    }

    const isTranslationMatch = (result: SearchResult): boolean => {
      if (isAlcoholClassMismatch(abv, identityName, result)) return false;
      if (styleFamiliesContradict(identityName, brewery, result.beer_name, result.brewery_name)) return false;
      const forms = candBreweryForms(result);
      if (forms.some((form) => styleNameIdentity(result.beer_name, form) === inputClean)) return false;
      return forms.some(
        (form) => styleNameIdentity(result.beer_name, form) !== '' && styleTranslationGroup(result.beer_name, form) === inputGroup,
      );
    };

    const winner = pickSingleAbvRescueCandidate(abv, pool.filter(isTranslationMatch), tie, isTranslationMatch);
    if (!winner) return null;
    if (explicitAliasBids.size === 1 && !explicitAliasBids.has(winner.bid)) return null;
    return winner;
  };
  // Refinement of a refusal only: a matched outcome passes through untouched.
  const judge = (
    results: SearchResult[],
    options: { allowBareBrandFlagship?: boolean; checkTruncation?: boolean } = {},
  ): LookupOutcome | null => {
    const checkTruncation = options.checkTruncation ?? true;
    const outcome = matchAgainst(results, options.allowBareBrandFlagship ?? true, checkTruncation);
    if (outcome?.kind === 'matched') {
      if (noiseTypoRetried && !isNoiseTypoRescueSafe(abv, identityName, outcome.result)) {
        return null;
      }
      return outcome;
    }
    if (checkTruncation && results.length >= ALGOLIA_HITS_PER_PAGE) refusedTruncatedPage = true;
    for (const bid of lastIdentityHitBids) refusedIdentityBids.add(bid);
    refusedStrictPools.push(...lastStrictPool);
    if (outcome?.kind !== 'not_found') return outcome;
    // Uniqueness is over every strict pool this lookup refused so far, not just this one.
    const rescued =
      colonPrefixRescue(refusedStrictPools) ??
      movedLetterRescue(refusedStrictPools) ??
      styleAleSuffixRescue(refusedStrictPools) ??
      breweryTailSplitRescue(refusedStrictPools) ??
      seriesVariantAbvRescue(lastTie) ??
      initialismRescue(refusedStrictPools, lastTie) ??
      styleTranslationRescue(refusedStrictPools, lastTie);
    if (!rescued) return outcome;
    if (noiseTypoRetried && !isNoiseTypoRescueSafe(abv, identityName, rescued)) {
      return outcome;
    }
    rescueDecided = true;
    return { kind: 'matched', result: rescued };
  };

  // One search attempt's candidate list run through every match stage. Returns a matched
  // outcome, a terminal not_found for an unresolved scored tie, or null when this list
  // yields nothing. Extracted from the search loop so the query ladder (#382) can iterate
  // rungs without duplicating 130 lines of staging — and so "no match" is a return value
  // rather than a `continue` whose meaning depends on how many loops happen to enclose it.
  function matchAgainst(unfiltered: SearchResult[], allowBareBrandFlagship = true, checkTruncation = true): LookupOutcome | null {
    lastStrictPool = [];
    lastTie = null;
    lastIdentityHitBids = [];
    // #636: every stage below reads a normalized name with no digits, so a candidate of another number or
    // vintage (`Dr.Hazy #7` → `Dr. Hazy #4`, proved live) would pass them all. One filter here, before any pool:
    // `different` never; `number-fallback` (a number only Untappd writes) only when no better tier of its series —
    // otherwise the search could pick `Juicy Trap #20` where the matcher takes `Juicy Trap`, and merge memory
    // would keep the search's choice. The unfiltered list stays in seenCandidates as triage evidence.
    // #1064: evaluate styleGate BEFORE the alcohol-class filter so an incompatible-style
    // 0.5% candidate still records style contradiction and requires surviving style-less hits to confirm.
    const styleGate = styleGateFor(identityName, args.brewery);
    const seriesKey = (r: SearchResult) =>
      stripBreweryFromName(normalizeName(r.beer_name), normalizeBrewery(r.brewery_name));
    const judgedAll = unfiltered.map((result) => ({
      result,
      identity: digitIdentity(inputDigits, readNameDigits(result.beer_name), {
        input: inputContext,
        candidate: { name: result.beer_name, style: result.style, brewery: result.brewery_name },
      }),
      styleOk: styleGate.keep(result.beer_name, result.brewery_name),
      alcoholMismatch: isAlcoholClassMismatch(abv, identityName, result),
    }));
    const strictHadAlcoholMismatch = judgedAll.some(
      (j) =>
        j.alcoholMismatch &&
        j.styleOk &&
        j.identity !== 'different' &&
        breweryAliasesMatch(breweryAliases(j.result.brewery_name), inputBreweryAliases),
    );
    const sameSeriesAndBrewery = (a: SearchResult, b: SearchResult) =>
      seriesKey(a) === seriesKey(b) &&
      breweryAliasesMatch(breweryAliases(a.brewery_name), breweryAliases(b.brewery_name));
    const abvFits = (r: SearchResult) =>
      abv != null &&
      Number.isFinite(abv) &&
      r.abv != null &&
      Number.isFinite(r.abv) &&
      r.abv > 0 &&
      Math.abs(r.abv - abv) <= ABV_TOLERANCE;
    const alcoholRejectedBetterSeries = judgedAll.filter(
      (j) => j.alcoholMismatch && (j.identity === 'same' || j.identity === 'year-fallback'),
    );
    const hasAlcoholRejectedSameSeries = (r: SearchResult) =>
      alcoholRejectedBetterSeries.some((b) => sameSeriesAndBrewery(b.result, r));
    const judged = judgedAll.filter((j) => !j.alcoholMismatch);
    // A `number-fallback` hit is dropped only when a better-tier hit of the SAME SERIES is present — the same
    // digit-free name at a matching candidate brewery (`Juicy Trap` beside `Juicy Trap #20`). Another brewery's
    // beer of the same name, or an unrelated unnumbered beer, is not a better version of this one and must not push
    // it out (PR #662 AI review, rounds 1–3).
    // The candidate's own brewery is stripped from its name first: Untappd sometimes writes it into the beer name
    // (`TankBusters.Co Few More Beer`), and the later stages strip it too (PR #662 AI review, round 4).
    const betterSeries = judged.filter((j) => j.identity === 'same' || j.identity === 'year-fallback');
    const hasBetterOfSameSeries = (r: SearchResult) =>
      betterSeries.some((b) => sameSeriesAndBrewery(b.result, r));
    // #985: a `year-fallback` hit is dropped when a style/alcohol-valid `same`-tier hit of the same series
    // exists that does not contradict input ABV and is not weaker on ABV confirmation than the `year-fallback`.
    const sameSeriesSameTier = judged.filter(
      (j) =>
        j.identity === 'same' &&
        j.styleOk &&
        (!styleGate.vetoed || styleGate.confirms(j.result.beer_name, j.result.brewery_name)),
    );
    const hasSameOfSameSeries = (r: SearchResult) =>
      sameSeriesSameTier.some(
        (b) =>
          sameSeriesAndBrewery(b.result, r) &&
          !isDescriptorAbvMismatch(abv, b.result.abv) &&
          (!abvFits(r) || abvFits(b.result)),
      );
    const admitted = judged
      .filter(
        (j) =>
          j.identity !== 'different' &&
          !(j.identity === 'year-fallback' && hasSameOfSameSeries(j.result)) &&
          !(j.identity === 'number-fallback' && hasBetterOfSameSeries(j.result)) &&
          !(
            j.identity === 'number-fallback' &&
            hasAlcoholRejectedSameSeries(j.result) &&
            isDescriptorAbvMismatch(abv, j.result.abv)
          ) &&
          j.styleOk,
      )
      .filter((j) => !styleGate.vetoed || styleGate.confirms(j.result.beer_name, j.result.brewery_name))
      .map((j) => j.result);
    const withoutTwins = (rows: SearchResult[]) => dropContainerTwins(rows, (r) => r.beer_name, (r) => r.brewery_name);
    const results = withoutTwins(admitted);
    const isCollabSideBrewery = (side: string, candBrewery: string[]): boolean => {
      const sideNorm = normalizeBrewery(side);
      return (
        breweryAliasesMatch(candBrewery, breweryAliases(side)) ||
        (sideNorm !== '' && candBrewery.some((alias) => leadingRun(sideNorm, alias)))
      );
    };

    // #1164: an alternative name may carry a container too; it is cut only when it is the card's own volume.
    const aliasNames = (result: SearchResult): string[] =>
      (result.alias_alt ?? []).map((alias) => {
        const tail = containerTail(alias);
        return tail !== null && tail.ml === inputDigits.containerMl ? tail.base : alias;
      });
    const isIdentityHit = (result: SearchResult): boolean => {
      if (inputBreweryAliases.length === 0) {
        if (nameSides.length <= 1) return false;
        const candBrewery = breweryAliases(result.brewery_name);
        const brewerySides = nameSides.filter((side) => isCollabSideBrewery(side, candBrewery));
        if (brewerySides.length === 0) return false;
        const otherSides = nameSides.filter((side) => !brewerySides.includes(side));
        if (otherSides.length === 0) return false;

        const otherIdentityAliases = new Set<string>();
        for (const side of otherSides) {
          const cleanSide = normalizeIdentityAlias(side);
          if (cleanSide.split(' ').filter(Boolean).length >= 2) {
            otherIdentityAliases.add(baseNormalize(side));
            otherIdentityAliases.add(cleanSide);
          }
        }
        const candBrewerySet = new Set(candBrewery);
        return aliasNames(result).some((alias) => {
          const norm = baseNormalize(alias);
          if (candBrewerySet.has(norm)) return false;
          return (
            otherIdentityAliases.has(norm) ||
            otherIdentityAliases.has(normalizeIdentityAlias(alias))
          );
        });
      }
      return aliasNames(result).some((alias) =>
        inputIdentityAliases.has(baseNormalize(alias)) ||
        inputIdentityAliases.has(normalizeIdentityAlias(alias)),
      );
    };
    let identityHits = results.filter(isIdentityHit);

    // Algolia sometimes splits a complete alternative label at commas in the beer title.
    // Reconstruct only this candidate's identity; the collaborator is not a brewery-wide alias.
    const splitName = normalizeName(name);
    const splitBrewery = normalizeBrewery(brewery);
    const creditedBreweryCommas = brewery.split(',').length - 1;
    const splitIdentityHits = results.filter((result) => {
      const aliases = result.alias_alt ?? [];
      const fragmentCount = result.beer_name.split(',').length;
      if (
        !splitBrewery || splitName.split(' ').length < 2 ||
        fragmentCount < 2 || aliases.length < fragmentCount ||
        normalizeName(result.beer_name) !== splitName
      ) return false;
      const titleSuffix = ` ${baseNormalize(result.beer_name)}`;
      for (let start = 0; start + fragmentCount <= aliases.length; start++) {
        const lastEnd = Math.min(aliases.length, start + fragmentCount + creditedBreweryCommas);
        for (let end = start + fragmentCount; end <= lastEnd; end++) {
          const fullAlias = baseNormalize(aliases.slice(start, end).join(','));
          if (!fullAlias.endsWith(titleSuffix)) continue;
          const creditedBrewery = fullAlias.slice(0, -titleSuffix.length);
          if (normalizeBrewery(creditedBrewery) === splitBrewery) return true;
        }
      }
      return false;
    });

    // Stage 1: brewery-match strength. Each result is `strict` (leading-prefix
    // overlap — full name path incl. fuzzy) or `relaxed` (#149 empty-input bypass /
    // #120 contained non-leading brewery token — EXACT name only, never approximate
    // fuzzy). breweryAliasesMatch is recomputed once per result here.
    const tagged = results.map((r) => {
      const cand = breweryAliases(r.brewery_name);
      const strict = breweryAliasesMatch(cand, inputBreweryAliases);
      const relaxed =
        !strict &&
        (inputBreweryAliases.length === 0 ||
          breweryAliasContained(cand, inputBreweryAliases));
      const native =
        !strict &&
        (r.brewery_alias ?? []).some((alias) =>
          breweryAliasesMatch(breweryAliases(alias), inputBreweryAliases),
        );
      // #138B brand-as-beer-name: the brewery gate fails entirely, but the input
      // brewery (the shelf brand) appears as a token-run inside the candidate beer
      // name — Untappd files the beer under a parent company (Heineken Ireland —
      // Murphy's Irish Stout). Matched on an EXACT name only (Stage below).
      // Check whether an input-brewery alias is a token-run within the beer NAME
      // (note the args are reversed vs the relaxed call above; tokenSublist is
      // symmetric, so that ordering is fine).
      const brandName = breweryAliasContained(
        inputBreweryAliases,
        [normalizeName(r.beer_name)],
      );
      const brand = !strict && !relaxed && brandName;
      return { r, strict, relaxed, native, brand, brandName };
    });
    // #1164: a complete identity alias may sit on the container twin alone; use it unless the plain row that
    // displaced the twin is itself tied to the input's brewery.
    if (identityHits.length === 0) {
      const tiedKeys = new Set(
        tagged
          .filter((t) => t.strict || t.relaxed || t.native || t.brandName)
          .map((t) => containerTwinKey(t.r.beer_name, t.r.brewery_name)),
      );
      identityHits = withoutTwins(
        admitted.filter((r) => isIdentityHit(r) && !tiedKeys.has(containerTwinKey(r.beer_name, r.brewery_name))),
      );
    }
    const strictPool = tagged.filter((t) => t.strict).map((t) => t.r);
    lastStrictPool = strictPool;
    const relaxedPool = tagged.filter((t) => t.relaxed).map((t) => t.r);
    const nativePool = tagged.filter((t) => t.native).map((t) => t.r);
    const brandPool = tagged.filter((t) => t.brand).map((t) => t.r);
    const brandRemainderPool = tagged.filter((t) => t.brandName).map((t) => t.r);
    lastIdentityHitBids = identityHits.map((result) => result.bid);
    const identityBids = new Set(identityHits.map((result) => result.bid));
    const typoRescue = (): LookupOutcome | null => {
      const exactTarget = baseNormalize(name);
      if (!exactTarget) return null;

      const abvContradicts = (result: SearchResult): boolean =>
        abv != null && result.abv != null && result.abv > 0 && Math.abs(result.abv - abv) > ABV_TOLERANCE;
      // #1128: the input name may equal the candidate's primary name or one of its
      // Untappd alternative names (alias_alt). Both feed one candidate set, so a
      // primary-name bid and a different alias_alt bid stay ambiguous.
      // #1164: both are read without the card's own container.
      const primaryNameMatches = (result: SearchResult): boolean =>
        baseNormalize(stripContainerTail(result.beer_name)) === exactTarget;
      const exactNamed = admitted.filter(
        (result) =>
          primaryNameMatches(result) ||
          aliasNames(result).some((alias) => baseNormalize(alias) === exactTarget),
      );
      // #1164: ABV is this rescue's evidence, so a plain row displaces its container twin only if its own ABV fits
      // or the twin's does not. Rows of other names and breweries stay, and keep the bid ambiguous.
      const twinKey = (result: SearchResult): string => containerTwinKey(result.beer_name, result.brewery_name);
      const isTailed = (result: SearchResult): boolean => containerTail(result.beer_name) !== null;
      const plainFits = new Set(exactNamed.filter((r) => !isTailed(r) && abvFits(r)).map(twinKey));
      const tailedFits = new Set(exactNamed.filter((r) => isTailed(r) && abvFits(r)).map(twinKey));
      const exactCandidates = withoutTwins(
        exactNamed.filter((r) => {
          const key = twinKey(r);
          return !tailedFits.has(key) || plainFits.has(key) || (isTailed(r) && abvFits(r));
        }),
      );
      if (new Set(exactCandidates.map((result) => result.bid)).size !== 1) return null;

      const [candidate] = exactCandidates;
      const exactBids = new Set(exactNamed.map((result) => result.bid));
      const evidence = tagged.filter(({ r }) => exactBids.has(r.bid));
      if (
        identityBids.has(candidate.bid) ||
        evidence.some(({ strict, relaxed, native, brand, brandName }) =>
          strict || relaxed || native || brand || brandName,
        )
      ) return null;
      if (!exactCandidates.every((result) =>
        hasBoundedBreweryTypo(brewery, result.brewery_name),
      )) return null;
      if (exactCandidates.some(abvContradicts)) return null;

      const nameTokens = exactTarget.split(' ').filter(Boolean);
      if (
        nameTokens.length === 1 &&
        GENERIC_TYPO_RESCUE_NAMES.has(nameTokens[0]) &&
        (abv == null || exactCandidates.some((result) => result.abv == null || result.abv <= 0))
      ) return null;

      // #1128: alias_alt carries bare style words, brands and numbers, so a match
      // through it alone (no result of this bid matched by primary name) needs a
      // multi-token name and two known compatible ABVs (input and every result of the bid, all > 0).
      if (!exactCandidates.some(primaryNameMatches)) {
        if (nameTokens.length < 2) return null;
        if (abv == null || !Number.isFinite(abv) || abv <= 0) return null;
        // The whole response: a row of this bid that a filter above dropped still speaks about its ABV.
        const sameBid = unfiltered.filter((result) => result.bid === candidate.bid);
        if (!sameBid.every((result) =>
          result.abv != null &&
          Number.isFinite(result.abv) &&
          result.abv > 0 &&
          Math.abs(result.abv - abv) <= ABV_TOLERANCE,
        )) return null;
      }

      return { kind: 'matched', result: candidate };
    };
    if (
      strictPool.length === 0 &&
      relaxedPool.length === 0 &&
      nativePool.length === 0 &&
      brandPool.length === 0 &&
      identityHits.length === 0 &&
      splitIdentityHits.length === 0
    ) return typoRescue();

    // Stage 2a: exact name-key intersection (order-insensitive, collab/bilingual
    // aware) on strict ∪ relaxed. Strict candidates come first, so the no-ABV
    // pickByAbv fallback keeps "strict wins"; with ABV evidence a relaxed exact-key
    // hit can win — intentional, since exact-key+ABV is stronger than exact-key alone.
    const inputKeys = nameKeys(name, brewery);
    const keyHits = [...strictPool, ...relaxedPool].filter((r) => {
      const keys =
        inputBreweryAliases.length === 0 && r.brewery_name
          ? nameKeys(name, r.brewery_name)
          : inputKeys;
      return intersects(nameKeys(r.beer_name, r.brewery_name), keys);
    });
    if (keyHits.length > 0) return { kind: 'matched', result: pickByAbv(keyHits, abv) };

    // Stage 2a.5: reviewed near-name misses (#234), STRICT brewery only. This is
    // intentionally narrower than Stage 2b fuzzy search: it is token-order-insensitive,
    // permits small edit-distance drift per token, and allows candidate-side suffixes,
    // but never upgrades relaxed brewery hits to approximate matches.
    if (strictPool.length > 0) {
      const inputBreweryNorm = normalizeBrewery(brewery);
      const inputBreweryTokenSet = new Set(
        [inputBreweryNorm, ...inputBreweryAliases].flatMap((alias) => alias.split(' ').filter(Boolean)),
      );
      const confirmedBrandAliasesFor = (cand: SearchResult): string[] => {
        if (normalizeBrewery(cand.brewery_name) === inputBreweryNorm) return [];
        return breweryAliases(cand.brewery_name).filter((alias) => {
          const tokens = alias.split(' ').filter(Boolean);
          return tokens.length > 0 && tokens.every((token) => inputBreweryTokenSet.has(token));
        });
      };
      const nearMatches = strictPool
        .flatMap((result) => {
          const confirmedAliases = confirmedBrandAliasesFor(result);
          return targetNames.flatMap((targetName) => {
            if (targetName.exactOnly || !extraTargetFits(targetName, result)) return [];
            const score =
              (identityAllowsApprox(targetName, candIdent(result), abv, result.abv)
                ? nearNameScore(
                    targetName.value,
                    result,
                    strictPool.length === 1 && !strictHadAlcoholMismatch,
                    confirmedAliases,
                    isCiderCandidate(result, args.style, brewery),
                  )
                : null) ??
              (!isDescriptorAbvMismatch(abv, result.abv)
                ? swappedBrandNameScore(targetName.value, inputBreweryAliases, result)
                : null);
            return score == null ? [] : [{ result, score }];
          });
        });
      if (nearMatches.length > 0) {
        const nearHit = pickScoredCandidate(nearMatches, abv);
        if (nearHit) return { kind: 'matched', result: nearHit };
        const boundaryHit = collabTokenBoundaryRescue({ brewery, name, abv }, strictPool);
        if (boundaryHit) return { kind: 'matched', result: boundaryHit };
        const collabHit = collabCoBrewerTiebreak({ brewery, name, abv }, nearMatches);
        if (collabHit) return { kind: 'matched', result: collabHit };
        lastTie = { tied: topScoredResults(nearMatches), strictPool, rawCount: checkTruncation ? unfiltered.length : 0 };
        return notFound();
      }
    }

    // Stage 2b: name fuzzy >= 0.85 — STRICT pool only (a relaxed brewery never
    // matches via approximate fuzzy).
    if (strictPool.length > 0) {
      const searcher = new Searcher(strictPool, {
        keySelector: (r) => candIdentValue(r),
        threshold: NAME_FUZZY_THRESHOLD,
        returnMatchData: true,
      });
      const matches = targetNames
        .flatMap((targetName) =>
          searcher
            .search(targetName.value)
            .filter(
              (m) =>
                (!targetName.exactOnly || candIdentValue(m.item) === targetName.value) &&
                extraTargetFits(targetName, m.item) &&
                identityAllowsApprox(targetName, candIdent(m.item), abv, m.item.abv),
            ),
        );
      if (matches.length > 0) {
        const fuzzyHit = pickScoredCandidate(
          matches.map((match) => ({ result: match.item, score: match.score })),
          abv,
        );
        if (fuzzyHit) return { kind: 'matched', result: fuzzyHit };
        const scored = matches.map((match) => ({ result: match.item, score: match.score }));
        const collabHit = collabCoBrewerTiebreak({ brewery, name, abv }, scored);
        if (collabHit) return { kind: 'matched', result: collabHit };
        lastTie = { tied: topScoredResults(scored), strictPool, rawCount: checkTruncation ? unfiltered.length : 0 };
        return notFound();
      }
    }

    // Relaxed pool: EXACT normalized-name equality only (never approximate fuzzy).
    // Recovers names that collapse below the key path — e.g. `KULTOWE PILS` → `kultowe`
    // (style-word dropped), `St-Feuillien Blonde` (candidate strips its embedded brewery).
    const relaxedTargetValues = new Set(ownTargets.map((t) => t.value));
    // #505: a restored identity is a style word, a spec label or a bare grade — no
    // identifying signal on its own. In the relaxed pool it may only win via the
    // identity disjunct when the input carries brewery evidence at all: with an
    // empty input brewery (#149) every candidate lands in relaxedPool, so a bare
    // `IPA` would otherwise match an arbitrary brewery's IPA on no evidence. The
    // literal-name disjunct above is untouched — matching the beer name verbatim is
    // real evidence regardless of restoration.
    const relaxedIdentityValues = new Set(
      ownTargets
        .filter((t) => !t.restored || inputBreweryAliases.length > 0)
        .map((t) => t.value),
    );
    // #1225: the inflected-brand reading, under the same restored rule, only with ABV agreement.
    const relaxedExtraHit = (r: SearchResult): boolean =>
      targetNames.some((t) =>
        t.extra === true &&
        extraTargetFits(t, r) &&
        (t.value === normalizeName(r.beer_name) ||
          ((!t.restored || inputBreweryAliases.length > 0) && t.value === candIdentValue(r))));
    const isRelaxedEmptyBreweryExact = (r: SearchResult): boolean => {
      if (inputBreweryAliases.length > 0 || !r.brewery_name) return false;
      const bNorm = normalizeBrewery(r.brewery_name);
      if (!bNorm) return false;
      const stripped = stripBreweryFromName(normalizeName(name), bNorm);
      if (stripped === normalizeName(name)) return false;
      return stripped === normalizeName(r.beer_name);
    };
    const relaxedExact = relaxedPool.filter(
      (r) =>
        relaxedTargetValues.has(normalizeName(r.beer_name)) ||
        relaxedIdentityValues.has(candIdentValue(r)) ||
        relaxedExtraHit(r) ||
        isRelaxedEmptyBreweryExact(r),
    );
    if (relaxedExact.length > 0) return { kind: 'matched', result: pickByAbv(relaxedExact, abv) };

    // Complete identity aliases are a rescue path, not a replacement for the
    // canonical/curated brewery stages above.
    if (identityHits.length > 0) {
      // #505: when the input's own identity had to be restored, this rescue must not
      // accept a candidate whose ABV contradicts the input — restored evidence is too
      // weak to carry a 3% gap on its own.
      const inputRestored = ownTargets.some((t) => t.restored);
      const identityHit = pickUniqueByAbv(identityHits, abv, inputRestored);
      return identityHit ? { kind: 'matched', result: identityHit } : typoRescue();
    }

    if (
      new Set(splitIdentityHits.map((result) => result.bid)).size === 1 &&
      splitIdentityHits.every((result) =>
        !isDescriptorAbvMismatch(abv, result.abv) &&
        !isAlcoholClassMismatch(abv, identityName, result))
    ) {
      const splitHit = pickUniqueByAbv(splitIdentityHits, abv, true);
      if (splitHit) return { kind: 'matched', result: splitHit };
    }

    // Candidate-native brewery aliases are structured identity evidence, but unlike
    // the curated/canonical gate they never inherit search ordering. Exact keys win
    // first; otherwise only equally top-scored near-name candidates are considered.
    const nativeKeyHits = nativePool.filter((r) => nativeNameKeyMatches(r, inputKeys));
    if (nativeKeyHits.length > 0) {
      const nativeHit = pickUniqueByAbv(nativeKeyHits, abv, true);
      return nativeHit ? { kind: 'matched', result: nativeHit } : typoRescue();
    }

    const nativeNearMatches = nativePool
      .flatMap((result) =>
        targetNames.flatMap((targetName) => {
          if (targetName.exactOnly || !extraTargetFits(targetName, result)) return [];
          const score = nativeNearNameScore(targetName.value, result, nativePool.length === 1);
          return score == null ? [] : [{ result, score }];
        }),
      )
      .sort((a, b) => b.score - a.score);
    if (nativeNearMatches.length > 0) {
      const topScore = nativeNearMatches[0].score;
      const topScored = nativeNearMatches
        .filter((match) => match.score === topScore)
        .map((match) => match.result);
      const uniqueTop = Array.from(new Map(topScored.map((r) => [r.bid, r])).values());
      // #487: this pool is scored APPROXIMATELY, so a tie here is not an equivalence class —
      // it is an absence of evidence, and ABV must not select across it. Two exceptions keep
      // their old behaviour: a single candidate (nothing to select between), and a candidate
      // set with no popularity data at all (the legacy HTML relay and the web fallback supply
      // no rating_count — there this rule must not fire, and ABV stays the only signal).
      const hasPopularity = uniqueTop.some((r) => r.rating_count !== undefined);
      const nativeHit = uniqueTop.length === 1 || !hasPopularity
        ? pickUniqueByAbv(uniqueTop, abv, true)
        : dominantCandidate(uniqueTop, abv);
      return nativeHit ? { kind: 'matched', result: nativeHit } : typoRescue();
    }

    // A shop may put a leading beer brand in the brewery field and only the
    // remainder in the name. Compare that complete remainder exactly; this also
    // handles one-token names that nameKeys intentionally omits.
    const brandRemainderHits = brandRemainderPool.filter((r) =>
      hasExactBrandRemainder(r.beer_name, inputBreweryAliases, name),
    );
    if (brandRemainderHits.length > 0) {
      const brandRemainderHit = pickUniqueByAbv(brandRemainderHits, abv);
      return brandRemainderHit ? { kind: 'matched', result: brandRemainderHit } : typoRescue();
    }

    // #138B brand-as-beer-name: exact name-key intersection using the input name with
    // the brewery NOT stripped (so the brand stays in the key), against candidates whose
    // beer name contains the input brand. Exact only, never fuzzy (principle A). Evaluated
    // after strict/relaxed, so a real brewery match always wins.
    const brandKeys = nameKeys(name, '');
    const brandHits = brandPool.filter((r) =>
      intersects(nameKeys(r.beer_name, r.brewery_name), brandKeys),
    );
    if (brandHits.length > 0) return { kind: 'matched', result: pickByAbv(brandHits, abv) };

    if (abv != null) {
      const swappedHits = brandPool.filter((r) =>
        r.abv != null &&
        Math.abs(r.abv - abv) <= ABV_TOLERANCE &&
        targetNames.some(
          (target) => exactSwappedBrandNameScore(target.value, inputBreweryAliases, r) != null,
        ),
      );
      const uniqueHits = Array.from(new Map(swappedHits.map((r) => [r.bid, r])).values());
      if (uniqueHits.length === 1) {
        return { kind: 'matched', result: uniqueHits[0] };
      }
    }

    // Stage 3 (#321): Czech °Plato grade reconciliation. STRICT pool only, last resort (every
    // name stage above has missed). A shop name that is a Czech grade (bare 8/10/11/12 or spelled
    // desítka/dvanáctka/…) denotes a PALE LAGER — never an ale style. Reconcile it to a same-grade
    // candidate, excluding ale styles (and dark variants unless the input is itself dark), then
    // prefer the fewest-extra-descriptor candidate (plain lager over a seasonal), ABV-tiebroken.
    const inputGrade = extractGrade(name);
    if (strictPool.length > 0 && inputGrade != null) {
      const inputDark = isDark(name, null);
      const graded = strictPool.filter(
        (r) =>
          extractGrade(r.beer_name) === inputGrade &&
          !isAleStyle(r.beer_name, r.style) &&
          (inputDark || !isDark(r.beer_name, r.style)),
      );
      if (graded.length > 0) {
        const ranked = graded
          .map((r) => ({
            r,
            extra: extraDescriptorCount(r.beer_name, normalizeBrewery(r.brewery_name), inputGrade),
          }))
          .sort((a, b) => a.extra - b.extra);
        const bestExtra = ranked[0].extra;
        const tied = ranked.filter((x) => x.extra === bestExtra).map((x) => x.r);
        return { kind: 'matched', result: pickByAbv(tied, abv) };
      }
    }

    // The typo rescue is a matching stage in its own right and is based on an EXACT
    // name, so it must be tried before the flagship stage — otherwise a popularity
    // guess would preempt a real name match. Only once it has declined is the input
    // genuinely unmatched, which is the precondition the flagship stage assumes.
    const rescued = typoRescue();
    if (rescued) return rescued;

    // #487 flagship stage. Runs after every other stage — INCLUDING the exact-name typo
    // rescue above — so this can only turn an orphan into a match and never revisit one
    // that already worked. It fires when the target carries nothing beyond the brewery
    // brand — the condition is on the target the stages actually compare, because the
    // raw-name form (#306's isBareBrandName) does not even describe this case: for
    // `Kronenbourg 1664` the digits survive baseNormalize.
    const brandTokens = new Set(inputBreweryAliases.flatMap((a) => a.split(' ')).filter(Boolean));
    const bareBrandTarget =
      allowBareBrandFlagship &&
      !noiseTypoRetried &&
      brandTokens.size > 0 &&
      ownTargets.length > 0 &&
      ownTargets.every((target) => {
        const tokens = target.value.split(' ').filter(Boolean);
        return tokens.length > 0 && tokens.every((token) => brandTokens.has(token));
      });
    if (bareBrandTarget) {
      // Strongest evidence only, never mixed: a weak brand hit must not compete with a
      // strict one for the same brewery.
      const flagshipPool =
        strictPool.length ? strictPool :
        relaxedPool.length ? relaxedPool :
        nativePool.length ? nativePool : brandPool;
      const flagship = dominantCandidate(flagshipPool, abv);
      if (flagship) return { kind: 'matched', result: flagship };
    }

    return null;
  }

  for (const part of parts) {
    for (const query of searchQueryLadder(part, name)) {
      triedQueries.add(query);
      triedUrls.push(buildSearchUrl(query)); // human-readable debug URL for enrich_failures

      let results: SearchResult[];
      try {
        results = await args.search.search(query);
      queryCache.set(query, results);
      } catch (error) {
        if (error instanceof HttpError && isBlockStatus(error.status)) {
          return { kind: 'blocked', searchUrl: buildSearchUrl(query) };
        }
        return { kind: 'transient', error };
      }

      seenCandidates.push(...results);
      // Zero results → widen to the next rung. A rung that DID return candidates is never
      // abandoned: its results are a subset of the wider rung's, so widening after a matcher
      // rejection could only re-offer rows the same stages just rejected (#382 §3.3).
      if (results.length === 0) continue;

      const outcome = judge(results);
      if (outcome) return outcome;
      break;
    }
  }

  // #732: a curated series banner in a brewery part (`Pinta Miesiaca Listopad Brewery`) zeroes the query.
  // Only after the whole ladder found NOTHING, before the name retries, and never inside them (they
  // recurse with a flag set), so the brand query is tried once and beers that find anything are untouched.
  // The brewery gate still judges against the raw input brewery. Candidates this rung saw and refused are
  // counted apart (bannerSeen): they are triage evidence, but they must not switch off the name retries
  // below, which ran on these inputs before the rung existed.
  let bannerSeen = 0;
  if (!headRetried && !descriptorRetried && seenCandidates.length === 0) {
    for (const part of parts) {
      const brand = seriesBannerBrand(part);
      if (brand === null) continue;
      const query = searchQueryLadder(brand, name)[0];
      if (triedQueries.has(query)) continue;
      triedQueries.add(query);
      triedUrls.push(buildSearchUrl(query));
      let results: SearchResult[];
      try {
        results = await args.search.search(query);
      queryCache.set(query, results);
      } catch (error) {
        if (error instanceof HttpError && isBlockStatus(error.status)) {
          return { kind: 'blocked', searchUrl: buildSearchUrl(query) };
        }
        return { kind: 'transient', error };
      }
      seenCandidates.push(...results);
      bannerSeen += results.length;
      if (results.length === 0) continue;
      const outcome = judge(results);
      // The brand query is wider than the tap's own: the same alcohol-class and ABV guards as #664/#353.
      if (outcome?.kind === 'matched' && (
        isAlcoholClassMismatch(abv, identityName, outcome.result)
        || isDescriptorAbvMismatch(abv, outcome.result.abv)
      )) continue;
      // A terminal not_found is an unresolved tie between candidates of this beer: it ends the lookup, as in
      // the ladder above and in #664 — a shorter retry query must not pick one side of a tie nothing resolved.
      if (outcome) return outcome;
    }
  }
  // #1215: a leading legal-form prefix (`AB Volfas Engelman Brewery`) zeroes the Algolia query.
  // Runs once on the outer lookup frame after the ladder and #732 found no non-banner candidates,
  // keeping `args.brewery` intact for the brewery gate while disabling `bareBrandTarget` (#487).
  // Rejected candidates stay in `seenCandidates` for triage, while `legalFormSeen` preserves `nothingFound()`.
  let legalFormSeen = 0;
  if (!headRetried && !descriptorRetried && !noiseTypoRetried && seenCandidates.length === bannerSeen) {
    for (const part of parts) {
      const stripped = stripLeadingLegalFormPrefix(part);
      if (stripped === null) continue;
      const query = searchQueryLadder(stripped, name)[0];
      if (triedQueries.has(query)) continue;
      triedQueries.add(query);
      triedUrls.push(buildSearchUrl(query));
      let results: SearchResult[];
      try {
        results = await args.search.search(query);
        queryCache.set(query, results);
      } catch (error) {
        if (error instanceof HttpError && isBlockStatus(error.status)) {
          return { kind: 'blocked', searchUrl: buildSearchUrl(query) };
        }
        return { kind: 'transient', error };
      }
      seenCandidates.push(...results);
      legalFormSeen += results.length;
      if (results.length === 0) continue;
      const outcome = judge(results, { allowBareBrandFlagship: false });
      if (outcome?.kind === 'matched') {
        const candAbv = outcome.result.abv;
        const bothNonAlco =
          abv != null &&
          Number.isFinite(abv) &&
          abv <= 0.7 &&
          candAbv != null &&
          Number.isFinite(candAbv) &&
          candAbv > 0 &&
          candAbv <= 0.7;
        const abvValid =
          !isAlcoholClassMismatch(abv, identityName, outcome.result) &&
          (bothNonAlco || !isDescriptorAbvMismatch(abv, candAbv));
        if (!abvValid) continue;
      }
      if (outcome) return outcome;
    }
  }
  const nothingFound = () => seenCandidates.length === bannerSeen + legalFormSeen;

  // #664: shorten only the query. This invocation's matchAgainst closure retains the full input.
  const seriesHead = !headRetried && !descriptorRetried && nothingFound()
    ? numberedSeriesHead(name, brewery) : null;
  if (seriesHead) {
    for (const part of parts) {
      const query = searchQueryLadder(part, seriesHead)[0];
      if (triedQueries.has(query)) continue;
      triedQueries.add(query);
      triedUrls.push(buildSearchUrl(query));
      let results: SearchResult[];
      try {
        results = await args.search.search(query);
      queryCache.set(query, results);
      } catch (error) {
        if (error instanceof HttpError && isBlockStatus(error.status)) {
          return { kind: 'blocked', searchUrl: buildSearchUrl(query) };
        }
        return { kind: 'transient', error };
      }
      seenCandidates.push(...results);
      const outcome = judge(results);
      if (outcome?.kind === 'matched' && (
        isAlcoholClassMismatch(abv, identityName, outcome.result)
        || isDescriptorAbvMismatch(abv, outcome.result.abv)
      )) continue;
      if (outcome) return outcome;
    }
  }

  // #271 fallback: the search returned zero candidates across every brewery part — a genuine
  // query-zeroing (a matcher rejection would leave seenCandidates non-empty and is NOT retried).
  // If the name has a comma/#N flavour-list tail, retry the WHOLE lookup once with the head only,
  // so the tail cannot AND-zero the Algolia search. Matching then evaluates the head (brewery gate
  // unchanged) — this is what lets a short Untappd name match. Single retry (headRetried guard).
  if (!hasExplicitSeriesMarker && !headRetried && nothingFound()) {
    const head = headBeforeTail(name);
    if (head) {
      const retry = await lookupBeer({ ...args, name: head }, true, descriptorRetried, inputDigits, identityName, noiseTypoRetried, queryCache);
      if (retry.kind === 'not_found') {
        return breweryNoiseTypoRescue(retry.searchUrls, retry.candidates);
      }
      return retry;
    }
  }

  const runGuardedNameRetry = async (
    retryName: string,
    markLeadingRetried: boolean,
  ): Promise<{ terminal: true; outcome: LookupOutcome } | { terminal: false; outcome: Extract<LookupOutcome, { kind: 'not_found' }> }> => {
    const retry = await lookupBeer(
      { ...args, name: retryName },
      headRetried,
      true,
      inputDigits,
      identityName,
      noiseTypoRetried,
      queryCache,
      markLeadingRetried ? true : leadingDescriptorRetried,
    );
    if (retry.kind === 'matched') {
      if (
        isAlcoholClassMismatch(abv, identityName, retry.result) ||
        isDescriptorAbvMismatch(abv, retry.result.abv)
      ) {
        return {
          terminal: true,
          outcome: {
            kind: 'not_found',
            searchUrls: triedUrls,
            candidates: [retry.result],
          },
        };
      }
      return { terminal: true, outcome: retry };
    }
    if (retry.kind === 'not_found') {
      return { terminal: false, outcome: retry };
    }
    return { terminal: true, outcome: retry };
  };

  // #353 fallback: the search returned zero candidates across every brewery part due to
  // trailing style descriptors or packaging/format tokens over-constraining Algolia's AND-query.
  // Retry with descriptors/packaging stripped, protected by alcohol-class and ABV guards.
  // #862: rung A cuts the trailing packaging only; rung B (the full cut, which also drops a
  // trailing style word) runs only when rung A got no candidate at all — `AGNUS TRIPEL TUBA`
  // cut to `AGNUS` matches a different beer (`Corsendonk Agnus 2010`). Rung A is skipped when
  // it equals rung B. When both rungs would send the same search queries (query building drops a
  // trailing word that repeats a brewery token: `Northstar Lager` / `Mosaic Lager CAN`), rung A
  // still runs — its longer name is what the matcher judges against — and rung B does not repeat
  // the searches that just returned nothing.
  let strippedDescriptorName: string | null = null;
  if (!hasExplicitSeriesMarker && !descriptorRetried && nothingFound()) {
    const packagingOnly = stripTrailingPackaging(name);
    const stripped = stripDescriptorAndPackaging(name);
    const rungQueries = (rungName: string): string =>
      parts.flatMap((part) => searchQueryLadder(part, rungName)).join('\n');
    let rungBRepeatsRungA = false;
    if (packagingOnly && packagingOnly !== stripped) {
      const retry = await runGuardedNameRetry(packagingOnly, false);
      if (retry.terminal) return retry.outcome;
      if (retry.outcome.candidates.length > 0) {
        return breweryNoiseTypoRescue(retry.outcome.searchUrls, retry.outcome.candidates);
      }
      triedUrls.push(...retry.outcome.searchUrls);
      rungBRepeatsRungA = stripped !== null && rungQueries(packagingOnly) === rungQueries(stripped);
    }
    if (stripped) {
      strippedDescriptorName = stripped;
    }
    if (stripped && !rungBRepeatsRungA) {
      const retry = await runGuardedNameRetry(stripped, false);
      if (retry.terminal) return retry.outcome;
      if (retry.outcome.candidates.length > 0) {
        return breweryNoiseTypoRescue(retry.outcome.searchUrls, retry.outcome.candidates);
      }
      triedUrls.push(...retry.outcome.searchUrls);
    }
  }

  // #731 fallback: strip a leading category descriptor ("Flavoured Beer Cannabis") only on the
  // outer lookup frame when #271 and #353 still left zero candidates.
  if (
    !hasExplicitSeriesMarker &&
    !headRetried &&
    !descriptorRetried &&
    !leadingDescriptorRetried &&
    !noiseTypoRetried &&
    nothingFound()
  ) {
    const leadingStripped = stripLeadingCategoryDescriptor(strippedDescriptorName ?? name);
    if (leadingStripped) {
      const retry = await runGuardedNameRetry(leadingStripped, true);
      if (retry.terminal) return retry.outcome;
      return breweryNoiseTypoRescue(retry.outcome.searchUrls, retry.outcome.candidates);
    }
  }

  // #1216: zero-hit style-translation retry for single-brewery, pure style-word inputs with ABV > 0.
  const seenBeforeStyleRetry = seenCandidates.length;
  let styleRetryTruncated = false;
  if (
    !headRetried &&
    !descriptorRetried &&
    !leadingDescriptorRetried &&
    !noiseTypoRetried &&
    parts.length === 1 &&
    nothingFound() &&
    !refusedTruncatedPage &&
    abv != null &&
    Number.isFinite(abv) &&
    abv > 0
  ) {
    const retryGroup = styleTranslationGroup(identityName, normalizeBrewery(brewery));
    const retryTerms = retryGroup ? STYLE_RETRY_TERMS[retryGroup] : undefined;
    if (retryTerms) {
      const part = parts[0];
      const retryPool: SearchResult[] = [];
      for (const term of retryTerms) {
        const query = searchQueryLadder(part, term)[0];
        const queryLower = query.toLowerCase();
        if (triedQueries.has(query) || Array.from(triedQueries).some((q) => q.toLowerCase() === queryLower)) continue;
        triedQueries.add(query);
        triedUrls.push(buildSearchUrl(query));
        let results: SearchResult[];
        try {
          results = await args.search.search(query);
          queryCache.set(query, results);
        } catch (error) {
          if (error instanceof HttpError && isBlockStatus(error.status)) {
            return { kind: 'blocked', searchUrl: buildSearchUrl(query) };
          }
          return { kind: 'transient', error };
        }
        seenCandidates.push(...results);
        if (results.length >= ALGOLIA_HITS_PER_PAGE) {
          refusedTruncatedPage = true;
          styleRetryTruncated = true;
          break;
        }
        retryPool.push(...results);
      }
      if (!refusedTruncatedPage && retryPool.length > 0) {
        const outcome = judge(retryPool, { checkTruncation: false });
        if (outcome) return outcome;
      }
    }
  }

  // #746 / #659: every search attempt ended without a match (matchAgainst returned null). Same refinement
  // as in judge(), over all strict pools this lookup refused.
  const rescued = rescueDecided
    ? null
    : (colonPrefixRescue(refusedStrictPools) ??
      movedLetterRescue(refusedStrictPools) ??
      styleAleSuffixRescue(refusedStrictPools) ??
      breweryTailSplitRescue(refusedStrictPools) ??
      seriesVariantAbvRescue(lastTie) ??
      initialismRescue(refusedStrictPools, lastTie) ??
      styleTranslationRescue(refusedStrictPools, lastTie));
  if (rescued && (!noiseTypoRetried || isNoiseTypoRescueSafe(abv, identityName, rescued))) {
    return { kind: 'matched', result: rescued };
  }
  return breweryNoiseTypoRescue();

  async function breweryNoiseTypoRescue(
    extraUrls: string[] = [],
    extraCandidates: SearchResult[] = [],
  ): Promise<LookupOutcome> {
    const combinedUrls = [...triedUrls, ...extraUrls];
    const combinedCandidates = [...seenCandidates, ...extraCandidates];
    const passThroughNotFound = (): LookupOutcome => ({
      kind: 'not_found',
      searchUrls: combinedUrls,
      candidates: combinedCandidates,
    });
    if (headRetried || descriptorRetried || noiseTypoRetried) {
      return passThroughNotFound();
    }

    const cleanedParts = parts.map((part) => stripBreweryNoiseTypos(part) ?? part);
    if (!cleanedParts.some((cleanedPart, index) => cleanedPart !== parts[index])) {
      return passThroughNotFound();
    }
    const fallbackNotFound = (moreUrls: string[] = [], moreCandidates: SearchResult[] = []): LookupOutcome => ({
      kind: 'not_found',
      searchUrls: Array.from(new Set([...combinedUrls, ...moreUrls])),
      candidates: [...combinedCandidates, ...moreCandidates],
    });
    const cleanedBrewery = parts.length > 1 ? cleanedParts.join(' / ') : cleanedParts[0];

    const replayCandidates = styleRetryTruncated
      ? [...seenCandidates.slice(0, seenBeforeStyleRetry), ...extraCandidates]
      : combinedCandidates;
    const uniqueSeen = Array.from(
      new Map(
        replayCandidates.map((candidate) => [
          `${candidate.bid}\u0000${candidate.abv ?? ''}\u0000${candidate.beer_name}\u0000${candidate.brewery_name}`,
          candidate,
        ]),
      ).values(),
    );
    if (uniqueSeen.length > 0) {
      const seenOnly = await lookupBeer(
        {
          ...args,
          brewery: cleanedBrewery,
          search: { search: async () => uniqueSeen },
        },
        true,
        true,
        inputDigits,
        identityName,
        true,
      );
      if (seenOnly.kind === 'matched' && isNoiseTypoRescueSafe(abv, identityName, seenOnly.result)) {
        return seenOnly;
      }
    }

    const cachedSearch: BeerSearch = {
      search: async (query: string) => {
        const cached = queryCache.get(query);
        if (cached !== undefined) return cached;
        const fetched = await args.search.search(query);
        queryCache.set(query, fetched);
        return fetched;
      },
    };
    const retried = await lookupBeer(
      {
        ...args,
        brewery: cleanedBrewery,
        search: cachedSearch,
      },
      false,
      false,
      inputDigits,
      identityName,
      true,
    );
    if (retried.kind === 'matched') {
      return isNoiseTypoRescueSafe(abv, identityName, retried.result)
        ? retried
        : fallbackNotFound([], [retried.result]);
    }
    if (retried.kind === 'not_found') {
      return fallbackNotFound(retried.searchUrls, retried.candidates);
    }
    return retried;
  }
}
