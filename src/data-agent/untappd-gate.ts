import { isCircuitOpen } from '../domain/untappd-circuit';
import type { BeerSearch } from '../sources/untappd/search';
import type { DB } from '../storage/db';
import type { SearchBudget } from './search-budget';

// The data-agent's single exit to Untappd search. Its caller is an autonomous agent that untrusted
// text may confuse, and Untappd has blocked this project before; so every call is serialised and
// passes, in order: the bot's shared circuit (read only: `isCircuitOpen` deletes nothing, unlike
// `createPersistentCircuitBreaker.canAttempt`), the gate's own failure breaker, the daily budget,
// and a pause after the previous call. Nothing here writes to the bot database.

export type GateRefusal = 'circuit_open' | 'budget_exhausted';

export class GateRefused extends Error {
  constructor(readonly reason: GateRefusal) {
    super(`untappd gate refused: ${reason}`);
    this.name = 'GateRefused';
  }
}

/** A search that can also hydrate by bid: the gate needs both, and the Algolia client has both. */
export type HydratingSearch = BeerSearch & { hydrateByBid: NonNullable<BeerSearch['hydrateByBid']> };

export interface UntappdGate { search: HydratingSearch }

const SHARED_CIRCUIT_KEY = 'untappd_circuit_open_until';
const FAILURES_TO_TRIP = 3;
const OWN_COOLDOWN_MS = 15 * 60 * 1000;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createUntappdGate(deps: {
  upstream: HydratingSearch; db: DB; budget: SearchBudget; pauseMs: number;
  now?: () => Date; sleep?: (ms: number) => Promise<void>;
}): UntappdGate {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? realSleep;
  let tail: Promise<unknown> = Promise.resolve();
  // Failures in a row. Kept at or above the threshold after a trip, so once the cooldown has
  // passed a single further failure reopens the breaker at once; any success resets it.
  let failures = 0;
  let ownOpenUntil = 0;
  let lastEndedAt: number | null = null;

  async function admitted<T>(call: () => Promise<T>): Promise<T> {
    const at = now();
    if (isCircuitOpen(deps.db, SHARED_CIRCUIT_KEY, at)) throw new GateRefused('circuit_open');
    if (at.getTime() < ownOpenUntil) throw new GateRefused('circuit_open');
    if (!deps.budget.tryConsume(at)) throw new GateRefused('budget_exhausted');
    if (lastEndedAt !== null) {
      const wait = lastEndedAt + deps.pauseMs - now().getTime();
      if (wait > 0) await sleep(wait);
    }
    try {
      const result = await call();
      failures = 0;
      return result;
    } catch (err) {
      failures += 1;
      if (failures >= FAILURES_TO_TRIP) ownOpenUntil = now().getTime() + OWN_COOLDOWN_MS;
      throw err;
    } finally {
      lastEndedAt = now().getTime();
    }
  }

  // One queue for both operations: a call starts only after the previous one has settled.
  function queued<T>(call: () => Promise<T>): Promise<T> {
    const run = tail.then(() => admitted(call));
    tail = run.catch(() => undefined);
    return run;
  }

  return {
    search: {
      search: (query) => queued(() => deps.upstream.search(query)),
      hydrateByBid: (bids) => queued(() => deps.upstream.hydrateByBid(bids)),
    },
  };
}
