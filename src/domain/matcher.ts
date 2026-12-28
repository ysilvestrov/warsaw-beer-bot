import { Searcher, fuzzy } from 'fast-fuzzy';
import { normalizeName, normalizeBrewery, baseNormalize, containerTail, resolveContainerTwins, BREWERY_COLLAB_SEP, COLLAB_SEP, NAME_COLLAB_SEP, BREWERY_NOISE, parseRomanCalendarYear, ROMAN_CALENDAR_YEAR, HASH_MARKER_BEFORE } from './normalize';
import { aliasNeighbors, aliasKeys } from './brewery-aliases';
import { czechGradesContradict, digitIdentity, readNameDigits, type DigitIdentityContext } from './digit-identity';
import { styleNameIdentity, stripBreweryFromName } from './style-identity';
import { styleGateFor } from './style-veto';

export { BREWERY_COLLAB_SEP, COLLAB_SEP, NAME_COLLAB_SEP } from './normalize';
export { stripBreweryFromName };

export interface CatalogBeer {
  id: number;
  brewery: string;
  name: string;
  abv: number | null;
  style?: string | null;
}

export interface MatchResult {
  id: number;
  confidence: number;
  source: 'exact' | 'fuzzy';
}

const FUZZY_THRESHOLD = 0.75;

// Per-request cap on how many items may run the ~89ms/item full-catalog fuzzy
// fallback (#279). Beyond it, items return null (stay ⚪) instead of burning CPU.
export const FULL_FALLBACK_BUDGET = 20;

export interface FallbackBudget {
  remaining: number;      // full-catalog fallbacks still allowed
  attempts: number;       // items that entered the full-catalog branch (incl. budget-skipped)
  hits: number;           // of the searches actually run, how many produced a non-null match
  budgetSkipped: number;  // items denied the full search because budget was exhausted
}

export function createFallbackBudget(limit: number = FULL_FALLBACK_BUDGET): FallbackBudget {
  return { remaining: limit, attempts: 0, hits: 0, budgetSkipped: 0 };
}

export const ABV_TOLERANCE = 0.3;
const TRANSITIVE_SAFE_ALIAS_HUBS = new Set(['nepo', 'maryensztadt']);

// A catalog row with its normalizations precomputed once, so a batch of input
// beers does not re-normalize the whole catalog per beer.
export interface PreparedBeer extends CatalogBeer {
  nameNorm: string;     // normalizeName(name)
  breweryNorm: string;  // normalizeBrewery(brewery)
  aliases: string[];    // breweryAliases(brewery)
  keys: Set<string>;    // nameKeys(name, brewery)  (#117)
}

function defaultBuildSearcher(rows: PreparedBeer[]) {
  return new Searcher(rows, {
    keySelector: (c) => `${c.breweryNorm} ${c.nameNorm}`,
    threshold: FUZZY_THRESHOLD,
    returnMatchData: true,
  });
}

type PreparedSearcher = ReturnType<typeof defaultBuildSearcher>;

// Build-once-per-request prepared catalog. `fullSearcher()` is memoized and built
// lazily — only the first empty-pool fuzzy fallback in a batch constructs the
// 20k-row index; if no beer falls through, it is never built.
export interface PreparedCatalog {
  beers: PreparedBeer[];
  knownBreweries: readonly string[];
  // Catalog rows whose brewery aliases match `inputAliases`, via a first-token
  // index instead of a full linear scan. Set-equal to
  // `beers.filter((c) => breweryAliasesMatch(c.aliases, inputAliases))`.
  breweryCandidates(inputAliases: string[]): PreparedBeer[];
  // Catalog rows bucketed under `token` as the first token of one of their brewery
  // aliases. Raw bucket access for the split-invariant second try (#169).
  candidatesByFirstToken(token: string): PreparedBeer[];
  searcherFor(rows: PreparedBeer[]): PreparedSearcher;
  fullSearcher(): PreparedSearcher;
  // Append a single already-prepared row: push to `beers` and index it under the first token
  // of each of its brewery aliases. Does NOT rebuild the memoized fullSearcher — a fresh row
  // is always reachable via its own brewery bucket, never the full-catalog path (#278).
  add(row: PreparedBeer): void;
}

// First whitespace-delimited token of a normalized brewery alias. `breweryAliasesMatch`
// reduces to `tokenPrefix`, which requires the shorter token list to be a leading prefix
// of the longer — so two aliases can only match when their first tokens are equal. That
// makes the first token a sound bucket key: matches never span buckets.
function aliasFirstToken(alias: string): string {
  const i = alias.indexOf(' ');
  return i === -1 ? alias : alias.slice(0, i);
}

// Per-row preparation: precompute the normalizations once.
export function prepareBeer(c: CatalogBeer): PreparedBeer {
  return {
    ...c,
    nameNorm: normalizeName(c.name),
    breweryNorm: normalizeBrewery(c.brewery),
    aliases: breweryAliases(c.brewery),
    keys: nameKeys(c.name, c.brewery),
  };
}

// Assembles a PreparedCatalog from already-prepared rows. `build` is injectable
// purely so tests can observe Searcher construction; the default is the
// production builder. `fullSearcher()` is memoized + lazily built.
export function makePreparedCatalog(
  beers: PreparedBeer[],
  build: (rows: PreparedBeer[]) => PreparedSearcher = defaultBuildSearcher,
): PreparedCatalog {
  let full: PreparedSearcher | undefined;
  const knownBreweries: string[] = [];
  const knownBrands = new Set<string>();

  // First-token index: bucket each row under the first token of each of its brewery
  // aliases. Aliases of one row are contiguous, so a tail check dedupes a row that has
  // several aliases sharing a first token. One O(catalog) pass, built eagerly.
  const byFirstToken = new Map<string, PreparedBeer[]>();
  // Index one row under the first token of each of its brewery aliases. A row's aliases are
  // processed together, so the tail check dedupes a row whose aliases share a first token.
  // Shared by the initial eager build and add() (#278).
  const indexRow = (b: PreparedBeer): void => {
    if (/\d/.test(b.brewery) && !knownBrands.has(b.brewery)) {
      knownBrands.add(b.brewery);
      knownBreweries.push(b.brewery);
    }
    for (const alias of b.aliases) {
      const key = aliasFirstToken(alias);
      let bucket = byFirstToken.get(key);
      if (!bucket) byFirstToken.set(key, (bucket = []));
      if (bucket[bucket.length - 1] !== b) bucket.push(b);
    }
  };
  for (const b of beers) indexRow(b);

  return {
    beers,
    knownBreweries,
    breweryCandidates: (inputAliases) => {
      const seen = new Set<PreparedBeer>();
      const out: PreparedBeer[] = [];
      for (const alias of inputAliases) {
        const bucket = byFirstToken.get(aliasFirstToken(alias));
        if (!bucket) continue;
        for (const c of bucket) {
          if (!seen.has(c) && breweryAliasesMatch(c.aliases, inputAliases)) {
            seen.add(c);
            out.push(c);
          }
        }
      }
      return out;
    },
    candidatesByFirstToken: (token) => byFirstToken.get(token) ?? [],
    searcherFor: build,
    fullSearcher: () => (full ??= build(beers)),
    add: (row) => { beers.push(row); indexRow(row); },
  };
}

export function prepareCatalog(
  catalog: CatalogBeer[],
  build: (rows: PreparedBeer[]) => PreparedSearcher = defaultBuildSearcher,
): PreparedCatalog {
  return makePreparedCatalog(catalog.map(prepareBeer), build);
}

// Extracts the first 4-digit calendar year (1900–2099) from a raw beer name.
// Called on the un-normalized name because normalizeName strips digit tokens.
export function extractYear(name: string): number | null {
  const m = name.match(/\b(19|20)\d{2}\b/);
  if (m) return parseInt(m[0], 10);
  for (const roman of name.matchAll(ROMAN_CALENDAR_YEAR)) {
    if (HASH_MARKER_BEFORE.test(name.slice(0, roman.index))) continue;
    const parsed = parseRomanCalendarYear(roman[1]);
    if (parsed !== null) return parseInt(parsed, 10);
  }
  return null;
}

export function breweryAliases(brewery: string): string[] {
  const aliases = new Set<string>();
  const full = normalizeBrewery(brewery);
  if (full) aliases.add(full);

  const collabParts = BREWERY_COLLAB_SEP.test(brewery) ? brewery.split(BREWERY_COLLAB_SEP) : [brewery];
  for (const part of collabParts) {
    const parenMatch = part.match(/^(.+?)\s*\((.+)\)\s*$/);
    if (parenMatch) {
      const outer = normalizeBrewery(parenMatch[1]);
      const inner = normalizeBrewery(parenMatch[2]);
      if (outer) aliases.add(outer);
      if (inner) aliases.add(inner);
    } else {
      const norm = normalizeBrewery(part);
      if (norm) aliases.add(norm);
    }
  }

  // One hop of curated-alias expansion (#202): union direct partners, but only
  // when the partnership is non-transitive-safe.
  //   - Simple pairs (each side has exactly 1 partner): both sides expand to each other.
  //   - Hub nodes (>1 partners): hub expands to include all its spokes.
  //   - Spoke nodes (1 partner that itself has >1 partners): spoke does NOT expand to
  //     hub — prevents two spokes from sharing the hub alias and falsely matching.
  //     Exception: typo/rebrand families listed in TRANSITIVE_SAFE_ALIAS_HUBS are safe
  //     to share because every spoke is the same brewery brand.
  // Snapshot aliases first so we iterate only the originally normalized forms.
  for (const a of Array.from(aliases)) {
    const neighbors = aliasNeighbors(a);
    if (neighbors.length > 1) {
      // Hub: expand to all direct spokes.
      for (const n of neighbors) aliases.add(n);
    } else if (neighbors.length === 1) {
      const n = neighbors[0];
      // Only expand if partner is also a leaf (simple pair), not a hub.
      if (aliasNeighbors(n).length === 1 || TRANSITIVE_SAFE_ALIAS_HUBS.has(n)) aliases.add(n);
    }
  }

  return Array.from(aliases);
}

// #306: "bare brand" means the name carries NOTHING beyond the brewery brand
// ("Holba Brewery / Holba"). Deliberately built on baseNormalize, not normalizeName:
// normalizeName drops style words and numerals, which would also classify real beers
// ("Litovel Weizen", "Murphy's Stout", "Holba 12") as bare and deny them the fuzzy stage.
function isBareBrandName(name: string, brewery: string): boolean {
  const brandTokens = new Set(
    breweryAliases(brewery).flatMap((alias) => alias.split(' ')).filter(Boolean),
  );
  if (brandTokens.size === 0) return false;
  const nameTokens = baseNormalize(name).split(' ').filter(Boolean);
  return nameTokens.length > 0 && nameTokens.every((token) => brandTokens.has(token));
}

// Token-boundary prefix: true if `a`'s tokens are a leading prefix of `b`'s,
// or vice versa. Compares whole tokens, so "harp" never matches "harpagan".
function tokenPrefix(a: string, b: string): boolean {
  if (a === '' || b === '') return false;
  const ta = a.split(' ');
  const tb = b.split(' ');
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return short.every((t, i) => t === long[i]);
}

// True if `prefixNorm`'s tokens are a leading, token-boundary prefix of `haystackNorm`.
// One-directional (unlike tokenPrefix): the candidate brewery must appear in full at the
// front of the combined title. Empty operands never match.
export function leadingRun(haystackNorm: string, prefixNorm: string): boolean {
  if (haystackNorm === '' || prefixNorm === '') return false;
  const h = haystackNorm.split(' ');
  const p = prefixNorm.split(' ');
  if (p.length > h.length) return false;
  return p.every((t, i) => t === h[i]);
}

// True if any alias from one side is a token-prefix of any alias from the other.
export function breweryAliasesMatch(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => tokenPrefix(x, y)));
}

// True if the shorter token list appears as a CONTIGUOUS run anywhere within the
// longer. Generalizes tokenPrefix (which requires a *leading* run) to any position.
function tokenSublist(a: string, b: string): boolean {
  if (a === '' || b === '') return false;
  const ta = a.split(' ');
  const tb = b.split(' ');
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  for (let i = 0; i + short.length <= long.length; i++) {
    if (short.every((t, j) => t === long[i + j])) return true;
  }
  return false;
}

// True if any alias from one side is a contiguous token-sublist of any alias from
// the other (either direction). Looser than breweryAliasesMatch (leading-prefix):
// the RELAXED brewery gate for #120, used only when paired with an exact name match.
// breweryAliasesMatch / tokenPrefix are unchanged.
export function breweryAliasContained(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => tokenSublist(x, y)));
}

// Order-insensitive canonical form of a normalized string: tokens sorted, re-joined.
function sortedTokens(norm: string): string {
  return norm.split(' ').filter(Boolean).sort().join(' ');
}

// Set of canonical name keys: split on NAME_COLLAB_SEP (collab/bilingual sides), normalize
// each side, strip an embedded brewery duplication (anywhere in the name), drop <2-token sides (weak keys), then
// sort tokens (order-insensitive). Names match when their key sets intersect — set
// EQUALITY per side, as FP-safe as exact match. Single-token whole names yield an empty
// set and fall through to the fuzzy path. See spec §3.1.
export function nameKeys(rawName: string, brewery: string): Set<string> {
  const bNorm = normalizeBrewery(brewery);
  const keys = new Set<string>();
  for (const side of rawName.split(NAME_COLLAB_SEP)) {
    const toks = stripBreweryFromName(normalizeName(side), bNorm).split(' ').filter(Boolean);
    if (toks.length < 2) continue;
    keys.add([...toks].sort().join(' '));
  }
  return keys;
}

export function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

// Per-token similarity floor for the divergence guard. A token is "covered" by the
// other name when some token there scores at least this against it. 0.7 has wide margin:
// Polish inflections / typos score >= 0.83, distinct flavour words <= 0.2.
const TOKEN_SIM = 0.7;

// Drop sub-2-char fragments (e.g. the apostrophe-junk "s" from "s'mores" -> "s mores").
function divergenceTokens(name: string): string[] {
  return name.split(' ').filter((t) => t.length >= 2);
}

function tokenCovered(t: string, others: string[]): boolean {
  return others.some((o) => fuzzy(t, o) >= TOKEN_SIM);
}

// True when each normalized name has a content token the other side does not cover
// (fuzzily) — i.e. the names diverge rather than one being a subset/inflection of the
// other. Rejects fuzzy matches between different flavour variants that share a long base
// name ("vanilla mind over matter" vs "s mores mind over matter").
export function nameTokensDiverge(a: string, b: string): boolean {
  const ta = divergenceTokens(a);
  const tb = divergenceTokens(b);
  const aUncovered = ta.some((t) => !tokenCovered(t, tb));
  const bUncovered = tb.some((t) => !tokenCovered(t, ta));
  return aUncovered && bUncovered;
}

export function matchPrepared(
  input: { brewery: string; name: string; abv?: number | null; style?: string | null },
  prepared: PreparedCatalog,
  budget?: FallbackBudget,
): MatchResult | null {
  const inputAliases = breweryAliases(input.brewery);
  const nn = normalizeName(input.name);
  const inputKeys = nameKeys(input.name, input.brewery);   // #117
  const inputStyleIdentity = nn === '' ? styleNameIdentity(input.name, inputAliases[0] ?? '') : '';
  const wantAbv = input.abv ?? null;
  const inputDigits = readNameDigits(input.name);
  const contextFor = (candidate: PreparedBeer): DigitIdentityContext => ({
    input: { name: input.name, style: input.style, brewery: input.brewery },
    candidate: { name: candidate.name, style: candidate.style, brewery: candidate.brewery },
    knownBreweries: prepared.knownBreweries,
  });
  const gradeAllows = (candidate: PreparedBeer) => inputDigits.grades.length === 0
    || !czechGradesContradict(inputDigits, readNameDigits(candidate.name), contextFor(candidate));
  let gradeVetoed = false;
  const keepGrade = (candidate: PreparedBeer): boolean => {
    const allowed = gradeAllows(candidate);
    if (!allowed) gradeVetoed = true;
    return allowed;
  };
  // #1064: the key drops style words, so "<brand> Pils" and "<brand> Baltic Porter" share a key. A candidate whose
  // name carries a style family the input's name contradicts is another beer in every stage below; once one was
  // dropped, a survivor must confirm the input's family (see StyleGate).
  const styleGate = styleGateFor(input.name, input.brewery);
  const keepStyle = (candidate: PreparedBeer): boolean => styleGate.keep(candidate.name, candidate.brewery);
  const confirmsStyleIfVetoed = (candidate: PreparedBeer): boolean =>
    !styleGate.vetoed || styleGate.confirms(candidate.name, candidate.brewery);
  const confirmsGrade = (candidate: PreparedBeer): boolean => {
    const digits = readNameDigits(candidate.name);
    const values = new Set([...digits.grades, ...digits.soft].map(Number));
    return values.size === 1 && values.has(Number(inputDigits.grades[0]));
  };

  // Brewery-matching rows, via the first-token index (was a full O(catalog) scan).
  // Computed once and reused by both the exact filter and the fuzzy pool below.
  const breweryMatches = prepared.breweryCandidates(inputAliases);

  // Exact-normalized hits — multiple rows are common when Untappd has
  // several vintages of the same beer. Latest id first. #117: also accept an
  // order-insensitive / collab-aware name-key intersection as exact-equivalent.
  let exacts = breweryMatches
    .filter((c) => {
      if (nn !== '') {
        return c.nameNorm === nn || intersects(c.keys, inputKeys);
      }
      // #663: When nn === '', the name is style-only or numbers (e.g. `Pils 12°`, `Stout`).
      // Require clean style identity match and ABV compatibility.
      const candStyle = styleNameIdentity(c.name, c.breweryNorm);
      if (candStyle === '' || candStyle !== inputStyleIdentity) return false;
      if (wantAbv !== null && c.abv !== null && Math.abs(c.abv - wantAbv) > ABV_TOLERANCE) {
        return false;
      }
      return true;
    })
    .filter(keepGrade)
    .filter(keepStyle)
    .sort((a, b) => b.id - a.id);
  exacts = exacts.filter(confirmsStyleIfVetoed);

  // Split-invariant second try (#169): only when the boundary-trusting exact path found
  // nothing. Re-derive the brewery/name cut from the catalog instead of trusting the
  // adapter's split — a candidate matches when its FULL brewery is a leading token-run of
  // the combined title and the remainder equals the candidate's canonical name. Strictly
  // stronger than the normal gate, so accepting single-token names here is FP-safe.
  if (exacts.length === 0 && nn !== '') {
    // Normalize the WHOLE `brewery + name` as one string (not each field separately):
    // since the concatenated token sequence is identical no matter where the adapter cut
    // brewery vs name, this makes `combined` split-invariant. Trade-off: a brewery whose
    // name contains a STYLE_WORD (stripped by normalizeName) can't anchor — acceptable, as
    // the target shops' breweries don't, and split-trusting normalization would be worse.
    const combined = normalizeName(`${input.brewery} ${input.name}`);
    const firstToken = combined.split(' ')[0];
    if (firstToken) {
      const anchored = prepared.candidatesByFirstToken(firstToken).filter((cand) =>
        cand.aliases.some((alias) => {
          if (!leadingRun(combined, alias)) return false;
          const remainder = stripBreweryFromName(combined, alias);
          const canonName = stripBreweryFromName(cand.nameNorm, cand.breweryNorm);
          return remainder !== '' && sortedTokens(remainder) === sortedTokens(canonName);
        }),
      ).filter(keepGrade).filter(keepStyle);
      const confirmed = anchored.filter(confirmsStyleIfVetoed);
      if (confirmed.length) exacts = confirmed.sort((a, b) => b.id - a.id);
    }
  }

  // #1164: a row listed plain and with a container tail, or with several volumes, must not tie on the shared key.
  const inputMl = containerTail(input.name)?.ml ?? null;
  if (exacts.length) {
    exacts = resolveContainerTwins(exacts, inputMl, (c) => c.name, (c) => c.brewery);
    // #636: the normalized key carries no digits, so an exact hit may be another number or vintage of
    // the same series (`Juicy Trap #19` / `#20`). A row whose digits are `different` is never this beer.
    // exacts is id DESC, so each group below keeps "most recent first".
    const wantAbv = input.abv ?? null;
    const abvFits = (c: PreparedBeer) =>
      wantAbv !== null && c.abv !== null && Math.abs(c.abv - wantAbv) <= ABV_TOLERANCE;
    const same: PreparedBeer[] = [];
    const yearFallback: PreparedBeer[] = [];
    const numberFallback: PreparedBeer[] = [];
    for (const c of exacts) {
      const identity = digitIdentity(inputDigits, readNameDigits(c.name), contextFor(c));
      if (identity === 'same') same.push(c);
      else if (identity === 'year-fallback') yearFallback.push(c);
      else if (identity === 'number-fallback') numberFallback.push(c);
    }

    if (inputDigits.years.length === 0) {
      // No year in the input: ABV first, else the most recent row of any vintage.
      const pool = [...same, ...yearFallback].sort((a, b) => b.id - a.id);
      if (pool.length) {
        const hit = pool.find(abvFits) ?? pool[0];
        return { id: hit.id, confidence: 1, source: 'exact' };
      }
    } else if (same.length) {
      // Same-year row. If its ABV contradicts the input, a no-year row with a fitting ABV wins (a listing
      // ABV typo against an undated vintage); a row of another year never does.
      const candidate = same[0];
      const abvContradicts = wantAbv !== null && candidate.abv !== null && !abvFits(candidate);
      const hit = (abvContradicts ? yearFallback.find(abvFits) : undefined) ?? candidate;
      return { id: hit.id, confidence: 1, source: 'exact' };
    } else if (yearFallback.length) {
      // No same-year row: an undated row, ABV first.
      const hit = yearFallback.find(abvFits) ?? yearFallback[0];
      return { id: hit.id, confidence: 1, source: 'exact' };
    }
    if (numberFallback.length) {
      // Only rows with a number the input does not carry (Untappd's batch/anniversary/variant number the tap
      // leaves out): the weakest acceptable tier, ABV first, else the most recent.
      const hit = numberFallback.find(abvFits) ?? numberFallback[0];
      return { id: hit.id, confidence: 1, source: 'exact' };
    }
    // Every exact hit carries different digits: the series is here but this number is not. No fall-through
    // to fuzzy — its best hit is one of these same rows at score 1.0 and the digit gate would refuse it
    // anyway, while a mis-split input would spend the full-catalog fallback budget for nothing.
    return null;
  }

  // #306 bare-brand guard: when the beer name carries nothing beyond the brewery brand
  // ("Holba Brewery / Holba"), a fuzzy hit would attach an arbitrary product of that
  // brewery ("Holba Šerák") and inherit its rating and drunk state. Exact stages have
  // already run and missed, so the honest outcome is an orphan. Mirrors the relaxed-pool
  // rule in untappd-lookup.ts ("exact only, never approximate fuzzy"). See isBareBrandName
  // for what counts as "nothing beyond the brand".
  // #663: Also forbid fuzzy when name normalizes to empty (style-only or numbers).
  if (isBareBrandName(input.name, input.brewery) || nn === '') return null;

  // Fuzzy fallback: prefer rows whose brewery aliases overlap the input's, otherwise the
  // full catalog (shared, lazily-built Searcher). The full-catalog path is ~89ms/item over
  // 30k rows (#279); gate it per request so one bad page can't burn ~18s of CPU. Items past
  // the budget return null (stay ⚪). The brewery-bucket path is small/cheap → ungated.
  const pool = breweryMatches;
  const usedFullFallback = pool.length === 0;
  // Use the first alias as the search seed — full normalized brewery already appears at
  // index 0 of breweryAliases when no slash is present.
  const seedBrewery = inputAliases[0] ?? '';
  let searcher: PreparedSearcher; // PreparedSearcher: in-file searcher type
  if (pool.length) {
    searcher = prepared.searcherFor(pool);
  } else {
    if (budget) {
      budget.attempts++;
      if (budget.remaining <= 0) { budget.budgetSkipped++; return null; }
      budget.remaining--;
    }
    searcher = prepared.fullSearcher();
  }
  const eligible = searcher.search(`${seedBrewery} ${nn}`)
    .filter((result) => keepGrade(result.item) && keepStyle(result.item));
  // #665: rejecting a grade is not evidence that a grade-less sibling is the input.
  // Complete the veto pass before requiring positive evidence, even if the rejected
  // result comes after the shortest-key sibling in fuzzy score order.
  const graded = gradeVetoed ? eligible.filter((result) => confirmsGrade(result.item)) : eligible;
  const results = resolveContainerTwins(
    graded.filter((result) => confirmsStyleIfVetoed(result.item)),
    inputMl,
    (result) => result.item.name,
    (result) => result.item.brewery,
  );
  if (!results.length) return null;
  // #636: the fuzzy key has no digits either — rows of one series (same digit-free key) tie at the top score, and
  // the searcher returns them in catalog order. Among THOSE rows, `same`/`year-fallback` beats `number-fallback`;
  // `different` never wins. A tied row of another name is not considered: which of two different names wins a tie
  // is not a digit question, and the diverge check below keeps judging the first one, as before.
  let best: (typeof results)[number] | null = null;
  let bestRank = Infinity;
  for (const r of results) {
    if (r.score !== results[0].score) break;
    if (r.item.nameNorm !== results[0].item.nameNorm) continue;
    const identity = digitIdentity(inputDigits, readNameDigits(r.item.name), contextFor(r.item));
    const rank = identity === 'different' ? Infinity : identity === 'number-fallback' ? 1 : 0;
    if (rank < bestRank) { best = r; bestRank = rank; }
    if (bestRank === 0) break;
  }
  if (!best) return null;
  // Reject a fuzzy candidate that diverges from the input on content tokens — a different
  // flavour variant of the same base beer, which must not inherit drunk/rating data.
  if (nameTokensDiverge(nn, best.item.nameNorm)) return null;
  if (usedFullFallback && budget) budget.hits++;
  return { id: best.item.id, confidence: best.score, source: 'fuzzy' };
}

// True iff the curated alias layer adds coverage for this brewery, i.e. one of its
// normalized alias forms is a curated alias key. NOTE: `breweryAliases(b).length > 1`
// is the WRONG predicate — plain collaborations ("A / B") also split into multiple
// tokens without any curated pair. This intersection check excludes them.
export function hasCuratedAlias(brewery: string): boolean {
  const keys = aliasKeys();
  return breweryAliases(brewery).some((a) => keys.has(a));
}

// Back-compat single-beer entry point. Prepares the catalog per call, so callers
// that match many beers should call prepareCatalog once and loop matchPrepared.
export function matchBeer(
  input: { brewery: string; name: string; abv?: number | null; style?: string | null },
  catalog: CatalogBeer[],
): MatchResult | null {
  return matchPrepared(input, prepareCatalog(catalog));
}
