import { z } from 'zod';

/**
 * A decision file (spec docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md,
 * «Файл рішення»): `decisions/<id>.json` on `main`, brought by a merged PR that changed nothing else.
 * The merge is the human's consent to the write the file names. One schema for both readers: the CI
 * linter (scripts/decisions/lint.ts) and the data-agent's `decide`, so what CI let through is exactly
 * what the service accepts.
 */

/**
 * `<YYYY-MM-DD>-pin-<beer_id>`, `<YYYY-MM-DD>-remap-<from>-<to>` (spec 2026-12-08-agent-decisions-remap-design.md) or
 * `<YYYY-MM-DD>-release-<from>` (spec 2026-12-26-weekly-decisions-design.md); `<from>` 0 is a row without an issue.
 * The only shapes an id may have before it reaches a path or a URL.
 */
export const DECISION_ID_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-(pin-[0-9]+|remap-(0|[1-9][0-9]*)-[1-9][0-9]*|release-(0|[1-9][0-9]*))$/;

/** The repository path of a decision file. Throws on an id that is not of the decision shape. */
export function decisionPath(id: string): string {
  if (!DECISION_ID_RE.test(id)) throw new Error('decision file: id: invalid');
  return `decisions/${id}.json`;
}

const nonEmpty = z.string().min(1);
/** The row's `unrescued` marker as it is now, or null. */
const Marker = z.strictObject({ issue: z.int().positive(), at: nonEmpty }).nullable();

const PinFile = z.strictObject({
  kind: z.literal('pin'),
  id: z.string().regex(DECISION_ID_RE),
  issue: z.int().positive().optional(),
  beer: z.strictObject({
    id: z.int().positive(),
    brewery: nonEmpty,
    name: nonEmpty,
    abv: z.number().nullable(),
  }),
  // brewery_ref is '' for a tap that names no brewery (match_links: NOT NULL DEFAULT ''), so it may be empty.
  links: z.array(z.strictObject({ ontapRef: nonEmpty, breweryRef: z.string() })),
  target: z.strictObject({
    bid: z.int().positive(),
    brewery: nonEmpty,
    name: nonEmpty,
  }),
  outcome: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('set') }),
    z.strictObject({ kind: z.literal('merged'), canonicalId: z.int().positive() }),
  ]),
});

/** The most rows one remap file may move: a decomposition group, never a whole issue. */
export const REMAP_MAX_ROWS = 20;

// A remap (spec 2026-12-08-agent-decisions-remap-design.md, «Файл рішення `remap`»): rows of the
// `orphan-triage` issue `from` move to `to`. Each row names what it is now — the beer as `beers` has it
// and its `unrescued` marker — so the service can tell this row from another, and the marker the move
// clears stays on record in git. `from` 0: the rows have no issue yet (`issue_number` NULL).
const RemapFile = z.strictObject({
  kind: z.literal('remap'),
  id: z.string().regex(DECISION_ID_RE),
  from: z.int().nonnegative(),
  to: z.int().positive(),
  rows: z.array(z.strictObject({
    beerId: z.int().positive(),
    brewery: nonEmpty,
    name: nonEmpty,
    unrescued: Marker,
  })).min(1).max(REMAP_MAX_ROWS),
});

/** The most rows one release file may let go. */
export const RELEASE_MAX_ROWS = 20;

const releaseRow = {
  beerId: z.int().positive(),
  brewery: nonEmpty,
  name: nonEmpty,
  reviewClass: z.enum(['matcher_bug', 'parser_bug']),
  unrescued: Marker,
};

// A release (spec 2026-12-26-weekly-decisions-design.md, «Файл `release`»): rows leave the issue `from`
// and stay orphans. `not_on_untappd`: "no, a different beer" — searched for about monthly; `keep`: a real
// defect with no live beer — the class stays, no issue; `retry`: deployed code finds a row without an
// issue already — one free lookup, bound to the row's `rearm_count` so that it is granted once.
const ReleaseFile = z.strictObject({
  kind: z.literal('release'),
  id: z.string().regex(DECISION_ID_RE),
  from: z.int().nonnegative(),
  rows: z.array(z.discriminatedUnion('to', [
    z.strictObject({ ...releaseRow, to: z.literal('not_on_untappd') }),
    z.strictObject({ ...releaseRow, to: z.literal('keep') }),
    z.strictObject({ ...releaseRow, to: z.literal('retry'), rearmCount: z.int().nonnegative() }),
  ])).min(1).max(RELEASE_MAX_ROWS),
});

const DecisionFile = z.discriminatedUnion('kind', [PinFile, RemapFile, ReleaseFile]);

export type PinDecision = z.infer<typeof PinFile>;
export type RemapDecision = z.infer<typeof RemapFile>;
export type ReleaseDecision = z.infer<typeof ReleaseFile>;
export type Decision = PinDecision | RemapDecision | ReleaseDecision;

function fieldName(path: readonly PropertyKey[]): string {
  return path.length === 0 ? '(file)' : path.map(String).join('.');
}

// A field the file does not have at all reads "missing"; one it has with a wrong value, "invalid".
// Decided from the raw input, not from zod's message text. No message repeats a value of the file.
function isAbsent(raw: unknown, path: readonly PropertyKey[]): boolean {
  if (path.length === 0) return raw === undefined;
  let parent: unknown = raw;
  for (const key of path.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object') return false;
    parent = (parent as Record<PropertyKey, unknown>)[key];
  }
  return parent !== null && typeof parent === 'object' && !Object.hasOwn(parent, path[path.length - 1]);
}

function problemsOf(raw: unknown, issues: z.core.$ZodIssue[]): string[] {
  return issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => `${fieldName([...issue.path, key])}: not allowed`);
    }
    return [`${fieldName(issue.path)}: ${isAbsent(raw, issue.path) ? 'missing' : 'invalid'}`];
  });
}

function fail(problems: string[]): never {
  throw new Error(problems.map((p) => `decision file: ${p}`).join('; '));
}

/**
 * The decision in `raw` (a parsed JSON value), or an Error naming every field that is wrong. No field
 * beyond the schema on any level; `id` must be `expectedId` (the file's own name). A pin: the id ends
 * in `-pin-<beer.id>`; no pair twice in `links`; a merge never into the row itself. A remap: the id
 * ends in `-remap-<from>-<to>`; `from` ≠ `to`; no row twice. A release: the id ends in
 * `-release-<from>`; no row twice; `retry` only for rows without an issue (`from` 0).
 */
export function parseDecisionFile(raw: unknown, expectedId: string): Decision {
  const parsed = DecisionFile.safeParse(raw);
  if (!parsed.success) fail(problemsOf(raw, parsed.error.issues));
  const d = parsed.data;
  const problems: string[] = [];
  if (d.id !== expectedId) problems.push('id: does not match the file name');
  if (d.kind === 'remap' || d.kind === 'release') {
    if (d.kind === 'remap') {
      if (!d.id.endsWith(`-remap-${d.from}-${d.to}`)) problems.push('from, to: do not match the id');
      if (d.from === d.to) problems.push('to: equals from');
    } else {
      if (!d.id.endsWith(`-release-${d.from}`)) problems.push('from: does not match the id');
      d.rows.forEach((row, i) => {
        if (row.to === 'retry' && d.from !== 0) problems.push(`rows.${i}.to: retry is only for rows without an issue`);
      });
    }
    const rows = new Set<number>();
    d.rows.forEach((row, i) => {
      if (rows.has(row.beerId)) problems.push(`rows.${i}: duplicates an earlier row`);
      rows.add(row.beerId);
    });
    if (problems.length > 0) fail(problems);
    return d;
  }
  if (!d.id.includes('-pin-')) problems.push('id: is not a pin id');
  else if (d.id.slice(d.id.lastIndexOf('-pin-') + '-pin-'.length) !== String(d.beer.id)) problems.push('beer.id: does not match the id');
  const seen = new Set<string>();
  d.links.forEach((link, i) => {
    const key = JSON.stringify([link.ontapRef, link.breweryRef]);
    if (seen.has(key)) problems.push(`links.${i}: duplicates an earlier pair`);
    seen.add(key);
  });
  if (d.outcome.kind === 'merged' && d.outcome.canonicalId === d.beer.id) problems.push('outcome.canonicalId: equals beer.id');
  if (problems.length > 0) fail(problems);
  return d;
}
