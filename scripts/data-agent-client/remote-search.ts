import { z } from 'zod';
import type { HydratingSearch } from '../../src/data-agent/untappd-gate';
import type { HydratedBeer, SearchResult } from '../../src/sources/untappd/search';
import { createDataAgentClient, type SkillResult } from './client';

// A BeerSearch over the data-agent's `search` skill, so the bot's matching code (`lookupBeer`) can
// run outside the production host with its searches going through the agent's gate.
//
// None of the errors thrown here is an HttpError: `lookupBeer` reads only an HttpError with a block
// status as `blocked`, and any other error as `transient`. A refused or failed remote search must
// never pass for a block of this machine or for "not found".

const Result: z.ZodType<SearchResult> = z.object({
  bid: z.number().int().positive(),
  beer_name: z.string(),
  brewery_name: z.string(),
  style: z.string().nullable(),
  abv: z.number().nullable(),
  global_rating: z.number().nullable(),
  brewery_alias: z.array(z.string()).optional(),
  alias_alt: z.array(z.string()).optional(),
  rating_count: z.number().optional(),
});

const Hydrated: z.ZodType<HydratedBeer> = z.object({
  bid: z.number().int().positive(),
  beer_name: z.string(),
  brewery_name: z.string(),
  style: z.string().nullable(),
  abv: z.number().nullable(),
  global_rating: z.number().nullable(),
  alias_alt: z.array(z.string()).optional(),
  rating_count: z.number().optional(),
  beer_slug: z.string().nullable(),
  brewery_alias: z.array(z.string()),
});

// The budget each class has left after the call: a BeerSearch has nowhere to return it, so it goes
// no further than here. The answer is read tolerantly, because server and client versions skew (the
// server deploys at merge, the client runs from the agent's branch): unknown keys are ignored and
// budgetRemaining may be absent; only what is present is validated, and results/beers in full.
const BudgetRemaining = z.object({ search: z.number().int().min(0), adjudicate: z.number().int().min(0) });
const SearchAnswer = z.tuple([z.object({ results: z.array(Result), budgetRemaining: BudgetRemaining.optional() })]);
const HydrateAnswer = z.tuple([z.object({
  beers: z.array(z.tuple([z.number().int().positive(), Hydrated.nullable()])),
  budgetRemaining: BudgetRemaining.optional(),
})]);

export type SkillCall = (payload: Record<string, unknown>) => Promise<SkillResult>;

export interface RemoteSearchOptions {
  /** Told the server's remaining budget after each completed answer that carries it. */
  onBudget?: (remaining: { search: number; adjudicate: number }) => void;
}

async function ask<T extends { budgetRemaining?: { search: number; adjudicate: number } }>(
  call: SkillCall, payload: Record<string, unknown>, answer: z.ZodType<readonly [T]>, opts: RemoteSearchOptions,
): Promise<readonly [T]> {
  const result = await call({ skill: 'search', ...payload });
  if (result.refusal !== undefined) throw new Error(`data-agent: search refused: ${result.refusal}`);
  if (result.state !== 'TASK_STATE_COMPLETED') throw new Error(`data-agent: search ended as ${result.state}`);
  const parsed = answer.safeParse(result.data);
  if (!parsed.success) throw new Error('data-agent: malformed search response');
  const budget = parsed.data[0].budgetRemaining;
  if (budget !== undefined && opts.onBudget !== undefined) {
    // An observer's bug must not turn an answer we already have into a failed search.
    try { opts.onBudget(budget); } catch { /* ignored on purpose */ }
  }
  return parsed.data;
}

export function createRemoteSearch(call: SkillCall, opts: RemoteSearchOptions = {}): HydratingSearch {
  return {
    async search(query) {
      const [{ results }] = await ask(call, { op: 'search', query }, SearchAnswer, opts);
      return results;
    },
    async hydrateByBid(bids) {
      // The skill refuses an empty list; there is nothing to ask for anyway.
      if (bids.length === 0) return new Map<number, HydratedBeer | null>();
      const [{ beers }] = await ask(call, { op: 'hydrate', bids }, HydrateAnswer, opts);
      return new Map(beers);
    },
  };
}

/** The remote search bound to a real data-agent, over one client for all its calls. */
export function remoteSearchFor(baseUrl: string, token: string, opts: RemoteSearchOptions & { pollMs?: number } = {}): HydratingSearch {
  const client = createDataAgentClient(baseUrl, token);
  // A search settles in well under a second; the client's snapshot-sized default poll would idle.
  return createRemoteSearch(
    (payload) => client.runSkill(payload, { pollMs: opts.pollMs ?? 250 }),
    { onBudget: opts.onBudget },
  );
}
