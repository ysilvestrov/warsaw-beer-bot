import type pino from 'pino';
import { z } from 'zod';
import { isCircuitOpen } from '../../domain/untappd-circuit';
import { lookupBeer } from '../../domain/untappd-lookup';
import { countIssueRows, probeIssueRows, summarizeProbe, tallyVerdicts } from '../../jobs/adjudicate-issue-rows';
import { CANARY_QUERY } from '../../jobs/enrich-orphans';
import type { DB } from '../../storage/db';
import { GateRefused, type GateRefusal, type HydratingSearch, type UntappdGate } from '../untappd-gate';
import type { VerdictStore } from '../verdict-store';
import type { BudgetRemaining } from '../search-budget';
import type { SkillDef, SkillOutcome } from './registry';

const MAX_ROWS = 200;
// The opening and the closing canary: two gate calls every run spends besides its rows.
const CANARY_CALLS = 2;

const Input = z.strictObject({
  issue: z.number().int().positive(),
  limit: z.number().int().positive().max(MAX_ROWS).optional(),
  // The cursor: only rows with a larger beer_id. A run's `nextAfterBeerId` is the next one's.
  afterBeerId: z.number().int().min(0).optional(),
});

export type AdjudicateInput = z.infer<typeof Input>;

/** The data part of a completed run. An empty page has no verdict file: id and time are null. */
export interface AdjudicateAnswer {
  verdictId: string | null;
  issue: number;
  probedAt: string | null;
  tally: ReturnType<typeof tallyVerdicts>;
  summary: string;
  rowsTotal: number;
  probed: number;
  /** Rows of the issue beyond the last processed row, counted after the run with the same filter. */
  rowsRemaining: number;
  /** Null exactly when `rowsRemaining` is 0; otherwise where the next call starts. */
  nextAfterBeerId: number | null;
  budgetRemaining: BudgetRemaining;
}

const answer = (value: AdjudicateAnswer): SkillOutcome => ({
  kind: 'completed',
  parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
});

/**
 * Live-probes the rows of one issue with the deployed matcher, as `npm run adjudicate -- --issue`
 * does (scripts/adjudicate-runner.ts), and keeps the verdict file on the server: the caller gets
 * its id and a tally, never the verdicts (spec §2.2).
 *
 * Untappd is reached only through the gate, for the lookups and the canary alike. A gate refusal
 * inside a lookup is a thrown error to `lookupBeer`, which answers it as `transient`, which the
 * probe records as `inconclusive`; a refused canary is a failed canary, and the run is discarded,
 * answered with the gate's own reason. So neither a spent budget nor an open circuit can produce
 * an `unrescued` verdict.
 *
 * The run is charged to the `adjudicate` budget class (which alone may use the day's reserve) and
 * sized up front to what that class has left: `callsPerRow` gate calls a row, after the two
 * canaries. A run that cannot afford one row is refused as `budget_exhausted` before any call.
 * Before each row it looks again and stops unless a row and the closing canary still fit
 * (`callsPerRow + 1`): a concurrent `search` that takes the unreserved slots, or rows dearer than
 * budgeted, end the run early and it is stored with the rows it reached. A row dearer than
 * `callsPerRow` right before the end cannot take the canary's slot either: a lookup is refused
 * before the gate while one slot or fewer is left, and that row is `inconclusive`.
 * An empty page (no rows after the cursor) is answered as done with no call and no file. The issue is paged by `beer_id`: `nextAfterBeerId` names where the next run starts, and a
 * row that disappears between two runs moves no other row across the cursor.
 */
export function adjudicateSkill(deps: {
  db: DB; gate: UntappdGate; store: VerdictStore; log: pino.Logger; now?: () => Date;
  /** Gate calls budgeted for one row (DATA_AGENT_ADJUDICATE_CALLS_PER_ROW). */
  callsPerRow: number;
  /** The probe's pause between rows; the gate paces the searches themselves. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}): SkillDef<AdjudicateInput> {
  // Read-only, as in the runner: `createPersistentCircuitBreaker.canAttempt` deletes state rows,
  // `isCircuitOpen` deletes nothing; `onResult` is never called by the probe.
  const breaker = {
    canAttempt: (now: Date) => !isCircuitOpen(deps.db, 'untappd_circuit_open_until', now),
    onResult: () => {},
    state: 'closed' as const,
  };
  return {
    id: 'adjudicate',
    input: Input,
    maxConcurrent: 1,
    run: async (input) => {
      // The same filter and cursor as the probe's own row query (one definition, in the job).
      const rowsTotal = countIssueRows(deps.db, input.issue, input.afterBeerId);
      // Before the budget check: a caller paging to the end learns it is done, whatever is left.
      if (rowsTotal === 0) {
        return answer({
          verdictId: null, issue: input.issue, probedAt: null, tally: tallyVerdicts([]), summary: 'no rows to probe',
          rowsTotal: 0, probed: 0, rowsRemaining: 0, nextAfterBeerId: null, budgetRemaining: deps.gate.remaining(),
        });
      }
      const search = deps.gate.forClass('adjudicate');
      const allowed = Math.floor((deps.gate.remaining().adjudicate - CANARY_CALLS) / deps.callsPerRow);
      if (allowed < 1) return { kind: 'refused', reason: 'budget_exhausted' };
      // Why a canary failed, when the gate refused it: "stop for now" (budget spent, circuit open)
      // must not read as "Untappd search is broken". One run's own; only the canary records it, so
      // a refused lookup stays an `inconclusive` row of a run that may still be stored.
      let canaryRefusal: GateRefusal | null = null;
      const canary = async () => {
        try {
          return (await search.search(CANARY_QUERY)).length > 0;
        } catch (err) {
          if (err instanceof GateRefused) canaryRefusal = err.reason;
          throw err;
        }
      };
      // Lookups never take the last slot: it belongs to the closing canary. The between-rows hook
      // cannot stop a row whose ladder is dearer than `callsPerRow`; this refuses its next rung
      // before the gate, `lookupBeer` answers it as transient and the row is `inconclusive`.
      const guarded = <T>(call: () => Promise<T>): Promise<T> => {
        if (deps.gate.remaining().adjudicate <= 1) return Promise.reject(new GateRefused('budget_exhausted'));
        return call();
      };
      const lookupSearch: HydratingSearch = {
        search: (query) => guarded(() => search.search(query)),
        hydrateByBid: (bids) => guarded(() => search.hydrateByBid(bids)),
      };
      const out = await probeIssueRows({
        db: deps.db, log: deps.log, breaker, canary,
        lookup: (beer) => lookupBeer({ ...beer, search: lookupSearch }),
        limit: Math.min(input.limit ?? MAX_ROWS, allowed), afterBeerId: input.afterBeerId,
        // A row and the closing canary must still fit; otherwise stop here and keep what was probed.
        beforeRow: () => deps.gate.remaining().adjudicate >= deps.callsPerRow + 1,
        now: deps.now, sleep: deps.sleep,
      }, input.issue);
      if (out.status === 'circuit_open') return { kind: 'refused', reason: 'circuit_open' };
      if (out.status === 'canary_failed') return { kind: 'refused', reason: canaryRefusal ?? 'canary_failed' };
      const verdictId = deps.store.save(out.file);
      const tally = tallyVerdicts(out.file.verdicts);
      const probed = out.file.verdicts.length;
      // Verdicts follow the probe's `ORDER BY b.id`, so the last is the largest id. A run that
      // stopped before its first row keeps the cursor it came with: `null` must only ever mean
      // that nothing remains, counted now with the same filter.
      const cursor = probed > 0 ? out.file.verdicts[probed - 1].beer_id : (input.afterBeerId ?? 0);
      const rowsRemaining = countIssueRows(deps.db, input.issue, cursor);
      const nextAfterBeerId = rowsRemaining === 0 ? null : cursor;
      deps.log.info({ issue: out.file.issue, verdictId, tally }, 'data-agent: adjudicate verdict file stored');
      return answer({
        verdictId, issue: out.file.issue, probedAt: out.file.probed_at, tally, summary: summarizeProbe(out.file),
        rowsTotal, probed, rowsRemaining, nextAfterBeerId, budgetRemaining: deps.gate.remaining(),
      });
    },
  };
}
