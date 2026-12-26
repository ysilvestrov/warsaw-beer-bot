/**
 * Reads of GitHub's REST API for the daily status: one deadline over a whole series of requests.
 * jobs/agent-activity.ts still has its own copy; moving it here is a refactor of its own.
 */

export interface GithubReadConfig {
  token: string;
  repo: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** For tests: the whole read's deadline and its clock. */
  deadlineMs?: number;
  now?: () => number;
}

// The whole read, not each request: serial lookups must not hold the morning report for long.
const TOTAL_DEADLINE_MS = 120_000;

export type GithubGet = <T>(url: string) => Promise<T>;

export function createGithubGet(cfg: GithubReadConfig): GithubGet {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  // Elapsed time, not wall time: a clock step during the read must not stretch or cut the budget.
  const now = cfg.now ?? (() => performance.now());
  const deadline = now() + (cfg.deadlineMs ?? TOTAL_DEADLINE_MS);
  return async <T>(url: string): Promise<T> => {
    const left = deadline - now();
    if (left <= 0) throw new Error(`GitHub: понад ${Math.round((cfg.deadlineMs ?? TOTAL_DEADLINE_MS) / 1000)} с`);
    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json',
        'User-Agent': 'warsaw-beer-bot-status', 'X-GitHub-Api-Version': '2022-11-28',
      },
      // AbortSignal.timeout takes whole milliseconds only (a fraction throws ERR_OUT_OF_RANGE), and
      // performance.now() is fractional.
      signal: AbortSignal.timeout(Math.ceil(Math.min(cfg.timeoutMs ?? 30_000, left))),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };
}
