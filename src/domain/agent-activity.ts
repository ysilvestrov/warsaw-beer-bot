import { AGENT_IDS, type AgentId } from './agents';

// Recognising the agents' own records on GitHub (spec 2026-12-12-agent-daily-metrics-design.md,
// «Читач GitHub»). Pure: the reader in jobs/agent-activity.ts fetches, these decide.

export interface AgentCounts { specs: number; prs: number; decisions: number; closed: number }
export type PrKind = 'spec' | 'decision' | 'pr';

export const zeroCounts = (): Record<AgentId, AgentCounts> =>
  Object.fromEntries(AGENT_IDS.map((a) => [a, { specs: 0, prs: 0, decisions: 0, closed: 0 }])) as Record<AgentId, AgentCounts>;

/** The GitHub App login AGY writes as, and its app slug. */
export const AGY_LOGIN = 'wbb-triage-fixer[bot]';
export const AGY_APP = 'wbb-triage-fixer';
/** The app marker GitHub puts on every cloud Claude session's records on the owner's account. */
export const CLAUDE_APP = 'claude';

export const CLOSING_HEADER = '**triage-fixer: закриття**';

// The agent branch pattern of docs/agent/triage-fixer.md (Терміни, «гілка агента»), after the
// `<agent>/issue-<N>-` prefix: a decision branch, a spec branch, or a fix slug whose first word is
// neither `spec` nor `decision` — each with its attempt suffix.
const BRANCH_RE = /^(claude|agy)\/issue-([1-9][0-9]{0,8})-(decision(?:-(?:[2-9]|[1-9][0-9]))?|(?:spec|[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*){1,3})(?:-[23])?)$/;
const SPEC_RE = /^spec(?:-[23])?$/;
const DECISION_RE = /^decision(?:-(?:[2-9]|[1-9][0-9]))?$/;
// The weekly pack of decisions (docs/agent/triage-fixer.md, section 10в): Claude's only, named by its date, no issue.
const PACK_RE = /^claude\/decisions-([0-9]{4}-[0-9]{2}-[0-9]{2})$/;
const FORBIDDEN_FIRST_WORD_RE = /^(?:spec|decision)-/;

const isCalendarDate = (day: string): boolean => {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day;
};

/**
 * An agent branch: whose, for which issue (null for a weekly pack), what kind of PR — by the whole part
 * after `issue-<N>-` — and the line its PR's body must start with.
 */
export function agentBranch(ref: string): { agent: AgentId; issue: number | null; kind: PrKind; firstLine: string } | null {
  const pack = PACK_RE.exec(ref);
  if (pack !== null) {
    return isCalendarDate(pack[1])
      ? { agent: 'claude', issue: null, kind: 'decision', firstLine: `triage-fixer: тижневі рішення ${pack[1]}` }
      : null;
  }
  const m = BRANCH_RE.exec(ref);
  if (m === null) return null;
  const rest = m[3];
  const kind: PrKind = SPEC_RE.test(rest) ? 'spec' : DECISION_RE.test(rest) ? 'decision' : 'pr';
  // A fix slug may not start with `spec` or `decision`: `spec-foo` is no agent branch at all.
  if (kind === 'pr' && FORBIDDEN_FIRST_WORD_RE.test(rest)) return null;
  return { agent: m[1] as AgentId, issue: Number(m[2]), kind, firstLine: `triage-fixer: PR агента для issue #${m[2]}` };
}

export interface RawPull {
  number: number;
  created_at: string;
  head: { ref: string; repo: { full_name: string } | null };
  user: { login: string } | null;
  body: string | null;
}

export interface RawRecord {
  user: { login: string } | null;
  author_association: string;
  performed_via_github_app: { slug: string } | null;
}

export interface RawComment extends RawRecord {
  created_at: string;
  issue_url: string;
  body: string | null;
}

const firstLine = (body: string | null): string => (body ?? '').split('\n')[0].replace(/\r$/, '');
// GitHub logins and repository names are case-insensitive; GITHUB_REPO may be typed in any case.
const same = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * A pull that is an agent PR as far as the pull object can tell: an agent branch in this repository,
 * the agent's first body line naming the branch's issue or the pack's date, and the author that agent writes as. For
 * Claude the author is the owner, so the app marker still has to be read from `issues/<n>`
 * (`needsRecordCheck`); AGY's bot login cannot be taken by a person.
 */
export function classifyPull(pr: RawPull, repo: string): { agent: AgentId; kind: PrKind; needsRecordCheck: boolean } | null {
  const branch = agentBranch(pr.head.ref);
  if (branch === null || !same(pr.head.repo?.full_name, repo)) return null;
  if (firstLine(pr.body) !== branch.firstLine) return null;
  const owner = repo.split('/')[0];
  if (branch.agent === 'agy') return pr.user?.login === AGY_LOGIN ? { agent: 'agy', kind: branch.kind, needsRecordCheck: false } : null;
  return same(pr.user?.login, owner) ? { agent: 'claude', kind: branch.kind, needsRecordCheck: true } : null;
}

/** Whose record this is: the owner through the `claude` app, or AGY's bot through its app; else null. */
export function recordAgent(rec: RawRecord, owner: string): AgentId | null {
  const app = rec.performed_via_github_app?.slug;
  if (same(rec.user?.login, owner) && rec.author_association === 'OWNER' && app === CLAUDE_APP) return 'claude';
  if (rec.user?.login === AGY_LOGIN && app === AGY_APP) return 'agy';
  return null;
}

/** An agent's closing comment: whose, and on which issue; else null. */
export function closingComment(c: RawComment, owner: string): { agent: AgentId; issue: number } | null {
  // The header is the whole first line, as the instruction's template writes it.
  if (firstLine(c.body) !== CLOSING_HEADER) return null;
  const agent = recordAgent(c, owner);
  const issue = Number(c.issue_url.split('/').pop());
  return agent === null || !Number.isInteger(issue) || issue < 1 ? null : { agent, issue };
}
