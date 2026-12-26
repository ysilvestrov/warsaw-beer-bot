import type { FactoryGithub } from '../domain/status/types';
import { createGithubGet, type GithubReadConfig } from '../infra/github-get';
import { TRIAGE_LABEL } from './orphan-triage';

// The factory's queue on GitHub for the daily status (spec 2026-12-26-factory-outcome-status-design.md):
// open orphan issues, and those that wait for the owner with the moment they began to. A read of its
// own, beside agent-activity: slow events here must not take time from the agents' numbers.

const PAGE = 100;
const MAX_PAGES = 20;
export const NEEDS_HUMAN_LABEL = 'agent:needs-human';

interface RawIssue { number: number; labels: { name: string }[]; pull_request?: unknown }
interface RawEvent { event: string; created_at: string; label?: { name: string } }

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 120);

export async function readFactoryActivity(cfg: GithubReadConfig): Promise<FactoryGithub> {
  const get = createGithubGet(cfg);
  const base = `https://api.github.com/repos/${cfg.repo}`;
  const all = async <T>(url: string): Promise<T[]> => {
    const items: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const got = await get<T[]>(`${url}per_page=${PAGE}&page=${page}`);
      items.push(...got);
      if (got.length < PAGE) return items;
    }
    throw new Error(`понад ${MAX_PAGES} сторінок`);
  };

  let issues: RawIssue[];
  try {
    const raw = await all<RawIssue>(`${base}/issues?state=open&labels=${encodeURIComponent(TRIAGE_LABEL)}&`);
    // An issue opened during the walk shifts the pages, and one number comes twice.
    issues = [...new Map(raw.filter((i) => !i.pull_request).map((i) => [i.number, i])).values()];
  } catch (err) {
    const unread = { ok: false as const, reason: reasonOf(err) };
    return { openIssues: unread, waiting: unread };
  }

  const openIssues = { ok: true as const, value: issues.length };
  try {
    const waiting: { issue: number; since: string }[] = [];
    for (const i of issues.filter((x) => x.labels.some((l) => l.name === NEEDS_HUMAN_LABEL))) {
      const events = await all<RawEvent>(`${base}/issues/${i.number}/events?`);
      const times = events
        .filter((e) => e.event === 'labeled' && e.label?.name === NEEDS_HUMAN_LABEL)
        .map((e) => Date.parse(e.created_at));
      const last = Math.max(...times);
      if (!Number.isFinite(last)) throw new Error(`#${i.number}: немає часу мітки ${NEEDS_HUMAN_LABEL}`);
      waiting.push({ issue: i.number, since: new Date(last).toISOString() });
    }
    return { openIssues, waiting: { ok: true, value: waiting } };
  } catch (err) {
    return { openIssues, waiting: { ok: false, reason: reasonOf(err) } };
  }
}
