import type pino from 'pino';
import { HARM_SEVERITIES, isOwnersLabel, MANAGED_SEVERITIES, severityFor } from '../domain/orphan-severity';
import { HttpStatusError } from '../domain/transient-error';
import type { OpenIssue } from '../domain/triage-analysis';
import { warsawDateAndHour } from '../domain/warsaw-time';
import type { GithubIssuesClient } from '../infra/github-issues';
import type { DB } from '../storage/db';
import { issueCoverage, orphansByIssue } from '../storage/issue_coverage';
import { getJobState, setJobState } from '../storage/job_state';
import { dropPending, openSeverityMemory, rememberPending, settlePending } from '../storage/severity_memory';
import { TRIAGE_LABEL, TRIAGE_LAST_RUN_KEY } from './orphan-triage';

export const SEVERITY_LAST_RUN_KEY = 'orphan_severity_last_run';
export const SEVERITY_LAST_RESULT_KEY = 'orphan_severity_last_result';
/** Minutes after Warsaw midnight, 08:50: triage's last tick (08:45) has begun, and the 09:00 report needs the result. */
const WAIT_FOR_TRIAGE_UNTIL = 8 * 60 + 50;

export interface OrphanSeverityDeps {
  db: DB;
  log: pino.Logger;
  github: GithubIssuesClient | null;
  /** The repository owner's login: the account both the owner and the bot write from. */
  owner: string;
  now?: () => Date;
}

type IssueResult = 'changed' | 'owners' | 'same';

async function updateIssue(
  deps: OrphanSeverityDeps & { github: GithubIssuesClient }, issue: OpenIssue, wanted: string, clock: () => Date,
): Promise<IssueResult> {
  const { db, github, owner } = deps;
  if (issue.labels.some((l) => HARM_SEVERITIES.includes(l))) return 'same';
  const worn = MANAGED_SEVERITIES.filter((l) => issue.labels.includes(l));
  if (worn.length === 1 && worn[0] === wanted) return 'same';

  const events = await github.listLabelEvents(issue.number);
  settlePending(db, issue.number, events, clock());
  const memory = openSeverityMemory(db, clock());
  if (worn.some((l) => isOwnersLabel(l, events, memory.issues[issue.number], memory.startedAt, owner))) return 'owners';
  if (!worn.includes(wanted)) {
    rememberPending(db, issue.number, wanted, clock(), events);
    try {
      await github.addLabel(issue.number, wanted);
    } catch (err) {
      // A 4xx is a refusal. After a 5xx or a cut connection the label may still have been put.
      if (err instanceof HttpStatusError && err.status < 500) dropPending(db, issue.number, clock());
      throw err;
    }
    settlePending(db, issue.number, await github.listLabelEvents(issue.number), clock());
  }
  for (const other of worn.filter((l) => l !== wanted)) await github.removeLabel(issue.number, other);
  return 'changed';
}

export interface SeverityResult { date: string; changed: number; owners: number; error: string | null }

const readResult = (db: DB, date: string): SeverityResult | null => {
  try {
    const r = JSON.parse(getJobState(db, SEVERITY_LAST_RESULT_KEY) ?? 'null') as SeverityResult | null;
    return r !== null && r.date === date && Number.isInteger(r.changed) ? r : null;
  } catch {
    return null;
  }
};

let running = false;

/**
 * Once per Warsaw day, after triage closed its day (or its last tick began): `Severity-3` for an issue
 * with live beer, `Severity-4` without, never over a label the owner put. A GitHub failure stops the
 * run and leaves the day open; what was done is done, and the next tick goes on from there.
 */
export async function orphanSeverity(deps: OrphanSeverityDeps): Promise<void> {
  const { db, log, github } = deps;
  if (github === null || running) return;
  running = true;
  try {
    const clock = deps.now ?? (() => new Date());
    const now = clock();
    const { date, hour } = warsawDateAndHour(now);
    if (getJobState(db, SEVERITY_LAST_RUN_KEY) === date) return;
    if (getJobState(db, TRIAGE_LAST_RUN_KEY) !== date && hour * 60 + now.getUTCMinutes() < WAIT_FOR_TRIAGE_UNTIL) return;

    // An earlier tick of this day may have changed some issues before it failed.
    const result: SeverityResult = { date, changed: readResult(db, date)?.changed ?? 0, owners: 0, error: null };
    try {
      openSeverityMemory(db, now);
      const open = await github.listOpenIssues(TRIAGE_LABEL);
      const orphans = orphansByIssue(db);
      for (const issue of open) {
        const beerIds = orphans.get(issue.number);
        if (beerIds === undefined) continue; // no rows: a candidate for closing, not for a severity
        const done = await updateIssue({ ...deps, github }, issue, severityFor(issueCoverage(db, beerIds, now)), clock);
        if (done === 'changed') result.changed += 1;
        if (done === 'owners') result.owners += 1;
      }
      setJobState(db, SEVERITY_LAST_RUN_KEY, date);
      log.info({ result }, 'orphan-severity finished');
    } catch (err) {
      result.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      log.error({ err }, 'orphan-severity failed');
    }
    setJobState(db, SEVERITY_LAST_RESULT_KEY, JSON.stringify(result));
  } finally {
    running = false;
  }
}
