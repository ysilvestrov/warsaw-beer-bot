import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// The data-agent's daily allowance of Untappd search attempts. It lives in a file under the
// service's own state directory, so a restart does not hand out a fresh allowance.
//
// One hard ceiling per UTC day (the block risk is per IP, not per caller), split between two
// classes: `search`, the agent's ad-hoc lookups, and `adjudicate`, the issue probes. The last
// `adjudicateReserve` slots of the day are `adjudicate`'s alone, so a looping `search` caller
// cannot leave a probe nothing; `adjudicate` may use the whole day.

export type BudgetClass = 'search' | 'adjudicate';
export interface BudgetRemaining { search: number; adjudicate: number }

export interface SearchBudget {
  /** Whether `cls` has a slot left on `now`'s UTC day, taking none: a cheap check before waiting. */
  hasRoom(cls: BudgetClass, now: Date): boolean;
  /** Takes one slot of `cls` for `now`'s UTC day; false, writing nothing, when it has none. */
  tryConsume(cls: BudgetClass, now: Date): boolean;
  /** The slots each class could still take today. */
  remaining(now: Date): BudgetRemaining;
}

const FILE = 'search-budget.json';
const Count = z.number().int().min(0);
// A file of any other shape (the earlier `used: N` included) is corrupt, and so reads as spent.
const State = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  used: z.strictObject({ search: Count, adjudicate: Count }),
});
type Used = z.infer<typeof State>['used'];

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** Why a read answered "spent" without a count to show for it. */
export type BudgetRefusal = 'corrupt' | 'future-dated';

/**
 * `onProblem` is told each time the file is read as a spent budget for a reason other than its
 * own counts, so the caller can log it: an unreadable or malformed file ('corrupt'), or a valid
 * file dated after today ('future-dated'). A corrupted file counts as spent from the UTC day of
 * its mtime on, a later mtime day included (refusing is safer than unlimited search); only an
 * earlier mtime day resets it. It is not repaired on read, and the first consume on a later day
 * overwrites it.
 */
export function createSearchBudget(
  stateDir: string,
  limits: { daily: number; adjudicateReserve: number },
  onProblem?: (reason: BudgetRefusal) => void,
): SearchBudget {
  const path = join(stateDir, FILE);
  const { daily, adjudicateReserve } = limits;
  const ZERO: Used = { search: 0, adjudicate: 0 };

  // What `today` has spent, or null when the day must read as spent whatever the counts. Everything
  // here is synchronous, so one call reads and writes before any other task can interleave.
  function spent(today: string): Used | null {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ZERO;
      return corrupt(today);
    }
    let parsed: z.ZodSafeParseResult<z.infer<typeof State>>;
    try {
      parsed = State.safeParse(JSON.parse(raw));
    } catch {
      return corrupt(today);
    }
    if (!parsed.success) return corrupt(today);
    // ISO days compare as strings. Only an earlier day resets; a later one means the clock stepped
    // back over midnight, and that day's spending must not be handed out again.
    if (parsed.data.day > today) {
      onProblem?.('future-dated');
      return null;
    }
    return parsed.data.day === today ? parsed.data.used : ZERO;
  }

  function corrupt(today: string): Used | null {
    let writtenOn: string;
    try {
      writtenOn = utcDay(statSync(path).mtime);
    } catch {
      writtenOn = today;
    }
    if (writtenOn < today) return ZERO;
    onProblem?.('corrupt');
    return null;
  }

  function left(used: Used | null): BudgetRemaining {
    if (used === null) return { search: 0, adjudicate: 0 };
    const day = daily - used.search - used.adjudicate;
    return {
      search: Math.max(0, Math.min(daily - adjudicateReserve - used.search, day)),
      adjudicate: Math.max(0, day),
    };
  }

  return {
    hasRoom: (cls, now) => left(spent(utcDay(now)))[cls] > 0,
    tryConsume(cls, now) {
      const today = utcDay(now);
      const used = spent(today);
      if (used === null || left(used)[cls] <= 0) return false;
      // Write first, answer after: a slot is spent before the upstream call it pays for.
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp`;
      const next: Used = {
        search: used.search + (cls === 'search' ? 1 : 0),
        adjudicate: used.adjudicate + (cls === 'adjudicate' ? 1 : 0),
      };
      writeFileSync(tmp, JSON.stringify({ day: today, used: next }), { mode: 0o600 });
      renameSync(tmp, path);
      return true;
    },
    remaining: (now) => left(spent(utcDay(now))),
  };
}
