import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

// The data-agent sits next to the production database and is reachable from the internet. Its
// runtime import graph must never reach the bot's env loader (it would demand the bot's secrets)
// nor `openDb` (the bot's writable opener, which also migrates). bot.db is opened by
// `openReadOnlyDb`, and for writing only by `openWritableDb`, which only start.ts wires, into the
// `apply`, `decide` and `run-start` skills — one inline closure each.
const ROOT = resolve(__dirname, '..', '..');
const ENTRY = resolve(__dirname, 'index.ts');

// `import … from '…'` / `export … from '…'`, but not `import type` / `export type`: those are
// erased at compile time. `import { type A, b } from` still loads the module, so it counts.
const FROM_RE = /^\s*(?:import|export)\s+(?!type\b)[^'";]*?\bfrom\s+['"]([^'"]+)['"]/gm;
const SIDE_EFFECT_RE = /^\s*import\s+['"]([^'"]+)['"]/gm;
const REQUIRE_RE = /(?<![.\w$])(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function runtimeSpecifiers(text: string): string[] {
  return [FROM_RE, SIDE_EFFECT_RE, REQUIRE_RE].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
}

function resolveRelative(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  const found = [base, `${base}.ts`, resolve(base, 'index.ts')].find((p) => p.endsWith('.ts') && existsSync(p));
  // Unresolvable means the walk is wrong, not that the edge is harmless: fail loudly.
  if (found === undefined) throw new Error(`import-graph: cannot resolve ${spec} from ${from}`);
  return found;
}

function reachable(entry: string): string[] {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const edges = runtimeSpecifiers(readFileSync(file, 'utf8')).filter((s) => s.startsWith('.'));
    for (const target of edges.map((s) => resolveRelative(file as string, s))) {
      if (!seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return [...seen].map((p) => relative(ROOT, p).split(sep).join('/')).sort();
}

const reached = reachable(ENTRY);
const sourceOf = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
// Every reached file, not just the data-agent's own: the graph runs through the bot's modules too.
const containing = (needle: string) => reached.filter((p) => sourceOf(p).includes(needle));
// A call to `require`/`import` whose argument is not a plain string literal: the walk cannot see it.
const NON_LITERAL_LOAD_RE = /(?<![.\w$])(?:require|import)\s*\((?!\s*['"][^'"]*['"]\s*\))/;
const OPENER_FILES = ['src/data-agent/db.ts', 'src/data-agent/snapshot.ts', 'src/data-agent/write-db.ts'];
const WRITE_OPENER = 'src/data-agent/write-db.ts';
// The reached files that load `target` for a value (type-only imports are erased).
const loadersOf = (target: string) => reached.filter((p) => runtimeSpecifiers(sourceOf(p))
  .filter((spec) => spec.startsWith('.'))
  .some((spec) => relative(ROOT, resolveRelative(resolve(ROOT, p), spec)).split(sep).join('/') === target));

describe('runtimeSpecifiers', () => {
  test('keeps value imports, re-exports, side-effect imports and requires; drops type-only ones', () => {
    const text = [
      "import type { DB } from '../storage/db';",
      "export type { X } from './types';",
      "import { type A, b } from './mixed';",
      "import Database from 'better-sqlite3';",
      'import {',
      '  one,',
      '  two,',
      "} from './multi';",
      "import * as ns from './ns';",
      "export { c } from './reexport';",
      "export * from './star';",
      "import './side-effect';",
      "const r = require('./required');",
      "const d = await import('./dynamic');",
      "import typeorm from './typeorm';",
    ].join('\n');
    expect(runtimeSpecifiers(text).sort()).toEqual([
      './dynamic', './mixed', './multi', './ns', './reexport', './required', './side-effect', './star',
      './typeorm', 'better-sqlite3',
    ]);
  });
});

describe('NON_LITERAL_LOAD_RE', () => {
  test.each([
    ['a template literal', 'const m = await import(`./x/${name}`);'],
    ['a template literal in require', 'require(`./${x}`)'],
    ['a variable', 'const m = require(name);'],
    ['a variable in import', 'import(x)'],
    ['a concatenation', "const m = require('./x' + name);"],
    ['a concatenation in import', "import('./a' + b)"],
    ['a padded variable call', 'require (x)'],
  ])('flags %s', (_label, line) => {
    expect(NON_LITERAL_LOAD_RE.test(line)).toBe(true);
  });

  test.each([
    ["require('a')"],
    ["require( 'a')"],
    ['require ("a")'],
    ["import(\n  './x'\n)"],
    ['const m = await import("./x");'],
    ['foo.require(x)'],
    ['x.import(y)'],
    ['obj.$require(x)'],
  ])('lets a literal call or a method call through: %j', (line) => {
    expect(NON_LITERAL_LOAD_RE.test(line)).toBe(false);
  });
});

describe('runtimeSpecifiers on padded literal calls', () => {
  test.each([
    ["require( './a' )", './a'],
    ["require ('./b')", './b'],
    ["import(\n  './c'\n)", './c'],
  ])('follows %j', (text, spec) => {
    expect(runtimeSpecifiers(text)).toEqual([spec]);
  });

  test('does not follow a method call named require', () => {
    expect(runtimeSpecifiers("foo.require('./a')")).toEqual([]);
  });
});

describe('data-agent runtime import graph', () => {
  test('the walk reaches the server, the skill registry, the apply and decide skills and the three database openers', () => {
    expect([
      'src/data-agent/server.ts', 'src/data-agent/skills/registry.ts', 'src/data-agent/skills/apply-skill.ts',
      'src/data-agent/skills/decide-skill.ts',
      'src/data-agent/db.ts', 'src/data-agent/snapshot.ts', 'src/data-agent/write-db.ts',
    ].filter((p) => !reached.includes(p))).toEqual([]);
  });

  test('never reaches the bot env loader', () => {
    expect(reached).not.toContain('src/config/env.ts');
  });

  test('never loads the writable opener module, not even for a value', () => {
    expect(reached).not.toContain('src/storage/db.ts');
  });

  test('no data-agent module calls openDb', () => {
    expect(containing('openDb(')).toEqual([]);
  });

  test('new Database( appears, among all reached files, only in the read-only opener, the snapshot writer and the write opener', () => {
    expect(containing('new Database(')).toEqual(OPENER_FILES);
  });

  test('the better-sqlite3 package is loaded as a value only by the read-only opener, the snapshot writer and the write opener', () => {
    const loaders = reached.filter((p) => runtimeSpecifiers(sourceOf(p)).includes('better-sqlite3'));
    expect(loaders).toEqual(OPENER_FILES);
  });

  // bot.db is written by exactly three skills, `apply`, `decide` and `run-start` (one agent_runs row,
  // spec 2026-12-12-agent-daily-metrics): start.ts is the one module that loads the write opener, and
  // it calls it in exactly three places, each skill's `openWritable`.
  test('among the reached files, only start.ts loads the write opener', () => {
    expect(loadersOf(WRITE_OPENER)).toEqual(['src/data-agent/start.ts']);
  });

  test('openWritableDb is named only in the write opener and start.ts', () => {
    expect(containing('openWritableDb')).toEqual(['src/data-agent/start.ts', WRITE_OPENER]);
  });

  test('start.ts names openWritableDb exactly three times outside its import line', () => {
    const uses = sourceOf('src/data-agent/start.ts').split('\n')
      .filter((line) => !/^\s*import\b/.test(line))
      .flatMap((line) => [...line.matchAll(/openWritableDb/g)].map((m) => m[0]));
    expect(uses).toEqual(['openWritableDb', 'openWritableDb', 'openWritableDb']);
  });

  // The opener has three call sites, but a closure built there could still be handed to a fourth
  // skill. The whole word `openWritable` (not `openWritableDb`) is the skill's dependency: it may
  // live only in the apply, decide and run-start skills and in start.ts, which builds it exactly
  // three times, inline.
  const OPEN_WRITABLE_RE = /\bopenWritable\b/g;
  test('openWritable is named, among the reached files, only in the apply, decide and run-start skills and start.ts', () => {
    expect(reached.filter((p) => sourceOf(p).match(OPEN_WRITABLE_RE) !== null))
      .toEqual(['src/data-agent/skills/apply-skill.ts', 'src/data-agent/skills/decide-skill.ts',
        'src/data-agent/skills/run-start-skill.ts', 'src/data-agent/start.ts']);
  });

  test('start.ts names openWritable exactly three times', () => {
    expect(sourceOf('src/data-agent/start.ts').match(OPEN_WRITABLE_RE)).toEqual(['openWritable', 'openWritable', 'openWritable']);
  });

  test('no reached file loads a module through a non-literal import( or require(', () => {
    expect(reached.filter((p) => NON_LITERAL_LOAD_RE.test(sourceOf(p)))).toEqual([]);
  });
});
