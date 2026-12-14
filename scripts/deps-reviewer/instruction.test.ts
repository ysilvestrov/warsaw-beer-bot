import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { COMMAND_FLAGS, SUBCOMMANDS } from './cli';
import { FIX_BRANCH_RE, MARKER_PREFIX } from './core';

// docs/agent/deps-reviewer.md is the whole of what the cloud session knows. A drift between it and the
// CLI or the core constants would not fail anything the session runs: it would make the agent call a
// subcommand that does not exist, or write a marker the next run cannot read.

const ROOT = join(__dirname, '..', '..');
const instruction = readFileSync(join(ROOT, 'docs/agent/deps-reviewer.md'), 'utf8');

/** The body of the section headed exactly `## <title>`, up to the next `## ` heading or the end. */
const section = (title: string): string => {
  const parts = instruction.split(`\n## ${title}\n`);
  expect(parts).toHaveLength(2);
  return parts[1].split('\n## ')[0];
};

test('the instruction calls exactly the CLI subcommands, none missing and none extra', () => {
  const called = [...instruction.matchAll(/npm run -s deps-reviewer -- ([a-z-]+)/g)].map((m) => m[1]);
  expect([...new Set(called)].sort()).toEqual([...SUBCOMMANDS].sort());
});

/**
 * Every CLI call in the instruction, as [subcommand, its --flags in order of appearance]. A call ends at a
 * redirect, a pipe or `&&` (the marker line goes on into `jq`), not at a backslash-continued line break; `<true|false>` placeholders have no spaces
 * around `|` and `>`, so they do not end it.
 */
const joined = instruction.replace(/\\\n/g, ' '); // a backslash-continued line is the same call
const calls: [string, string[]][] = [...joined.matchAll(/npm run -s deps-reviewer -- ([a-z-]+)([^\n]*)/g)].map((m) => [
  m[1],
  [...m[2].split(/\s(?:>|\||&&)\s/)[0].matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((f) => f[1]),
]);

test.each(calls)('the instruction calls %s with exactly the flags the CLI takes', (cmd, flags) => {
  expect([...flags].sort()).toEqual([...COMMAND_FLAGS[cmd]].sort());
});

test('the CLI exports its six subcommands', () => {
  expect([...SUBCOMMANDS].sort()).toEqual(['bump', 'eligible', 'gate-outcome', 'marker', 'reconcile', 'state']);
});

test('the instruction quotes the marker prefix and the fix-branch pattern verbatim', () => {
  expect(instruction).toContain(MARKER_PREFIX);
  expect(instruction).toContain(`\`${FIX_BRANCH_RE.source}\``);
});

test('the schedule is named exactly once', () => {
  expect(instruction.split('пн і ср 10:00 UTC')).toHaveLength(2);
});

test.each([
  'не мерджиш',
  'не вмикаєш автомерж',
  'не закриваєш чужих PR',
  'не пушиш у `dependabot/*`',
  'не видаляєш гілок',
  'не чіпаєш `@ysilvestrov/detent`',
])('the «Межі» section holds the prohibition %s', (phrase) => {
  expect(section('8. Межі')).toContain(phrase);
});

test('the instruction never names the data-agent secret: the environment has none', () => {
  expect(instruction).not.toContain('DATA_AGENT');
});

test('the instruction reads changelogs only from sources the cloud session can reach (spec premise 9, probe П6)', () => {
  expect(instruction).not.toMatch(/gh api [^\n]*repos\/<o>\/<r>/);
  expect(instruction).not.toContain('releases?per_page');
  expect(instruction).toContain('https://raw.githubusercontent.com/<o>/<r>/HEAD/CHANGELOG.md');
  expect(instruction).toContain('npm pack "<пакет>@<b>"');
});
