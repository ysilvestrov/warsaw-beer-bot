import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// The cloud sandbox resolves outside hosts only through its proxy, and Node's fetch uses the proxy
// from the environment only when NODE_USE_ENV_PROXY=1 (measured 2026-12-02: without it the client
// fails with `getaddrinfo ENOTFOUND`). The npm scripts set it, so a caller never has to.
const scripts: Record<string, string> = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).scripts;

test.each([
  ['data-agent', 'NODE_USE_ENV_PROXY=1 tsx scripts/data-agent-client/cli.ts'],
  ['replay:links', 'NODE_USE_ENV_PROXY=1 tsx scripts/replay/cli.ts links'],
  ['replay:diff', 'NODE_USE_ENV_PROXY=1 tsx scripts/replay/cli.ts diff'],
  ['replay:issue', 'NODE_USE_ENV_PROXY=1 tsx scripts/replay/cli.ts issue'],
  ['replay:issue-diff', 'NODE_USE_ENV_PROXY=1 tsx scripts/replay/cli.ts issue-diff'],
])('npm script %s runs with the env proxy enabled', (name, command) => {
  expect(scripts[name]).toBe(command);
});

test('only the data-agent client scripts enable the env proxy', () => {
  const withProxy = Object.keys(scripts).filter((name) => scripts[name].includes('NODE_USE_ENV_PROXY')).sort();
  expect(withProxy).toEqual(['data-agent', 'replay:diff', 'replay:issue', 'replay:issue-diff', 'replay:links']);
});
