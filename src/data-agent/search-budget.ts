import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// The data-agent's daily allowance of Untappd search attempts. It lives in a file under the
// service's own state directory, so a restart does not hand out a fresh allowance.
export interface SearchBudget {
  /** Takes one slot for `now`'s UTC day; false, writing nothing, once the day's limit is reached. */
  tryConsume(now: Date): boolean;
  /** Whether `now`'s UTC day has a slot left, taking none: a cheap check before waiting. */
  hasRoom(now: Date): boolean;
  used(now: Date): number;
}

const FILE = 'search-budget.json';
const State = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  used: z.number().int().min(0),
});

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** Why a read answered "spent" without a count to show for it. */
export type BudgetRefusal = 'corrupt' | 'future-dated';

/**
 * `onRefusal` is told each time the file is read as a spent budget for a reason other than its
 * own count, so the caller can log it: an unreadable or malformed file ('corrupt'), or a valid
 * file dated after today ('future-dated'). A corrupted file counts as spent from the UTC day of
 * its mtime on, a later mtime day included (refusing is safer than unlimited search); only an
 * earlier mtime day resets it. It is not repaired on read, and the first consume on a later day
 * overwrites it.
 */
export function createSearchBudget(stateDir: string, dailyLimit: number, onRefusal?: (reason: BudgetRefusal) => void): SearchBudget {
  const path = join(stateDir, FILE);

  // How many slots `today` has spent. Everything here is synchronous, so one call reads and
  // writes before any other task can interleave.
  function spent(today: string): number {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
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
      onRefusal?.('future-dated');
      return dailyLimit;
    }
    return parsed.data.day === today ? parsed.data.used : 0;
  }

  function corrupt(today: string): number {
    let writtenOn: string;
    try {
      writtenOn = utcDay(statSync(path).mtime);
    } catch {
      writtenOn = today;
    }
    if (writtenOn < today) return 0;
    onRefusal?.('corrupt');
    return dailyLimit;
  }

  return {
    tryConsume(now) {
      const today = utcDay(now);
      const used = spent(today);
      if (used >= dailyLimit) return false;
      // Write first, answer after: a slot is spent before the upstream call it pays for.
      mkdirSync(stateDir, { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ day: today, used: used + 1 }));
      renameSync(tmp, path);
      return true;
    },
    hasRoom: (now) => spent(utcDay(now)) < dailyLimit,
    used: (now) => spent(utcDay(now)),
  };
}
