import { readFileSync } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { getBeer } from '../storage/beers';
import { seedBeer } from '../storage/seed-beer.testing';
import { recordEnrichFailure, setEnrichFailureReview, retireEnrichFailure, markUnrescued, markRescued } from '../storage/enrich_failures';
import { getJobState } from '../storage/job_state';
import { insertLegacyDisposition } from '../storage/legacy-orphan-dispositions';
import { cardAbv, cardText } from '../domain/card-text';
import type { GithubIssuesClient } from '../infra/github-issues';
import { inspectOrphanIssue } from './orphan-closeout';
import { unlockFixedOrphans, UNLOCK_LAST_RUN_KEY, UNLOCK_LAST_RESULT_KEY } from './unlock-fixed-orphans';

const log = pino({ level: 'silent' });
const NOW = () => new Date('2026-08-16T07:00:00Z');

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

// Only listOpenIssues is exercised; the other methods throw so an accidental call is
// loud rather than silently satisfied by a no-op stub.
function stubGithub(open: { number: number }[]): GithubIssuesClient {
  return {
    listOpenIssues: async () => open.map((i) => ({
      number: i.number, title: '', body: '', labels: ['orphan-triage'],
      createdAt: '2026-01-01T00:00:00Z',
    })),
    createIssue: async () => { throw new Error('unexpected createIssue'); },
    commentOnIssue: async () => { throw new Error('unexpected commentOnIssue'); },
    addLabel: async () => { throw new Error('unexpected addLabel'); },
    removeLabel: async () => { throw new Error('unexpected removeLabel'); },
    setIssueBody: async () => { throw new Error('unexpected setIssueBody'); },
  };
}

// An orphan with a failure row and an actionable verdict — the shape every locked row has.
function seedLocked(
  db: ReturnType<typeof fresh>,
  name: string,
  cls: 'matcher_bug' | 'parser_bug',
  issue: number | null,
): number {
  const beerId = seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery: 'Mad Brew', name,
    search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 3, candidates_summary: '', at: '2026-08-01T00:00:00Z',
  });
  const written = setEnrichFailureReview(db, beerId, cls, 'note', '2026-08-01T01:00:00Z', issue);
  expect(written).toBe('written');
  return beerId;
}

function proveRescued(db: ReturnType<typeof fresh>, beerId: number, issueNumber: number): void {
  const beer = getBeer(db, beerId)!;
  expect(markRescued(db, {
    beerId, issueNumber, bid: 3615616, brewery: beer.brewery, name: beer.name,
    abv: beer.abv ?? null, lookupCount: beer.untappd_lookup_count,
    lookupAt: beer.untappd_lookup_at, rearmCount: (db.prepare('SELECT rearm_count FROM beers WHERE id = ?')
      .get(beerId) as { rearm_count: number }).rearm_count,
    realFailureCount: (db.prepare('SELECT real_failure_count FROM enrich_failures WHERE beer_id = ?')
      .get(beerId) as { real_failure_count: number }).real_failure_count,
    probedAt: '2026-08-16T06:00:00Z', appliedAt: '2026-08-16T06:01:00Z',
  })).toBe(true);
}

const lockState = (db: ReturnType<typeof fresh>, beerId: number) => db.prepare(
  `SELECT ef.unlocked_at, b.rearm_count FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
    WHERE ef.beer_id = ?`).get(beerId);

describe('unlockFixedOrphans', () => {
  it('keeps the unlock and leaves the day open when saving the report fails', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'Proved row', 'matcher_bug', 697);
    proveRescued(db, beerId, 697);
    seedLocked(db, 'Unproved row', 'matcher_bug', 698);
    db.exec(`CREATE TRIGGER reject_unlock_result BEFORE INSERT ON job_state
      WHEN NEW.key = 'unlock_fixed_orphans_last_result'
      BEGIN SELECT RAISE(ABORT, 'result write failed'); END`);
    expect(await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW })).toEqual({
      unlocked: 1, issuesClosed: 0, withheld: 0, skippedReason: null, error: 'result write failed',
    });
    expect(lockState(db, beerId)).toEqual({ unlocked_at: '2026-08-16T07:00:00.000Z', rearm_count: 1 });
    expect(getJobState(db, UNLOCK_LAST_RESULT_KEY)).toBeNull();
    expect(getJobState(db, UNLOCK_LAST_RUN_KEY)).toBeNull();
  });

  it('rolls back every unlock when one fails, and still reports withheld rows', async () => {
    const db = fresh();
    const first = seedLocked(db, 'First proved', 'matcher_bug', 697);
    const second = seedLocked(db, 'Second proved', 'matcher_bug', 697);
    const unproved = seedLocked(db, 'Unproved row', 'matcher_bug', 698);
    proveRescued(db, first, 697);
    proveRescued(db, second, 697);
    db.exec(`CREATE TRIGGER reject_unlock BEFORE UPDATE OF unlocked_at ON enrich_failures
      WHEN NEW.beer_id = ${second} BEGIN SELECT RAISE(ABORT, 'unlock failed'); END`);
    expect(await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW })).toEqual({
      unlocked: 0, issuesClosed: 1, withheld: 1, skippedReason: null, error: 'unlock failed',
    });
    expect(lockState(db, first)).toEqual({ unlocked_at: null, rearm_count: 0 });
    expect(JSON.parse(getJobState(db, UNLOCK_LAST_RESULT_KEY)!)).toEqual({
      date: '2026-08-16', withheld: [{ beerId: unproved, issueNumber: 698 }],
    });
  });

  it('does not unlock an unproved row even if its issue was closed manually', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'No proof', 'matcher_bug', 697);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3 WHERE id = ?').run(beerId);
    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });
    expect(out.unlocked).toBe(0);
    expect(out.withheld).toBe(1);
    expect(JSON.parse(getJobState(db, UNLOCK_LAST_RESULT_KEY)!)).toEqual({
      date: '2026-08-16', withheld: [{ beerId, issueNumber: 697 }],
    });
    expect(db.prepare('SELECT unlocked_at FROM enrich_failures WHERE beer_id = ?').get(beerId))
      .toEqual({ unlocked_at: null });
    expect(getBeer(db, beerId)?.untappd_lookup_count).toBe(3);
  });

  it('does not unlock or report a disposed row, even with a proof', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'Old card', 'parser_bug', 697);
    proveRescued(db, beerId, 697);
    insertLegacyDisposition(db, {
      beerId, issueNumber: 697, cardBrewery: 'Mad Brew', cardName: 'Old card', cardAbv: null,
      breweryText: cardText('Mad Brew'), nameText: cardText('Old card'), abvKey: cardAbv(null),
      failureSourceUrl: '', reason: 'Historical identity unknown',
      evidenceUrl: 'https://example.com/evidence', operator: 'maintainer',
      inactiveAt: '2026-08-16T06:30:00Z',
    });
    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });
    expect([out.unlocked, out.withheld]).toEqual([0, 0]);
    expect(lockState(db, beerId)).toEqual({ unlocked_at: null, rearm_count: 0 });
  });

  // The open set is read before triage opens a new issue: that issue is missing, not closed.
  it('does not report a row attached to an issue opened while the GitHub request was in flight', async () => {
    const db = fresh();
    const withheld = seedLocked(db, 'Closed issue row', 'parser_bug', 697);
    const github = stubGithub([]);
    github.listOpenIssues = async () => {
      seedLocked(db, 'New issue row', 'parser_bug', 900);
      return [];
    };
    await unlockFixedOrphans({ db, log, github, now: NOW });
    expect(JSON.parse(getJobState(db, UNLOCK_LAST_RESULT_KEY)!).withheld)
      .toEqual([{ beerId: withheld, issueNumber: 697 }]);
  });

  it('unlocks the proved row of an open issue and leaves its unproved neighbour locked', async () => {
    const db = fresh();
    const proved = seedLocked(db, 'Proved row', 'matcher_bug', 900);
    const neighbour = seedLocked(db, 'Neighbour', 'matcher_bug', 900);
    proveRescued(db, proved, 900);
    expect(await unlockFixedOrphans({ db, log, github: stubGithub([{ number: 900 }]), now: NOW })).toEqual({
      unlocked: 1, issuesClosed: 0, withheld: 0, skippedReason: null, error: null,
    });
    expect(lockState(db, proved)).toEqual({ unlocked_at: '2026-08-16T07:00:00.000Z', rearm_count: 1 });
    expect(lockState(db, neighbour)).toEqual({ unlocked_at: null, rearm_count: 0 });
  });

  it.each([
    ['name', "name = 'Renamed'", 0],
    ['ABV', 'abv = 5.5', 0],
    ['lookup count', 'untappd_lookup_count = 1', 0],
    ['rearm count', 'rearm_count = 1', 1],
  ])('does not unlock when the %s changed after the proof', async (_what, change, rearmCount) => {
    const db = fresh();
    const beerId = seedLocked(db, 'Proved row', 'matcher_bug', 900);
    proveRescued(db, beerId, 900);
    db.prepare(`UPDATE beers SET ${change} WHERE id = ?`).run(beerId);
    const out = await unlockFixedOrphans({ db, log, github: stubGithub([{ number: 900 }]), now: NOW });
    expect(out.unlocked).toBe(0);
    expect(lockState(db, beerId)).toEqual({ unlocked_at: null, rearm_count: rearmCount });
  });

  it('stamps the unlock after a proof another process applied while the tick waited for the write lock', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'Proved row', 'matcher_bug', 697);
    proveRescued(db, beerId, 697); // applied at 06:01
    const now = () => new Date(db.inTransaction ? '2026-08-16T06:02:00Z' : '2026-08-16T06:00:30Z');

    await unlockFixedOrphans({ db, log, github: null, now });

    expect(lockState(db, beerId)).toEqual({ unlocked_at: '2026-08-16T06:02:00.000Z', rearm_count: 1 });
    expect(inspectOrphanIssue(db, 697).rows.map((r) => [r.beerId, r.state])).toEqual([[beerId, 'rescued']]);
  });

  it('unlocks without GitHub', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'Proved row', 'matcher_bug', 900);
    proveRescued(db, beerId, 900);
    const out = await unlockFixedOrphans({ db, log, github: null, now: NOW });
    expect([out.unlocked, out.skippedReason]).toEqual([1, 'github_disabled']);
    expect(lockState(db, beerId)).toEqual({ unlocked_at: '2026-08-16T07:00:00.000Z', rearm_count: 1 });
  });

  // Red if proved rows are never unlocked: they would stay locked forever, which is the
  // permanent seal #377 spent a whole design removing.
  it('unlocks rows whose issue left the open set and re-arms their backoff', async () => {
    const db = fresh();
    const closedIssue = seedLocked(db, 'Bitter Cost', 'matcher_bug', 347);
    const stillOpen = seedLocked(db, 'Cyrillic Row', 'parser_bug', 376);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3, untappd_lookup_at = ? WHERE id = ?')
      .run('2026-08-01T00:00:00Z', closedIssue);
    proveRescued(db, closedIssue, 347);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([{ number: 376 }]), now: NOW });

    expect(out.unlocked).toBe(1);
    const row = db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(closedIssue) as any;
    expect(row.unlocked_at).toBe('2026-08-16T07:00:00.000Z');
    expect(row.review_class).toBe('matcher_bug'); // beat 1 keeps the verdict: it is the bet
    const beer = getBeer(db, closedIssue);
    expect(beer?.untappd_lookup_count).toBe(0);
    expect(beer?.untappd_lookup_at).toBeNull();
    // #376 is still open, so its row is untouched.
    const untouched = db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(stillOpen) as any;
    expect(untouched.unlocked_at).toBeNull();
  });

  // Red if the pagination guard is removed. listOpenIssues fetches per_page=100 with no
  // pagination, so a full page may be a TRUNCATED open set, and the report would name rows
  // whose issue is open. The proved row does not wait for it.
  it('skips the report but still unlocks when the open-issue page comes back full', async () => {
    const db = fresh();
    proveRescued(db, seedLocked(db, 'Bitter Cost', 'matcher_bug', 347), 347);
    seedLocked(db, 'Unproved row', 'matcher_bug', 348);
    const hundred = Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i }));

    const out = await unlockFixedOrphans({ db, log, github: stubGithub(hundred), now: NOW });

    expect(out).toEqual({
      unlocked: 1, issuesClosed: 0, withheld: 0, skippedReason: 'open_issue_page_full', error: null,
    });
    // And the day is not closed, so the next tick can still do the report.
    expect(getJobState(db, UNLOCK_LAST_RUN_KEY)).toBeNull();
    expect(getJobState(db, UNLOCK_LAST_RESULT_KEY)).toBeNull();
  });

  // The report runs once per Warsaw day; unlocking does not wait for tomorrow. A row already
  // unlocked is not re-armed again on the next tick.
  it('reports once per Warsaw day and unlocks on every tick', async () => {
    const db = fresh();
    const first = seedLocked(db, 'First', 'matcher_bug', 347);
    const second = seedLocked(db, 'Second', 'matcher_bug', 347);
    proveRescued(db, first, 347);
    const deps = { db, log, github: stubGithub([{ number: 347 }]), now: NOW };

    expect((await unlockFixedOrphans(deps)).unlocked).toBe(1);
    proveRescued(db, second, 347);
    const next = await unlockFixedOrphans(deps);
    expect([next.unlocked, next.skippedReason]).toEqual([1, 'done_today']);
    expect(lockState(db, first)).toEqual({ unlocked_at: '2026-08-16T07:00:00.000Z', rearm_count: 1 });
    expect((await unlockFixedOrphans(deps)).unlocked).toBe(0);
  });

  // Red if a GitHub failure is allowed to close the day (#316) or to hold a proved row.
  it('unlocks and does not close the day when GitHub fails', async () => {
    const db = fresh();
    proveRescued(db, seedLocked(db, 'Bitter Cost', 'matcher_bug', 347), 347);
    seedLocked(db, 'Unproved row', 'matcher_bug', 348);
    const failing = stubGithub([]);
    failing.listOpenIssues = async () => { throw new Error('GitHub GET: 502'); };

    expect(await unlockFixedOrphans({ db, log, github: failing, now: NOW })).toEqual({
      unlocked: 1, issuesClosed: 0, withheld: 0, skippedReason: null, error: 'GitHub GET: 502',
    });
    expect(getJobState(db, UNLOCK_LAST_RUN_KEY)).toBeNull();

    const second = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });
    expect([second.unlocked, second.withheld]).toEqual([0, 1]);
  });

  // Red if the job selects on class alone. A verdict with no issue names no fix, so "the fix
  // shipped" is not a claim anything could make about it — and unlocking it would be noise.
  it('ignores rows with no issue_number', async () => {
    const db = fresh();
    seedLocked(db, 'Legacy Row', 'matcher_bug', null);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.unlocked).toBe(0);
  });

  // Red if `retired_at IS NULL` is dropped from listLockedRows. retireEnrichFailure PRESERVES
  // review_class (deliberately, for audit), so a retired row still looks actionable — but it
  // is held out of the pools by retired_at, not by the lock. Unlocking it stamps unlocked_at
  // and resets the backoff for a retry that can never run, silently spending the row's one
  // bet and leaving it marked in-flight forever, since beat 2 needs a failure that never
  // comes. This is the invariant listLockedRows' own comment promises: it must list exactly
  // the rows the lock holds.
  it('ignores a retired row even though it kept its actionable verdict', async () => {
    const db = fresh();
    const id = seedLocked(db, 'Bitter Cost', 'parser_bug', 376);
    expect(retireEnrichFailure(db, id, 'resolved by a shipped fix', '2026-08-10T00:00:00Z')).toBe(true);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3 WHERE id = ?').run(id);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.unlocked).toBe(0);
    const row = db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(id) as any;
    expect(row.unlocked_at).toBeNull();
    expect(getBeer(db, id)?.untappd_lookup_count).toBe(3); // backoff untouched
  });

  // Red if the job re-unlocks a row that already spent its free retry: unlocked_at is the
  // only thing standing between "one bet per shipped fix" and an unbounded re-arm loop.
  it('does not unlock a row whose free retry is already in flight', async () => {
    const db = fresh();
    const id = seedLocked(db, 'Bitter Cost', 'matcher_bug', 347);
    db.prepare('UPDATE enrich_failures SET unlocked_at = ? WHERE beer_id = ?')
      .run('2026-08-15T06:00:00.000Z', id);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.unlocked).toBe(0);
    const row = db.prepare('SELECT * FROM enrich_failures WHERE beer_id = ?').get(id) as any;
    expect(row.unlocked_at).toBe('2026-08-15T06:00:00.000Z');
  });

  it('keeps an unrescued row locked after its issue closes', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'frozen', 'parser_bug', 700);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3, untappd_lookup_at = ? WHERE id = ?')
      .run('2026-08-01T00:00:00Z', beerId);
    expect(markUnrescued(db, beerId, 700, '2026-09-01T00:00:00Z')).toBe(true);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.unlocked).toBe(0);
    expect(out.withheld).toBe(1);
    const beer = getBeer(db, beerId)!;
    expect(beer.untappd_lookup_count).toBe(3);            // лічильник НЕ обнулено
    expect(beer.untappd_lookup_at).toBe('2026-08-01T00:00:00Z');
    const row = db.prepare('SELECT unlocked_at, unrescued_at FROM enrich_failures WHERE beer_id = ?')
      .get(beerId) as { unlocked_at: string | null; unrescued_at: string | null };
    expect(row.unlocked_at).toBeNull();                    // негативний реплей не знімає замок
    expect(row.unrescued_at).not.toBeNull();              // маркер лишається
  });

  it('does not let an old issue marker authorize a new issue close', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'remapped', 'parser_bug', 500);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3, untappd_lookup_at = ? WHERE id = ?')
      .run('2026-08-01T00:00:00Z', beerId);
    expect(markUnrescued(db, beerId, 500, '2026-08-20T00:00:00Z')).toBe(true);
    // Remap onto a sub-issue: review_class is left untouched by design, only issue_number moves.
    db.prepare('UPDATE enrich_failures SET issue_number = 600 WHERE beer_id = ?').run(beerId);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.unlocked).toBe(0);
    expect(out.withheld).toBe(1);
    const beer = getBeer(db, beerId)!;
    expect(beer.untappd_lookup_count).toBe(3);
    expect(beer.untappd_lookup_at).toBe('2026-08-01T00:00:00Z');
    const row = db.prepare('SELECT unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = ?')
      .get(beerId) as { unrescued_at: string | null; unrescued_issue: number | null };
    expect(row.unrescued_at).not.toBeNull();
    expect(row.unrescued_issue).toBe(500);
  });

  it('does not re-arm an unproved row', async () => {
    const db = fresh();
    const beerId = seedLocked(db, 'ordinary', 'matcher_bug', 700);
    db.prepare('UPDATE beers SET untappd_lookup_count = 3, untappd_lookup_at = ? WHERE id = ?')
      .run('2026-08-01T00:00:00Z', beerId);

    const out = await unlockFixedOrphans({ db, log, github: stubGithub([]), now: NOW });

    expect(out.withheld).toBe(1);
    const beer = getBeer(db, beerId)!;
    expect(beer.untappd_lookup_count).toBe(3);
    expect(beer.untappd_lookup_at).toBe('2026-08-01T00:00:00Z');
  });

  // Extracts an `export function NAME(...) { ... }` body by brace-depth counting, so the
  // slice ends at the function's own closing brace regardless of what comes after it in
  // the file (unlike the const-predicate helper below, which can key off the fixed
  // `` `; `` a SQL-template const always ends with).
  function functionBody(src: string, name: string): string {
    const start = src.indexOf(`export function ${name}`);
    expect(start, `${name} not found`).toBeGreaterThan(-1);
    const braceStart = src.indexOf('{', start);
    let depth = 0;
    let i = braceStart;
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
    }
    return src.slice(start, i);
  }

  // #558: маркер знімає лише безкоштовне обнулення бекофу. Щойно він потрапить у предикат
  // пулу, рядок зникне з обігу — рівно те, що #412 вже коштувало 157 рядків.
  //
  // Review finding #7 (2026-09-02): the original guard covered only beers.ts. A future
  // exclusion could just as easily land next to isNotABeer/isWebFallbackBlocked in
  // enrich_failures.ts instead — those are the OTHER place a beer gets held out of a pool,
  // so the same invariant must hold there too.
  it('no pool predicate reads the unrescued marker', () => {
    const beersSrc = readFileSync(path.join(__dirname, '../storage/beers.ts'), 'utf8');
    for (const name of ['orphanNotOnTapPredicate', 'onLatestTapPredicate', 'lockedRowPredicate']) {
      const start = beersSrc.indexOf(`export const ${name}`);
      expect(start, `${name} not found`).toBeGreaterThan(-1);
      const body = beersSrc.slice(start, beersSrc.indexOf('`;', start));
      expect(body).not.toContain('unrescued');
    }

    const enrichSrc = readFileSync(path.join(__dirname, '../storage/enrich_failures.ts'), 'utf8');
    for (const name of ['isNotABeer', 'isWebFallbackBlocked']) {
      expect(functionBody(enrichSrc, name)).not.toContain('unrescued');
    }
  });
});
