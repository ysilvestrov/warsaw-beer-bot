import { decisionPath } from '../domain/decision-file';

/**
 * The proof that a decision file was consented to (spec docs/superpowers/specs/2026-12/
 * 2026-12-05-agent-decisions-pin-design.md, «Операція `decide`», step 2): the file is on `main`, the
 * last commit that touched it belongs to a PR merged into `main`, every PR merged into `main` that
 * carries that commit changed nothing outside `decisions/` and contains the file, and the newest of
 * them has, in its final diff, the same blob of the file as the head. Read through GitHub's public REST API without a token, every read pinned to ONE sha of
 * `main` taken by the first request — so the content and the PR that approved it are of the same
 * revision, never a file replaced between two reads of a branch name.
 *
 * This module proves only the path through a PR, not who merged it (spec, П3). It does not check the
 * content against the schema: that is the caller's (`decide`), which refuses it as `decision_invalid`.
 * No cache between calls: every call reads GitHub again.
 */

export const REPO_API = 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/';

export type MergeProof =
  | { ok: true; content: unknown; head: string; fileCommit: string; pullRequest: number; mergeCommit: string }
  | { ok: false; reason: 'decision_not_merged' | 'github_unavailable' };

export type GithubFetch = (url: string) => Promise<{ status: number; json: () => Promise<unknown> }>;

const SHA = /^[0-9a-f]{40}$/;
const PER_PAGE = 100;

type Refusal = Extract<MergeProof, { ok: false }>;
const NOT_MERGED: Refusal = { ok: false, reason: 'decision_not_merged' };
const UNAVAILABLE: Refusal = { ok: false, reason: 'github_unavailable' };

/** Thrown inside the proof to end it with a refusal; never escapes `proveMerged`. */
class Stop extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.reason); }
}
const unavailable = (): never => { throw new Stop(UNAVAILABLE); };
const notMerged = (): never => { throw new Stop(NOT_MERGED); };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha = (v: unknown): string => (typeof v === 'string' && SHA.test(v) ? v : unavailable());

/**
 * One GET. A status the step names in `named` is returned with its body (null when the body is not
 * JSON); 200 comes back with its body; any other status (403, 429, 5xx, …), a rejected fetch or a 200
 * body that is not JSON is `github_unavailable`.
 */
async function get(fetch: GithubFetch, url: string, named: number[] = []): Promise<{ status: number; body: unknown }> {
  let res: Awaited<ReturnType<GithubFetch>>;
  try {
    res = await fetch(url);
  } catch {
    return unavailable();
  }
  if (named.includes(res.status)) {
    try {
      return { status: res.status, body: await res.json() };
    } catch {
      return { status: res.status, body: null };
    }
  }
  if (res.status !== 200) return unavailable();
  try {
    return { status: 200, body: await res.json() };
  } catch {
    return unavailable();
  }
}

function decodeContent(base64: string): unknown {
  const text = Buffer.from(base64, 'base64').toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Every path the PR changed is under `decisions/`, renames by both names, and the decision file is one of them. */
function onlyDecisions(files: unknown, path: string): boolean {
  if (!Array.isArray(files)) return unavailable();
  if (files.length >= PER_PAGE) return false; // a second page may exist, and it is not read
  if (files.length === 0) return false;
  const names = files.flatMap((f) => {
    if (!isObject(f) || typeof f.filename !== 'string') return unavailable();
    if (f.previous_filename !== undefined && typeof f.previous_filename !== 'string') return unavailable();
    return f.previous_filename === undefined ? [f.filename] : [f.filename, f.previous_filename as string];
  });
  return names.every((n) => n.startsWith('decisions/')) && names.includes(path);
}

/**
 * Every PR merged into `main` that carries the commit, newest by `merged_at` first (the answer names
 * the first). A full page may hide more on the next one, which is not read: that is no proof.
 */
function mergedIntoMain(pulls: unknown): { pullRequest: number; mergeCommit: string }[] {
  // No PR merged into main: not provable yet, not a refusal. GitHub may expose the commit → PR
  // association a little after the merge (the ref, the file and its history first); a final answer
  // here would strand a real approval. A file that reached main without any PR stays "not executed
  // yet", bounded by the agent's limit of runs.
  if (!Array.isArray(pulls)) return unavailable();
  if (pulls.length >= PER_PAGE) return notMerged();
  const merged = pulls.flatMap((p) => {
    if (!isObject(p) || !Number.isSafeInteger(p.number) || (p.number as number) <= 0) return unavailable();
    if (p.merged_at !== null && typeof p.merged_at !== 'string') return unavailable();
    if (!isObject(p.base) || typeof p.base.ref !== 'string') return unavailable();
    if (p.merged_at === null || p.base.ref !== 'main') return [];
    const at = Date.parse(p.merged_at as string);
    if (Number.isNaN(at)) return unavailable();
    return [{ at, pullRequest: p.number as number, mergeCommit: sha(p.merge_commit_sha) }];
  });
  if (merged.length === 0) return unavailable();
  // A stable sort: of PRs merged at the same instant, the one GitHub listed first stays first.
  return [...merged].sort((a, b) => b.at - a.at).map(({ pullRequest, mergeCommit }) => ({ pullRequest, mergeCommit }));
}

async function prove(path: string, fetch: GithubFetch): Promise<MergeProof> {
  // 1. The head of main, this instant: every read below is pinned to it.
  // By its full ref: `commits/main` resolves a name, and a tag called `main` could answer it.
  const tip = (await get(fetch, `${REPO_API}git/ref/heads/main`)).body;
  if (!isObject(tip) || tip.ref !== 'refs/heads/main' || !isObject(tip.object) || tip.object.type !== 'commit') return unavailable();
  const head = sha(tip.object.sha);

  // 2. The file at that head. GitHub answers 404 also for a ref it cannot read yet (`No commit found
  // for the ref …`, measured 2026-12-05) — a replica lagging behind `git/ref` right after a merge: only
  // the message `Not Found` says the file is absent, anything else is "ask again".
  const file = await get(fetch, `${REPO_API}contents/${path}?ref=${head}`, [404]);
  if (file.status === 404) return isObject(file.body) && file.body.message === 'Not Found' ? NOT_MERGED : unavailable();
  if (Array.isArray(file.body)) return NOT_MERGED; // a directory listing
  if (!isObject(file.body) || typeof file.body.type !== 'string') return unavailable();
  if (file.body.type !== 'file') return NOT_MERGED;
  // The contents API follows a symlink to a file and answers with the target's path: not this file.
  if (typeof file.body.path !== 'string') return unavailable();
  if (file.body.path !== path) return NOT_MERGED;
  if (typeof file.body.encoding !== 'string') return unavailable();
  // GitHub sends `none` with no content for a file above 1 MB: a final answer, not a failure to answer
  // — no decision file is that large, and asking again gets the same.
  if (file.body.encoding !== 'base64') return NOT_MERGED;
  if (typeof file.body.content !== 'string') return unavailable();
  const content = decodeContent(file.body.content);
  const blob = sha(file.body.sha);

  // 3. The last commit that touched the file, up to that head.
  const history = (await get(fetch, `${REPO_API}commits?path=${path}&sha=${head}&per_page=1`)).body;
  if (!Array.isArray(history)) return unavailable();
  if (history.length === 0) return NOT_MERGED;
  const fileCommit = sha(isObject(history[0]) ? history[0].sha : undefined);

  // 4. Every PR merged into main that carries that commit. Not pinned to `head`: a newer PR for the
  // file merged between step 1 and this read may sort first, and its blob then differs from the one at
  // `head` — a refusal, which is right: main no longer says what the captured head said. The refusal is
  // final for this call and nothing retries it by itself: the newer file is a new decision of its own,
  // executed by its own `decide` call, which binds to the new head.
  const merged = mergedIntoMain((await get(fetch, `${REPO_API}commits/${fileCommit}/pulls?per_page=${PER_PAGE}`)).body);

  // 5. Each of them changed nothing outside decisions/ and contains the file: one PR that also carried
  // code would make the merge consent to that code too. The newest one must also have set exactly the
  // content at the head: its final diff names the same blob for the file, not removed. GitHub
  // associates a PR with each of its commits, even intermediate ones, so without this the content of
  // any commit of the PR could pass (e.g. under a merge commit TREESAME to it). The older PRs set an
  // earlier content of the file, so only the newest can match.
  for (const [i, { pullRequest }] of merged.entries()) {
    const files = (await get(fetch, `${REPO_API}pulls/${pullRequest}/files?per_page=${PER_PAGE}`)).body;
    if (!onlyDecisions(files, path)) return NOT_MERGED;
    if (i === 0) {
      const entry = (files as unknown[]).find((f) => isObject(f) && f.filename === path);
      if (!isObject(entry) || entry.status === 'removed' || entry.sha !== blob) return NOT_MERGED;
    }
  }

  const [{ pullRequest, mergeCommit }] = merged;
  return { ok: true, content, head, fileCommit, pullRequest, mergeCommit };
}

/**
 * The merge proof of decision `id`. Throws, before any request, on an id that is not of the decision
 * shape; every other failure is a refusal: `decision_not_merged` when GitHub answered and the answer is
 * not a merged, decisions-only PR on main; `github_unavailable` when it did not answer usably, or
 * listed no PR merged into main for the file's commit (the association may not be visible yet).
 */
export async function proveMerged(id: string, deps: { fetch: GithubFetch }): Promise<MergeProof> {
  const path = decisionPath(id);
  try {
    return await prove(path, deps.fetch);
  } catch (e) {
    if (e instanceof Stop) return e.refusal;
    throw e;
  }
}

/**
 * The real fetch for `proveMerged`: GET only, no token, a timeout, no redirects followed, and a refusal
 * (without touching the network) of any URL that does not resolve under this repository's API.
 */
export function githubFetch(timeoutMs: number): GithubFetch {
  return async (url) => {
    let resolved: string;
    try {
      resolved = new URL(url).href;
    } catch {
      throw new Error('githubFetch: not a URL');
    }
    if (!resolved.startsWith(REPO_API) || resolved !== url) throw new Error('githubFetch: refusing a URL outside the repository API');
    return fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'wbb-data-agent' },
    });
  };
}
