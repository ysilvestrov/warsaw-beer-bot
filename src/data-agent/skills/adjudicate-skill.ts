import type pino from 'pino';
import { z } from 'zod';
import { isCircuitOpen } from '../../domain/untappd-circuit';
import { lookupBeer } from '../../domain/untappd-lookup';
import { probeIssueRows, summarizeProbe, tallyVerdicts } from '../../jobs/adjudicate-issue-rows';
import { CANARY_QUERY } from '../../jobs/enrich-orphans';
import type { DB } from '../../storage/db';
import type { UntappdGate } from '../untappd-gate';
import type { VerdictStore } from '../verdict-store';
import type { SkillDef } from './registry';

const Input = z.strictObject({
  issue: z.number().int().positive(),
  limit: z.number().int().positive().max(200).optional(),
});

export type AdjudicateInput = z.infer<typeof Input>;

/**
 * Live-probes the rows of one issue with the deployed matcher, as `npm run adjudicate -- --issue`
 * does (scripts/adjudicate-runner.ts), and keeps the verdict file on the server: the caller gets
 * its id and a tally, never the verdicts (spec §2.2).
 *
 * Untappd is reached only through the gate, for the lookups and the canary alike. A gate refusal
 * inside a lookup is a thrown error to `lookupBeer`, which answers it as `transient`, which the
 * probe records as `inconclusive`; a refused canary is a failed canary, and the run is discarded.
 * So neither a spent budget nor an open circuit can produce an `unrescued` verdict.
 */
export function adjudicateSkill(deps: {
  db: DB; gate: UntappdGate; store: VerdictStore; log: pino.Logger; now?: () => Date;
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
      const out = await probeIssueRows({
        db: deps.db, log: deps.log, breaker,
        lookup: (beer) => lookupBeer({ ...beer, search: deps.gate.search }),
        canary: async () => (await deps.gate.search.search(CANARY_QUERY)).length > 0,
        limit: input.limit, now: deps.now, sleep: deps.sleep,
      }, input.issue);
      if (out.status === 'circuit_open') return { kind: 'refused', reason: 'circuit_open' };
      if (out.status === 'canary_failed') return { kind: 'refused', reason: 'canary_failed' };
      const verdictId = deps.store.save(out.file);
      const tally = tallyVerdicts(out.file.verdicts);
      deps.log.info({ issue: out.file.issue, verdictId, tally }, 'data-agent: adjudicate verdict file stored');
      return {
        kind: 'completed',
        parts: [{
          content: {
            $case: 'data',
            value: { verdictId, issue: out.file.issue, probedAt: out.file.probed_at, tally, summary: summarizeProbe(out.file) },
          },
          metadata: undefined, filename: '', mediaType: 'application/json',
        }],
      };
    },
  };
}
