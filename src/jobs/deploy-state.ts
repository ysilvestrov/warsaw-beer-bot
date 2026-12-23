import type { Avail, DeployFacts, DeployLag, MainCi, Onset } from '../domain/status/types';
import { SHIPPED_DIRS, SHIPPED_FILES, shipsToProduction } from '../domain/status/ships';

// Production against main, read from GitHub's public API for the morning report (spec
// 2026-12-23-daily-status-deploy-row-design.md, §2.2). No token: the repository is public, and a
// token's own permissions could refuse what an anonymous read is given. A handful of requests a day
// against 60 an hour. Every answer is checked by shape: what cannot be understood is «нема даних».

const RUNS = 30;
const PAGE = 100;
const COMPARE_FILES_MAX = 300; // GitHub cuts the file list of a comparison or a commit here
const EXACT_PATHS_MAX = 10;
const COMMIT_CHECKS_MAX = 4;   // with the six roots, as many requests as ten exact paths

export interface DeployStateConfig {
  repo: string;
  deployedSha: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** The whole read's budget and its clock (elapsed time, not wall time). */
  deadlineMs?: number;
  now?: () => number;
}

type Rec = Record<string, unknown>;
type Get = (path: string) => Promise<unknown>;

const isRec = (x: unknown): x is Rec => typeof x === 'object' && x !== null && !Array.isArray(x);
function rec(x: unknown): Rec {
  if (!isRec(x)) throw new Error('незрозуміла відповідь GitHub');
  return x;
}
function list(x: unknown): Rec[] {
  if (!Array.isArray(x)) throw new Error('незрозуміла відповідь GitHub');
  return x.map(rec);
}
function str(x: unknown): string {
  if (typeof x !== 'string' || x === '') throw new Error('незрозуміла відповідь GitHub');
  return x;
}
function count(x: unknown): number {
  if (!Number.isSafeInteger(x) || Number(x) < 0) throw new Error('незрозуміла відповідь GitHub');
  return Number(x);
}

async function avail<T>(read: () => Promise<T>): Promise<Avail<T>> {
  try { return { ok: true, value: await read() }; } catch (e) {
    return { ok: false, reason: (e instanceof Error ? e.message : String(e)).slice(0, 120) };
  }
}

function getter(cfg: DeployStateConfig): Get {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const now = cfg.now ?? (() => performance.now());
  const deadline = now() + (cfg.deadlineMs ?? 60_000);
  const once = async (path: string): Promise<unknown> => {
    const left = deadline - now();
    if (left <= 0) throw new Error('GitHub не відповів вчасно');
    const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/${path}`, {
      headers: {
        Accept: 'application/vnd.github+json', 'User-Agent': 'warsaw-beer-bot-status', 'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(Math.ceil(Math.min(cfg.timeoutMs ?? 15_000, left))),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  // One retry: a dropped connection at 09:00 would otherwise colour the whole day.
  return (path) => once(path).catch(() => once(path));
}

interface Run { id: number; sha: string; done: boolean; conclusion: string; at: string }

/** The unbroken run of failures that starts at the newest of `runs`; null when that one is a success. */
function redStreak(runs: Run[], pageFull: boolean): { since: Onset } | null {
  let since: string | null = null;
  for (const r of runs) {
    if (r.conclusion === 'success') return since === null ? null : { since: { at: since, atLeast: false } };
    since = r.at;
  }
  return since === null ? null : { since: { at: since, atLeast: pageFull } };
}

async function readMain(get: Get): Promise<{ ci: MainCi; head: string }> {
  const body = rec(await get(`actions/workflows/ci.yml/runs?branch=main&event=push&per_page=${RUNS}`));
  const runs = list(body.workflow_runs).map((r): Run => {
    const done = str(r.status) === 'completed';
    return { id: count(r.id), sha: str(r.head_sha), done, conclusion: done ? str(r.conclusion) : '', at: str(r.created_at) };
  });
  const [head, ...rest] = runs;
  if (head === undefined) throw new Error('прогонів CI на main немає');
  // An older run that was cancelled lost its place in the queue to a newer push: it judged nothing.
  const older = rest.filter((r) => r.done && r.conclusion !== 'cancelled');
  const full = runs.length === RUNS;
  // Like the deployer: main is what its head's own run says, not what an older commit's said.
  if (!head.done) return { head: head.sha, ci: { state: 'checking', previousRed: redStreak(older, full) } };
  if (head.conclusion === 'success') return { head: head.sha, ci: { state: 'green' } };
  const since = redStreak([head, ...older], full)!.since;
  let jobs: string[] = [];
  try {
    jobs = list(rec(await get(`actions/runs/${head.id}/jobs?per_page=${PAGE}`)).jobs)
      .filter((j) => !['success', 'skipped', 'neutral'].includes(str(j.conclusion)) && j.name !== 'ci') // `ci` only sums up the others
      .map((j) => str(j.name));
  } catch { /* the names are a courtesy: a red main is reported without them */ }
  return { head: head.sha, ci: { state: 'red', since, jobs } };
}

const committedAt = (c: Rec): string => str(rec(rec(c.commit).committer).date);

async function readLag(get: Get, deployed: string): Promise<{ lag: DeployLag; head: string | null }> {
  const cmp = rec(await get(`compare/${deployed}...main`));
  const status = str(cmp.status);
  if (status === 'identical') return { lag: { kind: 'none' }, head: deployed };
  if (status === 'behind' || status === 'diverged') return { lag: { kind: 'off-main', sha: deployed }, head: null };
  if (status !== 'ahead') throw new Error('незрозуміла відповідь GitHub');

  const commits = list(cmp.commits);
  const range = new Set(commits.map((c) => str(c.sha)));
  const wholeRange = commits.length === count(cmp.ahead_by);
  const head = wholeRange && commits.length > 0 ? str(commits[commits.length - 1].sha) : null;

  const files = list(cmp.files);
  const cut = files.length >= COMPARE_FILES_MAX;
  const differing = [...new Set(files.flatMap((f) =>
    [str(f.filename), ...(f.previous_filename === undefined ? [] : [str(f.previous_filename)])]))].filter(shipsToProduction);
  if (differing.length === 0) {
    // The unlisted files may ship or not, and commits that touched production code may have been
    // reverted since: neither a wait nor its absence is proven.
    if (cut) throw new Error(`змін понад ${COMPARE_FILES_MAX} файлів`);
    return { lag: { kind: 'none' }, head };
  }

  // Since when: the oldest commit in the range that touched a file which STILL differs, so a change
  // reverted since then does not age the wait.
  const exact = !cut && differing.length <= EXACT_PATHS_MAX;
  const base = committedAt(rec(cmp.base_commit));
  // `since` includes the deployed commit itself. When the comparison did not list every commit, its
  // date separates the two sides instead.
  const inRange = (c: Rec): boolean => (wholeRange ? range.has(str(c.sha)) : Date.parse(committedAt(c)) > Date.parse(base));
  let since: Onset = null;
  try {
    const pages = await Promise.all((exact ? differing : [...SHIPPED_FILES, ...SHIPPED_DIRS]).map(async (path) => list(await get(
      `commits?${new URLSearchParams({ sha: head ?? 'main', path, since: base, per_page: String(PAGE) })}`,
    ))));
    const touched = new Map(pages.flatMap((p) => p.filter(inRange).map((c) => [str(c.sha), committedAt(c)] as const)));
    const oldestFirst = [...touched].sort(([, a], [, b]) => Date.parse(a) - Date.parse(b));
    const at = exact ? oldestFirst[0]?.[1] : await firstTouching(get, oldestFirst, new Set(differing));
    // A full page that ends inside the range, or a cut file list, may hide an older commit.
    if (at !== undefined) since = { at, atLeast: cut || pages.some((p) => p.length === PAGE && inRange(p[PAGE - 1])) };
  } catch { /* the wait is proven by the comparison; only its start is unknown */ }
  return { lag: { kind: 'waiting', since }, head };
}

/** The date of the oldest commit that touched one of `files`; undefined when a few checks did not find it. */
async function firstTouching(get: Get, oldestFirst: [string, string][], files: Set<string>): Promise<string | undefined> {
  for (const [sha, at] of oldestFirst.slice(0, COMMIT_CHECKS_MAX)) {
    const changed = list(rec(await get(`commits/${sha}`)).files);
    if (changed.some((f) => files.has(str(f.filename)) || (typeof f.previous_filename === 'string' && files.has(f.previous_filename)))) return at;
    if (changed.length >= COMPARE_FILES_MAX) return undefined; // its own list is cut: not proven either way
  }
  return undefined;
}

async function readAdvisory(get: Get): Promise<number | null> {
  const open = list(await get(`issues?labels=prod-audit&state=open&sort=created&direction=asc&per_page=${PAGE}`))
    .filter((i) => i.pull_request === undefined);
  return open.length === 0 ? null : count(open[0].number);
}

export async function readDeployState(cfg: DeployStateConfig): Promise<DeployFacts> {
  const get = getter(cfg);
  const { deployedSha } = cfg;
  const [main, lag, advisory] = await Promise.all([
    avail(() => readMain(get)),
    avail(async () => {
      if (deployedSha === null) throw new Error('версія прода невідома');
      return readLag(get, deployedSha);
    }),
    avail(() => readAdvisory(get)),
  ]);
  return {
    main: main.ok ? { ok: true, value: judgeHead(main.value, lag.ok ? lag.value.head : null) } : main,
    lag: lag.ok ? { ok: true, value: lag.value.lag } : lag,
    advisory,
  };
}

/** A push whose run is not listed yet: the newest run judged the commit before it. */
function judgeHead(main: { ci: MainCi; head: string }, head: string | null): MainCi {
  const { ci } = main;
  if (head === null || head === main.head || ci.state === 'checking') return ci;
  return { state: 'checking', previousRed: ci.state === 'red' ? { since: ci.since } : null };
}
