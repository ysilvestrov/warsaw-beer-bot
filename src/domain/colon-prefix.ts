import { baseNormalize, stripSearchNoise, NAME_COLLAB_SEP } from './normalize';

/**
 * #746 — Untappd beer names registered with a line/anniversary/series prefix followed
 * by a colon (`<prefix>: <tail>`), when the tap or menu lists only the tail.
 *
 * Colons in digital timestamps (6:15, 7:45) and alphanumeric code identifiers (AB:20)
 * are excluded. Only colons followed by whitespace (`:\s+`) separate prefix and tail.
 */
const CODE_OR_TIMESTAMP = /[\p{L}\p{N}]+:[\p{L}\p{N}]+/u;

export function extractColonTails(beerName: string): string[] {
  if (CODE_OR_TIMESTAMP.test(beerName)) return [];
  const parts = beerName.split(/:\s+/);
  if (parts.length < 2 || parts.some((p) => p.trim().length === 0)) return [];
  // For names with multiple colons (e.g. `Series: Subseries: Name`), emit each progressive tail.
  const tails: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const tail = parts.slice(i).join(': ').trim();
    if (tail.length > 0 && !CODE_OR_TIMESTAMP.test(tail)) tails.push(tail);
  }
  return tails;
}

export function isColonPrefixTailMatch(inputName: string, candidateBeerName: string): boolean {
  const tails = extractColonTails(candidateBeerName);
  if (tails.length === 0) return false;

  const inputSides = (NAME_COLLAB_SEP.test(inputName) ? inputName.split(NAME_COLLAB_SEP) : [inputName])
    .map((s) => baseNormalize(stripSearchNoise(s)))
    .filter(Boolean);
  if (inputSides.length === 0) return false;

  const normalizedTails = tails
    .map((t) => baseNormalize(stripSearchNoise(t)))
    .filter(Boolean);

  return normalizedTails.some((t) => inputSides.includes(t));
}

/**
 * #964 — the series head of an Untappd name `<head>: <tail>` (the first segment, so `Series: Sub: Name` gives
 * `Series`), or null when the name has no such colon. Same exclusions as `extractColonTails`.
 */
export function extractColonHead(beerName: string): string | null {
  if (CODE_OR_TIMESTAMP.test(beerName)) return null;
  const parts = beerName.split(/:\s+/);
  if (parts.length < 2 || parts.some((p) => p.trim().length === 0)) return null;
  return parts[0].trim();
}
