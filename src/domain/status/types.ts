import type { StatusMetrics } from '../../storage/stats';
import type { BugReportSummary } from '../bug-report-types';
import type { HandlerFailureGroup } from '../../storage/handler_failures';
import type { AgentId } from '../agents';
import type { AgentCounts } from '../agent-activity';

// Daily status traffic light (spec 2026-10-06-daily-status-traffic-light-design.md).
export type Colour = 'green' | 'yellow' | 'red';
export type SubsystemId = 'taps' | 'untappd' | 'orphans' | 'channels' | 'fest' | 'agents' | 'deploy' | 'infra';

export interface Evaluation {
  subsystem: SubsystemId;
  colour: Colour;
  reasons: string[]; // empty exactly when colour is green
}

// A source the report could not read is a value, not an exception: the evaluator turns it into
// 🟡 "нема даних: <reason>", so a 🟢 can only be produced from inputs that were actually read.
export type Avail<T> = { ok: true; value: T } | { ok: false; reason: string };

// What one day's snapshot stores. Disk fields are null when the monitor could not be read.
export interface SnapshotMetrics extends StatusMetrics {
  diskBytesAvailable: number | null;
  inodesFree: number | null;
  /** Open orphan issues; null when GitHub was not read, or in a snapshot older than the field. */
  openTriageIssues: number | null;
}

export interface SnapshotRecord {
  date: string; // Warsaw YYYY-MM-DD
  metrics: SnapshotMetrics;
}

// What the root host-patch collector reports (#469 stage 2). Times are unix seconds.
// rebootRequired null = no reboot pending; every other null = the collector could not read it.
export interface HostPatchFacts {
  timestamp: number;
  kernel: { running: string; newestInstalled: string } | null;
  rebootRequired: { since: number; packages: string[] } | null;
  livepatch: { state: 'applied' | 'nothing-to-apply' | 'unsupported-kernel' | 'unknown'; upgradeRequiredDate: string | null } | null;
  staleServices: { unit: string; since: number }[] | null;
  unattended: { lastRun: number | null; securityPending: number | null };
  packages: { nodejs: string | null; cloudflared: string | null; litestream: string | null };
}

export type HostPatchRead = { kind: 'ok'; facts: HostPatchFacts } | { kind: 'stale' } | { kind: 'unavailable' };

// Cycle lengths come from the fest jobs' own constants (filled in by the collector), so the
// evaluator never duplicates a schedule.
export type FestEye = 'mcp_venue' | 'server' | 'laptop';

export interface FestInputs {
  menuLastAt: string | null;
  menuCycleMs: number;
  keepaliveLastAt: string | null;
  keepaliveCycleMs: number;
  /** The fest's last session has ended: nothing reads its menu any more, so its age says nothing. */
  over: boolean;
  /**
   * The session judged (spec 2026-10-19-fest-status-eyes-design.md): the one on now, up to now, or the
   * last one that ended within a day; null when there is none. Each eye's own proven coverage of the
   * main venue within it, and whether the eye is on (from config; the laptop: covered anything here).
   */
  session: {
    from: string;
    to: string;
    eyes: Record<FestEye, { enabled: boolean; spans: { from_at: string; to_at: string }[] }>;
    /** Admin alerts held quiet during the session (fest-notice.ts): key and time of the last one. */
    notices: { key: string; at: string }[];
  } | null;
}

/** When something began: `atLeast` = the data read reaches no further back; null = could not be read. */
export type Onset = { at: string; atLeast: boolean } | null;
export type MainCi =
  | { state: 'green' }
  | { state: 'red'; since: Onset; jobs: string[] }
  | { state: 'checking'; previousRed: { since: Onset } | null }; // the head's own run has not finished
export type DeployLag =
  | { kind: 'none' }                    // nothing that ships differs between production and main
  | { kind: 'waiting'; since: Onset }
  | { kind: 'off-main'; sha: string };  // production runs a commit main does not have
// Three independent reads: one that failed must not hide what the others say.
export interface DeployFacts {
  main: Avail<MainCi>;
  lag: Avail<DeployLag>;
  advisory: Avail<number | null>;       // the open `prod-audit` issue
}

export interface StatusInputs {
  now: Date;
  dateKey: string;                 // Warsaw date of this report
  metrics: SnapshotMetrics;        // today
  history: SnapshotRecord[];       // earlier dates only (dateKey-13 .. dateKey-1), any subset
  canary: Avail<{ ok: boolean; at: string } | null>; // value null = the canary never ran
  algoliaOpenUntil: string | null;
  profileOpenUntil: string | null;
  /** `line` counts today's changes; `error` is why today's update did not finish. */
  severity: { ranToday: boolean; line: string | null; error: string | null };
  triage: { ranToday: boolean; line: string | null; saturated: string | null; unreadable?: boolean }; // unreadable = today's result exists but cannot be parsed
  unlock: { ranToday: boolean; withheld: { beerId: number; issueNumber: number }[] | null };  // null = today's result exists but is unreadable
  handlerFailures: Avail<HandlerFailureGroup[]>; // #836: last 24 h, most frequent first
  bugReports: { summary: BugReportSummary; paused: { since: string; status: number } | null; pausedUnreadable?: boolean } | null; // null = no repo configured
  disk: Avail<{ bytesAvailable: number; inodesFree: number; pendingRuns: number | null }>;
  hostPatch: Avail<HostPatchFacts>; // #469 stage 2: the root collector's summary
  upstream: HostUpstream;           // #469 stage 2: Node/litestream releases, fetched daily
  runtimeNode: string;             // process.versions.node of the bot (spec 2026-10-11 §10)
  fest: FestInputs | null;         // null = no current or upcoming fest
  agents: AgentsInputs;            // spec 2026-12-12-agent-daily-metrics: the previous Warsaw day
  factory: FactoryGithub;          // spec 2026-12-26-factory-outcome-status
  deploy: DeployFacts;             // spec 2026-12-23-daily-status-deploy-row
}

// The factory's queue on GitHub: one unreadable issue spoils only `waiting`.
export interface FactoryGithub {
  openIssues: Avail<number>;
  /** Issues with `agent:needs-human` and when the label was last put. */
  waiting: Avail<{ issue: number; since: string }[]>;
}

// What the agents did in the previous Warsaw day: runs from agent_runs, the rest from GitHub. The two
// sources fail separately, so each is its own Avail.
export interface AgentsInputs {
  runs: Avail<Record<AgentId, number>>;
  github: Avail<Record<AgentId, AgentCounts>>;
}

// Upstream facts the host is judged against (#469 stage 2), fetched daily by jobs/host-upstream.
// Each source is its own Avail: one failing fetch must not blank the others.
export interface HostUpstream {
  nodeSecurity: Avail<{ version: string; date: string } | null>; // null = the 24.x line has no security release
  nodeEnd: Avail<string>;                                       // YYYY-MM-DD
  litestream: Avail<{ version: string; publishedAt: string }>;  // publishedAt: ISO instant
}
