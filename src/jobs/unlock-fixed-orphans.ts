import type pino from 'pino';
import type { DB } from '../storage/db';
import type { GithubIssuesClient } from '../infra/github-issues';
import { hasCurrentRescueProof, listLockedRows, markUnlocked } from '../storage/enrich_failures';
import { rearmLookup } from '../storage/beers';
import { getJobState, setJobState } from '../storage/job_state';
import { warsawDateAndHour } from '../domain/warsaw-time';
import { TRIAGE_LABEL } from './orphan-triage';

export const UNLOCK_LAST_RUN_KEY = 'unlock_fixed_orphans_last_run';
export const UNLOCK_LAST_RESULT_KEY = 'unlock_fixed_orphans_last_result';

// listOpenIssues fetches per_page=100 without pagination, so a FULL page may be a truncated open
// set — and a truncated open set reads as "these issues closed", reporting rows whose issue is merely
// on page two. The report is skipped instead; unlocking does not depend on it.
export const OPEN_ISSUE_PAGE_LIMIT = 100;

export interface UnlockDeps {
  db: DB;
  log: pino.Logger;
  github: GithubIssuesClient | null;
  now?: () => Date;
}

export interface UnlockOutcome {
  /** Rows unlocked by this tick; counted even when the report was skipped or failed. */
  unlocked: number;
  /** Issues outside the open set that still have a withheld row. */
  issuesClosed: number;
  withheld: number;
  skippedReason: string | null;
  error: string | null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// #421: an actionable verdict is a settled question until deployed code answers it. The proof that
// it does is the row's own applied positive replay (`rescued_*`), so the lock is lifted row by row,
// whether or not the issue is still open: waiting for the issue meant waiting for every neighbour.
// The proof is checked inside the write transaction; IMMEDIATE, so nothing moves in between.
// The clock is read under the write lock too: isRescueInFlight orders the proof and the unlock by their
// times, and a proof committed while this tick waited for the lock must not look newer than the unlock.
function unlockProvedRows(db: DB, clock: () => Date): number {
  return db.transaction(() => {
    const atIso = clock().toISOString();
    let count = 0;
    for (const row of listLockedRows(db)) {
      if (!hasCurrentRescueProof(db, row.beer_id, row.issue_number)) continue;
      rearmLookup(db, row.beer_id);
      markUnlocked(db, row.beer_id, atIso);
      count += 1;
    }
    return count;
  }).immediate();
}

type ReportOutcome = Omit<UnlockOutcome, 'unlocked'>;

// The daily report: rows still locked although their issue left the open set — a manual close that
// did not finish the closeout. It unlocks nothing. Once per Warsaw day via job_state, on the same
// UTC-tick pattern as orphan-triage and daily-status — node-cron's timezone pin is unreliable here.
async function reportWithheldRows(deps: UnlockDeps, now: Date): Promise<ReportOutcome> {
  const { db, log, github } = deps;
  const { date } = warsawDateAndHour(now);
  const empty: ReportOutcome = { issuesClosed: 0, withheld: 0, skippedReason: null, error: null };

  if (getJobState(db, UNLOCK_LAST_RUN_KEY) === date) return { ...empty, skippedReason: 'done_today' };
  if (!github) return { ...empty, skippedReason: 'github_disabled' };

  const locked = listLockedRows(db);
  if (locked.length === 0) {
    setJobState(db, UNLOCK_LAST_RUN_KEY, date);
    return empty;
  }

  let open;
  try {
    open = await github.listOpenIssues(TRIAGE_LABEL);
  } catch (e) {
    // The day is NOT closed: the next hourly tick retries (#316's lesson, applied here).
    log.error({ err: e }, 'unlock-fixed-orphans: listOpenIssues failed');
    return { ...empty, error: message(e) };
  }

  if (open.length >= OPEN_ISSUE_PAGE_LIMIT) {
    log.warn({ count: open.length }, 'unlock-fixed-orphans: open-issue page full, skipping');
    return { ...empty, skippedReason: 'open_issue_page_full' };
  }

  const openNumbers = new Set(open.map((i) => i.number));
  // Only rows that were locked BEFORE the request are judged against its answer: triage may have
  // opened an issue and attached a row since, and that issue is missing from `open`, not closed.
  const withheldRows = db.transaction(() => {
    const stillLocked = new Set(listLockedRows(db).map((r) => `${r.beer_id}:${r.issue_number}`));
    const rows = locked
      .filter((r) => !openNumbers.has(r.issue_number) && stillLocked.has(`${r.beer_id}:${r.issue_number}`)
        // A proof applied during the request: the next tick unlocks the row, nothing is withheld.
        && !hasCurrentRescueProof(db, r.beer_id, r.issue_number))
      .map((r) => ({ beerId: r.beer_id, issueNumber: r.issue_number }));
    setJobState(db, UNLOCK_LAST_RESULT_KEY, JSON.stringify({ date, withheld: rows }));
    setJobState(db, UNLOCK_LAST_RUN_KEY, date);
    return rows;
  }).immediate();
  for (const row of withheldRows) {
    log.warn(row, 'unlock-fixed-orphans: closed issue without current rescue proof');
  }
  const issuesClosed = new Set(withheldRows.map((r) => r.issueNumber)).size;
  return { issuesClosed, withheld: withheldRows.length, skippedReason: null, error: null };
}

// Two independent halves: neither a GitHub outage nor a full issue page may hold a proved row, and
// a failed unlock may not hide the report. Never throws; both failures are logged and returned.
// Kept separate from orphan-triage despite sharing the listOpenIssues call: triage's failure path is
// the most intricate in this codebase (transient retry, day-burning, #316), and a job that writes to
// `beers` must not be able to take triage down or be taken down by it.
export async function unlockFixedOrphans(deps: UnlockDeps): Promise<UnlockOutcome> {
  const { db, log } = deps;
  const clock = deps.now ?? (() => new Date());
  const now = clock();

  let unlocked = 0;
  let unlockError: string | null = null;
  try {
    unlocked = unlockProvedRows(db, clock);
  } catch (e) {
    log.error({ err: e }, 'unlock-fixed-orphans: unlocking failed');
    unlockError = message(e);
  }

  let report: ReportOutcome;
  try {
    report = await reportWithheldRows(deps, now);
  } catch (e) {
    log.error({ err: e }, 'unlock-fixed-orphans: withheld report failed');
    report = { issuesClosed: 0, withheld: 0, skippedReason: null, error: message(e) };
  }

  const errors = [unlockError, report.error].filter((e) => e !== null);
  const outcome: UnlockOutcome = { unlocked, ...report, error: errors.length > 0 ? errors.join('; ') : null };
  if (unlocked > 0 || report.skippedReason === null) log.info(outcome, 'unlock-fixed-orphans finished');
  return outcome;
}
