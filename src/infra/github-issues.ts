import type { OpenIssue } from '../domain/triage-analysis';
import type { BugReportGithub, IssueCandidate, IssueDetail } from '../domain/bug-report-types';
import type { LabelEvent } from '../domain/orphan-severity';
import { HttpStatusError } from '../domain/transient-error';

export interface GithubIssuesClient {
  listOpenIssues(label: string): Promise<OpenIssue[]>;
  createIssue(i: { title: string; body: string; labels: string[] }): Promise<number>;
  commentOnIssue(issueNumber: number, body: string): Promise<void>;
  // #431: additive label mutation only. GitHub also offers PUT .../labels, which
  // REPLACES the whole set — that would silently erase labels a human applied
  // (priority/tier-2, extension-bug) every time the triage job reconciled.
  addLabel(issueNumber: number, label: string): Promise<void>;
  removeLabel(issueNumber: number, label: string): Promise<void>;
  /** Every `labeled` event of the issue, oldest first. */
  listLabelEvents(issueNumber: number): Promise<LabelEvent[]>;
  // #509: PATCH with ONLY `body`. The issues endpoint replaces every field it is given, so
  // sending title or labels here would overwrite whatever a human has since set — the same
  // hazard the addLabel/removeLabel comment above describes for PUT .../labels.
  setIssueBody(issueNumber: number, body: string): Promise<void>;
}

// Minimal GitHub REST client (plain fetch).
// The triage and severity jobs file at most a few dozen requests per day, so no rate-limit
// handling — a failure surfaces in the digest and is retried.

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_PASSES = 5;
export function createGithubIssuesClient(cfg: {
  token: string;
  repo: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): GithubIssuesClient & BugReportGithub {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const base = `https://api.github.com/repos/${cfg.repo}`;
  const headers = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'warsaw-beer-bot-triage',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function call<T>(url: string, init?: RequestInit): Promise<T> {
    // NOTE: `headers` wins over `init` here — callers must not pass init.headers.
    // The bug-report worker holds a re-entrancy flag for the whole run, so one hung request
    // would stop every later run; the abort surfaces as a transient TimeoutError.
    const res = await fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000) });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Typed so the caller (orphan-triage) can tell a retriable 5xx from a
      // permanent 4xx without parsing this message. Text is unchanged: it goes
      // into the daily digest.
      throw new HttpStatusError(
        `GitHub ${init?.method ?? 'GET'} ${url}: ${res.status}${text ? ` ${text.slice(0, 300)}` : ''}`,
        res.status,
      );
    }
    return res.json() as Promise<T>;
  }

  // Every page, or an error: a truncated list reads as "these do not exist".
  async function callAllPages<T>(url: string): Promise<T[]> {
    const query = url.includes('?') ? '&' : '?';
    const all: T[] = [];
    for (let page = 1; ; page += 1) {
      const items = await call<T[]>(`${url}${query}per_page=${PAGE_SIZE}&page=${page}`);
      if (page > MAX_PAGES && items.length > 0) throw new Error(`GitHub GET ${url}: more than ${MAX_PAGES} pages`);
      all.push(...items);
      if (items.length < PAGE_SIZE) return all;
    }
  }

  return {
    async listOpenIssues(label) {
      type Raw = {
        number: number; title: string; body: string | null;
        labels: { name: string }[]; created_at: string; pull_request?: unknown;
      };
      let byNumber = new Map<number, Raw>();
      // An issue opened between two requests shifts the pages, and one number comes twice; one closed
      // shifts them the other way, and an open issue is on neither page. So a list of several pages is
      // read again until two passes name the same issues; the answer is the last pass alone, so an issue
      // closed meanwhile does not stay in it.
      for (let pass = 1; ; pass += 1) {
        const raw = await callAllPages<Raw>(`${base}/issues?state=open&labels=${encodeURIComponent(label)}`);
        const before = byNumber;
        byNumber = new Map(raw.filter((r) => !r.pull_request).map((r) => [r.number, r]));
        const same = byNumber.size === before.size && [...byNumber.keys()].every((n) => before.has(n));
        if (raw.length < PAGE_SIZE || (pass > 1 && same)) break;
        if (pass === MAX_PASSES) throw new Error(`GitHub: the open "${label}" issues kept changing for ${MAX_PASSES} reads`);
      }
      return [...byNumber.values()].map((r) => ({
        number: r.number,
        title: r.title,
        body: r.body ?? '',
        labels: r.labels.map((l) => l.name),
        // #408 saturation counts rows attached AFTER the issue existed, so the guard
        // needs the creation instant — an issue born from a split legitimately starts
        // life carrying a large enumerated cohort.
        createdAt: r.created_at,
      }));
    },
    async listIssuesByLabels(labels) {
      type Raw = {
        number: number; title: string; state: IssueCandidate['state'];
        labels: { name: string }[]; created_at: string; closed_at: string | null;
        pull_request?: unknown;
      };
      const byNumber = new Map<number, IssueCandidate>();
      for (const label of labels) {
        let page = 1;
        let raw: Raw[];
        do {
          raw = await call<Raw[]>(
            `${base}/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`,
          );
          for (const issue of raw) {
            if (issue.pull_request) continue;
            byNumber.set(issue.number, {
              number: issue.number, title: issue.title, state: issue.state,
              labels: issue.labels.map((item) => item.name), createdAt: issue.created_at,
              closedAt: issue.closed_at,
            });
          }
          page += 1;
        } while (raw.length === 100);
      }
      return [...byNumber.values()].sort((a, b) => b.number - a.number);
    },
    async getIssueWithComments(issueNumber, lastComments) {
      type RawIssue = {
        number: number; title: string; body: string | null;
        state: IssueDetail['state']; state_reason: IssueDetail['stateReason'];
        labels: { name: string }[]; created_at: string; closed_at: string | null;
        comments: number;
      };
      type RawComment = { body: string | null; created_at: string };
      const issue = await call<RawIssue>(`${base}/issues/${issueNumber}`);
      const comments: RawComment[] = [];
      if (lastComments > 0 && issue.comments > 0) {
        const firstPage = Math.max(1, Math.floor((issue.comments - lastComments) / 100) + 1);
        const lastPage = Math.ceil(issue.comments / 100);
        for (let page = firstPage; page <= lastPage; page += 1) {
          comments.push(...await call<RawComment[]>(
            `${base}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
          ));
        }
      }
      return {
        number: issue.number, title: issue.title, state: issue.state,
        labels: issue.labels.map((label) => label.name),
        createdAt: issue.created_at, closedAt: issue.closed_at,
        body: issue.body ?? '', stateReason: issue.state_reason,
        comments: lastComments > 0 ? comments.slice(-lastComments).map((comment) => ({
          body: comment.body ?? '', createdAt: comment.created_at,
        })) : [],
      };
    },
    async createIssue(i) {
      const r = await call<{ number: number }>(`${base}/issues`, {
        method: 'POST',
        body: JSON.stringify(i),
      });
      return r.number;
    },
    async commentOnIssue(issueNumber, body) {
      await call(`${base}/issues/${issueNumber}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body }),
      });
    },
    async addLabel(issueNumber, label) {
      await call(`${base}/issues/${issueNumber}/labels`, {
        method: 'POST',
        body: JSON.stringify({ labels: [label] }),
      });
    },
    async removeLabel(issueNumber, label) {
      // 404 when the label is already gone. The caller only removes a label it just
      // read as present, and reconciliation is per-issue try/catch, so a lost race
      // logs and self-corrects on the next run.
      await call(`${base}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`, {
        method: 'DELETE',
      });
    },
    async listLabelEvents(issueNumber) {
      type Raw = {
        id: number; event: string; created_at: string; actor: { login: string } | null;
        label?: { name: string }; performed_via_github_app?: { slug: string } | null;
      };
      const raw = await callAllPages<Raw>(`${base}/issues/${issueNumber}/events`);
      return raw.flatMap((e) => (e.event === 'labeled' && e.label !== undefined ? [{
        id: e.id, label: e.label.name, at: e.created_at,
        actor: e.actor?.login ?? null, app: e.performed_via_github_app?.slug ?? null,
      }] : []));
    },
    async setIssueBody(issueNumber, body) {
      await call(`${base}/issues/${issueNumber}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      });
    },
  };
}
