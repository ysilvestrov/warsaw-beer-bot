import { agentLines, evaluateAgents, pluralUk } from './agents';
import type { AgentsInputs, FactoryGithub } from './types';

const SPECS = ['специфікація', 'специфікації', 'специфікацій'] as const;

test.each([
  [0, 'специфікацій'], [1, 'специфікація'], [2, 'специфікації'], [4, 'специфікації'], [5, 'специфікацій'],
  [11, 'специфікацій'], [12, 'специфікацій'], [14, 'специфікацій'], [21, 'специфікація'], [22, 'специфікації'],
  [112, 'специфікацій'], [101, 'специфікація'],
])('pluralUk(%i) is %s', (n, form) => {
  expect(pluralUk(n, SPECS)).toBe(form);
});

const READ: FactoryGithub = { openIssues: { ok: true, value: 72 }, waiting: { ok: true, value: [] } };
const counts = (specs: number, prs: number, decisions: number, closed: number) => ({ specs, prs, decisions, closed });
const inputs = (over: Partial<AgentsInputs> = {}): AgentsInputs => ({
  runs: { ok: true, value: { claude: 3, agy: 2 } },
  github: { ok: true, value: { claude: counts(1, 1, 0, 2), agy: counts(2, 0, 1, 0) } },
  ...over,
});

test('a line per agent: a tracked one with its runs, an untracked one says so', () => {
  expect(agentLines(inputs(), ['claude'])).toEqual([
    'Claude: 1 специфікація, 1 PR, 0 рішень, 2 issue closed (3 runs)',
    'AGY: 2 специфікації, 0 PR, 1 рішення, 0 issue closed (runs не відстежуються)',
  ]);
});

test('one run is singular', () => {
  expect(agentLines(inputs({ runs: { ok: true, value: { claude: 1, agy: 0 } } }), ['claude'])[0])
    .toBe('Claude: 1 специфікація, 1 PR, 0 рішень, 2 issue closed (1 run)');
});

test('both tracked', () => {
  expect(agentLines(inputs(), ['claude', 'agy'])).toEqual([
    'Claude: 1 специфікація, 1 PR, 0 рішень, 2 issue closed (3 runs)',
    'AGY: 2 специфікації, 0 PR, 1 рішення, 0 issue closed (2 runs)',
  ]);
});

test('GitHub unread: no numbers instead of zeros; runs unread: said so', () => {
  expect(agentLines(inputs({ github: { ok: false, reason: 'HTTP 502' }, runs: { ok: false, reason: 'таблицю прогонів не прочитано' } }), ['claude']))
    .toEqual(['Claude: PR — нема даних (runs — нема даних)', 'AGY: PR — нема даних (runs не відстежуються)']);
});

test('all read and every tracked agent ran: green', () => {
  expect(evaluateAgents(inputs(), ['claude'], READ)).toEqual({ subsystem: 'agents', colour: 'green', reasons: [] });
});

test('a tracked agent with no run is yellow; an untracked one with none is not', () => {
  const runs = { ok: true as const, value: { claude: 0, agy: 0 } };
  expect(evaluateAgents(inputs({ runs }), ['claude'], READ))
    .toEqual({ subsystem: 'agents', colour: 'yellow', reasons: ['Claude: 0 runs за добу'] });
  expect(evaluateAgents(inputs({ runs }), ['claude', 'agy'], READ))
    .toEqual({ subsystem: 'agents', colour: 'yellow', reasons: ['Claude: 0 runs за добу', 'AGY: 0 runs за добу'] });
});

test('either source unread is yellow with its reason', () => {
  expect(evaluateAgents(inputs({ github: { ok: false, reason: 'HTTP 502' } }), ['claude'], READ))
    .toEqual({ subsystem: 'agents', colour: 'yellow', reasons: ['нема даних: GitHub — HTTP 502'] });
  expect(evaluateAgents(inputs({ runs: { ok: false, reason: 'таблицю прогонів не прочитано' } }), ['claude'], READ))
    .toEqual({ subsystem: 'agents', colour: 'yellow', reasons: ['нема даних: прогони — таблицю прогонів не прочитано'] });
});

test('an unread factory source is yellow under Агенти', () => {
  expect(evaluateAgents(inputs(), ['claude'], { openIssues: { ok: true, value: 1 }, waiting: { ok: false, reason: 'HTTP 502' } }))
    .toEqual({ subsystem: 'agents', colour: 'yellow', reasons: ['нема даних: черга на тебе — HTTP 502'] });
  expect(evaluateAgents(inputs(), ['claude'], { openIssues: { ok: false, reason: 'x' }, waiting: { ok: false, reason: 'x' } }).reasons)
    .toEqual(['нема даних: відкриті issue — x', 'нема даних: черга на тебе — x']);
});
