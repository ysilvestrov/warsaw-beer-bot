import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DATA_AGENT_ENV_KEYS } from '../src/data-agent/env';

/**
 * deploy/data-agent.env.example is what the human copies to /etc/warsaw-beer-bot/data-agent.env.
 * It must name every key the schema reads (a key missing from the example is a key the host never
 * sets) and nothing the schema ignores (a key there would look like a setting and do nothing).
 * The key list itself is pinned once, in src/data-agent/env.test.ts; this compares the two sources.
 */
const EXAMPLE = readFileSync(resolve(__dirname, '../deploy/data-agent.env.example'), 'utf8');

/** Every `KEY=` assignment, commented out (`# KEY=`) or not. */
const exampleKeys = (text: string): string[] =>
  text.split('\n').flatMap((line) => {
    const m = /^(?:#\s*)?([A-Z][A-Z0-9_]*)=/.exec(line);
    return m ? [m[1]] : [];
  });

describe('deploy/data-agent.env.example', () => {
  test('names exactly the keys of the data-agent env schema, each once', () => {
    expect([...exampleKeys(EXAMPLE)].sort()).toEqual([...DATA_AGENT_ENV_KEYS].sort());
  });

  test('carries no value for the token: the human generates it', () => {
    expect(EXAMPLE.split('\n').filter((line) => line.startsWith('DATA_AGENT_TOKEN='))).toEqual(['DATA_AGENT_TOKEN=']);
  });

  test('the key reader sees a commented-out assignment and skips prose', () => {
    expect(exampleKeys('# A note: KEY=1 is prose\n# LOG_LEVEL=info\nDATABASE_PATH=/x\n')).toEqual(['LOG_LEVEL', 'DATABASE_PATH']);
  });
});
