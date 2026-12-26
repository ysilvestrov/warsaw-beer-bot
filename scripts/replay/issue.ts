import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { parseRefusal, REFUSAL_PREFIX } from '../../src/data-agent/skills/refusal';
import { lookupBeer } from '../../src/domain/untappd-lookup';
import {
  countIssueRows, listIssueRowMarkers, probeRows, tallyVerdicts, type ProbeScope, type Verdict,
} from '../../src/jobs/adjudicate-issue-rows';
import { CANARY_QUERY } from '../../src/jobs/enrich-orphans';
import type { BeerSearch } from '../../src/sources/untappd/search';
import type { ClientRefusal } from '../data-agent-client/client';
import { codeSchemaHead } from './links';
import { readCodeRevision, type CodeRevision } from './revision';

export type IssueVerdict = 'rescued' | 'unrescued' | 'inconclusive';

export interface IssueReplay {
  snapshotSha256: string;
  snapshotSchemaVersion: number;
  codeSchemaHead: number;
  /** The commit (and whether tracked files differ from it) of the tree whose lookup probed the rows. */
  codeRevision: CodeRevision;
  /** Null for a run over named rows without an issue (`--beer-ids`). */
  issue: number | null;
  probedAt: string;
  /** Only rows really probed, ascending by beer id; unreached rows are counted, never listed. */
  /** `bid`: the Untappd bid a rescued row was matched to; null for any other verdict. */
  rows: { beerId: number; verdict: IssueVerdict; bid: number | null; wasMarked: boolean }[];
  counts: {
    rowsTotal: number; probed: number; rescued: number; unrescued: number; inconclusive: number;
    unreached: number; marked: number;
  };
  /** The `--max-rows` the run was given; null when it had none. */
  maxRows: number | null;
  stoppedBy: null | 'budget' | 'refused' | 'max-rows';
}

export type IssueReplayOutcome = IssueReplay | { refused: ClientRefusal } | { canaryFailed: true };

export interface IssueReplayDeps {
  snapshotPath: string;
  /** Where the scratch copy lives while the run lasts. */
  workDir: string;
  /** The issue whose rows are probed, or the rows without an issue to probe. */
  scope: ProbeScope;
  /** The remote search: the only way to Untappd. Its refusals arrive as `data-agent: search refused: <reason>`. */
  search: BeerSearch;
  /** The search budget last reported by the service; null while unknown (it does not stop the run). */
  budget: () => { search: number } | null;
  /** Searches budgeted for one row. */
  callsPerRow: number;
  /** Stop after this many rows that were really probed (a row skipped without a probe does not count); absent or null: no limit. */
  maxRows?: number | null;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to the revision of the checkout this runs from. */
  codeRevision?: CodeRevision;
  /** Test seam: called with the scratch copy's path right after it is written, before it is opened. */
  onScratchCopy?: (path: string) => void;
}

// The text remote-search.ts throws for a refused remote search: everything after `data-agent: search `
// is the service's own refusal text, `refused: <reason>`.
const REFUSED_PREFIX = 'data-agent: search refused: ';
const refusalText = (err: unknown): string | null =>
  err instanceof Error && err.message.startsWith(REFUSED_PREFIX) ? err.message.slice(REFUSED_PREFIX.length) : null;
// A reason this build does not know is the client's `unknown` (the client maps the same way).
const refusalOf = (text: string): ClientRefusal => parseRefusal(`${REFUSAL_PREFIX}${text}`) ?? 'unknown';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * A snapshot must be a plain rollback-journal database: bytes 18 and 19 of the header (file format
 * write and read version) are 1. A WAL database (2) would grow -wal/-shm files next to its copy.
 */
function checkSnapshotHeader(path: string, bytes: Buffer): void {
  if (bytes.length < 100 || !bytes.subarray(0, 16).equals(SQLITE_MAGIC)) {
    throw new Error(`replay: ${path} is not an SQLite database`);
  }
  if (bytes[18] !== 1 || bytes[19] !== 1) {
    throw new Error(`replay: ${path} is in WAL mode — a snapshot is a single-file database`);
  }
}

// The verdicts before the row of the refused lookup, as the data-agent's adjudicate skill keeps
// them: the probe calls `lookup` once for every row that is not `already_marked` and for no other,
// in order, so lookup i is the i-th verdict that is not `already_marked`. That row and every row
// after it go, a marked one too.
function keptBefore(verdicts: Verdict[], refusedAt: number | null): Verdict[] {
  if (refusedAt === null) return verdicts;
  let lookup = -1;
  const cut = verdicts.findIndex((v) => v.verdict !== 'already_marked' && (lookup += 1) === refusedAt);
  return cut === -1 ? verdicts : verdicts.slice(0, cut);
}

function issueVerdict(v: Verdict): IssueVerdict {
  // Markers were cleared on the copy, so the probe skips nothing; a marked verdict means it did.
  if (v.verdict === 'already_marked') throw new Error(`replay: row ${v.beer_id} kept its unrescued marker on the scratch copy`);
  return v.verdict;
}

const removeIfPresent = (path: string): void => {
  try { unlinkSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
};

/**
 * Probes the rows of one issue (or the named rows without one) with THIS checkout's lookup (`probeRows` → `lookupBeer`), its
 * searches going through the remote service, on a scratch copy of a snapshot. The snapshot itself is
 * read as bytes and never opened. On the copy these rows' `unrescued` markers are cleared first, so
 * the rows an earlier fix failed on are probed too, not skipped; `wasMarked` says which they were.
 *
 * A run that is cut short says so: before each row it stops unless a row and the closing canary
 * still fit the reported budget (`stoppedBy: 'budget'`), or once `maxRows` rows were probed and another
 * is waiting (`stoppedBy: 'max-rows'`: the rows after the limit are unreached, the closing canary still
 * runs; a limit equal to the row count stops nothing), and a lookup during which the service
 * refused a search ends the run at that row, which and every row after it are unreached
 * (`stoppedBy: 'refused'`). Any other search error is an attempted row: `inconclusive`. A failed or
 * refused canary, opening or closing, discards the run: no file, the reason instead.
 */
export async function replayIssue(deps: IssueReplayDeps): Promise<IssueReplayOutcome> {
  // A limit the file parser would refuse is refused here, before a canary or a search is spent.
  const requested: unknown = deps.maxRows;
  if (requested !== undefined && requested !== null && !(Number.isSafeInteger(requested) && (requested as number) >= 1)) {
    throw new Error(`replay: maxRows must be a positive integer or absent, got ${String(requested)}`);
  }
  const codeRevision = deps.codeRevision ?? readCodeRevision();
  const bytes = readFileSync(deps.snapshotPath);
  checkSnapshotHeader(deps.snapshotPath, bytes);
  const snapshotSha256 = createHash('sha256').update(bytes).digest('hex');
  const head = codeSchemaHead();
  const maxRows = deps.maxRows ?? null;
  const { scope } = deps;
  const issue = typeof scope === 'number' ? scope : null;

  const copyPath = join(deps.workDir, `issue-${issue ?? 'none'}-${randomUUID()}.db`);
  try {
    // From the bytes just hashed, so the hash describes exactly what is probed. `wx`: a name that
    // exists already is not ours to overwrite, nor to delete.
    writeFileSync(copyPath, bytes, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') removeIfPresent(copyPath);
    throw err;
  }
  let db: InstanceType<typeof Database> | undefined;
  try {
    deps.onScratchCopy?.(copyPath);
    db = new Database(copyPath, { fileMustExist: true });
    // The rollback journal stays in memory: the copy never has a -journal file next to it.
    db.pragma('journal_mode = MEMORY');
    const snapshotSchemaVersion = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
    // Read before the markers are cleared; the probe's own row filter.
    const selected = listIssueRowMarkers(db, scope);
    const marked = new Set(selected.filter((r) => r.marked).map((r) => r.beerId));
    if (typeof scope !== 'number') {
      // A named row the filter leaves out would silently miss from the answer to "are these found?".
      const taken = new Set(selected.map((r) => r.beerId));
      const left = scope.beerIds.filter((id) => !taken.has(id));
      if (left.length > 0) throw new Error(`replay: not a live orphan without an issue in the snapshot: ${left.join(', ')}`);
    }
    const unmark = db.prepare('UPDATE enrich_failures SET unrescued_at = NULL, unrescued_issue = NULL WHERE beer_id = ?');
    for (const row of selected) unmark.run(row.beerId);
    const rowsTotal = countIssueRows(db, scope);
    // Nothing to probe (a wrong issue number, say): no search is spent, not even on the canary.
    if (rowsTotal === 0) {
      return {
        snapshotSha256, snapshotSchemaVersion, codeSchemaHead: head, codeRevision, issue,
        probedAt: (deps.now ?? (() => new Date()))().toISOString(), rows: [],
        counts: { rowsTotal: 0, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 0, marked: 0 },
        maxRows, stoppedBy: null,
      };
    }

    // Why a canary failed when the service refused it: "stop for now" must not read as "search is broken".
    let canaryRefusal: ClientRefusal | null = null;
    const canary = async () => {
      try {
        return (await deps.search.search(CANARY_QUERY)).length > 0;
      } catch (err) {
        const text = refusalText(err);
        if (text !== null) canaryRefusal = refusalOf(text);
        throw err;
      }
    };

    // Which lookup is running (0-based, counted per `lookup` call: one lookup makes several
    // searches), and the first one during which the service refused a search.
    let lookups = 0;
    let refusedAt: number | null = null;
    let stopped: 'budget' | 'max-rows' | null = null;
    // Rows handed to a lookup so far: the `--max-rows` currency. `beforeRow` is asked only for such rows.
    let attempted = 0;
    // Lookups never take the last slot: it belongs to the closing canary. `beforeRow` cannot stop a
    // row whose ladder is dearer than `callsPerRow`; this refuses its next search before the service,
    // the same way the adjudicate skill guards its gate. The canary itself is not guarded.
    const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        const b = deps.budget();
        if (b !== null && b.search <= 1) throw new Error(`${REFUSED_PREFIX}budget_exhausted`);
        return await call();
      } catch (err) {
        if (refusalText(err) !== null && refusedAt === null) refusedAt = lookups - 1;
        throw err;
      }
    };
    // lookupBeer calls only `search` today; hydrate is wrapped anyway so that, if it ever calls it,
    // the replay keeps production's search shape and the same refusal handling.
    const hydrate = deps.search.hydrateByBid?.bind(deps.search);
    const lookupSearch: BeerSearch = {
      search: (query) => guarded(() => deps.search.search(query)),
      ...(hydrate === undefined ? {} : { hydrateByBid: (bids: number[]) => guarded(() => hydrate(bids)) }),
    };

    const out = await probeRows({
      db, log: pino({ level: 'silent' }), canary,
      // The shared breaker lives on the production node; the service's refusals arrive from `search`.
      breaker: { canAttempt: () => true, onResult: () => {}, state: 'closed' },
      lookup: (beer) => { lookups += 1; return lookupBeer({ ...beer, search: lookupSearch }); },
      beforeRow: () => {
        // After a refusal every later row is unreached anyway: asking again would only be refused.
        if (refusedAt !== null) return false;
        if (maxRows !== null && attempted >= maxRows) {
          stopped = 'max-rows';
          return false;
        }
        const b = deps.budget();
        const fits = b === null || b.search >= deps.callsPerRow + 1;
        if (!fits) {
          stopped = 'budget';
          return false;
        }
        attempted += 1;
        return true;
      },
      now: deps.now, sleep: deps.sleep,
    }, scope);

    if (out.status === 'circuit_open') throw new Error('replay: the probe saw an open circuit, which this breaker never reports');
    if (out.status === 'canary_failed') {
      return canaryRefusal === null ? { canaryFailed: true } : { refused: canaryRefusal };
    }

    const kept = keptBefore(out.verdicts, refusedAt);
    const rows = kept
      .map((v) => ({
        beerId: v.beer_id, verdict: issueVerdict(v), bid: v.verdict === 'rescued' ? v.bid : null, wasMarked: marked.has(v.beer_id),
      }))
      .sort((a, b) => a.beerId - b.beerId);
    const tally = tallyVerdicts(kept);
    return {
      snapshotSha256, snapshotSchemaVersion, codeSchemaHead: head, codeRevision,
      issue, probedAt: out.probedAt, rows,
      counts: {
        rowsTotal, probed: rows.length, rescued: tally.rescued, unrescued: tally.unrescued,
        inconclusive: tally.inconclusive, unreached: rowsTotal - rows.length, marked: marked.size,
      },
      maxRows,
      stoppedBy: refusedAt !== null ? 'refused' : stopped,
    };
  } finally {
    try {
      db?.close();
    } finally {
      removeIfPresent(copyPath);
    }
  }
}

/** The file form: fixed field order, fixed indentation, rows ascending by beer id, a trailing newline. */
export function formatIssueReplay(r: IssueReplay): string {
  const c = r.counts;
  const ordered: IssueReplay = {
    snapshotSha256: r.snapshotSha256,
    snapshotSchemaVersion: r.snapshotSchemaVersion,
    codeSchemaHead: r.codeSchemaHead,
    codeRevision: { commit: r.codeRevision.commit, dirty: r.codeRevision.dirty },
    issue: r.issue,
    probedAt: r.probedAt,
    rows: [...r.rows]
      .sort((a, b) => a.beerId - b.beerId)
      .map((row) => ({ beerId: row.beerId, verdict: row.verdict, bid: row.bid, wasMarked: row.wasMarked })),
    counts: {
      rowsTotal: c.rowsTotal, probed: c.probed, rescued: c.rescued, unrescued: c.unrescued,
      inconclusive: c.inconclusive, unreached: c.unreached, marked: c.marked,
    },
    maxRows: r.maxRows,
    stoppedBy: r.stoppedBy,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
