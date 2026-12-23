import type pino from 'pino';
import { z } from 'zod';
import { applyVerdicts, isVerdictFileStale, type SkipReason } from '../../jobs/adjudicate-apply';
import { tallyVerdicts } from '../../jobs/adjudicate-issue-rows';
import type { DB } from '../../storage/db';
import type { DeployedRevision } from '../../release/deployed-revision';
import type { VerdictStore } from '../verdict-store';
import type { RefusalReason } from './refusal';
import type { SkillDef, SkillOutcome } from './registry';

const Input = z.strictObject({ verdictId: z.string().min(1).max(64) });

export type ApplyInput = z.infer<typeof Input>;

/** The data part of an applied verdict file: `applyVerdicts`'s report, plus what it was applied as. */
export interface ApplyAnswer {
  verdictId: string;
  issue: number;
  probedAt: string;
  /** The time written into the markers. */
  appliedAt: string;
  marked: number;
  alreadyMarked: number;
  rescuedMarked: number;
  rescuedAlreadyMarked: number;
  skipped: { beerId: number; reason: SkipReason }[];
  /**
   * The file's own tally. `inconclusive` and `already_marked` verdicts are never written, so they
   * appear in no counter above: `rescued = rescuedMarked + rescuedAlreadyMarked + skipped rescued`,
   * the same for `unrescued`, and the other two got nothing by design.
   */
  tally: ReturnType<typeof tallyVerdicts>;
  codeRevision: DeployedRevision;
}

// SQLite's extended codes share the primary code as a prefix (SQLITE_READONLY_DBMOVED, …).
// Shared by every skill that writes through a short-lived handle (`apply`, `run-start`).
export function sqliteRefusal(err: unknown): RefusalReason | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return null;
  if (code.startsWith('SQLITE_READONLY') || code.startsWith('SQLITE_CANTOPEN')) return 'db_not_writable';
  if (code.startsWith('SQLITE_BUSY')) return 'busy';
  return null;
}

/**
 * Applies a verdict file this service issued (`adjudicate`), by its id only: no file, no rows, no
 * issue number, no force. Every check that can refuse runs before the database is opened for
 * writing: an id this store does not hold (`unknown_verdict`), a file probed in the future or more
 * than four hours ago (`stale_verdict`), and a file whose `code_revision` is not the revision this
 * service runs, or either side unknown (`revision_mismatch`), and a database file that is no longer the
 * one the service opened at start (`sameDatabase` false: renamed over since; `adjudicate` and
 * `closeout` still read the old one through their long-lived handle, so a write here would land
 * where they cannot see it) — refused as `db_not_writable` until the service is restarted. Then one
 * short-lived writable handle, the same identity check once more with it open (refused and closed,
 * nothing written, on a mismatch), the unchanged `applyVerdicts` (its per-row checks, one transaction), and the handle is closed.
 * A database the service may not write is refused as `db_not_writable`, a locked one as `busy`;
 * any other error fails the task.
 */
export function applySkill(deps: {
  openWritable: () => DB;
  /** Whether the database path still names the file the service's read handle opened at start. */
  sameDatabase: () => boolean;
  store: VerdictStore;
  codeRevision: DeployedRevision;
  log: pino.Logger;
  now?: () => Date;
}): SkillDef<ApplyInput> {
  const now = deps.now ?? (() => new Date());
  return {
    id: 'apply',
    input: Input,
    maxConcurrent: 1,
    run: async ({ verdictId }): Promise<SkillOutcome> => {
      const file = deps.store.load(verdictId);
      if (file === null) {
        // The raw input is not logged: it is not an id this service issued.
        deps.log.warn({ reason: 'unknown_verdict' }, 'data-agent: apply refused');
        return { kind: 'refused', reason: 'unknown_verdict' };
      }
      const refuse = (reason: RefusalReason): SkillOutcome => {
        deps.log.warn({ reason, verdictId }, 'data-agent: apply refused');
        return { kind: 'refused', reason };
      };
      const appliedAt = now().toISOString();
      // Stale covers a file from the future too (a negative age).
      if (isVerdictFileStale(file, appliedAt)) return refuse('stale_verdict');
      // Once the service's revision is a string, `!==` refuses an absent or null field as well;
      // two unknowns are not the same revision.
      if (deps.codeRevision === null || file.code_revision !== deps.codeRevision) return refuse('revision_mismatch');
      const replaced = (): SkillOutcome => {
        deps.log.warn({ reason: 'db_not_writable', verdictId },
          'data-agent: apply refused — the database file was replaced since start; restart the service');
        return { kind: 'refused', reason: 'db_not_writable' };
      };
      // Checked by path on both sides of the open (AI review round 2, finding 4): before it, so a
      // replaced file is not even opened; after it, so a file renamed over the path between that check
      // and the open is not written (the handle is closed in `finally`). Not atomic: a double swap
      // between the two stats (replaced, then the original put back) passes both while the handle holds
      // the interloper. Only the bot's own user or root can rename in that directory (the installer
      // refuses any other writer), and either already owns the database; accepted.
      if (!deps.sameDatabase()) return replaced();
      let db: DB | undefined;
      let report: ReturnType<typeof applyVerdicts>;
      try {
        db = deps.openWritable();
        if (!deps.sameDatabase()) return replaced();
        report = applyVerdicts(db, file, appliedAt);
      } catch (err) {
        const reason = sqliteRefusal(err);
        if (reason === null) throw err;
        return refuse(reason);
      } finally {
        // A failing close must not turn a committed write into a failed task (nor hide the error above).
        try { db?.close(); } catch (err) { deps.log.warn({ err, verdictId }, 'data-agent: apply could not close its handle'); }
      }
      deps.log.info({
        issue: file.issue, verdictId, marked: report.marked, rescuedMarked: report.rescuedMarked, skipped: report.skipped.length,
      }, 'data-agent: apply wrote the verdict file');
      const value: ApplyAnswer = {
        verdictId, issue: file.issue, probedAt: file.probed_at, appliedAt,
        marked: report.marked, alreadyMarked: report.alreadyMarked,
        rescuedMarked: report.rescuedMarked, rescuedAlreadyMarked: report.rescuedAlreadyMarked,
        skipped: report.skipped.map((s) => ({ beerId: s.beer_id, reason: s.reason })),
        tally: tallyVerdicts(file.verdicts),
        codeRevision: deps.codeRevision,
      };
      return {
        kind: 'completed',
        parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
      };
    },
  };
}
