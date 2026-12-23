import { evaluateDeploy } from './deploy';
import type { DeployFacts, DeployLag, MainCi, Onset } from './types';

const NOW = new Date('2026-12-23T08:00:00.000Z'); // 09:00 Warsaw
const ok = <T>(value: T) => ({ ok: true as const, value });
const no = (reason: string) => ({ ok: false as const, reason });
const at = (iso: string, atLeast = false): Onset => ({ at: iso, atLeast });
const facts = (p: Partial<DeployFacts>): DeployFacts => ({
  main: ok<MainCi>({ state: 'green' }), lag: ok<DeployLag>({ kind: 'none' }), advisory: ok(null), ...p,
});
const red = (since: Onset, jobs: string[] = []) => ok<MainCi>({ state: 'red', since, jobs });
const waiting = (since: Onset) => ok<DeployLag>({ kind: 'waiting', since });
const RED_SINCE = at('2026-12-23T00:29:31Z');
const LAG_SINCE = at('2026-12-23T00:35:59Z');

test('production runs everything main has for it: green, no reasons', () => {
  expect(evaluateDeploy(facts({}), NOW)).toEqual({ subsystem: 'deploy', colour: 'green', reasons: [] });
});

test.each<[string, Partial<DeployFacts>, 'green' | 'yellow' | 'red', string[]]>([
  ['red main and a wait', { main: red(RED_SINCE, ['image']), lag: waiting(LAG_SINCE) }, 'red',
    ['main червоний з 23.12 01:29 (image) — зміни для прода не їдуть з 23.12 01:35']],
  ['red main, nothing waits', { main: red(RED_SINCE, ['image']) }, 'yellow', ['main червоний з 23.12 01:29 (image)']],
  ['red main, job names unread', { main: red(RED_SINCE) }, 'yellow', ['main червоний з 23.12 01:29']],
  ['red main, more than three jobs', { main: red(RED_SINCE, ['a', 'b', 'c', 'd']) }, 'yellow', ['main червоний з 23.12 01:29 (a, b, c, …)']],
  ['red main for longer than was read', { main: red(at('2026-12-15T13:16:34Z', true)) }, 'yellow', ['main червоний щонайменше з 15.12 14:16']],
  ['red main, start unknown', { main: red(null) }, 'yellow', ['main червоний, відколи — нема даних']],
  ['red main, wait of unknown start', { main: red(RED_SINCE, ['image']), lag: waiting(null) }, 'red',
    ['main червоний з 23.12 01:29 (image) — зміни для прода не їдуть']],
  ['red main, wait unread', { main: red(RED_SINCE), lag: no('HTTP 502') }, 'yellow',
    ['main червоний з 23.12 01:29', 'нема даних: відставання прода — HTTP 502']],
  ['a new commit is checked after a red one', { main: ok<MainCi>({ state: 'checking', previousRed: { since: RED_SINCE } }), lag: waiting(at('2026-12-23T07:55:00Z')) }, 'yellow',
    ['main був червоний з 23.12 01:29, новий коміт перевіряється']],
  ['a new commit is checked after a green one', { main: ok<MainCi>({ state: 'checking', previousRed: null }), lag: waiting(at('2026-12-23T07:55:00Z')) }, 'green', []],
  ['exactly 2 hours', { lag: waiting(at('2026-12-23T06:00:00Z')) }, 'green', []],
  ['a second over 2 hours', { lag: waiting(at('2026-12-23T05:59:59Z')) }, 'yellow', ['зміни для прода чекають з 23.12 06:59']],
  ['exactly 24 hours', { lag: waiting(at('2026-12-22T08:00:00Z')) }, 'yellow', ['зміни для прода чекають з 22.12 09:00']],
  ['a second over 24 hours', { lag: waiting(at('2026-12-22T07:59:59Z')) }, 'red', ['зміни для прода не їдуть з 22.12 08:59']],
  ['over 24 hours, at least', { lag: waiting(at('2026-12-20T08:00:00Z', true)) }, 'red', ['зміни для прода не їдуть щонайменше з 20.12 09:00']],
  ['minutes, but at least', { lag: waiting(at('2026-12-23T07:55:00Z', true)) }, 'yellow', ['зміни для прода чекають щонайменше з 23.12 08:55']],
  ['over 24 hours, main unread', { main: no('HTTP 403'), lag: waiting(at('2026-12-20T08:00:00Z')) }, 'red',
    ['зміни для прода не їдуть з 20.12 09:00', 'нема даних: стан main — HTTP 403']],
  ['a wait of unknown start', { lag: waiting(null) }, 'yellow', ['зміни для прода чекають, відколи — нема даних']],
  ['a start in the future', { lag: waiting(at('2026-12-23T08:01:01Z')) }, 'yellow', ['зміни для прода чекають, відколи — нема даних']],
  ['a start that is not a date', { lag: waiting(at('nope')) }, 'yellow', ['зміни для прода чекають, відколи — нема даних']],
  ['production off main', { lag: ok<DeployLag>({ kind: 'off-main', sha: 'abcdef0123456789abcdef0123456789abcdef01' }) }, 'yellow',
    ['прод виконує abcdef0, якого немає на main']],
  ['an open audit issue', { advisory: ok(1168) }, 'yellow', ['вразливість або збій аудиту прод-залежностей: #1168']],
  ['nothing read', { main: no('a'), lag: no('b'), advisory: no('c') }, 'yellow',
    ['нема даних: стан main — a', 'нема даних: відставання прода — b', 'нема даних: issue аудиту — c']],
])('%s', (_name, patch, colour, reasons) => {
  expect(evaluateDeploy(facts(patch), NOW)).toEqual({ subsystem: 'deploy', colour, reasons });
});
