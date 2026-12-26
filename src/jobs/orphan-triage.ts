import type pino from 'pino';
import type { DB } from '../storage/db';
import { getJobState, setJobState, deleteJobState } from '../storage/job_state';
import {
  listUntriagedFailures, setEnrichFailureReview, countRowsForIssue,
  listOwnerlessRows, countOwnerlessRows, type UntriagedFailure,
} from '../storage/enrich_failures';
import type { TriageLlm, TriageExchange } from '../infra/triage-llm';
import type { GithubIssuesClient } from '../infra/github-issues';
import type { TriageArchive } from '../infra/triage-archive';
import {
  planTriageActions, computeSaturated, type ScopedIssue, type GuardReason, type SaturatedIssue,
} from '../domain/triage-plan';
import {
  parseScopeBlock, renderScopeBlock, stripScopeBlocks, isRoutableTarget,
} from '../domain/triage-scope';
import { absenceProvedBy, collectTriageProbes, type TriageProbe } from '../domain/triage-probes';
import { verifyCauses, isCausal } from '../domain/triage-verify';
import { isTransient } from '../domain/transient-error';
import { groupOwnerless, buildInboxBody } from '../domain/triage-inbox';
import type { BeerSearch } from '../sources/untappd/search';
import { renderOpenIssues, type Analysis, type Verdict, type OpenIssue } from '../domain/triage-analysis';
import { NEW_ISSUE_EFFORT, severityFor } from '../domain/orphan-severity';
import { issueCoverage } from '../storage/issue_coverage';
import { warsawDateAndHour } from '../domain/warsaw-time';
import { openSeverityMemory, rememberPending, settlePending } from '../storage/severity_memory';

export const TRIAGE_LAST_RUN_KEY = 'orphan_triage_last_run';
export const TRIAGE_LAST_RESULT_KEY = 'orphan_triage_last_result';
export const TRIAGE_LABEL = 'orphan-triage';
// #509: the standing report issue for rows a scope guard refused. Never `orphan-triage` —
// see publishTriageInbox below for why that would be a correctness bug, not a style choice.
export const INBOX_LABEL = 'triage-inbox';
// #431: applied and removed by this job. An issue wearing it has enough evidence that
// the next move is a fix, not more triage.
export const SATURATED_LABEL = 'saturated';
export const TRIAGE_ATTEMPTS_KEY = 'orphan_triage_attempts';
// Transient upstream failures (5xx/429/network) do not consume the Warsaw day —
// the next 15-min tick inside [06:00,09:00) retries. Bounded at 3 because each
// attempt can cost up to 2 x TRIAGE_PROBE_LIMIT Untappd searches (probes and
// verification each keep their own counter against the same limit) plus up to
// 2 LLM calls (the empty-verdict retry lives inside this same attempt); the
// window itself would allow ~12 (#316). This bound only covers failures that
// reach the catch below — a crash or SIGTERM mid-run (e.g. a deploy) leaves
// the day open for the remaining ticks, same as before #316.
export const TRIAGE_MAX_ATTEMPTS = 3;
export const TRIAGE_BATCH_LIMIT = 50;
// Shared budget for evidence probes and cause verification, in Untappd searches
// per run. ~50 zero-candidate rows x 2 probes + up to 50 verifications fits; 0
// disables both paths and the job behaves as it did before the evidence pipeline.
export const TRIAGE_PROBE_LIMIT_DEFAULT = 120;

// Non-Error throws (strings, objects) must not escape our catch blocks — the
// run-marked-for-the-day guarantee depends on finish() always being reached.
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Re-entrancy guard: a run slower than the 15-min cron tick must not overlap
// with the next tick (duplicate GitHub issues/comments). Module-level is fine —
// the bot is a single process.
let triageRunning = false;

// Same Warsaw-window pattern as daily-status, but earlier — [06:00,09:00) — so
// the result line is ready before the digest window [09:00,12:00).
export function shouldRunTriage(args: {
  now: Date; lastRunDate: string | null;
  windowStartHour?: number; windowEndHour?: number;
}): { run: boolean; dateKey: string } {
  const { now, lastRunDate, windowStartHour = 6, windowEndHour = 9 } = args;
  const { date, hour } = warsawDateAndHour(now);
  const inWindow = hour >= windowStartHour && hour < windowEndHour;
  return { run: inWindow && lastRunDate !== date, dateKey: date };
}

export interface TriageOutcome {
  total: number;
  commented: { issueNumber: number; count: number }[];
  created: { issueNumber: number; count: number }[];
  notOnUntappd: number;
  unidentifiable: number;
  notABeer: number;
  // #432: the three disjoint ways an actionable class ends with no issue. Their sum used
  // to be published as `recordedNoIssue` alongside `unverified`, which is one of its own
  // parts — the digest read as 20 rows on a day that had 15.
  causeStripped: number;   // the #358 gate stripped the cause
  noTarget: number;        // the model named neither an issue nor a key
  offScope: number;        // #509: the scope guard refused the row's target, class kept
  // Guard tallies, logged every run. Previously reachable only through the `verdict
  // shortfall` warn, whose condition is counted BEFORE the guards run — so a refused row
  // still counts as covered and the guards could fire any number of times in silence.
  guardHits: Record<GuardReason, number>;
  // #431: standing state of every open triage issue, not a tally of this run.
  saturated: SaturatedIssue[];
  skipped: number;
  unverified: number;   // causal verdicts whose proposed query did not reproduce the target
  error: string | null;
  // Attempt number for a retriable failure (1-based); null for success,
  // disabled runs and permanent errors.
  attempt: number | null;
  disabledReason: string | null;
}

// #432: routine guard work and anomalous guard work must not share a path, in either
// direction. `unprobed_absence` fires by construction for any beer whose name is an
// ordinary word (#357) and `saturated` is really a STATE of an issue rather than an event
// (#431) — both are routine and stay in the outcome payload. These two mean two components
// disagree: the model broke a prompt rule, or a row contradicts the scope of the issue it
// was routed to. Someone has to look. Deliberately a predicate on meaning, not a threshold
// on count — the #419 checkpoint is already trying to retire one guessed constant.
export function reportGuardAnomalies(log: pino.Logger, g: Record<GuardReason, number>): void {
  if (g.illegal_scope === 0 && g.scope_violation === 0) return;
  log.warn({ illegalScope: g.illegal_scope, scopeViolation: g.scope_violation },
    'orphan-triage: guard anomaly');
}

// #431: the label mirrors what actually landed (outcome.saturated, computed from
// outcome.commented — the comments that really posted — never from the plan), and
// nothing else. Issued only on a difference, so a steady state costs zero requests.
// Best-effort by design: it runs after every comment and every DB write, so a GitHub
// failure here can no longer cost a verdict that was already earned — it logs and the
// next run reconciles.
async function reconcileSaturatedLabels(
  github: GithubIssuesClient,
  log: pino.Logger,
  openIssues: OpenIssue[],
  saturated: SaturatedIssue[],
): Promise<void> {
  const isSaturated = new Set(saturated.map((s) => s.issueNumber));
  for (const issue of openIssues) {
    const has = issue.labels.includes(SATURATED_LABEL);
    const should = isSaturated.has(issue.number);
    if (has === should) continue;
    try {
      if (should) await github.addLabel(issue.number, SATURATED_LABEL);
      else await github.removeLabel(issue.number, SATURATED_LABEL);
    } catch (e) {
      log.error({ err: e, issue: issue.number, should }, 'orphan-triage: label reconcile failed');
    }
  }
}

// #509: the inbox is a REPORT, not an owner. `enrich_failures.issue_number` is the key of
// the #421 lock, so linking these rows to a standing issue would seal them out of both
// pools forever (June 2026 sealed 157 rows exactly that way). The link is one-directional,
// DB → issue body, and the rows keep issue_number NULL.
//
// Best-effort by design, and called AFTER every DB write and every GitHub write the run
// owes: a failure here must never cost a verdict that was already earned. Same contract as
// reconcileSaturatedLabels directly above.
async function publishTriageInbox(
  db: DB, log: pino.Logger, github: GithubIssuesClient, dateKey: string,
): Promise<void> {
  try {
    const total = countOwnerlessRows(db);
    const open = await github.listOpenIssues(INBOX_LABEL);
    // #509 fix round 3 (MINOR 6): closing the inbox is how a human says "I ground this
    // pile" (see the design's Change 4). Filing a fresh issue back the next morning with
    // nothing in it would make that gesture pointless forever — an empty inbox filed on a
    // day with zero ownerless rows and nobody already watching one serves no one. An
    // ALREADY-OPEN inbox is the one exception: it still gets rewritten down to empty and
    // honest, because a stale "N rows" body left open after the pile actually cleared is
    // its own kind of lie, and the whole point of "rewritten, never appended to" is that
    // the body always reflects the CURRENT state of the DB.
    if (total === 0 && open.length === 0) return;
    if (open.length > 1) {
      log.warn({ numbers: open.map((i) => i.number) }, 'orphan-triage: more than one open triage inbox');
    }
    const groups = groupOwnerless(listOwnerlessRows(db));
    const body = buildInboxBody(groups, total, dateKey);
    // Newest wins: a duplicate means a human opened one, and the newest is the one they are
    // most likely looking at.
    const target = open.length > 0 ? open.reduce((a, b) => (a.number > b.number ? a : b)) : null;
    if (target) await github.setIssueBody(target.number, body);
    // The routing label is deliberately absent: an inbox wearing `orphan-triage` would join
    // listOpenIssues(TRIAGE_LABEL) and become a target the model can route rows into.
    else await github.createIssue({ title: 'Тріаж-інбокс: рядки без власника', body, labels: [INBOX_LABEL] });
  } catch (err) {
    log.warn({ err }, 'orphan-triage: inbox publish failed');
  }
}

export function buildTriageLine(o: TriageOutcome): string {
  if (o.disabledReason) return `Тріаж: вимкнено (${o.disabledReason})`;
  if (o.error) {
    if (o.attempt === null) return `Тріаж: помилка (${o.error})`;
    return o.attempt < TRIAGE_MAX_ATTEMPTS
      ? `Тріаж: тимчасова помилка (${o.error}), спроба ${o.attempt}/${TRIAGE_MAX_ATTEMPTS}`
      : `Тріаж: помилка (${o.error}, ${o.attempt} спроби)`;
  }
  const parts: string[] = [
    ...o.commented.map((c) => `${c.count} до #${c.issueNumber}`),
    ...o.created.map((c) => `${c.count} нова #${c.issueNumber}`),
  ];
  if (o.notOnUntappd > 0) parts.push(`${o.notOnUntappd} not_on_untappd`);
  if (o.unidentifiable > 0) parts.push(`${o.unidentifiable} unidentifiable`);
  if (o.notABeer > 0) parts.push(`${o.notABeer} not_a_beer`);
  if (o.guardHits.unprobed_absence > 0) parts.push(`${o.guardHits.unprobed_absence} без доказу відсутності`);
  if (o.causeStripped > 0) parts.push(`${o.causeStripped} неперевірених`);
  if (o.offScope > 0) parts.push(`${o.offScope} без власника (поза scope)`);
  if (o.noTarget > 0) parts.push(`${o.noTarget} без цілі`);
  if (o.guardHits.illegal_scope > 0) parts.push(`${o.guardHits.illegal_scope} нелегальний scope`);
  // #509 final review: guardHits.scope_violation is NOT its own digest part — it is always
  // >= offScope (offScope is the matcher_bug/parser_bug subset of it; the not_a_beer
  // remainder, after the CRITICAL fix above, contributes to `skipped` instead), so printing
  // both republishes the same rows under two labels. A normal day with 5 matcher_bug
  // refusals used to read "5 без власника (поза scope), 5 поза scope" — the exact "12
  // not_a_beer + 13 без цілі = 25 on a 13-row day" shape #432 already has a design for
  // (see the comment above quietOffScope in triage-plan.ts). `guardHits` itself is NOT
  // dropped — it stays on the logged outcome payload (`orphan-triage finished`), which is
  // where the post-deploy checkpoint reads it from, so nothing observable is lost, only
  // the double-printed digest text.
  if (o.skipped > 0) parts.push(`${o.skipped} пропущено`);
  return `Тріаж: ${o.total} нових${parts.length ? ` → ${parts.join(', ')}` : ''}`;
}

// #431: deliberately its own line rather than another comma in buildTriageLine — it
// answers a different question (what should be FIXED, not what this run DID). Ordered
// descending, so the first entry is the answer to "what next": the line is a report and
// a work queue at once.
export const SATURATED_LINE_LIMIT = 5;

export function buildSaturatedLine(o: TriageOutcome): string | null {
  if (o.saturated.length === 0) return null;
  const top = o.saturated
    .slice(0, SATURATED_LINE_LIMIT)
    .map((s) => `#${s.issueNumber} (${s.rows})`)
    .join(', ');
  return `Насичені: ${top} — усього ${o.saturated.length}`;
}

function exampleTable(verdicts: Verdict[], orphans: Map<number, UntriagedFailure>): string {
  const rows = verdicts.map((v) => {
    const o = orphans.get(v.beer_id);
    return `| ${v.beer_id} | ${o?.brewery ?? '?'} | ${o?.name ?? '?'} | ${v.review_class} | ${v.review_note} |`;
  });
  return ['| beer_id | brewery | name | class | note |', '|---|---|---|---|---|', ...rows].join('\n');
}

export interface OrphanTriageDeps {
  db: DB;
  log: pino.Logger;
  llm: TriageLlm | null;
  github: GithubIssuesClient | null;
  archive?: TriageArchive | null;
  // Evidence probes + cause verification. Optional: without it the job runs exactly
  // as it did before the evidence pipeline (no probes, no verification gate).
  search?: BeerSearch | null;
  probeLimit?: number;
  now?: () => Date;
}

// Daily orphan triage. Cron-safe: window + job_state make it run once per Warsaw
// day. The LLM proposes; planTriageActions validates; this function executes with
// GitHub-first-DB-second ordering so a GitHub failure leaves orphans untriaged
// (they re-enter tomorrow's batch). Result line is persisted for the digest.
export async function orphanTriage(deps: OrphanTriageDeps): Promise<void> {
  if (triageRunning) {
    deps.log.debug('orphan-triage: previous run still in progress, skipping tick');
    return;
  }
  triageRunning = true;
  try {
    const { db, log, llm, github } = deps;
    const clock = deps.now ?? (() => new Date());
    const now = clock();
    const { run, dateKey } = shouldRunTriage({ now, lastRunDate: getJobState(db, TRIAGE_LAST_RUN_KEY) });
    if (!run) return;

    // Two separate facts, deliberately split (#316): what the digest shows, and
    // whether the Warsaw day is done. A transient failure publishes without
    // closing the day, so the next in-window tick retries.
    const publish = (outcome: TriageOutcome): void => {
      setJobState(db, TRIAGE_LAST_RESULT_KEY, JSON.stringify({
        date: dateKey,
        line: buildTriageLine(outcome),
        saturated: buildSaturatedLine(outcome),
      }));
    };
    const finish = (outcome: TriageOutcome): void => {
      setJobState(db, TRIAGE_LAST_RUN_KEY, dateKey);
      // The day is closed — any retry budget spent getting here is moot. Clearing
      // it means an operator who re-opens the day (deleting TRIAGE_LAST_RUN_KEY)
      // does not silently inherit a reduced attempt budget from today's run.
      deleteJobState(db, TRIAGE_ATTEMPTS_KEY);
      publish(outcome);
      log.info({ outcome, dateKey }, 'orphan-triage finished');
    };
    // `<date>:<n>`; a value from any other date reads as 0, so the counter needs
    // no cleanup job.
    const attemptsToday = (): number => {
      const raw = getJobState(db, TRIAGE_ATTEMPTS_KEY);
      if (!raw) return 0;
      const [date, n] = raw.split(':');
      const parsed = Number(n);
      // Non-negative integers only: a hand-edited or corrupted value must not be
      // able to widen the retry budget (`:-100` would read as attempt -99 < 3).
      return date === dateKey && Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    };
    const empty: TriageOutcome = {
      total: 0, commented: [], created: [], notOnUntappd: 0, unidentifiable: 0,
      notABeer: 0,
      causeStripped: 0, noTarget: 0, offScope: 0,
      guardHits: { illegal_scope: 0, scope_violation: 0, unprobed_absence: 0 },
      saturated: [],
      skipped: 0, unverified: 0, error: null, attempt: null, disabledReason: null,
    };

    if (!llm || !github) {
      finish({ ...empty, disabledReason: !llm ? 'нема ключа LLM' : 'нема GITHUB_TOKEN' });
      return;
    }

    const orphans = listUntriagedFailures(db, TRIAGE_BATCH_LIMIT);
    if (orphans.length === 0) {
      // #509: the inbox reports the STANDING ownerless total, not today's activity, so it
      // still refreshes on a day with nothing new to triage — rows off-scoped on an earlier
      // day must not wait for tomorrow's batch to show up in the report.
      await publishTriageInbox(db, log, github, dateKey);
      finish(empty);
      return;
    }
    const byId = new Map(orphans.map((o) => [o.beer_id, o]));
    const outcome: TriageOutcome = { ...empty, total: orphans.length };
    const nowIso = now.toISOString();

    let plan;
    let analysis: Analysis;
    // Hoisted out of the try block below: reconcileSaturatedLabels (after the write
    // loops) needs the SAME open issues the guards judged against, not a second
    // GitHub call.
    let openIssues: OpenIssue[] = [];
    // Hoisted alongside openIssues for the same reason: computeSaturated (both the
    // pre-write default below and the post-write recompute after the write loops)
    // needs the SAME postCreationRows counts the guards judged against.
    let scopedIssues: ScopedIssue[] = [];
    let unverified = 0;
    let probeFailures = 0;
    let verifyFailures = 0;
    let causesChecked = 0;
    // Declared out here, not inside the try: the write loop below needs the SAME
    // evidence the routing guard saw, so it can prove absence per row instead of
    // asserting it from the verdict's own class (#377 part B).
    let probes: Map<number, TriageProbe> = new Map();
    const exchanges: TriageExchange[] = [];
    const probeLimit = deps.probeLimit ?? TRIAGE_PROBE_LIMIT_DEFAULT;
    try {
      openIssues = await github.listOpenIssues(TRIAGE_LABEL);
      // Deterministic evidence first: without it the model is asked to explain a
      // zero-candidate search with nothing but the query string, which is where its
      // wrong hypotheses come from (2026-07-28 review).
      probes = deps.search
        ? await collectTriageProbes({
            orphans, search: deps.search, limit: probeLimit,
            onError: (query, err) => {
              probeFailures += 1;
              log.warn({ err, query }, 'orphan-triage: probe failed');
            },
          })
        : new Map();
      // #509: parse ONCE, above the call. This is the whole structural fix — scope used to
      // be parsed at line ~352, after the model had already answered, which is why the two
      // could never agree. `routable` is what the model may choose from; `scopedIssues`
      // below keeps the FULL set, because the guard must stay able to refuse an invented
      // number and reconcileSaturatedLabels must still clear a label off an issue the
      // prompt no longer shows.
      const parsed = openIssues.map((i) => ({ ...i, scope: parseScopeBlock(i.body) }));
      // #509 review (finding 3): routability is judged against THIS batch's beer_ids, not the
      // scope alone — a cohort-only issue can accept exactly the rows its cohort enumerates, so
      // hiding it from the model regardless of the batch made this filter stricter than the
      // guard (measured 4/26 archived runs, see isRoutableTarget). `orphans`, not `parsed` or
      // `routable`, is today's batch.
      const batchBeerIds = new Set(orphans.map((o) => o.beer_id));
      const routable = parsed.filter(isRoutableTarget(batchBeerIds));
      const { textDropped } = renderOpenIssues({ orphans, openIssues: routable });
      log.info({ openIssues: routable.length, textDropped }, 'orphan-triage: open issues in the prompt');
      const ex1 = await llm.analyze({ orphans, openIssues: routable, probes });
      exchanges.push(ex1);
      // An empty verdict set on a non-empty batch is anomalous (the prompt asks
      // for a verdict per orphan). Retry once against the same open-issues set.
      // Only a fully-empty array retries; a non-empty array of only foreign
      // (hallucinated) ids falls through to the covered===0 error below.
      if (ex1.analysis.verdicts.length === 0) {
        log.warn({ batch: orphans.length, stopReason: ex1.raw.stopReason },
          'orphan-triage: empty verdicts, retrying once');
        const ex2 = await llm.analyze({ orphans, openIssues: routable, probes });
        exchanges.push(ex2);
      }
      analysis = exchanges[exchanges.length - 1].analysis;
      // A cause the model cannot prove must not reach GitHub: re-run its proposed
      // query and, if the expected target does not come back, strip the issue
      // attachment and keep only the classification.
      // Keyed by VERDICT IDENTITY, not beer_id: the strip decision is per-verdict, and
      // the model can echo a duplicate verdict for the same beer (planTriageActions
      // keeps only the first via seenBeerIds). An id-keyed set would misattribute a
      // surviving, untouched first verdict to the strip that actually hit a later
      // duplicate for the same beer.
      const strippedVerdicts = new Set<Verdict>();
      if (deps.search) {
        const verified = await verifyCauses({
          verdicts: analysis.verdicts, search: deps.search, limit: probeLimit,
          onError: (query, err) => {
            verifyFailures += 1;
            log.warn({ err, query }, 'orphan-triage: verification failed');
          },
        });
        causesChecked = verified.size;
        analysis = {
          ...analysis,
          verdicts: analysis.verdicts.map((v) => {
            if (!isCausal(v) || verified.get(v.beer_id)) return v;
            unverified += 1;
            const stripped = {
              ...v, issue_number: null, new_issue_key: null,
              review_note: `unverified: ${v.review_note}`,
            };
            strippedVerdicts.add(stripped);
            log.info({ beerId: v.beer_id, query: v.proposed_query, expected: v.expected_target },
              'orphan-triage: cause unverified, attachment dropped');
            return stripped;
          }),
        };
      }
      // One line per run summarising how much evidence actually reached the model.
      // The 2026-08-04 quality review compares these against the pre-change baseline,
      // and a run where every probe failed (breaker open) must be visible as such —
      // its verdicts were made blind, even though the verification gate still blocks
      // unproven causes from reaching GitHub.
      if (deps.search) {
        log.info({ rowsWithEvidence: probes.size, probeFailures, causesChecked, unverified, verifyFailures },
          'orphan-triage: evidence summary');
      }
      // #408: the guards judge a routing decision, so they need the evidence it was
      // made about — the issues' parsed scopes and the batch rows, not just their ids.
      // #509: reuse `parsed` rather than re-parsing — it is the FULL set (not `routable`),
      // because the guard must stay able to refuse an invented number and
      // reconcileSaturatedLabels must still clear a label off an issue the prompt no
      // longer shows.
      scopedIssues = parsed.map((i) => ({
        number: i.number,
        scope: i.scope,
        postCreationRows: countRowsForIssue(db, i.number, i.createdAt),
      }));
      plan = planTriageActions(analysis, scopedIssues, orphans, probes, strippedVerdicts);
    } catch (e) {
      const attempt = attemptsToday() + 1;
      const transient = isTransient(e);
      log.error({ err: e, attempt, transient }, 'orphan-triage: analysis failed');
      const error = errMessage(e).slice(0, 120);
      // State first, archive second: the archive is documented best-effort
      // (never throws), but the day-accounting guarantee must not depend on
      // another module keeping that promise.
      if (transient && attempt < TRIAGE_MAX_ATTEMPTS) {
        setJobState(db, TRIAGE_ATTEMPTS_KEY, `${dateKey}:${attempt}`);
        publish({ ...outcome, error, attempt });
      } else {
        finish({ ...outcome, error, attempt: transient ? attempt : null });
      }
      await deps.archive?.write(dateKey, { dateKey, ranAt: nowIso, batchSize: orphans.length, exchanges });
      return;
    }

    // Every run with an LLM call is archived — the zero-verdict path most of all.
    await deps.archive?.write(dateKey, { dateKey, ranAt: nowIso, batchSize: orphans.length, exchanges });

    // Distinct in-batch beer_ids that actually got a verdict (ignores any
    // hallucinated foreign ids the model may echo from open-issue bodies).
    const covered = new Set(
      analysis.verdicts.map((v) => v.beer_id).filter((id) => byId.has(id)),
    ).size;
    // #432 IMPORTANT 2: guard 1 (illegal_scope) is tallied over analysis.new_issues
    // independently of any verdict, so it can fire even when covered === 0 (every
    // verdict a foreign row, but a proposed issue still had an illegal scope). These
    // three assignments and the anomaly warn must publish on EVERY run, so they sit
    // ABOVE the covered === 0 early return, not after it.
    outcome.guardHits = plan.guardHits;
    // #431: the pre-write default — nothing has been attached yet, so this is the
    // standing state from postCreationRows alone. It is what publishes if the
    // covered === 0 return below fires: still meaningful (an issue sitting at 21 rows
    // is saturated even on a run that attaches nothing), and it must NOT be an empty
    // list on that path. Overwritten below, after the write loops, with what actually
    // landed.
    outcome.saturated = computeSaturated(scopedIssues, new Map());
    reportGuardAnomalies(log, plan.guardHits);
    outcome.causeStripped = plan.quietCauseStripped;
    outcome.noTarget = plan.quietNoTarget;
    outcome.offScope = plan.quietOffScope;

    if (covered === 0) {
      log.error({ batch: orphans.length, stopReasons: exchanges.map((e) => e.raw.stopReason) },
        'orphan-triage: zero verdicts after retry');
      finish({ ...outcome, error: `LLM повернув 0 вердиктів (${exchanges.length} спроб)` });
      return;
    }
    if (covered < orphans.length) {
      // Its own meaning, unrelated to the guards: the model returned no verdict for a
      // row, so that row recirculates tomorrow with nothing recorded about why.
      log.warn({ covered, batch: orphans.length }, 'orphan-triage: verdict shortfall');
    }
    outcome.skipped = plan.skipped;
    outcome.unverified = unverified;

    const review = (v: Verdict, issueNumber: number | null): void => {
      // The "→ #N" suffix stays: it is what a human sees reading review_note in an ad-hoc
      // query. But issue_number (v23) is now the AUTHORITATIVE link — the suffix was never
      // queryable and re-routing notes already mangled it, which is why the saturation
      // guard could not count rows per issue before.
      const note = issueNumber === null ? v.review_note : `${v.review_note} → #${issueNumber}`;
      // The chokepoint re-checks absence against the probe evidence itself, NOT against
      // the verdict's own class — deriving the flag from `review_class` would make the
      // check a tautology and leave planTriageActions as the only real guard.
      const written = setEnrichFailureReview(
        db, v.beer_id, v.review_class, note, nowIso, issueNumber,
        { absenceProved: absenceProvedBy(probes.get(v.beer_id)) },
      );
      if (written === 'no_row') {
        // Row self-cleared between selection and write (the beer matched meanwhile).
        log.warn({ beerId: v.beer_id }, 'orphan-triage: review write no-op (row gone)');
      } else if (written !== 'written') {
        // A refusal is not a no-op: the chokepoint rejected a verdict the routing guard
        // let through, which means the two disagree and one of them is wrong.
        log.error({ beerId: v.beer_id, reason: written, reviewClass: v.review_class },
          'orphan-triage: chokepoint refused a planned verdict');
      }
    };

    // The daily severity update must tell this label from one the owner puts later. A failure may not cost
    // the issue: a label it cannot remember only looks like the owner's and is left alone.
    const rememberSeverity = async (issue: number, label: string, at: Date): Promise<void> => {
      try {
        rememberPending(db, issue, label, at, []);
        settlePending(db, issue, await github.listLabelEvents(issue), clock());
      } catch (err) {
        log.warn({ err, issue }, 'orphan-triage: severity label not remembered');
      }
    };

    // Before the first label: a label put after this moment by the owner is the owner's, also when the
    // run dies between creating an issue and remembering its label.
    if (plan.newIssues.length > 0) {
      try {
        openSeverityMemory(db, clock());
      } catch (err) {
        log.warn({ err }, 'orphan-triage: severity memory unreadable');
      }
    }

    for (const issue of plan.newIssues) {
      try {
        // The scope block is appended by US, not written by the model: the model
        // submits the structured field and we render it, so tomorrow's run parses our
        // own output rather than model prose. Without this the issue would be born
        // unscoped and could never accept a row (#408 guard 2).
        //
        // issue.body IS model-authored, and it lands BEFORE our block, so a fence
        // written there would win parseScopeBlock's first-match race and define the
        // issue's scope instead of the structured field. Strip any such fence first so
        // exactly one exists and it is ours.
        const body = `${stripScopeBlocks(issue.body)}\n\n${renderScopeBlock(issue.scope)}`;
        const severity = severityFor(issueCoverage(db, issue.verdicts.map((v) => v.beer_id), now));
        const askedAt = clock();
        const number = await github.createIssue({
          title: issue.title, body, labels: [...issue.labels, severity, NEW_ISSUE_EFFORT],
        });
        issue.verdicts.forEach((v) => review(v, number));
        outcome.created.push({ issueNumber: number, count: issue.verdicts.length });
        await rememberSeverity(number, severity, askedAt);
      } catch (e) {
        // Deliberately not retried by the #316 path even if isTransient(e): by
        // this point the run may already have GitHub side effects (an earlier
        // issue created, a comment posted), and re-running it could duplicate
        // them. These orphans simply stay untriaged and re-enter tomorrow's batch.
        log.error({ err: e, key: issue.key }, 'orphan-triage: createIssue failed');
        outcome.skipped += issue.verdicts.length;
      }
    }

    for (const c of plan.comments) {
      try {
        const body = `Автотріаж ${dateKey}: +${c.verdicts.length} нових прикладів\n\n${exampleTable(c.verdicts, byId)}`;
        await github.commentOnIssue(c.issueNumber, body);
        c.verdicts.forEach((v) => review(v, c.issueNumber));
        outcome.commented.push({ issueNumber: c.issueNumber, count: c.verdicts.length });
      } catch (e) {
        log.error({ err: e, issue: c.issueNumber }, 'orphan-triage: comment failed');
        outcome.skipped += c.verdicts.length;
      }
    }

    for (const v of plan.quiet) {
      review(v, null);
      if (v.review_class === 'not_on_untappd') outcome.notOnUntappd++;
      else if (v.review_class === 'unidentifiable') outcome.unidentifiable++;
      else if (v.review_class === 'not_a_beer') outcome.notABeer++;
      // actionable classes are counted by planTriageActions as causeStripped / noTarget / offScope
    }

    // #431: recomputed from outcome.commented — the comments that actually POSTED —
    // not from the plan. A planned comment whose commentOnIssue call threw never
    // reached this map (the catch above only grows outcome.skipped), so a row that
    // was never really attached can no longer saturate its issue's label or digest
    // line. New issues created this run are correctly absent from attachedThisRun:
    // they aren't in scopedIssues either (see computeSaturated's own comment).
    const attachedThisRun = new Map(outcome.commented.map((c) => [c.issueNumber, c.count]));
    outcome.saturated = computeSaturated(scopedIssues, attachedThisRun);

    await reconcileSaturatedLabels(github, log, openIssues, outcome.saturated);

    await publishTriageInbox(db, log, github, dateKey);

    finish(outcome);
  } finally {
    triageRunning = false;
  }
}
