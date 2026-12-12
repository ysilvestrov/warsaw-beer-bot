import { AGENT_IDS, type AgentId } from '../domain/agents';
import {
  classifyPull, closingComment, recordAgent, zeroCounts,
  type AgentCounts, type PrKind, type RawComment, type RawPull, type RawRecord,
} from '../domain/agent-activity';
import type { Avail } from '../domain/status/types';

// What each agent left on GitHub in [from, to) (spec 2026-12-12-agent-daily-metrics-design.md,
// «Читач GitHub»): PRs it opened, by kind, and issues it closed, by its own closing comment. Read
// once a day for the status: 2 + N requests (N = Claude PR candidates), more pages only past 100.

const PAGE = 100;
// A runaway listing (a broken `Link`, a flood of comments) ends as «нема даних», never as a hang.
const MAX_PAGES = 20;
const KIND_FIELD: Record<PrKind, keyof AgentCounts> = { spec: 'specs', decision: 'decisions', pr: 'prs' };

export interface AgentActivityConfig {
  token: string;
  repo: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function readAgentActivity(
  cfg: AgentActivityConfig, from: string, to: string,
): Promise<Avail<Record<AgentId, AgentCounts>>> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const base = `https://api.github.com/repos/${cfg.repo}`;
  const owner = cfg.repo.split('/')[0];
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const inWindow = (iso: string): boolean => {
    const t = Date.parse(iso);
    return t >= fromMs && t < toMs;
  };
  const get = async <T>(url: string): Promise<T> => {
    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json',
        'User-Agent': 'warsaw-beer-bot-status', 'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };

  try {
    const counts = zeroCounts();

    // Newest first: stop at the first PR created before the window.
    let pastWindow = false;
    for (let page = 1; !pastWindow; page += 1) {
      if (page > MAX_PAGES) throw new Error(`PR понад ${MAX_PAGES} сторінок`);
      const pulls = await get<RawPull[]>(`${base}/pulls?state=all&sort=created&direction=desc&per_page=${PAGE}&page=${page}`);
      for (const pr of pulls) {
        const t = Date.parse(pr.created_at);
        if (t < fromMs) { pastWindow = true; break; }
        if (t >= toMs) continue;
        const found = classifyPull(pr, cfg.repo);
        if (found === null) continue;
        if (found.needsRecordCheck) {
          // The pull object carries no app marker; the issue object of the same number does.
          const rec = await get<RawRecord>(`${base}/issues/${pr.number}`);
          if (recordAgent(rec, owner) !== found.agent) continue;
        }
        counts[found.agent][KIND_FIELD[found.kind]] += 1;
      }
      if (pulls.length < PAGE) pastWindow = true;
    }

    // `since` filters by updated_at, so an older comment edited inside the window comes back too:
    // the window is checked on created_at here. GitHub documents `since` as "updated after", so it
    // asks from a second earlier: a comment made exactly at `from` must reach the local check.
    const since = new Date(fromMs - 1000).toISOString();
    const closed = Object.fromEntries(AGENT_IDS.map((a) => [a, new Set<number>()])) as Record<AgentId, Set<number>>;
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES) throw new Error(`коментарі понад ${MAX_PAGES} сторінок`);
      const comments = await get<RawComment[]>(
        `${base}/issues/comments?since=${encodeURIComponent(since)}&per_page=${PAGE}&page=${page}`,
      );
      for (const c of comments) {
        if (!inWindow(c.created_at)) continue;
        const found = closingComment(c, owner);
        if (found !== null) closed[found.agent].add(found.issue);
      }
      if (comments.length < PAGE) break;
    }
    for (const a of AGENT_IDS) counts[a].closed = closed[a].size;
    return { ok: true, value: counts };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: reason.slice(0, 120) };
  }
}
