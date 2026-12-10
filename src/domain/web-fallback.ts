// src/domain/web-fallback.ts
import type pino from 'pino';
import type { DB } from '../storage/db';
import { readWebTriedAt, stampWebTried } from '../storage/beers';
import { tryConsumeWebSearchQuota } from '../storage/web_search_quota';
import { isWebFallbackBlocked } from '../storage/enrich_failures';
import { utcDay } from './utc-day';
import { normalizeName } from './normalize';
import { digitIdentity, explicitGradesContradict, readNameDigits } from './digit-identity';
import { isAleStyle } from './czech-grade';
import { styleFamiliesContradict } from './style-veto';
import {
  ABV_TOLERANCE,
  breweryAliases,
  breweryAliasesMatch,
  nameKeys,
  intersects,
} from './matcher';
import { hasLongSharedToken } from './untappd-lookup';
import type { LookupOutcome } from './untappd-lookup';
import { fuzzy } from 'fast-fuzzy';
import type { ResolvedBeer, WebResolver } from '../sources/websearch/resolver';
import type { BeerSearch, SearchResult } from '../sources/untappd/search';

const NAME_FUZZY_THRESHOLD = 0.85;
const RE_WEB_COOLDOWN_DAYS = 30;

interface GateInput { brewery: string; name: string; abv: number | null; style?: string | null }
type GateCandidate = ResolvedBeer & { style?: string | null };

function breweryStrict(input: GateInput, cand: ResolvedBeer): boolean {
  return breweryAliasesMatch(breweryAliases(cand.brewery_name), breweryAliases(input.brewery));
}

function nameGatePass(input: GateInput, cand: ResolvedBeer): boolean {
  // Exact name-key intersection (order-insensitive) OR fuzzy >= 0.85 on the
  // brewery-stripped normalized names — the same signals the main matcher trusts.
  if (intersects(nameKeys(cand.beer_name, cand.brewery_name), nameKeys(input.name, input.brewery))) {
    return true;
  }
  return fuzzy(normalizeName(input.name), normalizeName(cand.beer_name)) >= NAME_FUZZY_THRESHOLD;
}

function tokens(s: string): string[] {
  return normalizeName(s).split(' ').filter((t) => t.length >= 2);
}

// hasLongSharedToken's inner fuzzy() call is directional (fast-fuzzy scores a
// "search term" against a "target", not a symmetric similarity), so a
// near-cognate pair can pass in one argument order and miss in the other
// (e.g. fuzzy('cynamon','cinnamon') = 0.714 vs fuzzy('cinnamon','cynamon') =
// 0.75, straddling the 0.75 NEAR_TOKEN_SIM threshold). Token overlap is
// conceptually a symmetric relation, so check both directions rather than
// let the accept/reject outcome depend on which side is "input" vs
// "candidate".
function sharedLongToken(a: string[], b: string[]): boolean {
  return hasLongSharedToken(a, b) || hasLongSharedToken(b, a);
}

function abvCorroborates(a: number | null, b: number | null): boolean {
  return a != null && b != null && Math.abs(a - b) <= ABV_TOLERANCE;
}

export type GateStage = 'accept' | 'reject:brewery' | 'reject:digits' | 'reject:style-family' | 'reject:name-token' | 'needs-abv';

// The stages a rejected candidate can be logged under (accept/needs-abv never
// reach the log as a stage: accept returns early, needs-abv resolves to either
// a match or the post-hydration 'reject:abv' below) — and the call-level verdicts
// runWebFallback reports. Typed narrowly (not `string`) so a typo in either is a
// compile error; #349 will consume these strings programmatically.
type RejectStage = Exclude<GateStage, 'accept' | 'needs-abv'> | 'reject:abv' | 'reject:style';
type CallVerdict = 'matched' | 'rejected' | 'no-candidates' | 'error';

// Refined B1, split so the ABV-dependent stage is separable: brewery-strict is
// ALWAYS required; then either the name gate passes (same-language) or there is
// distinctive token overlap, which alone is not enough — it must be corroborated
// by ABV ('needs-abv'). Never accept on abv alone. Hydration-free by construction,
// so runWebFallback can call it before paying for hydrateAbv.
export function evaluateCandidate(input: GateInput, cand: GateCandidate): GateStage {
  if (!breweryStrict(input, cand)) return 'reject:brewery';
  // #636: both name signals below read digit-free names, so another number of the series passes them (`Dr.Hazy #7`
  // → `Dr. Hazy #4`). The input is the orphan's text, the candidate Untappd's; a number only Untappd writes stays
  // acceptable, as in lookupBeer — this path runs only when the search found nothing, so there is no better tier.
  if (digitIdentity(readNameDigits(input.name), readNameDigits(cand.beer_name), {
    input: { name: input.name, style: input.style, brewery: input.brewery },
    candidate: { name: cand.beer_name, style: cand.style, brewery: cand.brewery_name },
  }) === 'different') return 'reject:digits';
  // #1064: the name gate reads style-free names too, so `<brand> Pils` passes against `<brand> Baltic Porter`.
  if (styleFamiliesContradict(input.name, input.brewery, cand.beer_name, cand.brewery_name)) return 'reject:style-family';
  if (nameGatePass(input, cand)) return 'accept';
  if (!sharedLongToken(tokens(input.name), tokens(cand.beer_name))) return 'reject:name-token';
  return 'needs-abv';
}

// Whole-gate verdict for an ALREADY-hydrated candidate. Thin wrapper over the
// core so the two can no longer drift.
export function gateWebCandidate(input: GateInput, cand: GateCandidate): boolean {
  const stage = evaluateCandidate(input, cand);
  if (stage === 'accept') return true;
  if (stage !== 'needs-abv') return false;
  return abvCorroborates(input.abv, cand.abv);
}

function toSearchResult(cand: GateCandidate): SearchResult {
  return {
    bid: cand.bid,
    beer_name: cand.beer_name,
    brewery_name: cand.brewery_name,
    style: cand.style ?? null,
    abv: cand.abv,
    global_rating: null,
  };
}

export interface WebFallbackDeps {
  db: DB;
  resolver: WebResolver;
  hydrate: BeerSearch; // server-side Algolia — candidate ABV and verified conflict style (Brave supplies neither)
  cap: number;
  log: pino.Logger;
  now?: () => Date;
}

// Hydrate a null abv by searching Algolia for the resolved canonical name and
// taking the matching bid's abv. Best-effort: any miss leaves abv null (→ reject
// in the token-overlap branch), never throws into the caller.
async function hydrateAbv(hydrate: BeerSearch, cand: ResolvedBeer): Promise<number | null> {
  if (cand.abv != null) return cand.abv;
  try {
    const hits = await hydrate.search(cand.beer_name);
    const byId = hits.find((h) => h.bid === cand.bid);
    return (byId ?? hits[0])?.abv ?? null;
  } catch {
    return null;
  }
}

function needsGradeStyle(input: GateInput, cand: GateCandidate): boolean {
  return !cand.style?.trim()
    && explicitGradesContradict(readNameDigits(input.name), readNameDigits(cand.beer_name))
    && !isAleStyle(input.name, input.style ?? null)
    && !isAleStyle(cand.beer_name, cand.style ?? null);
}

// Unlike best-effort ABV hydration, style evidence may only come from this bid.
async function hydrateGradeStyle(hydrate: BeerSearch, cand: ResolvedBeer): Promise<SearchResult | null> {
  try {
    const record = hydrate.hydrateByBid
      ? (await hydrate.hydrateByBid([cand.bid])).get(cand.bid)
      : (await hydrate.search(cand.beer_name)).find((hit) => hit.bid === cand.bid);
    return record?.bid === cand.bid && record.style?.trim() ? record : null;
  } catch {
    return null;
  }
}

export async function runWebFallback(
  deps: WebFallbackDeps,
  input: { beerId: number; brewery: string; name: string; abv: number | null; style?: string | null },
): Promise<SearchResult | null> {
  const now = (deps.now ?? (() => new Date()))();

  // Triage classes the metered path must never spend on. Checked first and for
  // free: no quota, and deliberately NO web_tried_at stamp, so a beer unblocked
  // by a later parser fix is retried on the next cron tick rather than 30 days
  // later (#351). Covers the relay path too, which never passes through
  // listLookupCandidates and was previously unfiltered even for terminal verdicts.
  if (isWebFallbackBlocked(deps.db, input.beerId)) {
    deps.log.debug({ beerId: input.beerId, reason: 'review-class' }, 'web-fallback skipped');
    return null;
  }

  // Per-beer cooldown: don't re-spend a web search on the same orphan within 30 days.
  const triedAt = readWebTriedAt(deps.db, input.beerId);
  if (triedAt) {
    const ageDays = (now.getTime() - new Date(triedAt).getTime()) / 86_400_000;
    if (ageDays < RE_WEB_COOLDOWN_DAYS) {
      deps.log.debug({ beerId: input.beerId, reason: 'cooldown' }, 'web-fallback skipped');
      return null;
    }
  }

  // Daily budget guard (UTC day). Consume BEFORE the network call.
  if (!tryConsumeWebSearchQuota(deps.db, utcDay(now), deps.cap)) {
    deps.log.debug({ beerId: input.beerId, reason: 'quota' }, 'web-fallback skipped');
    return null;
  }

  let candidates: ResolvedBeer[];
  try {
    candidates = await deps.resolver.resolve(input.brewery, input.name);
  } catch (err) {
    // The quota unit is already spent by the time we get here, so the invariant
    // "every spent call writes one info line" must hold on this path too — even
    // though the current Brave resolver never actually throws (it catches
    // everything and returns []). Log, then rethrow UNCHANGED: this must not
    // alter the caller's error semantics in any way.
    deps.log.info(
      {
        beerId: input.beerId, brewery: input.brewery, name: input.name,
        results: 0, verdict: 'error', rejected: [],
      },
      'web-fallback call',
    );
    throw err;
  } finally {
    // A spent call marks the beer regardless of outcome (accept, reject, or error).
    stampWebTried(deps.db, input.beerId, now.toISOString());
  }

  // One line per SPENT call. Without it a miss is indistinguishable from a dead
  // key or an empty index, and the rejection stages are the input the gate
  // redesign (#349) is waiting on — reject:abv with inputAbv/candAbv shows
  // exactly how many correct candidates a null ABV costs us.
  const rejected: Array<{
    bid: number; beer_name: string; brewery_name: string;
    stage: RejectStage; inputAbv: number | null; candAbv: number | null;
  }> = [];
  const logCall = (verdict: CallVerdict, matchedBid?: number) =>
    deps.log.info(
      {
        beerId: input.beerId, brewery: input.brewery, name: input.name,
        results: candidates.length, verdict, matchedBid, rejected,
      },
      'web-fallback call',
    );

  for (const resolved of candidates) {
    let cand: GateCandidate = resolved;
    let stage = evaluateCandidate(input, cand);
    let gradeStyleHydrated = false;
    if ((stage === 'accept' || stage === 'needs-abv') && needsGradeStyle(input, cand)) {
      const record = await hydrateGradeStyle(deps.hydrate, cand);
      if (!record) {
        rejected.push({
          bid: cand.bid, beer_name: cand.beer_name, brewery_name: cand.brewery_name,
          stage: 'reject:style', inputAbv: input.abv, candAbv: cand.abv,
        });
        continue;
      }
      cand = { ...cand, style: record.style, abv: record.abv ?? cand.abv };
      gradeStyleHydrated = true;
      stage = evaluateCandidate(input, cand);
    }
    if (stage === 'accept') {
      logCall('matched', cand.bid);
      return toSearchResult(cand);
    }
    if (stage !== 'needs-abv') {
      rejected.push({
        bid: cand.bid, beer_name: cand.beer_name, brewery_name: cand.brewery_name,
        stage, inputAbv: input.abv, candAbv: cand.abv,
      });
      continue;
    }
    const abv = gradeStyleHydrated ? cand.abv : await hydrateAbv(deps.hydrate, cand);
    if (abvCorroborates(input.abv, abv)) {
      logCall('matched', cand.bid);
      return toSearchResult({ ...cand, abv });
    }
    rejected.push({
      bid: cand.bid, beer_name: cand.beer_name, brewery_name: cand.brewery_name,
      stage: 'reject:abv', inputAbv: input.abv, candAbv: abv,
    });
  }
  logCall(candidates.length === 0 ? 'no-candidates' : 'rejected');
  return null;
}

// Runs `doLookup` (the normal matcher), and ONLY when it returns not_found with
// zero candidates — a genuine query-zeroing, not a matcher rejection of real
// candidates — invokes the web fallback. A fallback hit upgrades the outcome
// to matched; a miss (or fallback === null) leaves the original outcome intact.
export async function lookupWithFallback(
  doLookup: () => Promise<LookupOutcome>,
  beerId: number,
  fallback: ((beerId: number) => Promise<SearchResult | null>) | null,
): Promise<LookupOutcome> {
  const outcome = await doLookup();
  if (!fallback) return outcome;
  if (outcome.kind !== 'not_found' || outcome.candidates.length > 0) return outcome;
  const sr = await fallback(beerId);
  return sr ? { kind: 'matched', result: sr } : outcome;
}
