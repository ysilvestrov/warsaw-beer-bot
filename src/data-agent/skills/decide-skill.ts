import type pino from 'pino';
import { z } from 'zod';
import { DECISION_ID_RE, parseDecisionFile, type PinDecision, type ReleaseDecision, type RemapDecision } from '../../domain/decision-file';
import { baseNormalize } from '../../domain/normalize';
import { pinMatch, type PinResult } from '../../domain/pin-match';
import type { HydratedBeer } from '../../sources/untappd/search';
import type { DB } from '../../storage/db';
import { findActiveDispositionForBeer } from '../../storage/legacy-orphan-dispositions';
import { tapBreweryKey } from '../../storage/match_links';
import type { IssueRead } from '../github-issue';
import type { MergeProof } from '../merge-proof';
import type { DeployedRevision } from '../../release/deployed-revision';
import { GateRefused, type UntappdGate } from '../untappd-gate';
import type { RefusalReason } from './refusal';
import { examineRelease, ReleaseStale, writeRelease, type ReleaseStaleField } from './decide-release';
import { examineRemap, RemapStale, targetScope, writeRemap, type RemapStaleField } from './decide-remap';
import type { SkillDef, SkillOutcome } from './registry';

const Input = z.strictObject({ decisionId: z.string().regex(DECISION_ID_RE) });

export type DecideInput = z.infer<typeof Input>;

/** The data part of a pin decision that was executed now, or found executed already. */
export interface DecideAnswer {
  decisionId: string;
  kind: 'pin';
  result: 'applied' | 'already_applied';
  /** What `pinMatch` returned; null when nothing was written. */
  pin: PinResult | null;
  pullRequest: number;
  mergeCommit: string;
  codeRevision: DeployedRevision;
}

/** The data part of a remap decision (spec 2026-12-08-agent-decisions-remap-design.md, «`decide` для `remap`»). */
export interface RemapAnswer {
  decisionId: string;
  kind: 'remap';
  result: 'applied' | 'already_applied';
  from: number;
  to: number;
  /** Rows this call moved from `from` to `to`. */
  moved: number[];
  /** Rows already on `to` whose marker of another issue this call cleared. */
  cleared: number[];
  pullRequest: number;
  mergeCommit: string;
  codeRevision: DeployedRevision;
}

/** The data part of a release decision (spec 2026-12-26-weekly-decisions-design.md, «Файл `release`»). */
export interface ReleaseAnswer {
  decisionId: string;
  kind: 'release';
  result: 'applied' | 'already_applied';
  from: number;
  /** Rows this call let go of (or gave their free lookup). */
  released: number[];
  pullRequest: number;
  mergeCommit: string;
  codeRevision: DeployedRevision;
}

/**
 * The field of the decision that no longer matches the database, Untappd or GitHub: logged on a
 * `decision_stale` refusal, never sent to the caller, never with a value.
 */
export type StaleField =
  | 'beer.id' | 'beer.brewery' | 'beer.name' | 'beer.abv' | 'beer.untappd_id' | 'links' | 'disposition' | 'outcome'
  | 'target.brewery' | 'target.name' | RemapStaleField | ReleaseStaleField;

/** What the database says about a decision (spec, «Операція `decide`», steps 4–6). */
type State =
  | { kind: 'ready' }
  | { kind: 'already_applied' }
  | { kind: 'stale'; field: StaleField }
  | { kind: 'would_not_hold' };

interface BeerRow { brewery: string; name: string; abv: number | null; untappd_id: number | null; untappd_id_source: string | null }
interface LinkRow { ontap_ref: string; brewery_ref: string; untappd_beer_id: number | null; reviewed_by_user: number }

const pairKey = (ontapRef: string, breweryRef: string) => JSON.stringify([ontapRef, breweryRef]);
// The file's pairs in the form match_links stores them (brewery_ref is never NULL there).
const filePairs = (d: PinDecision) => d.links.map((l) => pairKey(l.ontapRef, tapBreweryKey(l.breweryRef)));

const sameSet = (a: string[], b: string[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((k) => right.has(k));
};

/**
 * Steps 4–6 of the spec, on whichever handle is given: the service's read handle before the network
 * call, and the writable handle inside the IMMEDIATE transaction right before `pinMatch`. Pure reads.
 */
function examine(db: DB, d: PinDecision): State {
  // A merge for a row without tap links does not hold (spec, П5): the next relay recreates the
  // orphan. Decided from the file alone, so a row already gone cannot make it look applied (an
  // empty `links` would make the "every pair points to the canonical row" check true vacuously).
  if (d.outcome.kind === 'merged' && d.links.length === 0) return { kind: 'would_not_hold' };
  const beer = db.prepare('SELECT brewery, name, abv, untappd_id, untappd_id_source FROM beers WHERE id = ?')
    .get(d.beer.id) as BeerRow | undefined;
  const owner = db.prepare('SELECT id FROM beers WHERE untappd_id = ?').get(d.target.bid) as { id: number } | undefined;

  if (beer === undefined) {
    // Step 5 for `merged`: the orphan row is gone after the merge, so step 4 cannot run; applied means
    // the canonical row owns the bid and every pair of the file points to it, pinned.
    if (d.outcome.kind !== 'merged') return { kind: 'stale', field: 'beer.id' };
    const canonicalId = d.outcome.canonicalId;
    if (owner?.id !== canonicalId) return { kind: 'stale', field: 'outcome' };
    const pinned = d.links.every((l) => {
      const link = db.prepare('SELECT untappd_beer_id, reviewed_by_user FROM match_links WHERE ontap_ref = ? AND brewery_ref = ?')
        .get(l.ontapRef, tapBreweryKey(l.breweryRef)) as Pick<LinkRow, 'untappd_beer_id' | 'reviewed_by_user'> | undefined;
      return link?.untappd_beer_id === canonicalId && link.reviewed_by_user === 1;
    });
    return pinned ? { kind: 'already_applied' } : { kind: 'stale', field: 'links' };
  }

  // Step 4: the row as the file names it.
  if (beer.brewery !== d.beer.brewery) return { kind: 'stale', field: 'beer.brewery' };
  if (beer.name !== d.beer.name) return { kind: 'stale', field: 'beer.name' };
  if (beer.abv !== d.beer.abv) return { kind: 'stale', field: 'beer.abv' };
  // The human approved "this orphan → target", not "replace Untappd beer X by target": a row linked to
  // another bid since (enrich cron, check-in sync, a published shop bid) is not the row of the file.
  if (beer.untappd_id !== null && beer.untappd_id !== d.target.bid) return { kind: 'stale', field: 'beer.untappd_id' };
  if (findActiveDispositionForBeer(db, d.beer.id) !== null) return { kind: 'stale', field: 'disposition' };
  const links = db.prepare('SELECT ontap_ref, brewery_ref, untappd_beer_id, reviewed_by_user FROM match_links WHERE untappd_beer_id = ?')
    .all(d.beer.id) as LinkRow[];

  // Step 5 for `set`, before the link-set comparison: the bid is on the row, curated, and every pair
  // of the FILE points to the row, pinned. A spelling the matcher attached after the pin is unpinned
  // (refresh-ontap's upsertMatch writes reviewed_by_user = 0) and does not undo this decision's effect.
  if (d.outcome.kind === 'set' && beer.untappd_id === d.target.bid && beer.untappd_id_source === 'curated') {
    const pinned = new Set(links.filter((l) => l.reviewed_by_user === 1).map((l) => pairKey(l.ontap_ref, l.brewery_ref)));
    if (filePairs(d).every((k) => pinned.has(k))) return { kind: 'already_applied' };
  }
  if (!sameSet(links.map((l) => pairKey(l.ontap_ref, l.brewery_ref)), filePairs(d))) return { kind: 'stale', field: 'links' };

  // Step 6: the branch `pinMatch` will take is the one the file names.
  const expectedOwner = d.outcome.kind === 'set' ? undefined : d.outcome.canonicalId;
  if (owner?.id !== expectedOwner) return { kind: 'stale', field: 'outcome' };
  return { kind: 'ready' };
}

/** Thrown inside the write transaction to roll it back with a `decision_stale` refusal. */
class StaleInTransaction extends Error {
  constructor(readonly field: StaleField | 'would_not_hold') { super('decide: the state moved before the write'); }
}

// SQLite's extended codes share the primary code as a prefix (SQLITE_READONLY_DBMOVED, …).
function refusalOf(err: unknown): RefusalReason | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return null;
  if (code.startsWith('SQLITE_READONLY') || code.startsWith('SQLITE_CANTOPEN')) return 'db_not_writable';
  if (code.startsWith('SQLITE_BUSY')) return 'busy';
  return null;
}

const matchesOutcome = (pin: PinResult, d: PinDecision): boolean => {
  if (d.outcome.kind === 'set') return pin.kind === 'set' && pin.beerId === d.beer.id;
  return pin.kind === 'merged' && pin.canonicalId === d.outcome.canonicalId;
};

/**
 * Executes a decision a human consented to by merging it. A remap (`kind: "remap"`) takes the path of
 * the spec 2026-12-08-agent-decisions-remap-design.md after the shared merge proof and schema (see
 * `remap` inside, and decide-remap.ts); a release (`kind: "release"`), that of the spec
 * 2026-12-26-weekly-decisions-design.md (decide-release.ts). Everything below describes a pin.
 *
 * Executes a pin decision a human consented to by merging it (spec docs/superpowers/specs/2026-12/
 * 2026-12-05-agent-decisions-pin-design.md, «Операція `decide`»), by its id only: the content comes
 * from GitHub (`prove`), never from the caller. In order, every refusal before any write: the merge
 * proof (`decision_not_merged`, `github_unavailable`); the strict schema (`decision_invalid`); that the
 * database file is still the one the read handle opened (`db_not_writable`); the row (with no other
 * Untappd id on it), its disposition, whether the decision is applied already (answered without a
 * write and without Untappd), its tap links as the file names them; the owner of the bid (`decision_stale`,
 * `pin_would_not_hold`); the target read from Untappd through the gate, charged to `search`
 * (`target_unavailable` when Untappd gives no record of it or one with an empty brewery or name,
 * `decision_stale` when the record differs,
 * or the gate's own reason). Then, as `apply` does, a database identity check on
 * both sides of opening one short-lived writable handle, and one IMMEDIATE transaction that repeats
 * the database checks on that handle before the unchanged `pinMatch`: a link the bot attached during
 * the Untappd call would otherwise be pinned without the human having seen it. Any mismatch rolls the
 * whole transaction back.
 */
export function decideSkill(deps: {
  readDb: DB;
  openWritable: () => DB;
  /** Whether the database path still names the file the service's read handle opened at start. */
  sameDatabase: () => boolean;
  prove: (id: string) => Promise<MergeProof>;
  /** The issue a remap moves rows to, from GitHub (`readIssue`). */
  readIssue: (n: number) => Promise<IssueRead>;
  gate: UntappdGate;
  codeRevision: DeployedRevision;
  log: pino.Logger;
  now?: () => Date;
}): SkillDef<DecideInput> {
  const now = deps.now ?? (() => new Date());
  return {
    id: 'decide',
    input: Input,
    maxConcurrent: 1,
    run: async ({ decisionId }): Promise<SkillOutcome> => {
      // The id passed the schema's pattern: logging it repeats nothing but digits and dashes.
      const refuse = (reason: RefusalReason, field?: StaleField): SkillOutcome => {
        deps.log.warn({ reason, decisionId, ...(field === undefined ? {} : { field }) }, 'data-agent: decide refused');
        return { kind: 'refused', reason };
      };
      const fromState = (state: Exclude<State, { kind: 'ready' } | { kind: 'already_applied' }>): SkillOutcome =>
        (state.kind === 'stale' ? refuse('decision_stale', state.field) : refuse('pin_would_not_hold'));

      // Step 2: the consent. Proved once, before the Untappd call; the write follows within that call
      // (at most the gate's timeout), so a revocation merged on main in that window is not seen.
      // Proving again before the write would cost five more GitHub requests per decision, of the
      // host's 60 an hour (docs/data-agent.md §9).
      const proof = await deps.prove(decisionId);
      if (!proof.ok) return refuse(proof.reason);
      const completed = (value: DecideAnswer | RemapAnswer | ReleaseAnswer): SkillOutcome => ({
        kind: 'completed',
        parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
      });
      const answer = (result: DecideAnswer['result'], pin: PinResult | null): SkillOutcome => completed({
        decisionId, kind: 'pin', result, pin, pullRequest: proof.pullRequest, mergeCommit: proof.mergeCommit,
        codeRevision: deps.codeRevision,
      });

      // The remap of the spec 2026-12-08-agent-decisions-remap-design.md, steps 4–7: no Untappd call;
      // one GitHub read of the issue the rows move to, after the database says there is something to do.
      const remap = async (d: RemapDecision): Promise<SkillOutcome> => {
        const remapAnswer = (result: RemapAnswer['result'], moved: number[], cleared: number[]): SkillOutcome => completed({
          decisionId, kind: 'remap', result, from: d.from, to: d.to, moved, cleared,
          pullRequest: proof.pullRequest, mergeCommit: proof.mergeCommit, codeRevision: deps.codeRevision,
        });
        const readDb = deps.readDb;
        const before = readDb.transaction(() => examineRemap(readDb, d))();
        if (before.kind === 'stale') return refuse('decision_stale', before.field);
        if (before.move.length === 0 && before.clear.length === 0) {
          deps.log.info({ decisionId, pullRequest: proof.pullRequest }, 'data-agent: decide found the remap applied already');
          return remapAnswer('already_applied', [], []);
        }
        const issue = await deps.readIssue(d.to);
        if (!issue.ok && issue.reason === 'github_unavailable') return refuse('github_unavailable');
        const target = targetScope(issue as Exclude<IssueRead, { ok: false; reason: 'github_unavailable' }>);
        if (!target.ok) return refuse('decision_stale', target.field);
        // The rows against the scope only under the write lock (writeRemap): the snapshot above is older
        // than the GitHub read, and a row that came to fit the scope meanwhile must not be refused for good.

        if (!deps.sameDatabase()) return replaced();
        let db: DB | undefined;
        let written: { moved: number[]; cleared: number[] };
        try {
          db = deps.openWritable();
          if (!deps.sameDatabase()) return replaced();
          const handle = db;
          written = handle.transaction(() => writeRemap(handle, d, target.scope)).immediate();
        } catch (err) {
          if (err instanceof RemapStale) return refuse('decision_stale', err.field);
          const reason = refusalOf(err);
          if (reason === null) throw err;
          return refuse(reason);
        } finally {
          try { db?.close(); } catch (err) { deps.log.warn({ err, decisionId }, 'data-agent: decide could not close its handle'); }
        }
        const result = written.moved.length === 0 && written.cleared.length === 0 ? 'already_applied' : 'applied';
        deps.log.info({ decisionId, pullRequest: proof.pullRequest, result, moved: written.moved, cleared: written.cleared },
          'data-agent: decide executed the remap');
        return remapAnswer(result, written.moved, written.cleared);
      };

      // A release: the database alone decides — read first, then checked again under the write lock.
      const release = (d: ReleaseDecision): SkillOutcome => {
        const releaseAnswer = (result: ReleaseAnswer['result'], released: number[]): SkillOutcome => completed({
          decisionId, kind: 'release', result, from: d.from, released,
          pullRequest: proof.pullRequest, mergeCommit: proof.mergeCommit, codeRevision: deps.codeRevision,
        });
        const readDb = deps.readDb;
        const before = readDb.transaction(() => examineRelease(readDb, d))();
        if (before.kind === 'stale') return refuse('decision_stale', before.field);
        if (before.release.length === 0) {
          deps.log.info({ decisionId, pullRequest: proof.pullRequest }, 'data-agent: decide found the release applied already');
          return releaseAnswer('already_applied', []);
        }
        let db: DB | undefined;
        let released: number[];
        try {
          db = deps.openWritable();
          if (!deps.sameDatabase()) return replaced();
          const handle = db;
          released = handle.transaction(() => writeRelease(handle, d, now().toISOString())).immediate();
        } catch (err) {
          if (err instanceof ReleaseStale) return refuse('decision_stale', err.field);
          const reason = refusalOf(err);
          if (reason === null) throw err;
          return refuse(reason);
        } finally {
          try { db?.close(); } catch (err) { deps.log.warn({ err, decisionId }, 'data-agent: decide could not close its handle'); }
        }
        const result = released.length === 0 ? 'already_applied' : 'applied';
        deps.log.info({ decisionId, pullRequest: proof.pullRequest, result, released }, 'data-agent: decide executed the release');
        return releaseAnswer(result, released);
      };

      // Step 3: the same strict schema as CI.
      let parsed;
      try {
        parsed = parseDecisionFile(proof.content, decisionId);
      } catch {
        return refuse('decision_invalid');
      }

      // The read handle answers from the inode it opened at start: after a restore that replaced
      // bot.db it would answer `already_applied` or stale from a file that is no longer the database.
      const replaced = (): SkillOutcome => {
        deps.log.warn({ reason: 'db_not_writable', decisionId },
          'data-agent: decide refused — the database file was replaced since start; restart the service');
        return { kind: 'refused', reason: 'db_not_writable' };
      };
      if (!deps.sameDatabase()) return replaced();
      if (parsed.kind === 'remap') return remap(parsed);
      if (parsed.kind === 'release') return release(parsed);
      const decision: PinDecision = parsed;

      // Steps 4–6 on the read handle, in ONE read transaction: the row, its links, its disposition and
      // the owner of the bid from one snapshot. Read in separate statements, a merge pin another
      // process commits between them would show the orphan still there with no links on it — a final
      // decision_stale where one snapshot answers already_applied (or ready, rechecked under the lock).
      const readDb = deps.readDb;
      const before = readDb.transaction(() => examine(readDb, decision))();
      if (before.kind === 'already_applied') {
        deps.log.info({ decisionId, pullRequest: proof.pullRequest }, 'data-agent: decide found the decision applied already');
        return answer('already_applied', null);
      }
      if (before.kind !== 'ready') return fromState(before);

      // Step 7: the target as Untappd has it now.
      let hydrated: HydratedBeer | null | undefined;
      try {
        hydrated = (await deps.gate.forClass('search').hydrateByBid([decision.target.bid])).get(decision.target.bid);
      } catch (err) {
        if (err instanceof GateRefused) return refuse(err.reason);
        throw err;
      }
      // Null: Untappd has no such bid. Absent: no record that could be trusted. Neither proves the
      // target changed — Untappd may be in a temporary gap — so this is "not executed yet", never the
      // final `decision_stale` that would burn the human's approval. The agent bounds the retries.
      if (hydrated === undefined || hydrated === null) return refuse('target_unavailable');
      // parseHydratedBeer turns a missing beer_name/brewery_name into '': a record that cannot be
      // trusted either, not proof that the target changed.
      if (hydrated.brewery_name.trim() === '' || hydrated.beer_name.trim() === '') return refuse('target_unavailable');
      if (baseNormalize(hydrated.brewery_name) !== baseNormalize(decision.target.brewery)) return refuse('decision_stale', 'target.brewery');
      if (baseNormalize(hydrated.beer_name) !== baseNormalize(decision.target.name)) return refuse('decision_stale', 'target.name');

      // Step 8: the write.
      if (!deps.sameDatabase()) return replaced();
      const d = decision;
      let db: DB | undefined;
      let written: { result: DecideAnswer['result']; pin: PinResult | null };
      try {
        db = deps.openWritable();
        if (!deps.sameDatabase()) return replaced();
        const handle = db;
        written = handle.transaction(() => {
          // Steps 4 and 6 again, under the write lock: the Untappd call above left time for the bot to
          // attach another tap spelling to the row, which `pinMatch` would pin unseen.
          const inside = examine(handle, d);
          if (inside.kind === 'already_applied') return { result: 'already_applied' as const, pin: null };
          if (inside.kind === 'stale') throw new StaleInTransaction(inside.field);
          if (inside.kind === 'would_not_hold') throw new StaleInTransaction('would_not_hold');
          const pin = pinMatch(handle, d.beer.id, d.target.bid, now().toISOString());
          if (!matchesOutcome(pin, d)) throw new Error('decide: pinMatch took another branch than the decision names');
          return { result: 'applied' as const, pin };
        }).immediate();
      } catch (err) {
        if (err instanceof StaleInTransaction) {
          return err.field === 'would_not_hold' ? refuse('pin_would_not_hold') : refuse('decision_stale', err.field);
        }
        const reason = refusalOf(err);
        if (reason === null) throw err;
        return refuse(reason);
      } finally {
        // A failing close must not turn a committed write into a failed task (nor hide the error above).
        try { db?.close(); } catch (err) { deps.log.warn({ err, decisionId }, 'data-agent: decide could not close its handle'); }
      }
      if (written.result === 'applied') {
        deps.log.info({ decisionId, pullRequest: proof.pullRequest, pin: written.pin }, 'data-agent: decide pinned the decision');
      } else {
        deps.log.info({ decisionId, pullRequest: proof.pullRequest }, 'data-agent: decide found the decision applied already');
      }
      return answer(written.result, written.pin);
    },
  };
}
