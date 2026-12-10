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

// A candidate filter for one input: the input's families are read once, and a family-less input vetoes nothing
// without reading any candidate.
export function styleVetoFor(inputName: string, inputBrewery: string): (candName: string, candBrewery: string) => boolean {
  const input = nameStyleFamilies(inputName, inputBrewery);
  if (input.size === 0) return () => false;
  return (candName, candBrewery) => familiesContradict(input, nameStyleFamilies(candName, candBrewery));
}

export function styleFamiliesContradict(
  inputName: string, inputBrewery: string, candName: string, candBrewery: string,
): boolean {
  return styleVetoFor(inputName, inputBrewery)(candName, candBrewery);
}
