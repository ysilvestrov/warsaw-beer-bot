import type { DB } from '../storage/db';
import type { AgentsInputs, Avail, DeployFacts, FactoryGithub, FestInputs, StatusInputs } from '../domain/status/types';
import type { AgentId } from '../domain/agents';
import type { AgentCounts } from '../domain/agent-activity';
import { warsawDayStartUtc } from '../domain/warsaw-time';
import { countAgentRuns } from '../storage/agent_runs';
import { collectStatus } from '../storage/stats';
import { getJobState } from '../storage/job_state';
import { NOTICE_PREFIX } from './fest-notice';
import { summarizeSince } from '../storage/bug_reports';
import { handlerFailuresSince } from '../storage/handler_failures';
import { listStatusSnapshots } from '../storage/status_snapshots';
import { festSessions, recentOrNextFests, STATUS_AFTER_FEST_MS } from '../storage/fests';
import { parseIsoInstant, shiftDate } from '../domain/status/helpers';
import { STATUS_RULES } from '../domain/status/rules';
import { MENU_INTERVAL_RUN_UP_MS } from '../domain/fest/schedule';
import { readTestDiagnostics } from './test-diagnostics';
import { CANARY_STATE_KEY } from './enrich-orphans';
import { TRIAGE_LAST_RESULT_KEY, TRIAGE_LAST_RUN_KEY } from './orphan-triage';
import { SEVERITY_LAST_RESULT_KEY, SEVERITY_LAST_RUN_KEY } from './orphan-severity';
import { UNLOCK_LAST_RESULT_KEY, UNLOCK_LAST_RUN_KEY } from './unlock-fixed-orphans';
import { readHostPatch } from './host-patch';
import { readHostUpstream } from './host-upstream';
import { BUG_REPORT_PAUSED_KEY } from './bug-report-worker';
import { FEST_MENU_LAST_KEY } from './fest-poll';
import { KEEPALIVE_EVERY_MS, KEEPALIVE_LAST_KEY } from './fest-friend-feed';

export interface StatusInputOptions {
  /** Which fest eyes are configured (#885): MCP needs FEST_MCP_URL, the server eye the session cookie. */
  festEyes?: { mcp: boolean; server: boolean };
  repo?: string;
  testDiagnosticsPath?: string;
  testDiagnosticsUid?: number;
  hostPatchPath?: string;
  hostPatchUid?: number;
  /** The agents' GitHub records for the previous Warsaw day, read before the report (it is async). */
  agentsGithub?: Avail<Record<AgentId, AgentCounts>>;
  /** Open orphan issues and the owner's queue, read from GitHub before the report (it is async). */
  factoryGithub?: FactoryGithub;
  /** Production against main, read from GitHub before the report (it is async). */
  deploy?: DeployFacts;
}

/** The previous Warsaw calendar day as a UTC [from, to), DST included. */
export function previousWarsawDay(now: Date): { from: string; to: string } {
  const to = warsawDayStartUtc(now);
  return { from: warsawDayStartUtc(new Date(Date.parse(to) - 1)), to };
}

function readAgents(db: DB, now: Date, github: StatusInputOptions['agentsGithub']): AgentsInputs {
  const { from, to } = previousWarsawDay(now);
  let runs: AgentsInputs['runs'];
  try {
    runs = { ok: true, value: countAgentRuns(db, from, to) };
  } catch {
    runs = { ok: false, reason: 'таблицю прогонів не прочитано' };
  }
  return { runs, github: github ?? { ok: false, reason: 'GitHub не налаштовано' } };
}

/** The factory's GitHub numbers as «нема даних» for one reason. */
export function unreadFactory(reason: string): FactoryGithub {
  return { openIssues: { ok: false, reason }, waiting: { ok: false, reason } };
}

/** Every part of the deploy state as «нема даних» for one reason. */
export function unreadDeploy(reason: string): DeployFacts {
  const none = { ok: false as const, reason };
  return { main: none, lag: none, advisory: none };
}

const parse = (raw: string | null): unknown => {
  if (raw === null) return null;
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
};

// Clock skew a stored timestamp may have against `now` before it counts as "from the future".
const FUTURE_SKEW_MS = 60_000;
const validPast = (iso: unknown, now: Date): boolean => {
  if (typeof iso !== 'string') return false;
  const t = parseIsoInstant(iso);
  return Number.isFinite(t) && t <= now.getTime() + FUTURE_SKEW_MS;
};

function readCanary(db: DB, now: Date): Avail<{ ok: boolean; at: string } | null> {
  const raw = getJobState(db, CANARY_STATE_KEY);
  if (raw === null) return { ok: true, value: null };
  const p = parse(raw) as { ok?: unknown; at?: unknown } | null | undefined;
  return p && typeof p.ok === 'boolean' && typeof p.at === 'string' && validPast(p.at, now)
    ? { ok: true, value: { ok: p.ok, at: p.at } }
    : { ok: false, reason: 'стан канарки пошкоджено' };
}

function readTriage(db: DB, dateKey: string): StatusInputs['triage'] {
  const ranToday = getJobState(db, TRIAGE_LAST_RUN_KEY) === dateKey;
  const raw = getJobState(db, TRIAGE_LAST_RESULT_KEY);
  // Triage publishes its result before closing the day, so "ran today" with no result is a contradiction.
  if (raw === null) return ranToday ? { ranToday, line: null, saturated: null, unreadable: true } : { ranToday, line: null, saturated: null };
  const p = parse(raw);
  // A result that cannot be read might be today's and might carry saturation: say so, not "nothing".
  if (p === null || p === undefined || typeof p !== 'object' || Array.isArray(p)) {
    return { ranToday, line: null, saturated: null, unreadable: true };
  }
  const r = p as { date?: unknown; line?: unknown; saturated?: unknown };
  // A payload of another date is yesterday's news — unless triage says it ran today, in which
  // case today's result should be here and a missing/mismatched date means it cannot be read.
  if (r.date !== dateKey) {
    return ranToday ? { ranToday, line: null, saturated: null, unreadable: true } : { ranToday, line: null, saturated: null };
  }
  // `saturated` absent/null is legitimate: a payload written before #431 has no such key.
  const saturatedOk = r.saturated === undefined || r.saturated === null || typeof r.saturated === 'string';
  if (typeof r.line !== 'string' || !saturatedOk) return { ranToday, line: null, saturated: null, unreadable: true };
  return { ranToday, line: r.line, saturated: typeof r.saturated === 'string' ? r.saturated : null };
}

function readSeverity(db: DB, dateKey: string): StatusInputs['severity'] {
  const ranToday = getJobState(db, SEVERITY_LAST_RUN_KEY) === dateKey;
  const p = parse(getJobState(db, SEVERITY_LAST_RESULT_KEY));
  if (p === null || p === undefined || typeof p !== 'object') return { ranToday, line: null, error: null };
  const r = p as { date?: unknown; changed?: unknown; owners?: unknown; error?: unknown };
  if (r.date !== dateKey || !Number.isInteger(r.changed) || !Number.isInteger(r.owners)) return { ranToday, line: null, error: null };
  return { ranToday, line: `severity: ${r.changed} змінено, ${r.owners} твоїх`, error: typeof r.error === 'string' ? r.error : null };
}

const validId = (n: unknown): boolean => Number.isSafeInteger(n) && Number(n) > 0;

// `withheld: null` means today's result exists but cannot be trusted; it must not read as zero
// withheld rows. No result, or a result of another date, is simply nothing to report today.
function readUnlock(db: DB, dateKey: string): StatusInputs['unlock'] {
  const ranToday = getJobState(db, UNLOCK_LAST_RUN_KEY) === dateKey;
  const p = parse(getJobState(db, UNLOCK_LAST_RESULT_KEY));
  if (p === null) return { ranToday, withheld: [] };
  if (p === undefined || typeof p !== 'object' || Array.isArray(p)) return { ranToday, withheld: null };
  const r = p as { date?: unknown; withheld?: unknown };
  if (r.date !== dateKey) return { ranToday, withheld: [] };
  if (!Array.isArray(r.withheld)) return { ranToday, withheld: null };
  const rows = r.withheld as ({ beerId?: unknown; issueNumber?: unknown } | null)[];
  // All-or-nothing, as the old digest did: one malformed row means the result is not trustworthy.
  if (!rows.every((x) => x && validId(x.beerId) && validId(x.issueNumber))) return { ranToday, withheld: null };
  return { ranToday, withheld: rows.map((x) => ({ beerId: Number(x!.beerId), issueNumber: Number(x!.issueNumber) })) };
}

// A pause marker that exists but cannot be read is not "not paused": the worker may be stopped.
function readPaused(db: DB, now: Date): { paused: { since: string; status: number } | null; pausedUnreadable: boolean } {
  const raw = getJobState(db, BUG_REPORT_PAUSED_KEY);
  if (raw === null) return { paused: null, pausedUnreadable: false };
  const p = parse(raw) as { since?: unknown; status?: unknown } | null | undefined;
  return p && typeof p === 'object' && typeof p.since === 'string' && validPast(p.since, now) && typeof p.status === 'number'
    ? { paused: { since: p.since, status: p.status }, pausedUnreadable: false }
    : { paused: null, pausedUnreadable: true };
}

function readFest(db: DB, now: Date, eyes: { mcp: boolean; server: boolean }): FestInputs | null {
  const t = now.getTime();
  const isOn = (s: { start_at: string; end_at: string }) => Date.parse(s.start_at) <= t && t <= Date.parse(s.end_at);
  // A fest in session wins over one that ended within the day or is still ahead.
  const fests = recentOrNextFests(db, now);
  const fest = fests.find((f) => festSessions(db, f.id).some(isOn)) ?? fests[0];
  if (!fest) return null;
  const sessions = festSessions(db, fest.id);
  const on = sessions.find(isOn);
  const last = [...sessions].reverse().find((s) => Date.parse(s.end_at) < t && t - Date.parse(s.end_at) <= STATUS_AFTER_FEST_MS);
  const judged = on ? { from: on.start_at, to: now.toISOString() } : last ? { from: last.start_at, to: last.end_at } : null;
  const spansOf = (eye: string) => (judged === null ? [] : db.prepare(
    `SELECT from_at, to_at FROM fest_coverage WHERE venue_id = ? AND eye = ? AND to_at >= ? AND from_at <= ? ORDER BY from_at`,
  ).all(fest.menu_venue_id, eye, judged.from, judged.to) as { from_at: string; to_at: string }[]);
  const laptop = spansOf('laptop');
  // The laptop is a person's choice: it counts once it covered any fest venue in this session, so a
  // laptop that reads the others but not the main venue is reported, not taken for switched off.
  const laptopOn = laptop.length > 0 || (judged !== null && db.prepare(
    `SELECT 1 FROM fest_coverage c JOIN fest_venues v ON v.venue_id = c.venue_id
      WHERE v.fest_id = ? AND c.eye = 'laptop' AND c.to_at >= ? AND c.from_at <= ? LIMIT 1`,
  ).get(fest.id, judged.from, judged.to) !== undefined);
  const notices = judged === null ? [] : (db.prepare(
    `SELECT substr(key, ?) AS key, value AS at FROM job_state
      WHERE substr(key, 1, ?) = ? AND value >= ? AND value <= ? ORDER BY value, key`,
  ).all(NOTICE_PREFIX.length + 1, NOTICE_PREFIX.length, NOTICE_PREFIX, judged.from, judged.to) as { key: string; at: string }[]);
  return {
    menuLastAt: getJobState(db, FEST_MENU_LAST_KEY),
    menuCycleMs: MENU_INTERVAL_RUN_UP_MS,
    keepaliveLastAt: getJobState(db, KEEPALIVE_LAST_KEY),
    keepaliveCycleMs: KEEPALIVE_EVERY_MS,
    over: sessions.every((s) => Date.parse(s.end_at) < t),
    session: judged === null ? null : {
      ...judged,
      eyes: {
        mcp_venue: { enabled: eyes.mcp, spans: spansOf('mcp_venue') },
        server: { enabled: eyes.server, spans: spansOf('server') },
        laptop: { enabled: laptopOn, spans: laptop },
      },
      notices,
    },
  };
}

// #469: the reader's kinds as report text; "stale" is the spec's wording for a silent collector.
function readHostPatchInput(now: Date, opts: StatusInputOptions): StatusInputs['hostPatch'] {
  const r = readHostPatch(now, opts.hostPatchPath, opts.hostPatchUid);
  if (r.kind === 'ok') return { ok: true, value: r.facts };
  return { ok: false, reason: r.kind === 'stale' ? 'збирач патчів мовчить' : 'підсумок патчів хоста недоступний' };
}

// #836: a table that cannot be read colours «Канали» yellow instead of taking the report down.
function readHandlerFailures(db: DB, now: Date): StatusInputs['handlerFailures'] {
  try {
    return { ok: true, value: handlerFailuresSince(db, new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(), now.toISOString()) };
  } catch {
    return { ok: false, reason: 'таблицю збоїв не прочитано' };
  }
}

// The only place the morning report reads the DB, job_state and files. Every source that can be
// missing comes back as a value the evaluators can colour, never as an exception.
export function collectStatusInputs(db: DB, now: Date, dateKey: string, opts: StatusInputOptions): StatusInputs {
  // #902: read the collectors' summaries before the DB queries. They take ~1.3 s, and a summary
  // published meanwhile is stamped after `now` — a "future" timestamp, i.e. unavailable data.
  const diag = readTestDiagnostics(now, opts.testDiagnosticsPath, opts.testDiagnosticsUid);
  const hostPatch = readHostPatchInput(now, opts);
  const metrics = collectStatus(db, now);
  const factory = opts.factoryGithub ?? unreadFactory('GitHub не налаштовано');
  const historyDays = 2 * STATUS_RULES.historyDays - 1; // flows compare d-13..d-7 with d-6..today
  return {
    now,
    dateKey,
    metrics: {
      ...metrics,
      diskBytesAvailable: diag.kind === 'ok' ? diag.bytesAvailable : null,
      inodesFree: diag.kind === 'ok' ? diag.inodesFree : null,
      openTriageIssues: factory.openIssues.ok ? factory.openIssues.value : null,
    },
    history: listStatusSnapshots(db, shiftDate(dateKey, -historyDays), dateKey),
    canary: readCanary(db, now),
    algoliaOpenUntil: getJobState(db, 'untappd_circuit_open_until'),
    profileOpenUntil: getJobState(db, 'untappd_profile_http_open_until'),
    triage: readTriage(db, dateKey),
    severity: readSeverity(db, dateKey),
    unlock: readUnlock(db, dateKey),
    handlerFailures: readHandlerFailures(db, now),
    bugReports: opts.repo
      ? { summary: summarizeSince(db, new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()), ...readPaused(db, now) }
      : null,
    disk: diag.kind === 'ok'
      ? { ok: true, value: { bytesAvailable: diag.bytesAvailable, inodesFree: diag.inodesFree, pendingRuns: diag.pendingRuns } }
      : { ok: false, reason: diag.kind === 'stale' ? 'дані монітора застарілі' : 'дані монітора недоступні' },
    hostPatch,
    upstream: readHostUpstream(db, now),
    runtimeNode: process.versions.node,
    fest: readFest(db, now, opts.festEyes ?? { mcp: false, server: false }),
    agents: readAgents(db, now, opts.agentsGithub),
    factory,
    deploy: opts.deploy ?? unreadDeploy('не підключено'),
  };
}
