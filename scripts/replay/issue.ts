import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { parseRefusal, type RefusalReason } from '../../src/data-agent/skills/refusal';
import { lookupBeer } from '../../src/domain/untappd-lookup';
import { countIssueRows, probeIssueRows, tallyVerdicts, type Verdict } from '../../src/jobs/adjudicate-issue-rows';
import { CANARY_QUERY } from '../../src/jobs/enrich-orphans';
import type { BeerSearch } from '../../src/sources/untappd/search';
import { codeSchemaHead } from './links';
import { readCodeRevision, type CodeRevision } from './revision';

export type IssueVerdict = 'rescued' | 'unrescued' | 'inconclusive';

export interface IssueReplay {
  snapshotSha256: string;
  snapshotSchemaVersion: number;
  codeSchemaHead: number;
  /** The commit (and whether tracked files differ from it) of the tree whose lookup probed the rows. */
  codeRevision: CodeRevision;
  issue: number;
  probedAt: string;
  /** Only rows really probed, ascending by beer id; unreached rows are counted, never listed. */
  rows: { beerId: number; verdict: IssueVerdict; wasMarked: boolean }[];
  counts: {
    rowsTotal: number; probed: number; rescued: number; unrescued: number; inconclusive: number;
    unreached: number; marked: number;
  };
  stoppedBy: null | 'budget' | 'refused';
}

export type IssueReplayOutcome = IssueReplay | { refused: RefusalReason } | { canaryFailed: true };

export interface IssueReplayDeps {
  snapshotPath: string;
  /** Where the scratch copy lives while the run lasts. */
  workDir: string;
  issue: number;
  /** The remote search: the only way to Untappd. Its refusals arrive as `data-agent: search refused: <reason>`. */
  search: BeerSearch;
  /** The search budget last reported by the service; null while unknown (it does not stop the run). */
  budget: () => { search: number } | null;
  /** Searches budgeted for one row. */
  callsPerRow: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to the revision of the checkout this runs from. */
  codeRevision?: CodeRevision;
}

// The text remote-search.ts throws for a refused remote search: everything after `data-agent: search `
// is the service's own refusal text, `refused: <reason>`.
const REFUSED_PREFIX = 'data-agent: search refused: ';
const refusalText = (err: unknown): string | null =>
  err instanceof Error && err.message.startsWith(REFUSED_PREFIX) ? err.message.slice(REFUSED_PREFIX.length) : null;

const MAX_SHOWN = 40;
const shown = (text: string): string => JSON.stringify(text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text);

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

// The beer ids of the issue's rows that carry an `unrescued` marker. The row filter is the probe's
// own (issueRowsFilter in src/jobs/adjudicate-issue-rows.ts, not exported): issue, not retired,
// beer not yet linked. A test pins that retired and linked rows are left out.
function markedRows(db: InstanceType<typeof Database>, issue: number): Set<number> {
  const rows = db.prepare(
    `SELECT ef.beer_id AS id
       FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
      WHERE ef.issue_number = ?
        AND ef.retired_at IS NULL
        AND b.untappd_id IS NULL
        AND ef.unrescued_at IS NOT NULL`,
  ).all(issue) as { id: number }[];
  return new Set(rows.map((r) => r.id));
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
 * Probes the rows of one issue with THIS checkout's lookup (`probeIssueRows` → `lookupBeer`), its
 * searches going through the remote service, on a scratch copy of a snapshot. The snapshot itself is
 * read as bytes and never opened. On the copy the issue's `unrescued` markers are cleared first, so
 * the rows an earlier fix failed on are probed too, not skipped; `wasMarked` says which they were.
 *
 * A run that is cut short says so: before each row it stops unless a row and the closing canary
 * still fit the reported budget (`stoppedBy: 'budget'`), and a lookup during which the service
 * refused a search ends the run at that row, which and every row after it are unreached
 * (`stoppedBy: 'refused'`). Any other search error is an attempted row: `inconclusive`. A failed or
 * refused canary, opening or closing, discards the run: no file, the reason instead.
 */
export async function replayIssue(deps: IssueReplayDeps): Promise<IssueReplayOutcome> {
  const codeRevision = deps.codeRevision ?? readCodeRevision();
  const bytes = readFileSync(deps.snapshotPath);
  checkSnapshotHeader(deps.snapshotPath, bytes);
  const snapshotSha256 = createHash('sha256').update(bytes).digest('hex');
  const head = codeSchemaHead();

  const copyPath = join(deps.workDir, `issue-${deps.issue}-${randomUUID()}.db`);
  try {
    // EXCL: a name that exists already is not ours to overwrite, nor to delete.
    copyFileSync(deps.snapshotPath, copyPath, constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') removeIfPresent(copyPath);
    throw err;
  }
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(copyPath, { fileMustExist: true });
    // The rollback journal stays in memory: the copy never has a -journal file next to it.
    db.pragma('journal_mode = MEMORY');
    const snapshotSchemaVersion = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
    const marked = markedRows(db, deps.issue);
    db.prepare('UPDATE enrich_failures SET unrescued_at = NULL, unrescued_issue = NULL WHERE issue_number = ?').run(deps.issue);
    const rowsTotal = countIssueRows(db, deps.issue);

    // Why a canary failed when the service refused it: "stop for now" must not read as "search is broken".
    let canaryRefusal: RefusalReason | null = null;
    let canaryUnknown: string | null = null;
    const canary = async () => {
      try {
        return (await deps.search.search(CANARY_QUERY)).length > 0;
      } catch (err) {
        const text = refusalText(err);
        if (text !== null) {
          const reason = parseRefusal(`refused: ${text}`);
          if (reason === null) canaryUnknown = text;
          else canaryRefusal = reason;
        }
        throw err;
      }
    };

    // Which lookup is running (0-based, counted per `lookup` call: one lookup makes several
    // searches), and the first one during which the service refused a search.
    let lookups = 0;
    let refusedAt: number | null = null;
    let budgetStopped = false;
    const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (err) {
        if (refusalText(err) !== null && refusedAt === null) refusedAt = lookups - 1;
        throw err;
      }
    };
    const hydrate = deps.search.hydrateByBid?.bind(deps.search);
    const lookupSearch: BeerSearch = {
      search: (query) => guarded(() => deps.search.search(query)),
      ...(hydrate === undefined ? {} : { hydrateByBid: (bids: number[]) => guarded(() => hydrate(bids)) }),
    };

    const out = await probeIssueRows({
      db, log: pino({ level: 'silent' }), canary,
      // The shared breaker lives on the production node; the service's refusals arrive from `search`.
      breaker: { canAttempt: () => true, onResult: () => {}, state: 'closed' },
      lookup: (beer) => { lookups += 1; return lookupBeer({ ...beer, search: lookupSearch }); },
      beforeRow: () => {
        // After a refusal every later row is unreached anyway: asking again would only be refused.
        if (refusedAt !== null) return false;
        const b = deps.budget();
        const fits = b === null || b.search >= deps.callsPerRow + 1;
        if (!fits) budgetStopped = true;
        return fits;
      },
      now: deps.now, sleep: deps.sleep,
    }, deps.issue);

    if (out.status === 'circuit_open') throw new Error('replay: the probe saw an open circuit, which this breaker never reports');
    if (out.status === 'canary_failed') {
      if (canaryUnknown !== null) {
        throw new Error(`replay: the canary was refused for a reason this client does not know: ${shown(canaryUnknown)}`);
      }
      return canaryRefusal === null ? { canaryFailed: true } : { refused: canaryRefusal };
    }

    const kept = keptBefore(out.file.verdicts, refusedAt);
    const rows = kept
      .map((v) => ({ beerId: v.beer_id, verdict: issueVerdict(v), wasMarked: marked.has(v.beer_id) }))
      .sort((a, b) => a.beerId - b.beerId);
    const tally = tallyVerdicts(kept);
    return {
      snapshotSha256, snapshotSchemaVersion, codeSchemaHead: head, codeRevision,
      issue: deps.issue, probedAt: out.file.probed_at, rows,
      counts: {
        rowsTotal, probed: rows.length, rescued: tally.rescued, unrescued: tally.unrescued,
        inconclusive: tally.inconclusive, unreached: rowsTotal - rows.length, marked: marked.size,
      },
      stoppedBy: refusedAt !== null ? 'refused' : budgetStopped ? 'budget' : null,
    };
  } finally {
    db?.close();
    removeIfPresent(copyPath);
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
      .map((row) => ({ beerId: row.beerId, verdict: row.verdict, wasMarked: row.wasMarked })),
    counts: {
      rowsTotal: c.rowsTotal, probed: c.probed, rescued: c.rescued, unrescued: c.unrescued,
      inconclusive: c.inconclusive, unreached: c.unreached, marked: c.marked,
    },
    stoppedBy: r.stoppedBy,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
