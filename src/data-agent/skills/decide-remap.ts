import type { RemapDecision } from '../../domain/decision-file';
import { REVIEW_CLASSES } from '../../domain/review-class';
import { parseScopeBlock, rowSatisfiesScope, type Scope } from '../../domain/triage-scope';
import type { UntriagedFailure } from '../../storage/enrich_failures';
import type { DB } from '../../storage/db';
import type { IssueRead } from '../github-issue';

/**
 * The remap half of `decide` (spec docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md,
 * «`decide` для `remap`»): what the database says about a remap file (steps 4–5), whether the issue it
 * moves rows to can take them (step 6), and the write (step 7). Pure functions of a handle; the order,
 * the merge proof and the refusals are `decideSkill`'s.
 */

/** The field of a remap file that no longer matches: logged on `decision_stale`, never sent, never with a value. */
export type RemapStaleField =
  | 'rows.beer' | 'rows.brewery' | 'rows.name' | 'rows.issue_number' | 'rows.unrescued' | 'rows.rescued'
  | 'rows.review_class' | 'to.missing' | 'to.kind' | 'to.state' | 'to.label' | 'to.scope';

type ReviewClass = (typeof REVIEW_CLASSES)[number];

/** A row on `from` that this file moves, with what the scope check of `to` reads. */
export interface MoveRow { beerId: number; reviewClass: ReviewClass; scopeRow: UntriagedFailure }

export type RemapState =
  | { kind: 'stale'; field: RemapStaleField }
  // `move`: rows still on `from`; `clear`: rows already on `to` that carry another issue's marker.
  | { kind: 'ready'; move: MoveRow[]; clear: { beerId: number; issue: number }[] };

interface Row {
  beer_id: number; issue_number: number | null; unrescued_at: string | null; unrescued_issue: number | null;
  rescued_issue: number | null; review_class: string | null;
  ef_brewery: string; ef_name: string; search_url: string; source_url: string; candidates_count: number;
  candidates_summary: string; fail_count: number; last_at: string;
  brewery: string; name: string; abv: number | null; style: string | null;
}

const ROW_SQL = `
  SELECT ef.beer_id, ef.issue_number, ef.unrescued_at, ef.unrescued_issue, ef.rescued_issue, ef.review_class,
         ef.brewery AS ef_brewery, ef.name AS ef_name, ef.search_url, ef.source_url, ef.candidates_count,
         ef.candidates_summary, ef.fail_count, ef.last_at, b.brewery, b.name, b.abv, b.style
    FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
   WHERE ef.beer_id = ?`;

const isReviewClass = (v: string | null): v is ReviewClass => (REVIEW_CLASSES as readonly (string | null)[]).includes(v);

/** `from` of a decision file as the database stores it: 0 is a row without an issue. */
export const issueOf = (from: number): number | null => (from === 0 ? null : from);

export const isActionable = (v: string | null): boolean => v === 'matcher_bug' || v === 'parser_bug';

/** Steps 4–5 on whichever handle is given (the read handle, then the writable one under the lock). Pure reads. */
export function examineRemap(db: DB, d: RemapDecision): RemapState {
  const move: MoveRow[] = [];
  const clear: { beerId: number; issue: number }[] = [];
  for (const fileRow of d.rows) {
    const row = db.prepare(ROW_SQL).get(fileRow.beerId) as Row | undefined;
    if (row === undefined) return { kind: 'stale', field: 'rows.beer' };
    if (row.brewery !== fileRow.brewery) return { kind: 'stale', field: 'rows.brewery' };
    if (row.name !== fileRow.name) return { kind: 'stale', field: 'rows.name' };
    if (row.issue_number === d.to) {
      // Moved already. A marker of another issue means it was put here past this file and the marker
      // the move clears is still on it; a marker of `to` is a verdict under the new issue — kept.
      if (row.unrescued_issue !== null && row.unrescued_issue !== d.to) clear.push({ beerId: row.beer_id, issue: row.unrescued_issue });
      continue;
    }
    if (row.issue_number !== issueOf(d.from)) return { kind: 'stale', field: 'rows.issue_number' };
    const marker = fileRow.unrescued;
    const sameMarker = marker === null
      ? row.unrescued_at === null && row.unrescued_issue === null
      : row.unrescued_at === marker.at && row.unrescued_issue === marker.issue;
    if (!sameMarker) return { kind: 'stale', field: 'rows.unrescued' };
    // A current rescue proof under `from`: the row's fate is decided there.
    if (row.rescued_issue === d.from) return { kind: 'stale', field: 'rows.rescued' };
    if (!isReviewClass(row.review_class)) return { kind: 'stale', field: 'rows.review_class' };
    // A row without an issue enters one only as a defect: any other class says there is nothing to fix.
    if (d.from === 0 && !isActionable(row.review_class)) return { kind: 'stale', field: 'rows.review_class' };
    move.push({
      beerId: row.beer_id,
      reviewClass: row.review_class,
      // As the bot's triage reads a row (listUntriagedFailures): the failure row's own brewery and name,
      // the beer row's ABV and style.
      scopeRow: {
        beer_id: row.beer_id, brewery: row.ef_brewery, name: row.ef_name, search_url: row.search_url,
        source_url: row.source_url, candidates_count: row.candidates_count, candidates_summary: row.candidates_summary,
        fail_count: row.fail_count, last_at: row.last_at, abv: row.abv, style: row.style,
      },
    });
  }
  return { kind: 'ready', move, clear };
}

export const TRIAGE_LABEL_NAME = 'orphan-triage';

/** Step 6: the issue `to` as GitHub showed it — its scope, or the field that rules it out. */
export function targetScope(issue: Exclude<IssueRead, { ok: false; reason: 'github_unavailable' }>):
  { ok: true; scope: Scope } | { ok: false; field: RemapStaleField } {
  if (!issue.ok) return { ok: false, field: 'to.missing' };
  if (issue.isPull) return { ok: false, field: 'to.kind' };
  if (issue.state !== 'open') return { ok: false, field: 'to.state' };
  if (!issue.labels.includes(TRIAGE_LABEL_NAME)) return { ok: false, field: 'to.label' };
  const scope = parseScopeBlock(issue.body);
  if (scope === null) return { ok: false, field: 'to.scope' };
  return { ok: true, scope };
}

/** Whether every row the file moves satisfies the scope of `to`: the bot's triage would route it there. */
export const fitsScope = (rows: MoveRow[], scope: Scope): boolean =>
  rows.every((r) => rowSatisfiesScope(r.scopeRow, r.reviewClass, scope));

/** Thrown inside the write transaction to roll it back with a `decision_stale` refusal. */
export class RemapStale extends Error {
  constructor(readonly field: RemapStaleField) { super('decide: the remap state moved before the write'); }
}

/**
 * Step 7, inside the caller's IMMEDIATE transaction: steps 4–5 again on the writable handle, the scope
 * of `to` (read once, from GitHub) against the rows as they are now, then the writes — each of exactly
 * one row, or the whole transaction rolls back. `review_class` is never written.
 */
export function writeRemap(db: DB, d: RemapDecision, scope: Scope): { moved: number[]; cleared: number[] } {
  const state = examineRemap(db, d);
  if (state.kind === 'stale') throw new RemapStale(state.field);
  if (!fitsScope(state.move, scope)) throw new RemapStale('to.scope');
  const move = db.prepare(
    'UPDATE enrich_failures SET issue_number = ?, unrescued_at = NULL, unrescued_issue = NULL, decision_id = NULL WHERE beer_id = ? AND issue_number IS ?',
  );
  const clear = db.prepare(
    'UPDATE enrich_failures SET unrescued_at = NULL, unrescued_issue = NULL WHERE beer_id = ? AND issue_number = ? AND unrescued_issue = ?',
  );
  for (const row of state.move) {
    if (move.run(d.to, row.beerId, issueOf(d.from)).changes !== 1) throw new Error('decide: a remap move changed no row or several');
  }
  for (const row of state.clear) {
    if (clear.run(row.beerId, d.to, row.issue).changes !== 1) throw new Error('decide: a remap clear changed no row or several');
  }
  return { moved: state.move.map((r) => r.beerId), cleared: state.clear.map((r) => r.beerId) };
}
