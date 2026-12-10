import { baseNormalize, normalizeBrewery, stripSearchNoise } from './normalize';
import { FAMILY_RULES } from './style-family';
import { stripBreweryFromName } from './style-identity';

// #1064: `normalizeName` drops style words, so "<brand> Pils" and "<brand> Baltic Porter" collapse onto the same
// brand-only key and match each other (exact by key equality, fuzzy because the brand is a subset). The style word the
// key threw away is still evidence: two names that each carry a style family, with no family in common, are two
// different beers. Only names are read — tap styles and Untappd styles confuse Pale Ale/IPA, Sour/IPA and wheat
// lagers often enough to reject real links (see the #1064 design, probe П2).

// Families that outrank the `pastry` keyword of Sour, mirroring the priority encoded in FAMILY_RULES' order.
const LOUD_FAMILIES = new Set(['IPA', 'Stout', 'Porter']);

export function nameStyleFamilies(name: string, brewery: string): Set<string> {
  const norm = stripBreweryFromName(baseNormalize(stripSearchNoise(name)), normalizeBrewery(brewery));
  const tokens = new Set(norm.split(' ').filter(Boolean));
  const families = new Set<string>();
  let sourOnlyFromPastry = false;
  for (const rule of FAMILY_RULES) {
    if (rule.family === 'Pale Ale') {
      if (tokens.has('apa') || (tokens.has('pale') && tokens.has('ale') && !tokens.has('india'))) families.add('Pale Ale');
      continue;
    }
    const hits = rule.keywords.filter((k) => tokens.has(k));
    if (rule.family === 'IPA' && tokens.has('india') && tokens.has('pale') && tokens.has('ale')) hits.push('india pale ale');
    if (hits.length === 0) continue;
    families.add(rule.family);
    if (rule.family === 'Sour') sourOnlyFromPastry = hits.every((k) => k === 'pastry');
  }
  if (sourOnlyFromPastry && [...LOUD_FAMILIES].some((f) => families.has(f))) families.delete('Sour');
  return families;
}

// Both sides carry a family and they share none. An empty side is no evidence.
export function familiesContradict(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const f of a) if (b.has(f)) return false;
  return true;
}

// One input's style gate over a candidate pool. `keep` drops a candidate whose families contradict the input's and
// remembers that it did. Once anything was dropped, the input's style word is known to separate beers in this pool,
// so a candidate that merely lacks a style word is no longer acceptable on its brand alone: the survivor must
// `confirm` a family of the input (the #665 rule for grades — rejecting one sibling is not evidence for another;
// measured on the 2026-12-08 snapshot, where `Bałtycki Basior Weizen` fell from the vetoed Pils onto `Bezalkoholowe`).
export interface StyleGate {
  keep(candName: string, candBrewery: string): boolean;
  confirms(candName: string, candBrewery: string): boolean;
  readonly vetoed: boolean;
}

export function styleGateFor(inputName: string, inputBrewery: string): StyleGate {
  const input = nameStyleFamilies(inputName, inputBrewery);
  let vetoed = false;
  return {
    keep(candName, candBrewery) {
      if (input.size === 0) return true;
      if (!familiesContradict(input, nameStyleFamilies(candName, candBrewery))) return true;
      vetoed = true;
      return false;
    },
    confirms(candName, candBrewery) {
      const cand = nameStyleFamilies(candName, candBrewery);
      for (const f of input) if (cand.has(f)) return true;
      return false;
    },
    get vetoed() { return vetoed; },
  };
}

// The StyleGate over a whole pool at once, for callers that pick from a list (an orphan, the card's row): drop
// contradicting rows; if any was dropped, keep only rows that confirm the input's family.
export function styleCompatibleRows<T>(
  inputName: string, inputBrewery: string, rows: readonly T[], nameOf: (r: T) => string, breweryOf: (r: T) => string,
): T[] {
  const gate = styleGateFor(inputName, inputBrewery);
  const kept = rows.filter((r) => gate.keep(nameOf(r), breweryOf(r)));
  return gate.vetoed ? kept.filter((r) => gate.confirms(nameOf(r), breweryOf(r))) : kept;
}

export function styleFamiliesContradict(
  inputName: string, inputBrewery: string, candName: string, candBrewery: string,
): boolean {
  return familiesContradict(nameStyleFamilies(inputName, inputBrewery), nameStyleFamilies(candName, candBrewery));
}
