import { REPO_API, type GithubFetch } from './merge-proof';

/**
 * One `orphan-triage` issue as GitHub's public REST API shows it, for `decide` of a remap (spec
 * docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md, «`decide` для `remap`»,
 * step 6): its state, whether it is a pull request (the issues endpoint answers for PRs too), its labels
 * and its body, where the `triage-scope` block lives. No token, the same fetch as the merge proof.
 *
 * `missing`: GitHub answered that there is no such issue (404 `Not Found`, or 410 for a deleted one) — an answer
 * about the decision, not a failure to answer. Anything else that is not a usable 200 is
 * `github_unavailable`.
 */
export type IssueRead =
  | { ok: true; state: string; isPull: boolean; labels: string[]; body: string }
  | { ok: false; reason: 'github_unavailable' | 'missing' };

const UNAVAILABLE: IssueRead = { ok: false, reason: 'github_unavailable' };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function readIssue(n: number, deps: { fetch: GithubFetch }): Promise<IssueRead> {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('readIssue: not an issue number');
  let res: Awaited<ReturnType<GithubFetch>>;
  try {
    res = await deps.fetch(`${REPO_API}issues/${n}`);
  } catch {
    return UNAVAILABLE;
  }
  if (res.status === 410) return { ok: false, reason: 'missing' };
  if (res.status !== 200 && res.status !== 404) return UNAVAILABLE;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return UNAVAILABLE;
  }
  // As in the merge proof: only a 404 whose message is exactly `Not Found` says the issue is absent; any
  // other 404 (a replica lagging, a proxy) is "ask again", never the final answer that burns the approval.
  if (res.status === 404) return isObject(body) && body.message === 'Not Found' ? { ok: false, reason: 'missing' } : UNAVAILABLE;
  // Only the two states GitHub has, the issue asked for, and a body that is there (null when empty): any
  // other answer is not one the decision can be judged on, so "ask again", never a final refusal.
  if (!isObject(body) || (body.state !== 'open' && body.state !== 'closed') || !Array.isArray(body.labels)) return UNAVAILABLE;
  // Issue numbers are local to a repository: the issue asked for is this number IN THIS repository.
  // Owner and repository names are case-insensitive on GitHub, so is the comparison.
  if (body.number !== n || typeof body.repository_url !== 'string'
    || body.repository_url.toLowerCase() !== REPO_API.replace(/\/$/, '').toLowerCase()) return UNAVAILABLE;
  if (body.body !== null && typeof body.body !== 'string') return UNAVAILABLE;
  const labels: string[] = [];
  for (const label of body.labels) {
    if (!isObject(label) || typeof label.name !== 'string') return UNAVAILABLE;
    labels.push(label.name);
  }
  // GitHub omits `pull_request` on a plain issue and sends an object on a PR.
  const isPull = body.pull_request !== undefined && body.pull_request !== null;
  return { ok: true, state: body.state, isPull, labels, body: typeof body.body === 'string' ? body.body : '' };
}
