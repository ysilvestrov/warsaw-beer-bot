import { z } from 'zod';
import type { HydratedBeer } from '../../sources/untappd/search';
import { GateRefused, type UntappdGate } from '../untappd-gate';
import type { SkillDef, SkillOutcome } from './registry';

const Input = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('search'), query: z.string().trim().min(1).max(200) }),
  z.strictObject({
    op: z.literal('hydrate'),
    bids: z.array(z.number().int().positive()).min(1).max(50)
      .refine((bids) => new Set(bids).size === bids.length, 'bids must not repeat'),
  }),
]);

export type SearchInput = z.infer<typeof Input>;

const data = (value: unknown): SkillOutcome => ({
  kind: 'completed',
  parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
});

/**
 * Untappd search through the gate, charged to the `search` budget class. A gate refusal is answered
 * as a refusal with the same reason; any other error is thrown, and the server answers it with its
 * fixed `skill failed: search`. An answer carries the budget left after the call, so a caller can
 * pace itself before it is refused.
 */
export function searchSkill(deps: { gate: UntappdGate }): SkillDef<SearchInput> {
  return {
    id: 'search',
    input: Input,
    maxConcurrent: 4,
    run: async (input) => {
      const search = deps.gate.forClass('search');
      try {
        if (input.op === 'search') {
          const results = await search.search(input.query);
          return data({ results, budgetRemaining: deps.gate.remaining() });
        }
        const found = await search.hydrateByBid(input.bids);
        // Pairs, not an object: #616 tells "no such bid" (null) from "no trustworthy record"
        // (absent), and an absent bid stays absent here.
        const beers: Array<[number, HydratedBeer | null]> = input.bids
          .filter((bid) => found.has(bid))
          .map((bid) => [bid, found.get(bid) ?? null]);
        return data({ beers, budgetRemaining: deps.gate.remaining() });
      } catch (err) {
        if (err instanceof GateRefused) return { kind: 'refused', reason: err.reason };
        throw err;
      }
    },
  };
}
