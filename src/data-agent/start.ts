import { createServer, type Server } from 'node:http';
import type pino from 'pino';
import { fetch as undiciFetch } from 'undici';
import type { FetchInitLike, FetchResponseLike } from '../sources/fetch-like';
import { ALGOLIA_DEFAULTS, createAlgoliaSearch } from '../sources/untappd/algolia';
import type { DB } from '../storage/db';
import { openReadOnlyDb as openReadOnlyDbFile } from './db';
import { openPinned } from './db-identity';
import type { DataAgentEnv } from './env';
import { githubFetch, proveMerged } from './merge-proof';
import type { DeployedRevision } from '../release/deployed-revision';
import { createSearchBudget } from './search-budget';
import { createDataAgentApp } from './server';
import { adjudicateSkill } from './skills/adjudicate-skill';
import { applySkill } from './skills/apply-skill';
import { closeoutSkill } from './skills/closeout-skill';
import { decideSkill } from './skills/decide-skill';
import { runStartSkill } from './skills/run-start-skill';
import { readIssue } from './github-issue';
import { searchSkill } from './skills/search-skill';
import { snapshotSkill, sweepSnapshotDir } from './skills/snapshot-skill';
import { createUntappdGate } from './untappd-gate';
import { createVerdictStore, sweepVerdictDir, VERDICT_MAX_AGE_MS } from './verdict-store';
import { applyWritableNow } from './writable-probe';
import { openWritableDb } from './write-db';

/** Longest an upstream request may take, headers and body together. */
export const UPSTREAM_TIMEOUT_MS = 15_000;

/** Longest one request to GitHub's API may take (`decide`'s merge proof). */
export const GITHUB_TIMEOUT_MS = 10_000;

export type SignalFetch = (url: string, init?: FetchInitLike & { signal?: AbortSignal }) => Promise<FetchResponseLike>;

/**
 * The fetch with a deadline on every request, joined with the caller's own signal when there is
 * one. undici's defaults wait 300 s for headers and 300 s more for the body, and the gate's queue
 * is serial: one hung request would stall every search and adjudicate behind it. The timeout
 * rejects like any other network error (a `TimeoutError`), so the gate's breaker counts it.
 */
export function withTimeout(
  fetchImpl: SignalFetch, timeoutMs: number,
  /** Test seam only: production's deadline is `AbortSignal.timeout`. */
  deadlineOf: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
): SignalFetch {
  return (url, init = {}) => {
    const deadline = deadlineOf(timeoutMs);
    return fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
  };
}

export interface DataAgentHandle {
  server: Server;
  close: () => Promise<void>;
}

/**
 * How long a shutdown waits for open connections to finish before it cuts them. The A2A server has
 * streaming enabled, so one open event stream would otherwise keep `server.close()` waiting until
 * systemd's kill.
 */
export const SHUTDOWN_GRACE_MS = 5000;

/** Runs `fn` after `ms` and returns what cancels it. */
export type Schedule = (fn: () => void, ms: number) => () => void;

// unref'd as well as cleared: a pending grace timer must never be what keeps the process alive.
const realSchedule: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/** Test seams only: production uses `openReadOnlyDb` and a real timer. */
export interface StartSeams {
  openDb?: (path: string) => DB;
  schedule?: Schedule;
  /** The uptime clock handed to the app (monotonic milliseconds). */
  now?: () => number;
}

// Resolves only once the socket is really listening and rejects on a listen error. Express 5's
// `app.listen(cb)` hands a listen error to the same callback as success, which let the service
// log "listening" over an EADDRINUSE and exit 0.
export async function startDataAgent(
  env: DataAgentEnv, log: pino.Logger,
  /** Read once by index.ts at start (dist/REVISION): what /healthz and the answers name. */
  revision: DeployedRevision,
  seams: StartSeams = {},
): Promise<DataAgentHandle> {
  const openReadOnlyDb = seams.openDb ?? openReadOnlyDbFile;
  const schedule = seams.schedule ?? realSchedule;
  // Fail at startup, not at the first skill, when the database is missing or unreadable. Each
  // snapshot build opens its own connection; the short reads share one handle (below).
  openReadOnlyDb(env.DATABASE_PATH).close();
  const openSource = () => openReadOnlyDb(env.DATABASE_PATH);
  // A build interrupted by a crash or a kill leaves its raw database and temp files behind.
  const swept = sweepSnapshotDir(env.DATA_AGENT_STATE_DIR);
  if (swept.length > 0) log.warn({ swept }, 'data-agent: removed snapshot leftovers');
  // Before the long-lived handle below, so a state directory it cannot use leaks no connection.
  const store = createVerdictStore(env.DATA_AGENT_STATE_DIR, {
    onSweepError: (err) => { log.warn({ err }, 'data-agent: verdict sweep failed'); },
  });
  const oldVerdicts = sweepVerdictDir(env.DATA_AGENT_STATE_DIR, new Date(), VERDICT_MAX_AGE_MS, undefined, (file, err) => {
    log.warn({ file, err }, 'data-agent: old verdict file could not be removed');
  });
  if (oldVerdicts.length > 0) log.info({ removed: oldVerdicts.length }, 'data-agent: removed old verdict files');
  // Built as scripts/adjudicate-runner.ts builds it, and for the same reason without
  // `refreshKeys` (#576): a stale key fails closed, and the gate counts the failure.
  const upstream = createAlgoliaSearch({
    appId: env.UNTAPPD_ALGOLIA_APP_ID ?? ALGOLIA_DEFAULTS.appId,
    searchKey: env.UNTAPPD_ALGOLIA_SEARCH_KEY ?? ALGOLIA_DEFAULTS.searchKey,
    proxyUrl: env.WEBSHARE_PROXY,
    // Both attempts, direct and through the proxy, go through this one fetch (the proxy rides
    // along as `dispatcher`), so the deadline covers each of them.
    fetchImpl: withTimeout(undiciFetch, UPSTREAM_TIMEOUT_MS),
  });
  // The service's one long-lived handle on bot.db, read-only: the gate reads the shared Untappd
  // circuit through it, `adjudicate` and `closeout` run their short synchronous reads on it.
  // Pinned to the file it opened (dev, ino, stat-ed before and after the open; a mismatch or a failed
  // stat closes it and fails the start): `apply` opens by path and refuses once the path names
  // another file (bot.db restored or copied over), until a restart reopens the read handle too.
  const { db: readDb, sameDatabase } = openPinned(env.DATABASE_PATH, openReadOnlyDb);
  const budget = createSearchBudget(
    env.DATA_AGENT_STATE_DIR,
    { daily: env.DATA_AGENT_SEARCH_DAILY_LIMIT, adjudicateReserve: env.DATA_AGENT_ADJUDICATE_RESERVE },
    (reason) => { log.warn(`data-agent: search budget file is ${reason}, today's searches are refused`); },
  );
  const gate = createUntappdGate({ upstream, db: readDb, budget, pauseMs: env.DATA_AGENT_SEARCH_PAUSE_MS });
  // Whether `apply` could write bot.db, by access(W_OK) inside this unit's namespace — and false
  // while the file is not the one opened at start: logged once here and reported in every
  // `adjudicate` answer, so the host's grant is provable for free.
  const applyWritable = applyWritableNow(env.DATABASE_PATH, sameDatabase);
  log.info({ applyWritable: applyWritable() }, 'data-agent: apply write access');
  // The production skill list: the only place skills are added.
  const skills = [
    snapshotSkill({ openSource, stateDir: env.DATA_AGENT_STATE_DIR, publicUrl: env.DATA_AGENT_PUBLIC_URL,
      reuseSeconds: env.DATA_AGENT_SNAPSHOT_REUSE_SECONDS }),
    searchSkill({ gate }),
    adjudicateSkill({
      db: readDb, gate, store, log, callsPerRow: env.DATA_AGENT_ADJUDICATE_CALLS_PER_ROW, codeRevision: revision, applyWritable,
    }),
    closeoutSkill({ db: readDb, codeRevision: revision }),
    // The writers: a writable handle per call, never at startup. Without write access on the
    // host the service starts as before and each refuses as db_not_writable.
    applySkill({ openWritable: () => openWritableDb(env.DATABASE_PATH), sameDatabase, store, codeRevision: revision, log }),
    decideSkill({
      readDb, openWritable: () => openWritableDb(env.DATABASE_PATH), sameDatabase,
      prove: (id) => proveMerged(id, { fetch: githubFetch(GITHUB_TIMEOUT_MS) }),
      readIssue: (n) => readIssue(n, { fetch: githubFetch(GITHUB_TIMEOUT_MS) }), gate, codeRevision: revision, log,
    }),
    // Bookkeeping, not data: one agent_runs row per run start (spec 2026-12-12-agent-daily-metrics).
    runStartSkill({ openWritable: () => openWritableDb(env.DATABASE_PATH), sameDatabase, log }),
  ];
  const app = createDataAgentApp({
    token: env.DATA_AGENT_TOKEN, publicUrl: env.DATA_AGENT_PUBLIC_URL,
    stateDir: env.DATA_AGENT_STATE_DIR, log, skills, revision, now: seams.now,
  });
  const server = createServer(app);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(env.DATA_AGENT_PORT, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  } catch (err) {
    readDb.close();
    throw err;
  }
  log.info({ port: env.DATA_AGENT_PORT }, 'data-agent listening');
  // One close for every caller: a second signal joins the shutdown already under way instead of
  // calling `server.close()` on a server that is no longer running (which fails).
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= new Promise<void>((resolve, reject) => {
      // `server.close` stops the listener and drops idle connections at once; a connection still
      // mid-request (an event stream, a slow download) is cut once the grace period has passed.
      // An in-flight snapshot build is not waited for: its raw files are swept at the next start.
      const cancel = schedule(() => { server.closeAllConnections(); }, SHUTDOWN_GRACE_MS);
      server.close((err) => {
        cancel();
        readDb.close();
        if (err) reject(err); else resolve();
      });
    });
    return closing;
  };
  return { server, close };
}
