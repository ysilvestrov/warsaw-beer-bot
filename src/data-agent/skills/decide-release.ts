import type { ReleaseDecision } from '../../domain/decision-file';
import type { DB } from '../../storage/db';
import { rearmLookup } from '../../storage/beers';
import { hasCurrentRescueProof } from '../../storage/enrich_failures';
import { issueOf } from './decide-remap';

/**
 * The release half of `decide` (spec docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md,
 * «Файл `release`»): what the database says about the file, and the write. Neither Untappd nor GitHub's
 * issues are read; the merge proof, the order and the refusals are `decideSkill`'s.
 */

/** The field of a release file that no longer matches: logged on `decision_stale`, never sent, never with a value. */
export type ReleaseStaleField =
  | 'rows.beer' | 'rows.brewery' | 'rows.name' | 'rows.issue_number' | 'rows.unrescued' | 'rows.rescued'
  | 'rows.review_class' | 'rows.outcome' | 'rows.retired_at' | 'rows.untappd_id' | 'rows.rearm_count';

type FileRow = ReleaseDecision['rows'][number];

export type ReleaseState =
  | { kind: 'stale'; field: ReleaseStaleField }
  // The rows still to be let go; a row this file let go already is left out.
  | { kind: 'ready'; release: FileRow[] };

interface Row {
  untappd_id: number | null; brewery: string; name: string; rearm_count: number;
  failure_id: number | null; issue_number: number | null; review_class: string | null; outcome: string | null;
  retired_at: string | null; unrescued_at: string | null; unrescued_issue: number | null; decision_id: string | null;
}

const ROW_SQL = `
  SELECT b.untappd_id, b.brewery, b.name, b.rearm_count, ef.beer_id AS failure_id, ef.issue_number,
         ef.review_class, ef.outcome, ef.retired_at, ef.unrescued_at, ef.unrescued_issue, ef.decision_id
    FROM beers b LEFT JOIN enrich_failures ef ON ef.beer_id = b.id
   WHERE b.id = ?`;

function rowState(db: DB, d: ReleaseDecision, file: FileRow): ReleaseStaleField | 'done' | 'ready' {
  const row = db.prepare(ROW_SQL).get(file.beerId) as Row | undefined;
  if (file.to === 'retry') {
    // The free lookup was granted already: the counter moved, or the lookup linked the row, which
    // deletes its failure record (or merges the whole row away). Checked first, so a lost answer of
    // `decide` never grants a second one.
    if (row === undefined || row.failure_id === null || row.rearm_count > file.rearmCount) return 'done';
    if (row.rearm_count !== file.rearmCount) return 'rows.rearm_count';
  } else {
    if (row === undefined || row.failure_id === null) return 'rows.beer';
    if (row.decision_id === d.id) return 'done';
  }
  if (row.brewery !== file.brewery) return 'rows.brewery';
  if (row.name !== file.name) return 'rows.name';
  if (row.untappd_id !== null) return 'rows.untappd_id';
  if (row.retired_at !== null) return 'rows.retired_at';
  if (row.outcome !== 'not_found') return 'rows.outcome';
  if (row.issue_number !== issueOf(d.from)) return 'rows.issue_number';
  if (row.review_class !== file.reviewClass) return 'rows.review_class';
  if (row.unrescued_at !== (file.unrescued?.at ?? null) || row.unrescued_issue !== (file.unrescued?.issue ?? null)) return 'rows.unrescued';
  // Only a CURRENT proof decides the row under its issue; one a changed ABV made stale does not.
  if (hasCurrentRescueProof(db, file.beerId, d.from)) return 'rows.rescued';
  return 'ready';
}

/** What the database says, on whichever handle is given (the read handle, then the writable one under the lock). */
export function examineRelease(db: DB, d: ReleaseDecision): ReleaseState {
  const release: FileRow[] = [];
  for (const file of d.rows) {
    const state = rowState(db, d, file);
    if (state === 'ready') release.push(file);
    else if (state !== 'done') return { kind: 'stale', field: state };
  }
  return { kind: 'ready', release };
}

/** Thrown inside the write transaction to roll it back with a `decision_stale` refusal. */
export class ReleaseStale extends Error {
  constructor(readonly field: ReleaseStaleField) { super('decide: the release state moved before the write'); }
}

/**
 * The write, inside the caller's IMMEDIATE transaction: the checks again on the writable handle, then
 * each row — exactly one, or the whole transaction rolls back. It does not go through
 * setEnrichFailureReview, which lets `not_on_untappd` in only with a probe's proof of absence: here the
 * evidence is the owner's merged answer to this very row. The lookup counter is left alone, so a "no"
 * joins the monthly schedule where it stands; only `retry` resets it.
 */
export function writeRelease(db: DB, d: ReleaseDecision, atIso: string): number[] {
  const state = examineRelease(db, d);
  if (state.kind === 'stale') throw new ReleaseStale(state.field);
  const settle = db.prepare(`
    UPDATE enrich_failures
       SET issue_number = NULL, review_class = ?, unrescued_at = NULL, unrescued_issue = NULL,
           review_note = CASE WHEN review_note IS NULL OR review_note = '' THEN ? ELSE ? || ' | ' || review_note END,
           reviewed_at = ?, decision_id = ?
     WHERE beer_id = ?`);
  const clearDecision = db.prepare('UPDATE enrich_failures SET decision_id = NULL WHERE beer_id = ?');
  for (const row of state.release) {
    if (row.to === 'retry') {
      rearmLookup(db, row.beerId);
      if (clearDecision.run(row.beerId).changes !== 1) throw new Error('decide: a retry changed no row or several');
      continue;
    }
    const note = `рішення ${d.id}: ${row.to === 'keep' ? 'відкладено' : 'ні'}`;
    const reviewClass = row.to === 'keep' ? row.reviewClass : row.to;
    if (settle.run(reviewClass, note, note, atIso, d.id, row.beerId).changes !== 1) {
      throw new Error('decide: a release changed no row or several');
    }
  }
  return state.release.map((r) => r.beerId);
}
