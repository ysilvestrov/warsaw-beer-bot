import { z } from 'zod';
import type { UntriagedFailure } from '../storage/enrich_failures';
import { REVIEW_CLASSES } from './review-class';

// The scope is a NECESSARY CONDITION, never a definition of the mechanism. Most real
// triage patterns (shop typos, packaging tokens, "the brewery field isn't a brewery")
// cannot be expressed as a column predicate at all. So a scope answers exactly one
// question — does this row provably CONTRADICT the issue? — and the guard rejects on
// contradiction. It never asserts that a row belongs.
export const NUMERIC_COLS = ['candidates_count', 'fail_count'] as const;
export const TEXT_COLS = ['source_url', 'brewery', 'name'] as const;
export const NULLABLE_COLS = ['abv', 'style'] as const;

const NUMERIC_OPS = ['=', '!=', '<', '<=', '>', '>='] as const;
const PRESENCE_OPS = ['empty', 'non_empty'] as const;
const NULL_OPS = ['is_null', 'is_not_null'] as const;

export const ScopeTermSchema = z.union([
  z.object({ col: z.enum(NUMERIC_COLS), op: z.enum(NUMERIC_OPS), value: z.number() }),
  z.object({ col: z.enum(TEXT_COLS), op: z.enum(PRESENCE_OPS) }),
  z.object({ col: z.enum(TEXT_COLS), op: z.literal('contains'), value: z.string().min(1) }),
  z.object({ col: z.enum(NULLABLE_COLS), op: z.enum(NULL_OPS) }),
  z.object({ col: z.literal('review_class'), op: z.literal('='), value: z.enum(REVIEW_CLASSES) }),
]);
export type ScopeTerm = z.infer<typeof ScopeTermSchema>;

export const ScopeSchema = z.object({
  beer_ids: z.array(z.number().int()),
  where: z.array(ScopeTermSchema),
});
export type Scope = z.infer<typeof ScopeSchema>;

// JSON-Schema mirror of ScopeTermSchema for the tool schema in triage-analysis.ts: one
// anyOf branch per zod union member, built from the same lists so the two cannot drift.
// It used to be two flat enums (any col × any op), on the belief that Anthropic strict
// tool use rejects anyOf. It does not (live probe 2026-10-20), and the flat form let the
// model emit a tool-valid `style contains "Cydr"` that zod rejected — which failed the
// whole 2026-10-20 run, not the one term. zod stays the gate: the OpenAI path has no
// tool schema. `minLength` mirrors `.min(1)` on `contains` (strict accepts and enforces it,
// probe 2026-10-20).
// `value` is required-and-typed in every branch: strict tool use demands properties ==
// required, so operators that take no value carry `value: null`, which zod strips.
const termBranch = (cols: readonly string[], ops: readonly string[], value: object) => ({
  type: 'object',
  properties: {
    col: { type: 'string', enum: [...cols] },
    op: { type: 'string', enum: [...ops] },
    value,
  },
  required: ['col', 'op', 'value'],
  additionalProperties: false,
}) as const;

export const SCOPE_TERM_JSON_SCHEMA = {
  anyOf: [
    termBranch(NUMERIC_COLS, NUMERIC_OPS, { type: 'number' }),
    termBranch(TEXT_COLS, PRESENCE_OPS, { type: 'null' }),
    termBranch(TEXT_COLS, ['contains'], { type: 'string', minLength: 1 }),
    termBranch(NULLABLE_COLS, NULL_OPS, { type: 'null' }),
    termBranch(['review_class'], ['='], { type: 'string', enum: [...REVIEW_CLASSES] }),
  ],
} as const;

// Legality: an enumerated cohort is the narrowest scope there is, so it always
// qualifies. A `where` qualifies only if it constrains something other than the class
// itself — "all orphans in this class" is the exact shape that turned #347 into a
// dumping ground, and four open issues still carry it verbatim.
export function isLegalScope(scope: Scope): boolean {
  // A `where` that constrains nothing but the class is illegal on its own terms, and a
  // cohort does NOT launder it: rowSatisfiesScope ORs the two, so for every row OUTSIDE
  // the cohort the `where` is what decides — and a review_class-only `where` matches
  // every future row of that class. That is the dumping ground wearing a disguise.
  const whereIsWholeClass =
    scope.where.length > 0 && !scope.where.some((t) => t.col !== 'review_class');
  if (whereIsWholeClass) return false;
  return scope.beer_ids.length > 0 || scope.where.length > 0;
}

// Narrows `term` itself (not just `term.col`) to the schema variant(s) whose `col` is
// in `cols`. The predicate must take the whole object — TS's discriminant narrowing
// does not propagate from a guard called on a bare `term.col` property access back up
// to `term` (verified empirically; only guards applied to the object itself narrow
// it). Using a real type guard instead of a plain boolean-and-cast means the
// `term as Extract<...>` casts are gone: there is nothing left for a mis-cast to hide
// behind.
function hasCol<T extends readonly ScopeTerm['col'][]>(
  term: ScopeTerm,
  cols: T,
): term is Extract<ScopeTerm, { col: T[number] }> {
  return (cols as readonly string[]).includes(term.col);
}

function termMatches(
  row: UntriagedFailure,
  verdictClass: (typeof REVIEW_CLASSES)[number],
  term: ScopeTerm,
): boolean {
  // review_class is evaluated against the VERDICT, not the row: every row in the batch
  // is untriaged by construction (listUntriagedFailures filters review_class IS NULL),
  // so matching it against the row would make every such term false.
  if (term.col === 'review_class') return verdictClass === term.value;

  // Switching on `term.col` first (rather than `term.op`) is what gives TS a clean
  // discriminant: NUMERIC_COLS/TEXT_COLS/NULLABLE_COLS are disjoint, so each branch
  // below narrows `term` to exactly one schema variant and `row[term.col]` to that
  // variant's field type — no `any`, no widened `string | number | null`.
  //
  // Every branch below is fail-closed by construction, not just by convention: the
  // numeric switch ends in `default: op satisfies never`, so a new operator added to
  // NUMERIC_COLS's op enum without a matching `case` is a COMPILE error, not a
  // fall-through. And the final `term satisfies never` is only reachable if `term`'s
  // col is in none of review_class/NUMERIC_COLS/NULLABLE_COLS/TEXT_COLS — impossible
  // today, and a compile error the day a new column group is added and forgotten
  // here. (An earlier version of this function used `term as Extract<...>` casts and
  // let an unmatched case fall through the numeric branch into the text branch, where
  // it mis-cast a numeric term and reported a silent false "match" — see #408 review.)
  if (hasCol(term, NUMERIC_COLS)) {
    const v = row[term.col];
    switch (term.op) {
      case '=': return v === term.value;
      case '!=': return v !== term.value;
      case '<': return v < term.value;
      case '<=': return v <= term.value;
      case '>': return v > term.value;
      case '>=': return v >= term.value;
      default:
        term satisfies never;
        return false; // unreachable: compile error above if a new op is ever added
    }
  }
  if (hasCol(term, NULLABLE_COLS)) {
    const v = row[term.col];
    return term.op === 'is_null' ? v === null : v !== null;
  }
  if (hasCol(term, TEXT_COLS)) {
    const v = row[term.col];
    if (term.op === 'contains') return v.toLowerCase().includes(term.value.toLowerCase());
    return term.op === 'empty' ? v === '' : v !== '';
  }
  // Unreachable: a compile error fires above the day a new column group is added and
  // forgotten here. The explicit `false` matters anyway — `return term satisfies never`
  // type-checks but RETURNS THE TERM OBJECT at runtime, which is truthy, i.e. the same
  // silent false "match" this function was just fixed to stop. Fail closed.
  term satisfies never;
  return false;
}

export function rowSatisfiesScope(
  row: UntriagedFailure,
  verdictClass: (typeof REVIEW_CLASSES)[number],
  scope: Scope,
): boolean {
  if (scope.beer_ids.includes(row.beer_id)) return true;
  // An empty `where` must NOT pass vacuously — `[].every(...)` is true, which would
  // turn a cohort-only scope into "accepts everything" the moment a row falls outside
  // the cohort. That is the opposite of what a cohort scope means.
  if (scope.where.length === 0) return false;
  return scope.where.every((t) => termMatches(row, verdictClass, t));
}

/**
 * Whether the row could be attached under SOME class: `review_class` terms are left out, because before
 * the model answers a row has none. Ranks open issues for the prompt; the guard above still decides.
 */
export function rowMayMatchScope(row: UntriagedFailure, scope: Scope): boolean {
  if (scope.beer_ids.includes(row.beer_id)) return true;
  if (scope.where.length === 0) return false;
  return scope.where.every((t) => t.col === 'review_class' || termMatches(row, 'matcher_bug', t));
}

// #509: a target the guard will refuse by construction must not be offered to the model as
// one. A type predicate rather than a boolean so the prompt input cannot be built from
// unfiltered issues.
//
// #509 review (finding 3): the first version of this predicate tested `where.length > 0`
// alone and ignored `beer_ids` entirely — but `rowSatisfiesScope` accepts a row by COHORT
// MEMBERSHIP (`scope.beer_ids.includes(row.beer_id)`) BEFORE it ever looks at `where`. A
// cohort-only issue is therefore not "can accept nothing" — it can accept exactly the rows
// its cohort enumerates. Hiding it from the model regardless of whether today's batch falls
// inside that cohort made the prompt filter STRICTER than the guard, removing a routing the
// guard would have accepted. Measured over 26 archived production runs: on 4 of them (#322
// with row 34642, twice; #320 with 31816; #320 with 30667) a cohort-only issue's `beer_ids`
// overlapped that day's batch — roughly once a week, not pathological, but unintended and
// undocumented.
//
// So routability is now a function of the CURRENT BATCH, not the scope alone: a target is
// offered when its `where` is non-empty (true regardless of any batch — an empty `where`
// never passes vacuously, see rowSatisfiesScope) OR its cohort intersects the batch's
// beer_ids. `batchBeerIds` is curried in as its own argument, ahead of the row, rather than
// added as a second positional parameter: `Array.prototype.filter` still takes the returned
// closure directly (`parsed.filter(isRoutableTarget(batchBeerIds))`), and TypeScript keeps
// narrowing `scope` from `Scope | null` to `Scope` through `.filter` — wrapping a
// two-argument predicate in an unannotated arrow loses that narrowing.
//
// Deliberately NOT also checking isLegalScope: legality is a rule about issue CREATION (a
// `where` of review_class alone is a dumping ground), while this is a rule about whether an
// existing target can accept anything at all. Conflating them would silently hide legacy
// issues from the model instead of letting the guard judge them.
export function isRoutableTarget<T extends { scope: Scope | null }>(
  batchBeerIds: ReadonlySet<number>,
): (i: T) => i is T & { scope: Scope } {
  return (i): i is T & { scope: Scope } =>
    i.scope !== null
    && (i.scope.where.length > 0 || i.scope.beer_ids.some((id) => batchBeerIds.has(id)));
}

// #509: the same decision rowSatisfiesScope makes, with the reason attached, so a refused
// routing can leave a trace a human can act on. Returns the FIRST failing term rather than
// all of them: the note is capped at 500 chars and shares that budget with the model's own
// sentence, and one contradicted term is already enough to explain the refusal.
export function explainScopeRejection(
  row: UntriagedFailure,
  verdictClass: (typeof REVIEW_CLASSES)[number],
  scope: Scope,
): string {
  if (scope.where.length === 0) return 'outside the cohort';
  const failing = scope.where.find((t) => !termMatches(row, verdictClass, t));
  return failing ? describeTerm(failing) : 'outside the cohort';
}

const BLOCK_RE = /```triage-scope\s*\n([\s\S]*?)\n?```/;

export function describeTerm(t: ScopeTerm): string {
  return 'value' in t ? `${t.col} ${t.op} ${t.value}` : `${t.col} ${t.op}`;
}

// We render this ourselves and parse our own output back on the next run. The model
// never authors the text — it submits the structured field, which the tool schema
// already validates. That is the whole point: a parser exists, but its input is not
// model prose.
export function renderScopeBlock(scope: Scope): string {
  const parts: string[] = [];
  if (scope.beer_ids.length > 0) parts.push(`beer_ids ${scope.beer_ids.join(', ')}`);
  if (scope.where.length > 0) parts.push(scope.where.map(describeTerm).join(' AND '));
  // The human-readable line is rendered BEFORE the fenced block and BLOCK_RE takes the
  // FIRST match, so a backtick run here would open a spurious fence ahead of the real
  // one. `contains` values are free text authored by the model, and the failure is not
  // a parse error but a SILENT WRONG SCOPE: a value that is itself valid block JSON is
  // returned instead of the real one. Backticks are REPLACED, not \u-escaped like the
  // payload below — this line is display-only, and ``` would reach a human reader
  // as those six literal characters.
  const prose = parts.join(' OR ').replace(/`/g, "'");
  // A free-text `contains` value can legally contain a backtick run (e.g. a source_url
  // fragment). JSON does not escape backticks, so an unescaped ` ``` ` inside the JSON
  // payload would look like the fence's own closing delimiter to BLOCK_RE and truncate
  // the capture mid-string, breaking JSON.parse on the next run. ` is a valid JSON
  // string escape for backtick that JSON.parse decodes back to `, so this keeps every
  // literal backtick out of the fenced content without changing the parsed value.
  const json = JSON.stringify(scope).replace(/`/g, '\\u0060');
  return [
    `Scope: ${prose}`,
    '',
    '```triage-scope',
    json,
    '```',
  ].join('\n');
}

// Removes every `triage-scope` fence from text we did not author. The issue BODY is
// model-authored prose and gets concatenated BEFORE our rendered block, so a fence
// written there would win parseScopeBlock's first-match race and silently define the
// issue's scope — the same defect as an unescaped prose value, arriving through the
// other input. Callers must run this over the model's body before appending the real
// block, so exactly one such fence exists and it is ours. Ordinary fenced code
// (```sql, ```ts) is untouched: only the triage-scope marker is targeted.
const ALL_BLOCKS_RE = /```triage-scope\s*\n[\s\S]*?\n?```/g;

export function stripScopeBlocks(body: string): string {
  return body.replace(ALL_BLOCKS_RE, '');
}

export function parseScopeBlock(body: string): Scope | null {
  const m = BLOCK_RE.exec(body);
  if (!m) return null;
  try {
    const parsed = ScopeSchema.safeParse(JSON.parse(m[1]));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
