import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEPLOYED_EXIT_CODES, REFUSAL_EXIT_CODES, SETTLE_SECONDS } from './data-agent-client/cli';

// docs/agent/triage-fixer.md is the whole of what the cloud agent knows: it quotes exit codes,
// thresholds, npm scripts and labels that live in the code. A drift between the two would not fail
// anything the agent runs; it would make the agent act on a wrong number. These tests read the
// instruction's own tables by their row labels and compare them with the code's constants.

const root = path.resolve(__dirname, '..');
const instruction = readFileSync(path.join(root, 'docs/agent/triage-fixer.md'), 'utf8');
const packageScripts = Object.keys(
  (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts,
);

/** The second cell of the single table row whose first cell is exactly `label`. */
function secondCell(label: string): string {
  const rows = instruction.split('\n').filter((line) => line.startsWith(`| ${label} |`));
  expect(rows).toHaveLength(1);
  return rows[0].split('|')[2].trim();
}

// Driven by the code's own tables: a new refusal reason or a new `deployed` outcome fails here until
// the instruction has its row. The labels of the `deployed` rows are a Record over the code's keys,
// so a new key without a label fails the typecheck.
const deployedLabels: Record<keyof typeof DEPLOYED_EXIT_CODES, string> = {
  NOT_DEPLOYED: '`deployed`: не задеплоєно',
  NOT_PROVEN: '`deployed`: не доведено',
  NOT_SETTLED: '`deployed`: не устоялося',
};

test.each(Object.entries(REFUSAL_EXIT_CODES).map(([reason, code]) => [`\`${reason}\``, code] as const))(
  'the instruction gives the refusal row %s exit code %i',
  (label, code) => {
    expect(secondCell(label)).toBe(String(code));
  },
);

test.each(
  (Object.keys(DEPLOYED_EXIT_CODES) as (keyof typeof DEPLOYED_EXIT_CODES)[]).map((key) => [deployedLabels[key], DEPLOYED_EXIT_CODES[key]] as const),
)('the instruction gives the row %s exit code %i', (label, code) => {
  expect(secondCell(label)).toBe(String(code));
});

test('the instruction states the settle threshold the client enforces', () => {
  expect(secondCell('поріг «устоялось» (`SETTLE_SECONDS`)')).toBe(`${SETTLE_SECONDS} с`);
});

// The app marker is the only thing that tells the agent's writes from the owner's (both carry the
// owner's login): it is defined once, in env.sh, and every filter reads it from there.
test('the instruction defines AGENT_APP=claude exactly once', () => {
  expect(instruction.match(/AGENT_APP=claude/g)).toHaveLength(1);
});

// The session's shell tool kills a foreground command at 10 minutes; the waits are stated once each.
test.each([
  ['найдовший один цикл очікування на передньому плані', '600 с'],
  ['найдовше очікування AI-рев\'ю', '1800 с'],
  ['найдовше очікування коду 22 в одній сесії', '900 с'],
])('the instruction states the wait limit %s as %s', (label, value) => {
  expect(secondCell(label)).toBe(value);
});

const npmScripts = [...new Set([...instruction.matchAll(/npm run -s ([a-z][a-z0-9:-]*)/g)].map((m) => m[1]))].sort();

test('the instruction runs exactly these npm scripts', () => {
  expect(npmScripts).toEqual(['data-agent', 'replay:diff', 'replay:issue', 'replay:issue-diff', 'replay:links']);
});

test.each(npmScripts)('npm script %s exists in package.json', (name) => {
  expect(packageScripts).toContain(name);
});

test('the instruction names exactly the three agent labels', () => {
  expect([...new Set(instruction.match(/\bagent:[a-z][a-z-]*/g))].sort()).toEqual(
    ['agent:in-progress', 'agent:needs-human', 'agent:spec-review'],
  );
});

test('the instruction never writes a closing keyword the GitHub way', () => {
  expect(instruction).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#/i);
});

test('the PR template references the issue on a line of its own', () => {
  expect(instruction).toMatch(/^Refs #<N>$/m);
});
