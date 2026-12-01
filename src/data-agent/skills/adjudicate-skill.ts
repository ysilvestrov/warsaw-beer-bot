import type pino from 'pino';
import { z } from 'zod';
import { isCircuitOpen } from '../../domain/untappd-circuit';
import { lookupBeer } from '../../domain/untappd-lookup';
import { countIssueRows, probeIssueRows, summarizeProbe, tallyVerdicts } from '../../jobs/adjudicate-issue-rows';
import { CANARY_QUERY } from '../../jobs/enrich-orphans';
import type { DB } from '../../storage/db';
import { GateRefused, type GateRefusal, type UntappdGate } from '../untappd-gate';
import type { VerdictStore } from '../verdict-store';
import type { SkillDef } from './registry';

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
 * canaries. A run that cannot afford one row is refused as `budget_exhausted` before any call. A
 * row that costs more than `callsPerRow` can still run the budget out mid-run; then the rules above
 * apply. The issue is paged by `beer_id`: `nextAfterBeerId` names where the next run starts, and a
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
      const search = deps.gate.forClass('adjudicate');
      const allowed = Math.floor((deps.gate.remaining().adjudicate - CANARY_CALLS) / deps.callsPerRow);
      if (allowed < 1) return { kind: 'refused', reason: 'budget_exhausted' };
      // The same filter and cursor as the probe's own row query (one definition, in the job).
      const rowsTotal = countIssueRows(deps.db, input.issue, input.afterBeerId);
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
      const out = await probeIssueRows({
        db: deps.db, log: deps.log, breaker, canary,
        lookup: (beer) => lookupBeer({ ...beer, search }),
        limit: Math.min(input.limit ?? MAX_ROWS, allowed), afterBeerId: input.afterBeerId,
        now: deps.now, sleep: deps.sleep,
      }, input.issue);
      if (out.status === 'circuit_open') return { kind: 'refused', reason: 'circuit_open' };
      if (out.status === 'canary_failed') return { kind: 'refused', reason: canaryRefusal ?? 'canary_failed' };
      const verdictId = deps.store.save(out.file);
      const tally = tallyVerdicts(out.file.verdicts);
      const probed = out.file.verdicts.length;
      // Verdicts follow the probe's `ORDER BY b.id`, so the last is the largest id. The cursor is
      // given only when rows remain beyond it now, counted with the same filter.
      const last = probed > 0 ? out.file.verdicts[probed - 1].beer_id : null;
      const nextAfterBeerId = last !== null && countIssueRows(deps.db, input.issue, last) > 0 ? last : null;
      deps.log.info({ issue: out.file.issue, verdictId, tally }, 'data-agent: adjudicate verdict file stored');
      return {
        kind: 'completed',
        parts: [{
          content: {
            $case: 'data',
            value: {
              verdictId, issue: out.file.issue, probedAt: out.file.probed_at, tally, summary: summarizeProbe(out.file),
              rowsTotal, probed, nextAfterBeerId, budgetRemaining: deps.gate.remaining(),
            },
          },
          metadata: undefined, filename: '', mediaType: 'application/json',
        }],
      };
    },
  };
}
