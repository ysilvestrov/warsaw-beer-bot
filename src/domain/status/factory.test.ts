import { evaluateOrphans } from './evaluate';
import { factoryLines, factoryStall } from './factory';
import { DATE, GREEN_METRICS, greenInputs, NOW } from './test-inputs';
import { shiftDate } from './helpers';
import type { SnapshotMetrics, SnapshotRecord, StatusInputs } from './types';

const day = (ago: number, patch: Partial<SnapshotMetrics> = {}): SnapshotRecord =>
  ({ date: shiftDate(DATE, -ago), metrics: { ...GREEN_METRICS, ...patch } });
const inputs = (history: SnapshotRecord[], over: Partial<StatusInputs> = {}, metrics: Partial<SnapshotMetrics> = {}): StatusInputs =>
  greenInputs({ history, metrics: { ...GREEN_METRICS, ...metrics }, ...over });

test('the four lines, with a week of history', () => {
  const waiting = [
    { issue: 800, since: '2026-10-01T07:00:00.000Z' }, { issue: 953, since: '2026-09-23T06:00:00.000Z' },
  ];
  expect(factoryLines(inputs([day(7, { openTriageIssues: 67 }), day(1)], {
    factory: { openIssues: { ok: true, value: 72 }, waiting: { ok: true, value: waiting } },
  }))).toEqual([
    'на кранах розпізнано: 905 з 994 (91,0 %), сиріт 89',
    'відкритих сирітських issue: 72 (тиждень тому 67)',
    'рядків issue злінковано: 4 за добу, 21 за 7 днів',
    'чекають тебе: 2, найдовше #953 — 13 днів',
  ]);
});

test('no history: no comparison, and the counters do not pass a part of a window for the whole', () => {
  expect(factoryLines(inputs([day(1, { rowsLinked24h: null }), day(7, { rowsLinked24h: null, openTriageIssues: null })]))).toEqual([
    'на кранах розпізнано: 905 з 994 (91,0 %), сиріт 89',
    'відкритих сирітських issue: 72',
    'рядків issue злінковано: нема даних за добу, нема даних за 7 днів',
    'чекають тебе: 0',
  ]);
});

test('no beer on tap has no percentage; an unread source names its reason', () => {
  const unread = { ok: false as const, reason: 'HTTP 502' };
  const lines = factoryLines(inputs([], { factory: { openIssues: unread, waiting: unread } }, { onTapBeers: 0, onTapOrphans: 0 }));
  expect([lines[0], lines[1], lines[3]]).toEqual([
    'на кранах розпізнано: 0 з 0, сиріт 0', 'відкритих сирітських issue: нема даних: HTTP 502', 'чекають тебе: нема даних: HTTP 502',
  ]);
});

test.each([
  ['fewer issues', { openTriageIssues: 73, onTapOrphans: 80 }, null],
  ['fewer orphans, as many pubs', { openTriageIssues: 70, onTapOrphans: 90 }, null],
  ['both the same', {}, 'фабрика за 7 днів без результату: issue 72 → 72, сиріт на кранах 89 → 89'],
  ['both more', { openTriageIssues: 67, onTapOrphans: 86 }, 'фабрика за 7 днів без результату: issue 67 → 72, сиріт на кранах 86 → 89'],
  ['fewer orphans because fewer pubs', { onTapOrphans: 95, freshPubs: 115 }, 'фабрика за 7 днів без результату: issue 72 → 72, сиріт на кранах 95 → 89'],
  ['a number missing a week ago', { openTriageIssues: null }, null],
])('stall — %s', (_name, weekAgo, expected) => {
  expect(factoryStall(inputs([day(7, weekAgo)]))).toBe(expected);
});

test('stall is silent without the snapshot of exactly seven days ago, without today\'s number, and at zero', () => {
  expect(factoryStall(inputs([day(6), day(8)]))).toBeNull();
  expect(factoryStall(inputs([day(7)], {}, { openTriageIssues: null }))).toBeNull();
  const zero = { openTriageIssues: 0, onTapOrphans: 0 };
  expect(factoryStall(inputs([day(7, zero)], {}, zero))).toBeNull();
});

test('the stall makes Сироти yellow', () => {
  expect(evaluateOrphans(inputs([day(7)]))).toEqual({
    subsystem: 'orphans', colour: 'yellow',
    reasons: ['фабрика за 7 днів без результату: issue 72 → 72, сиріт на кранах 89 → 89'],
  });
});

test('a label put in the clock\'s future is zero days', () => {
  const since = new Date(NOW.getTime() + 60_000).toISOString();
  expect(factoryLines(inputs([], { factory: { openIssues: { ok: true, value: 1 }, waiting: { ok: true, value: [{ issue: 1, since }] } } }))[3])
    .toBe('чекають тебе: 1, найдовше #1 — 0 днів');
});
