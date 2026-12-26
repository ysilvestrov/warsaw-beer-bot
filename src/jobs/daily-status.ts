import type pino from 'pino';
import type { DB } from '../storage/db';
import type { Env } from '../config/env';
import type { BugReportSummary } from '../domain/bug-report-types';
import type { StatusMetrics } from '../storage/stats';
import { getJobState, setJobState } from '../storage/job_state';
import { saveStatusSnapshot, pruneStatusSnapshots } from '../storage/status_snapshots';
import { pruneHandlerFailures } from '../storage/handler_failures';
import { pruneInstallLedger } from '../storage/install_prune';
import { REGISTRATIONS_PER_DAY } from '../storage/extension_installs';
import { ENRICH_RESULTS_PER_INSTALL_PER_DAY } from '../storage/install_usage';

// #923 §2.6: install ledgers (usage, registrations, misses) keep this many Warsaw days — the period the
// privacy policy promises; an install not seen for INSTALL_RETENTION_DAYS is deleted, its usage with it.
const INSTALL_LEDGER_RETENTION_DAYS = 90;
const INSTALL_RETENTION_DAYS = 180;
import { warsawDateAndHour } from '../domain/warsaw-time';
import { evaluateAll } from '../domain/status/evaluate';
import { computeTrends } from '../domain/status/trends';
import { renderStatusReport } from '../domain/status/render';
import { shiftDate } from '../domain/status/helpers';
import { STATUS_RULES } from '../domain/status/rules';
import { collectStatusInputs, previousWarsawDay, unreadDeploy, unreadFactory, type StatusInputOptions } from './status-inputs';
import { agentLines } from '../domain/status/agents';
import { factoryLines } from '../domain/status/factory';
import { TRACKED_AGENTS } from '../domain/status/rules';
import type { AgentId } from '../domain/agents';
import type { AgentCounts } from '../domain/agent-activity';
import type { Avail, DeployFacts, FactoryGithub } from '../domain/status/types';
import { pruneAgentRuns } from '../storage/agent_runs';
import { pruneOrphanExits } from '../storage/orphan_exits';
import { readAgentActivity } from './agent-activity';
import { readDeployState } from './deploy-state';
import { readFactoryActivity } from './factory-activity';

const group = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

export function buildBugReportLine(
  s: BugReportSummary, paused: { since: string; status: number } | null, repo: string,
): string | null {
  if (s.processed === 0 && s.queued === 0 && paused === null) return null;
  const lines: string[] = [];
  if (paused) {
    lines.push(`⚠️ скарги на паузі з ${paused.since.slice(0, 16).replace('T', ' ')} UTC: ключ відхилено (${paused.status})`);
  }
  lines.push(`скарги за добу: оброблено ${s.processed} (нових ${s.byVerdict.new}, відкритих дублікатів ${s.byVerdict.duplicate_open}, закритих дублікатів ${s.byVerdict.duplicate_closed}, не-баг ${s.byVerdict.not_a_bug}), у черзі ${s.queued}, потребують перевірки ${s.needsReview.length}, збоїв ${s.failed.length}`);
  for (const link of s.closedLinks) {
    lines.push(`  R-${link.reportId} → https://github.com/${repo}/issues/${link.issueNumber}`);
  }
  const review = [...s.needsReview, ...s.failed];
  if (review.length > 0) lines.push(`  перевірити: ${review.map((id) => `R-${id}`).join(', ')}`);
  return lines.join('\n');
}

// Formats a Date as "YYYY-MM-DD HH:mm" in Warsaw time. sv-SE yields the
// space-separated, 24h ISO-like form we want.
function warsawStamp(d: Date): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Warsaw',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d).replace(',', '');
}

export interface ShouldSendArgs {
  now: Date;
  lastSentDate: string | null;
  windowStartHour?: number;
  windowEndHour?: number;
}

// Pure decision: send the digest iff the current Warsaw hour is within
// [windowStartHour, windowEndHour) and we have not already sent for this
// Warsaw date. dateKey is the date to persist on a successful send.
export function shouldSendDailyStatus(args: ShouldSendArgs): { send: boolean; dateKey: string } {
  const { now, lastSentDate, windowStartHour = 9, windowEndHour = 12 } = args;
  const { date, hour } = warsawDateAndHour(now);
  const inWindow = hour >= windowStartHour && hour < windowEndHour;
  return { send: inWindow && lastSentDate !== date, dateKey: date };
}

export interface DailyStatusDeps {
  db: DB;
  log: pino.Logger;
  notifyAdmin?: (msg: string) => Promise<void>;
  now?: () => Date;
  repo?: string;
  testDiagnosticsPath?: string;
  testDiagnosticsUid?: number;
  hostPatchPath?: string;
  hostPatchUid?: number;
  /** Which fest eyes are configured, for the status to tell a dead eye from a switched-off one (#885). */
  festEyes?: { mcp: boolean; server: boolean };
  /** The agents' GitHub records in [from, to); absent without GITHUB_TOKEN (the status says so). */
  agentActivity?: (from: string, to: string) => Promise<Avail<Record<AgentId, AgentCounts>>>;
  /** Open orphan issues and the owner's queue; absent without GITHUB_TOKEN (the status says so). */
  factoryGithub?: () => Promise<FactoryGithub>;
  /** Production against main, from GitHub's public API. */
  deployState?: () => Promise<DeployFacts>;
}

// The env half of DailyStatusDeps (composition root). WBB_OPERATOR_UID, when set, is the owner the
// monitor reader trusts instead of resolving `id -u ysi` — there is no such account in a container.
export function dailyStatusEnvDeps(
  env: Pick<Env, 'GITHUB_REPO' | 'GITHUB_TOKEN' | 'WBB_OPERATOR_UID' | 'FEST_MCP_URL' | 'UNTAPPD_SESSION_COOKIE'>,
  deployedSha: string | null,
): Pick<DailyStatusDeps, 'repo' | 'testDiagnosticsUid' | 'festEyes' | 'agentActivity' | 'factoryGithub' | 'deployState'> {
  const token = env.GITHUB_TOKEN;
  return {
    repo: env.GITHUB_REPO, testDiagnosticsUid: env.WBB_OPERATOR_UID,
    festEyes: { mcp: Boolean(env.FEST_MCP_URL), server: Boolean(env.UNTAPPD_SESSION_COOKIE) },
    deployState: () => readDeployState({ repo: env.GITHUB_REPO, deployedSha }),
    ...(token ? {
      agentActivity: (from: string, to: string) => readAgentActivity({ token, repo: env.GITHUB_REPO }, from, to),
      factoryGithub: () => readFactoryActivity({ token, repo: env.GITHUB_REPO }),
    } : {}),
  };
}

const DAILY_STATUS_KEY = 'daily_status_last_sent';

// Stage 1 of the traffic light reads no event log yet, so an incident that ended before 09:00 is
// invisible; the report says so instead of letting 🟢 claim it (spec, "Claims and evidence").
export const EVENTS_FOOTER = 'події: ще не підключені — нічні інциденти, що вже минули, звіт поки не бачить';
// Stage 1 reads only the bug-report worker for Канали, so a 🟢 there must not claim those inputs (spec, "Claims and evidence").
export const NOT_MEASURED_FOOTER = 'не виміряно: помилки /match і MCP — ще не підключені (етап 2)';
const FALLBACK_SENT_KEY = 'daily_status_fallback_sent';
// Warsaw date a fallback was delivered in this process; covers a DB that cannot hold the marker.
let fallbackSentInProcess: string | null = null;
// Warsaw date whose report is being assembled or sent in this process (see dailyStatus).
let reportInFlight: string | null = null;
export function resetDailyStatusFallbackForTests(): void { fallbackSentInProcess = null; reportInFlight = null; }

function buildUserLines(m: StatusMetrics, bugReportLine: string | null): string[] {
  return [
    ...(m.extMatchRequests > 0
      ? [`розширення /match (вчора): ${group(m.extMatchRequests)} запитів · ${group(m.extMatchAnon)} анонім. · ${group(m.extMatchBeers)} пив`]
      : []),
    // #923 §2.6: the same "only when there was activity" convention as the neighbours.
    ...(m.installsActive > 0
      ? [`установки (вчора): ${group(m.installsActive)} активних · ${group(m.installRegistrations)} нових · ${group(m.installMisses)} промахів · ${group(m.installEnrichLinks)} лінків з enrich`]
      : []),
    ...(m.installRegistrations + m.installRegistrationsRejected + m.installsEnrichCapped > 0
      ? [`ліміти установок (вчора): ${group(m.installRegistrations)}/${group(REGISTRATIONS_PER_DAY)} реєстрацій · ${group(m.installRegistrationsRejected)} відмов · enrich: ${group(m.installsEnrichCapped)} установок уперлись у ${ENRICH_RESULTS_PER_INSTALL_PER_DAY}`]
      : []),
    ...(m.mcpMatchRequests > 0
      ? [`MCP /match (вчора): ${group(m.mcpMatchRequests)} запитів · ${group(m.mcpMatchBeers)} пив`]
      : []),
    ...(bugReportLine ? [bugReportLine] : []),
  ];
}

// Collect → evaluate → snapshot → render. The snapshot is written before anything is sent, so a
// failed delivery never costs a day of history; re-running the same day overwrites it.
export function buildDailyReport(db: DB, now: Date, dateKey: string, opts: StatusInputOptions): string {
  const inputs = collectStatusInputs(db, now, dateKey, opts);
  const evaluation = evaluateAll(inputs);
  saveStatusSnapshot(db, { date: dateKey, metrics: inputs.metrics, colours: evaluation.subsystems, createdAt: now.toISOString() });
  pruneStatusSnapshots(db, shiftDate(dateKey, -STATUS_RULES.snapshotRetentionDays));
  // When the table cannot be read at all, readHandlerFailures has already put «нема даних: збої
  // команд» into the report, and a prune failing on the same table must not turn that into «звіт
  // не зібрано». A prune that fails while the read succeeded is silent here: the cost is rows
  // older than 90 days staying until the next day's run.
  try {
    pruneHandlerFailures(db, `${shiftDate(dateKey, -STATUS_RULES.snapshotRetentionDays)}T00:00:00.000Z`);
  } catch { /* see above */ }
  // #923: install ledgers keep 90 days, an unseen install 180. Same silence as above on failure.
  try {
    pruneInstallLedger(db, {
      ledgerBefore: shiftDate(dateKey, -INSTALL_LEDGER_RETENTION_DAYS),
      installsBefore: shiftDate(dateKey, -INSTALL_RETENTION_DAYS),
    });
  } catch { /* the next day's run retries */ }
  // Agent runs keep as long as the snapshots. Same silence as above on failure.
  try {
    pruneAgentRuns(db, `${shiftDate(dateKey, -STATUS_RULES.snapshotRetentionDays)}T00:00:00.000Z`);
  } catch { /* the next day's run retries */ }
  try {
    pruneOrphanExits(db, `${shiftDate(dateKey, -STATUS_RULES.snapshotRetentionDays)}T00:00:00.000Z`);
  } catch { /* the next day's run retries */ }
  // The pause is a channel-health fact (🔴 Канали), so the users section shows activity only.
  const bugReportLine = opts.repo && inputs.bugReports
    ? buildBugReportLine(inputs.bugReports.summary, null, opts.repo)
    : null;
  return renderStatusReport({
    stamp: warsawStamp(now),
    overall: evaluation.overall,
    subsystems: evaluation.subsystems,
    footers: [...evaluation.footers, EVENTS_FOOTER, NOT_MEASURED_FOOTER],
    events: [[inputs.triage.line, inputs.severity.line].filter((l) => l !== null).join('; ')].filter((l) => l !== ''),
    agents: agentLines(inputs.agents, TRACKED_AGENTS),
    factory: factoryLines(inputs),
    users: buildUserLines(inputs.metrics, bugReportLine),
    trends: computeTrends(dateKey, inputs.metrics, inputs.history),
  });
}

// Daily admin health digest. Runs on a frequent UTC tick (and once at startup);
// the Warsaw-window + last-sent-date check makes it self-throttle to one send per
// Warsaw day and catch up after a restart inside the morning window. No-op when
// notifyAdmin is undefined (ADMIN_TELEGRAM_ID not set).
export async function dailyStatus(deps: DailyStatusDeps): Promise<void> {
  const { db, log, notifyAdmin } = deps;
  if (!notifyAdmin) {
    log.debug('daily-status: no ADMIN_TELEGRAM_ID, skipping');
    return;
  }
  const now = (deps.now ?? (() => new Date()))();
  let lastSentDate: string | null = null;
  let markerReadable = true;
  try { lastSentDate = getJobState(db, DAILY_STATUS_KEY); } catch (readErr) {
    // The DB is unreadable at the very first touch: do not treat that as "never sent" and run the
    // report; go straight to the fallback, still only inside the morning window.
    markerReadable = false;
    log.error({ err: readErr }, 'daily-status: last-sent marker unreadable');
  }
  const { send, dateKey } = shouldSendDailyStatus({ now, lastSentDate });
  if (!send) {
    log.debug({ dateKey, lastSentDate }, 'daily-status: outside window or already sent');
    return;
  }
  // Duplicate guard: the GitHub read below is async (seconds, up to its timeouts), and the startup
  // catch-up and the cron tick can both pass the "not sent yet" check meanwhile. One run per Warsaw
  // date in this process; released when the run ends, sent or not, so a later tick can retry.
  if (reportInFlight === dateKey) {
    log.debug({ dateKey }, 'daily-status: a run for this date is already in flight');
    return;
  }
  reportInFlight = dateKey;
  try {
    await assembleAndSend(deps, notifyAdmin, now, dateKey, markerReadable);
  } finally {
    if (reportInFlight === dateKey) reportInFlight = null;
  }
}

async function assembleAndSend(
  deps: DailyStatusDeps, notifyAdmin: (msg: string) => Promise<void>, now: Date, dateKey: string, markerReadable: boolean,
): Promise<void> {
  const { db, log } = deps;
  // Async, so read before the synchronous report; a failure is a value the report colours.
  const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 120);
  const readAgentsGithub = async (): Promise<Avail<Record<AgentId, AgentCounts>> | undefined> => {
    if (!deps.agentActivity || !markerReadable) return undefined;
    const { from, to } = previousWarsawDay(now);
    try { return await deps.agentActivity(from, to); } catch (e) { return { ok: false, reason: why(e) }; }
  };
  const readDeploy = async (): Promise<DeployFacts | undefined> => {
    if (!deps.deployState || !markerReadable) return undefined;
    try { return await deps.deployState(); } catch (e) { return unreadDeploy(why(e)); }
  };
  const readFactory = async (): Promise<FactoryGithub | undefined> => {
    if (!deps.factoryGithub || !markerReadable) return undefined;
    try { return await deps.factoryGithub(); } catch (e) { return unreadFactory(why(e)); }
  };
  const [agentsGithub, deploy, factoryGithub] = await Promise.all([readAgentsGithub(), readDeploy(), readFactory()]);
  // The clock again after the wait: the local sources (canary, breakers) may have written meanwhile,
  // and against the tick's own time a fresh stamp would read as "from the future". The date stays the
  // tick's: it is the date this run claimed.
  let text: string;
  try {
    if (!markerReadable) throw new Error('daily-status: last-sent marker unreadable');
    const reportNow = deps.agentActivity || deps.factoryGithub || deps.deployState ? (deps.now ?? (() => new Date()))() : now;
    text = buildDailyReport(db, reportNow, dateKey, {
      repo: deps.repo, testDiagnosticsPath: deps.testDiagnosticsPath, testDiagnosticsUid: deps.testDiagnosticsUid,
      hostPatchPath: deps.hostPatchPath, hostPatchUid: deps.hostPatchUid, festEyes: deps.festEyes, agentsGithub, factoryGithub, deploy,
    });
  } catch (e) {
    // The report itself broke. Say so once per Warsaw day instead of going silent; the delivery
    // marker stays unset, so every later tick in the window retries the full report.
    log.error({ err: e }, 'daily-status: report assembly failed');
    // Dedupe must not depend on the DB alone: a broken DB can neither read nor keep the marker.
    let alreadySent = fallbackSentInProcess === dateKey;
    if (!alreadySent) {
      try { alreadySent = getJobState(db, FALLBACK_SENT_KEY) === dateKey; } catch (readErr) {
        log.error({ err: readErr }, 'daily-status fallback marker unreadable, sending anyway');
      }
    }
    if (alreadySent) return;
    // Claimed BEFORE the await: a concurrent tick (startup catch-up + cron) must see it and stand
    // down. Released again if the send fails, so the next tick retries.
    const previous = fallbackSentInProcess;
    fallbackSentInProcess = dateKey;
    const reason = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    try {
      await notifyAdmin(`🔴 Статус бота — ${warsawStamp(now)} · звіт не зібрано: ${reason}`);
      try { setJobState(db, FALLBACK_SENT_KEY, dateKey); } catch (markErr) {
        log.error({ err: markErr }, 'daily-status fallback marker not written');
      }
    } catch (sendErr) {
      // Release only our own claim: a later day's tick may have claimed it meanwhile.
      if (fallbackSentInProcess === dateKey) fallbackSentInProcess = previous;
      log.error({ err: sendErr }, 'daily-status fallback send failed');
    }
    return;
  }
  try {
    await notifyAdmin(text);
    setJobState(db, DAILY_STATUS_KEY, dateKey);
    log.info({ dateKey }, 'daily-status sent');
  } catch (e) {
    log.error({ err: e }, 'daily-status send failed');
  }
}
