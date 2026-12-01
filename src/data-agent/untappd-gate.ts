import { isCircuitOpen } from '../domain/untappd-circuit';
import type { BeerSearch } from '../sources/untappd/search';
import type { DB } from '../storage/db';
import type { BudgetClass, BudgetRemaining, SearchBudget } from './search-budget';

// The data-agent's single exit to Untappd search. Its caller is an autonomous agent that untrusted
// text may confuse, and Untappd has blocked this project before; so every call is serialised and
// passes, in order: the bot's shared circuit (read only: `isCircuitOpen` deletes nothing, unlike
// `createPersistentCircuitBreaker.canAttempt`), the gate's own failure breaker, the daily budget,
// and a pause after the previous call, after which the shared circuit is read once more before
// the budget slot is taken. Nothing here writes to the bot database.
//
// The budget has two classes (search-budget.ts). Each caller takes the search of its own class
// from `forClass`; the classes differ only in which count a call is charged to: they share the one
// queue, the one pause and the one failure breaker, as they share the one IP.

export type GateRefusal = 'circuit_open' | 'budget_exhausted';

export class GateRefused extends Error {
  constructor(readonly reason: GateRefusal) {
    super(`untappd gate refused: ${reason}`);
    this.name = 'GateRefused';
  }
}

/** A search that can also hydrate by bid: the gate needs both, and the Algolia client has both. */
export type HydratingSearch = BeerSearch & { hydrateByBid: NonNullable<BeerSearch['hydrateByBid']> };

export interface UntappdGate {
  /** The search whose calls are charged to `cls`. */
  forClass(cls: BudgetClass): HydratingSearch;
  /** What each class could still spend today, at the gate's clock. */
  remaining(): BudgetRemaining;
}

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

  // Order: shared circuit, own breaker, budget peek (no slot taken), pause, shared circuit again,
  // take the slot, call. A refusal known before the pause does not wait for it; a circuit that
  // opened during the pause refuses the call before a slot is spent.
  async function admitted<T>(cls: BudgetClass, call: () => Promise<T>): Promise<T> {
    const at = now();
    if (isCircuitOpen(deps.db, SHARED_CIRCUIT_KEY, at)) throw new GateRefused('circuit_open');
    if (at.getTime() < ownOpenUntil) throw new GateRefused('circuit_open');
    if (!deps.budget.hasRoom(cls, at)) throw new GateRefused('budget_exhausted');
    if (lastEndedAt !== null) {
      // Never longer than the pause itself, however far a clock stepped back.
      const wait = Math.min(deps.pauseMs, lastEndedAt + deps.pauseMs - now().getTime());
      if (wait > 0) await sleep(wait);
    }
    const callAt = now();
    if (isCircuitOpen(deps.db, SHARED_CIRCUIT_KEY, callAt)) throw new GateRefused('circuit_open');
    if (!deps.budget.tryConsume(cls, callAt)) throw new GateRefused('budget_exhausted');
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

  // One queue for both operations and both classes: a call starts only after the previous one
  // has settled.
  function queued<T>(cls: BudgetClass, call: () => Promise<T>): Promise<T> {
    const run = tail.then(() => admitted(cls, call));
    tail = run.catch(() => undefined);
    return run;
  }

  const searchOf = (cls: BudgetClass): HydratingSearch => ({
    search: (query) => queued(cls, () => deps.upstream.search(query)),
    hydrateByBid: (bids) => queued(cls, () => deps.upstream.hydrateByBid(bids)),
  });
  const byClass: Record<BudgetClass, HydratingSearch> = { search: searchOf('search'), adjudicate: searchOf('adjudicate') };

  return {
    forClass: (cls) => byClass[cls],
    remaining: () => deps.budget.remaining(now()),
  };
}
