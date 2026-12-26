import type { Colour, Evaluation, FestEye, FestInputs, StatusInputs, SubsystemId } from './types';
import { EYE_GAP_MS, FAST_EYES_GAP_MS, longestGap } from '../fest/eye-health';
import { hostPatchFindings } from './host-patch';
import { upstreamFindings } from './host-upstream';
import { evaluateAgents } from './agents';
import { factoryStall } from './factory';
import { evaluateDeploy } from './deploy';
import { STATUS_RULES as R, TRACKED_AGENTS } from './rules';
import { gib, groupThousands, median, parseIsoInstant, previousDays, shiftDate, snapshotOn, warsawClock } from './helpers';

type Finding = { colour: 'yellow' | 'red'; reason: string };
const red = (reason: string): Finding => ({ colour: 'red', reason });
const yellow = (reason: string): Finding => ({ colour: 'yellow', reason });

const RANK: Record<Colour, number> = { green: 0, yellow: 1, red: 2 };

export function worst(colours: Colour[]): Colour {
  return colours.reduce<Colour>((acc, c) => (RANK[c] > RANK[acc] ? c : acc), 'green');
}

function evaluation(subsystem: SubsystemId, findings: Finding[]): Evaluation {
  return { subsystem, colour: worst(findings.map((f) => f.colour)), reasons: findings.map((f) => f.reason) };
}

// A breaker timestamp that does not parse is unreadable state, not a closed breaker.
type Breaker = { kind: 'closed' } | { kind: 'open'; until: string } | { kind: 'unreadable' };
function breakerState(until: string | null, now: Date): Breaker {
  if (until === null) return { kind: 'closed' };
  const t = parseIsoInstant(until);
  if (!Number.isFinite(t)) return { kind: 'unreadable' };
  return t > now.getTime() ? { kind: 'open', until } : { kind: 'closed' };
}

export function evaluateTaps(i: StatusInputs): Evaluation {
  const m = i.metrics;
  const f: Finding[] = [];
  if (m.lastScrapeHoursAgo === null) {
    f.push(red('скрейпів кранів немає взагалі'));
  } else if (!Number.isFinite(m.lastScrapeHoursAgo) || m.lastScrapeHoursAgo < 0) {
    f.push(yellow('нема даних: некоректний час останнього скрейпу'));
  } else {
    const ago = `останній скрейп ${Math.round(m.lastScrapeHoursAgo)} год тому`;
    if (m.lastScrapeHoursAgo > R.scrapeRedHours) f.push(red(ago));
    else if (m.lastScrapeHoursAgo > R.scrapeYellowHours) f.push(yellow(ago));
    if (m.onTapPubs === 0) f.push(red('у свіжих знімках 0 пабів із кранами'));
  }
  const week = previousDays(i.history, i.dateKey, R.historyDays);
  if (week !== null) {
    const usual = median(week.map((s) => s.metrics.pubsScraped24h));
    if (m.pubsScraped24h < usual * R.pubsYellowShare) {
      f.push(yellow(`скрейп за 24 год охопив ${m.pubsScraped24h} пабів проти звичних ${usual}`));
    }
  }
  return evaluation('taps', f);
}

export function evaluateUntappd(i: StatusInputs): Evaluation {
  const f: Finding[] = [];
  if (!i.canary.ok) f.push(yellow(`нема даних: ${i.canary.reason}`));
  else if (i.canary.value === null) f.push(yellow('нема даних: канарка пошуку ще не запускалась'));
  else if (!i.canary.value.ok) {
    f.push(red(`канарка пошуку порожня на останньому запуску (${warsawClock(i.canary.value.at)})`));
  }
  const algolia = breakerState(i.algoliaOpenUntil, i.now);
  if (algolia.kind === 'open') f.push(red(`Algolia-breaker відкритий до ${warsawClock(algolia.until)}`));
  if (algolia.kind === 'unreadable') f.push(yellow('нема даних: стан Algolia-breaker пошкоджено'));
  const profile = breakerState(i.profileOpenUntil, i.now);
  if (profile.kind === 'open') f.push(yellow(`breaker профіль-скрейпу відкритий до ${warsawClock(profile.until)}`));
  if (profile.kind === 'unreadable') f.push(yellow('нема даних: стан breaker профіль-скрейпу пошкоджено'));
  const week = previousDays(i.history, i.dateKey, R.historyDays);
  if (week !== null) {
    const usual = median(week.map((s) => s.metrics.ratingsMissing));
    const excess = i.metrics.ratingsMissing - usual;
    if (excess > R.ratingsMissingAbs && excess > usual * R.ratingsMissingRel) {
      f.push(yellow(`зматчених без рейтингу ${groupThousands(i.metrics.ratingsMissing)} проти звичних ${groupThousands(usual)}`));
    }
  }
  return evaluation('untappd', f);
}

function staleness(what: string, lastAt: string | null, cycleMs: number, now: Date): Finding[] {
  if (lastAt === null) return [yellow(`${what}: ще жодного успішного оновлення`)];
  const age = now.getTime() - Date.parse(lastAt);
  if (!Number.isFinite(age) || age < 0) return [yellow(`${what}: нема даних (некоректний час)`)];
  const text = `${what} не оновлювалось ${Math.round(age / 3_600_000)} год`;
  if (age > cycleMs * R.festRedCycles) return [red(text)];
  if (age > cycleMs * R.festYellowCycles) return [yellow(text)];
  return [];
}

const EYE_SILENT: Record<FestEye, string> = { mcp_venue: 'MCP-око не покривало', server: 'серверне око не покривало', laptop: 'ноутбук не покривав' };
const minutes = (ms: number): number => Math.round(ms / 60_000);

// Alerts held quiet during a session (fest-notice.ts), by key. An unknown key still gets a line.
const NOTICE_TEXT: Record<string, string> = {
  cookie: 'протухла Untappd-кука',
  server_block: 'Untappd блокував серверне око',
  server_recover: 'серверне око відновилося',
  mcp_down: 'MCP не відповідав',
  mcp_recover: 'MCP знову відповідав',
  mcp_login: 'MCP-токен не приймався',
  mcp_shape: 'MCP відповідав незрозуміло',
  mcp_hole: 'MCP пропускав чекіни',
};

// Each eye on its own (spec 2026-10-19-fest-status-eyes-design.md): the sum of all eyes was 99–100% on
// every WFP22 session while the MCP eye was dead for 391 minutes, so only per-eye gaps show a breakage.
function eyeFindings(session: NonNullable<FestInputs['session']>): Finding[] {
  const w = { from: Date.parse(session.from), to: Date.parse(session.to) };
  const out: Finding[] = [];
  for (const eye of ['mcp_venue', 'server', 'laptop'] as const) {
    const e = session.eyes[eye];
    if (!e.enabled) continue;
    const gap = longestGap(e.spans, w);
    if (gap.ms > EYE_GAP_MS[eye]) {
      out.push(yellow(`${EYE_SILENT[eye]} головну локацію ${minutes(gap.ms)} хв (з ${warsawClock(new Date(gap.from).toISOString())})`));
    }
  }
  // The fast eyes together: without them the server alone sees about a third of the check-ins.
  const { mcp_venue: mcp, laptop } = session.eyes;
  if (mcp.enabled && laptop.enabled) {
    const gap = longestGap([...mcp.spans, ...laptop.spans], w);
    if (gap.ms > FAST_EYES_GAP_MS) {
      out.push(yellow(`головну локацію ${minutes(gap.ms)} хв не покривали ні MCP, ні ноутбук (з ${warsawClock(new Date(gap.from).toISOString())})`));
    }
  }
  for (const n of session.notices) {
    out.push(yellow(`у сесії: ${NOTICE_TEXT[n.key] ?? n.key} (востаннє о ${warsawClock(n.at)})`));
  }
  return out;
}

export function evaluateFest(fest: FestInputs, now: Date): Evaluation {
  return evaluation('fest', [
    ...(fest.over ? [] : staleness('меню фесту', fest.menuLastAt, fest.menuCycleMs, now)),
    ...staleness('MCP keep-alive фесту', fest.keepaliveLastAt, fest.keepaliveCycleMs, now),
    ...(fest.session === null ? [] : eyeFindings(fest.session)),
  ]);
}

// The host-patch and upstream findings are computed independently of the disk monitor (#469):
// an unreadable disk summary must not hide a red reboot line.
function hostFindings(i: StatusInputs): Finding[] {
  return [
    ...hostPatchFindings(i.hostPatch, i.now),
    ...upstreamFindings(i.upstream, i.hostPatch.ok ? i.hostPatch.value.packages : null, i.runtimeNode, i.now),
  ];
}

export function evaluateInfra(i: StatusInputs): Evaluation {
  if (!i.disk.ok) return evaluation('infra', [yellow(`нема даних: ${i.disk.reason}`), ...hostFindings(i)]);
  const d = i.disk.value;
  const f: Finding[] = [];
  if (d.bytesAvailable <= R.diskRedBytes) f.push(red(`диск: ${gib(d.bytesAvailable)} GiB вільно`));
  else if (d.bytesAvailable <= R.diskYellowBytes) f.push(yellow(`диск: ${gib(d.bytesAvailable)} GiB вільно`));
  if (d.inodesFree < R.inodesRedFree) f.push(red(`inode: ${groupThousands(d.inodesFree)} вільно`));
  if (d.pendingRuns === null) f.push(yellow('нема даних: інвентар тестових каталогів'));
  else if (d.pendingRuns > 0) f.push(yellow(`тестових каталогів на перевірку: ${d.pendingRuns}`));
  const weekAgo = snapshotOn(i.history, shiftDate(i.dateKey, -R.historyDays));
  if (weekAgo !== null && weekAgo.metrics.diskBytesAvailable !== null) {
    const perDay = (weekAgo.metrics.diskBytesAvailable - d.bytesAvailable) / R.historyDays;
    if (perDay > R.diskFallYellowBytesPerDay) f.push(yellow(`диск тане ~${gib(perDay)} GiB/добу`));
  }
  return evaluation('infra', [...f, ...hostFindings(i)]);
}

const WITHHELD_EXAMPLES = 5;

// Capped at yellow by construction: an orphan is "rating unknown", never a wrong answer. Every
// finding below is built with yellow(); there is deliberately no red() call in this function.
export function evaluateOrphans(i: StatusInputs): Evaluation {
  const m = i.metrics;
  const f: Finding[] = [];
  if (!i.triage.ranToday) f.push(yellow('тріаж сиріт сьогодні не відпрацював'));
  if (i.triage.unreadable === true) f.push(yellow('нема даних: результат тріажу пошкоджено'));
  if (i.triage.saturated !== null) f.push(yellow(i.triage.saturated));
  if (!i.severity.ranToday) f.push(yellow(`severity сьогодні не оновлено${i.severity.error === null ? '' : `: ${i.severity.error}`}`));
  if (!i.unlock.ranToday) f.push(yellow('замок сьогодні не перевірявся (unlock-fixed-orphans)'));
  const w = i.unlock.withheld;
  if (w === null) f.push(yellow('нема даних: результат замка пошкоджено'));
  else if (w.length > 0) {
    const examples = w.slice(0, WITHHELD_EXAMPLES).map((r) => `#${r.issueNumber} / beer ${r.beerId}`).join(', ');
    f.push(yellow(`утримано після закриття: ${w.length} (${examples}${w.length > WITHHELD_EXAMPLES ? ', …' : ''})`));
  }
  if (m.unlockedUnadjudicated7d > 0) {
    f.push(yellow(`розімкнено без негативного маркера за 7 днів: ${m.unlockedUnadjudicated7d}`));
  }
  const yesterday = snapshotOn(i.history, shiftDate(i.dateKey, -1));
  if (yesterday !== null && m.sealRetiredFalsified > yesterday.metrics.sealRetiredFalsified) {
    f.push(yellow(`спростованих retire: ${yesterday.metrics.sealRetiredFalsified} → ${m.sealRetiredFalsified}`));
  }
  const stall = factoryStall(i);
  if (stall !== null) f.push(yellow(stall));
  return evaluation('orphans', f);
}

// #836. A text cut for the report line; the stored text is already capped at 200 code points.
const FAILURE_GROUPS_SHOWN = 3;
const FAILURE_ERROR_SHOWN = 60;
function handlerFailureFindings(input: StatusInputs['handlerFailures']): Finding[] {
  if (!input.ok) return [yellow(`нема даних: збої команд — ${input.reason}`)];
  const groups = input.value;
  if (groups.length === 0) return [];
  const sum = (gs: typeof groups) => gs.reduce((n, g) => n + g.count, 0);
  const shown = groups.slice(0, FAILURE_GROUPS_SHOWN).map((g) => {
    // An error message may span lines; a reason is one bullet line of the report.
    const chars = [...g.error.replace(/\s+/g, ' ').trim()];
    const error = chars.length > FAILURE_ERROR_SHOWN ? `${chars.slice(0, FAILURE_ERROR_SHOWN - 1).join('')}…` : chars.join('');
    return `${g.source} ×${g.count}${error === '' ? '' : ` (${error})`}`;
  });
  const rest = sum(groups.slice(FAILURE_GROUPS_SHOWN));
  return [yellow(`збої команд за добу: ${sum(groups)} — ${shown.join(', ')}${rest > 0 ? ` +${rest} інших` : ''}`)];
}

// Stage 1 sees only the bug-report worker; /match and MCP error counters arrive in stage 2.
export function evaluateChannels(i: StatusInputs): Evaluation {
  const f: Finding[] = [];
  if (i.bugReports !== null) {
    const { summary, paused } = i.bugReports;
    if (i.bugReports.pausedUnreadable === true) f.push(yellow('нема даних: стан паузи скарг пошкоджено'));
    if (paused !== null) {
      f.push(red(`скарги на паузі з ${paused.since.slice(0, 16).replace('T', ' ')} UTC: ключ відхилено (${paused.status})`));
    }
    const review = [...summary.needsReview, ...summary.failed];
    if (review.length > 0) f.push(yellow(`скарги потребують перевірки: ${review.map((id) => `R-${id}`).join(', ')}`));
  }
  f.push(...handlerFailureFindings(i.handlerFailures));
  return evaluation('channels', f);
}

export interface StatusEvaluation {
  overall: Colour;
  subsystems: Evaluation[];
  footers: string[];
}

export function evaluateAll(i: StatusInputs): StatusEvaluation {
  const subsystems = [
    evaluateTaps(i),
    evaluateUntappd(i),
    evaluateOrphans(i),
    evaluateChannels(i),
    ...(i.fest === null ? [] : [evaluateFest(i.fest, i.now)]),
    evaluateAgents(i.agents, TRACKED_AGENTS, i.factory),
    evaluateDeploy(i.deploy, i.now),
    evaluateInfra(i),
  ];
  const known = Array.from({ length: R.historyDays }, (_, k) => shiftDate(i.dateKey, -(k + 1)))
    .filter((d) => snapshotOn(i.history, d) !== null).length;
  const footers = known < R.historyDays
    ? [`історія: ${known}/${R.historyDays} днів — порівняльні правила без потрібних днів ще не діють`]
    : [];
  return { overall: worst(subsystems.map((s) => s.colour)), subsystems, footers };
}
