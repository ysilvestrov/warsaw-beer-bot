import { pluralUk } from './agents';
import { shiftDate, snapshotOn } from './helpers';
import type { FactoryGithub, StatusInputs } from './types';

// The «Фабрика» section and rule of the daily status (spec 2026-12-26-factory-outcome-status-design.md):
// whether the agents' work changes anything, not whether they work.

const DAYS = ['день', 'дні', 'днів'] as const;
const DAY_MS = 86_400_000;
const NO_DATA = 'нема даних';

function tapsLine(m: StatusInputs['metrics']): string {
  if (m.onTapBeers === null || m.onTapOrphans === null) return `на кранах розпізнано: ${NO_DATA}`;
  const known = m.onTapBeers - m.onTapOrphans;
  const share = m.onTapBeers === 0 ? '' : ` (${((known / m.onTapBeers) * 100).toFixed(1).replace('.', ',')} %)`;
  return `на кранах розпізнано: ${known} з ${m.onTapBeers}${share}, сиріт ${m.onTapOrphans}`;
}

function waitingLine(waiting: FactoryGithub['waiting'], now: Date): string {
  if (!waiting.ok) return `чекають тебе: ${NO_DATA}: ${waiting.reason}`;
  if (waiting.value.length === 0) return 'чекають тебе: 0';
  const oldest = waiting.value.reduce((a, b) => (Date.parse(b.since) < Date.parse(a.since) ? b : a));
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(oldest.since)) / DAY_MS));
  return `чекають тебе: ${waiting.value.length}, найдовше #${oldest.issue} — ${days} ${pluralUk(days, DAYS)}`;
}

export function factoryLines(i: StatusInputs): string[] {
  const ago = (days: number) => snapshotOn(i.history, shiftDate(i.dateKey, -days))?.metrics ?? null;
  const weekAgo = ago(7);
  const before = weekAgo?.openTriageIssues ?? null;
  // The counter began on the deploy day: a window it has not covered yet would pass for a small number.
  const linked = (days: number, n: number | null): string =>
    ((ago(days)?.rowsLinked24h ?? null) === null || n === null ? NO_DATA : String(n));
  return [
    tapsLine(i.metrics),
    i.factory.openIssues.ok
      ? `відкритих сирітських issue: ${i.factory.openIssues.value}${before === null ? '' : ` (тиждень тому ${before})`}`
      : `відкритих сирітських issue: ${NO_DATA}: ${i.factory.openIssues.reason}`,
    `рядків issue злінковано: ${linked(1, i.metrics.rowsLinked24h)} за добу, ${linked(7, i.metrics.rowsLinked7d)} за 7 днів`,
    waitingLine(i.factory.waiting, i.now),
  ];
}

/** The reason «Сироти» are yellow when a week changed neither number for the better, or null. */
export function factoryStall(i: StatusInputs): string | null {
  const weekAgo = snapshotOn(i.history, shiftDate(i.dateKey, -7));
  if (weekAgo === null) return null;
  const issues = i.metrics.openTriageIssues;
  const orphans = i.metrics.onTapOrphans;
  const pubs = i.metrics.freshPubs;
  const { openTriageIssues: issuesWas, onTapOrphans: orphansWas, freshPubs: pubsWas } = weekAgo.metrics;
  if (issues === null || orphans === null || pubs === null
    || issuesWas === null || orphansWas === null || pubsWas === null) return null;
  if (issues === 0 && orphans === 0) return null;
  // Fewer orphans because fewer pubs were read is not a result.
  if (issues < issuesWas || (orphans < orphansWas && pubs >= pubsWas)) return null;
  return `фабрика за 7 днів без результату: issue ${issuesWas} → ${issues}, сиріт на кранах ${orphansWas} → ${orphans}`;
}
