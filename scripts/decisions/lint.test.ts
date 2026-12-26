import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeTempDirectory } from '../test-temp';
import { changedPaths, findCycle, lint, lintChangedPaths, parseArgs, type Git } from './lint';

const CLI = resolve(__dirname, 'lint.ts');
// The repository's own tsx: `npx tsx` run from a fixture outside the project asks the registry.
const TSX = resolve(__dirname, '../../node_modules/.bin/tsx');

// Git without the machine's own configuration: no global or system file, no network.
const HERMETIC = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

const ID = '2026-12-05-pin-37895';
const decision = (id = ID, beerId = 37895) => JSON.stringify({
  kind: 'pin',
  id,
  beer: { id: beerId, brewery: 'Brokreacja Brewery', name: 'TEST DRIVE', abv: 0.5 },
  links: [{ ontapRef: 'TEST DRIVE', breweryRef: 'Brokreacja Brewery' }],
  target: { bid: 5039134, brewery: 'Brokreacja', name: 'Test Drive' },
  outcome: { kind: 'set' },
});

const remapFile = (from: number, to: number, beerIds: number[], date = '2026-12-09') => JSON.stringify({
  kind: 'remap',
  id: `${date}-remap-${from}-${to}`,
  from,
  to,
  rows: beerIds.map((beerId) => ({ beerId, brewery: 'Old Nation', name: `B-${beerId}`, unrescued: null })),
});

/** A repository whose `main` holds src/a.ts and decisions/README.md, checked out on branch `pr`. */
function repo() {
  const dir = makeTempDirectory('wbb-decisions-lint-');
  const git: Git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: HERMETIC, stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (message: string) => {
    git(['add', '-A']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', message]);
  };
  git(['-c', 'init.defaultBranch=main', 'init', '-q']);
  write('src/a.ts', 'export {};\n');
  write('decisions/README.md', '# decisions\n');
  commit('base');
  git(['checkout', '-q', '-b', 'pr']);
  return { dir, git, write, commit };
}

describe('the decisions directory', () => {
  it('a directory with only README.md is ok with 0 files', () => {
    const r = repo();
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 0 file(s) ok'] });
  });

  it('no decisions directory at all is ok with 0 files', () => {
    const dir = makeTempDirectory('wbb-decisions-none-');
    expect(lint({ root: dir, base: null })).toEqual({ code: 0, lines: ['decisions: 0 file(s) ok'] });
  });

  it('a valid decision file is ok', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 1 file(s) ok'] });
  });

  it('a file that is not JSON is named', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, '{"kind": "pin",');
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 1, lines: [`decisions/${ID}.json: not valid JSON`] });
  });

  it('a file the schema refuses is named with the field', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision(ID, 37896));
    expect(lint({ root: r.dir, base: null, git: r.git }))
      .toEqual({ code: 1, lines: [`decisions/${ID}.json: decision file: beer.id: does not match the id`] });
  });

  it('the id inside the file must be the file name', () => {
    const r = repo();
    r.write('decisions/2026-12-06-pin-37895.json', decision());
    expect(lint({ root: r.dir, base: null, git: r.git }))
      .toEqual({ code: 1, lines: ['decisions/2026-12-06-pin-37895.json: decision file: id: does not match the file name'] });
  });

  // A redone decision gets a new date in its name: the superseded file left beside it would be run first
  // (files run in name order) and pin the target the owner rejected.
  it('two decision files for the same beer are refused, naming both', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('decisions/2026-12-07-pin-37895.json', decision('2026-12-07-pin-37895'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({
      code: 1,
      lines: [`decisions/2026-12-07-pin-37895.json: decides beer 37895 again (decisions/${ID}.json); at most one decision per beer in decisions/`],
    });
  });

  it('a third file for the same beer names the first one too', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('decisions/2026-12-06-pin-37895.json', decision('2026-12-06-pin-37895'));
    r.write('decisions/2026-12-07-pin-37895.json', decision('2026-12-07-pin-37895'));
    expect(lint({ root: r.dir, base: null, git: r.git }).lines).toEqual([
      `decisions/2026-12-06-pin-37895.json: decides beer 37895 again (decisions/${ID}.json); at most one decision per beer in decisions/`,
      `decisions/2026-12-07-pin-37895.json: decides beer 37895 again (decisions/${ID}.json); at most one decision per beer in decisions/`,
    ]);
  });

  it('decision files for two different beers are ok', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('decisions/2026-12-05-pin-37896.json', decision('2026-12-05-pin-37896', 37896));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 2 file(s) ok'] });
  });

  it.each([
    ['notes.txt'],
    ['2026-12-05-remap-1.json'],
    ['2026-12-05-pin-37895.json.bak'],
  ])('a stray file %s in the directory is named', (name) => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write(`decisions/${name}`, '{}');
    expect(lint({ root: r.dir, base: null, git: r.git }))
      .toEqual({ code: 1, lines: [`decisions/${name}: not a decision file (only <YYYY-MM-DD>-pin-<beer_id>.json, <YYYY-MM-DD>-remap-<from>-<to>.json, <YYYY-MM-DD>-release-<from>.json and README.md belong in decisions/)`] });
  });

  it('a remap file is ok, and counts as a decision file', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37586]));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 2 file(s) ok'] });
  });

  const releaseFile = (from: number, beerIds: number[], date = '2026-12-28') => JSON.stringify({
    kind: 'release', id: `${date}-release-${from}`, from,
    rows: beerIds.map((beerId) => ({ beerId, brewery: 'Old Nation', name: 'B-43', reviewClass: 'matcher_bug', unrescued: null, to: 'keep' })),
  });

  it('a release out of an issue and a remap back into it are a cycle through "no issue"', () => {
    const r = repo();
    r.write('decisions/2026-12-28-release-1061.json', releaseFile(1061, [37586]));
    r.write('decisions/2027-01-04-remap-0-1061.json', remapFile(0, 1061, [37586], '2027-01-04'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({
      code: 1,
      lines: ['decisions/2026-12-28-release-1061.json, decisions/2027-01-04-remap-0-1061.json: move beer 37586 in a cycle; a decision that moves a row back deletes the file it reverses'],
    });
  });

  it('a release of a row without an issue moves nothing: ok beside a remap of the row out of nowhere', () => {
    const r = repo();
    r.write('decisions/2026-12-28-release-0.json', releaseFile(0, [37586]));
    r.write('decisions/2027-01-04-remap-0-1061.json', remapFile(0, 1061, [37586], '2027-01-04'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 2 file(s) ok'] });
  });

  it.each([[831], [0]])('one row in two releases of the same from %i is refused', (from) => {
    const r = repo();
    r.write(`decisions/2026-12-28-release-${from}.json`, releaseFile(from, [37586, 37587]));
    r.write(`decisions/2027-01-04-release-${from}.json`, releaseFile(from, [37586], '2027-01-04'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({
      code: 1,
      lines: [`decisions/2027-01-04-release-${from}.json: releases beer 37586 out of #${from} again (decisions/2026-12-28-release-${from}.json); at most one release per row and issue in decisions/`],
    });
  });

  it('a pin and a remap of the same row are ok', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37895]));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 2 file(s) ok'] });
  });

  it('a row moved along a chain (parent, child, grandchild) is ok', () => {
    const r = repo();
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37586]));
    r.write('decisions/2026-12-20-remap-1061-1070.json', remapFile(1061, 1070, [37586], '2026-12-20'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 2 file(s) ok'] });
  });

  it('a row moved out of the same issue by two files is refused, naming both', () => {
    const r = repo();
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37586, 37587]));
    r.write('decisions/2026-12-10-remap-511-1062.json', remapFile(511, 1062, [37586], '2026-12-10'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({
      code: 1,
      lines: ['decisions/2026-12-10-remap-511-1062.json: moves beer 37586 out of #511 again (decisions/2026-12-09-remap-511-1061.json); at most one remap per row and issue in decisions/'],
    });
  });

  it('a forward and a reverse remap of a row are a cycle', () => {
    const r = repo();
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37586, 37587]));
    r.write('decisions/2026-12-12-remap-1061-511.json', remapFile(1061, 511, [37586], '2026-12-12'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({
      code: 1,
      lines: ['decisions/2026-12-09-remap-511-1061.json, decisions/2026-12-12-remap-1061-511.json: move beer 37586 in a cycle; a decision that moves a row back deletes the file it reverses'],
    });
  });

  it('a cycle through three issues is named with its three files', () => {
    const r = repo();
    r.write('decisions/2026-12-09-remap-511-1061.json', remapFile(511, 1061, [37586]));
    r.write('decisions/2026-12-10-remap-1061-1070.json', remapFile(1061, 1070, [37586], '2026-12-10'));
    r.write('decisions/2026-12-11-remap-1070-511.json', remapFile(1070, 511, [37586], '2026-12-11'));
    expect(lint({ root: r.dir, base: null, git: r.git }).lines).toEqual([
      'decisions/2026-12-09-remap-511-1061.json, decisions/2026-12-10-remap-1061-1070.json, decisions/2026-12-11-remap-1070-511.json: move beer 37586 in a cycle; a decision that moves a row back deletes the file it reverses',
    ]);
  });

  it('a subdirectory is a stray entry', () => {
    const r = repo();
    r.write('decisions/old/x.json', '{}');
    expect(lint({ root: r.dir, base: null, git: r.git }))
      .toEqual({ code: 1, lines: ['decisions/old: not a decision file (only <YYYY-MM-DD>-pin-<beer_id>.json, <YYYY-MM-DD>-remap-<from>-<to>.json, <YYYY-MM-DD>-release-<from>.json and README.md belong in decisions/)'] });
  });

  // A real decision is well under 2 KiB; GitHub's contents API stops sending a file's content above
  // 1 MB, and the service could then never run a merged one.
  it('a valid decision padded with whitespace to exactly 64 KiB is ok', () => {
    const r = repo();
    const body = decision();
    r.write(`decisions/${ID}.json`, body + ' '.repeat(65536 - body.length));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 0, lines: ['decisions: 1 file(s) ok'] });
  });

  it('one byte over 64 KiB is refused, naming the file and its size', () => {
    const r = repo();
    const body = decision();
    r.write(`decisions/${ID}.json`, body + ' '.repeat(65537 - body.length));
    expect(lint({ root: r.dir, base: null, git: r.git }))
      .toEqual({ code: 1, lines: [`decisions/${ID}.json: 65537 bytes, more than the 65536 a decision file may have`] });
  });

  // README.md is skipped by name: a directory under that name would hide everything in it.
  it('a directory named README.md is refused, and nothing in it is read', () => {
    const r = repo();
    rmSync(join(r.dir, 'decisions', 'README.md'));
    r.write(`decisions/README.md/${ID}.json`, '{}');
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 1, lines: ['decisions/README.md: not a regular file'] });
  });

  it('a symlink named README.md is refused', () => {
    const r = repo();
    r.write('elsewhere.md', '# elsewhere\n');
    rmSync(join(r.dir, 'decisions', 'README.md'));
    symlinkSync(join(r.dir, 'elsewhere.md'), join(r.dir, 'decisions', 'README.md'));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 1, lines: ['decisions/README.md: not a regular file'] });
  });

  it('a symlink under a decision name is not read through', () => {
    const r = repo();
    r.write('elsewhere.json', decision());
    symlinkSync(join(r.dir, 'elsewhere.json'), join(r.dir, 'decisions', `${ID}.json`));
    expect(lint({ root: r.dir, base: null, git: r.git })).toEqual({ code: 1, lines: [`decisions/${ID}.json: not a regular file`] });
  });

  it('a file named decisions is a problem, not an empty directory', () => {
    const dir = makeTempDirectory('wbb-decisions-file-');
    writeFileSync(join(dir, 'decisions'), '');
    expect(lint({ root: dir, base: null })).toEqual({ code: 1, lines: ['decisions: cannot be read as a directory'] });
  });

  it('a symlink named decisions is a problem even when it points to a directory of valid decisions', () => {
    const dir = makeTempDirectory('wbb-decisions-link-');
    mkdirSync(join(dir, 'elsewhere'));
    writeFileSync(join(dir, 'elsewhere', `${ID}.json`), decision());
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'decisions'));
    expect(lint({ root: dir, base: null })).toEqual({ code: 1, lines: ['decisions: a symlink, not a real directory'] });
  });
});

describe('a PR against its base', () => {
  it('a PR with only a decision file is ok', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.commit('decision');
    expect(changedPaths(r.git, 'main')).toEqual([`decisions/${ID}.json`]);
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({ code: 0, lines: ['decisions: 1 file(s) ok'] });
  });

  it('a PR with a decision file and a code file is refused, naming both', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('decision and code');
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({
      code: 1,
      lines: [`src/a.ts: changed together with a decision file (decisions/${ID}.json); a PR that carries a decision carries nothing else`],
    });
  });

  it('a PR with only code is ok', () => {
    const r = repo();
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('code');
    expect(changedPaths(r.git, 'main')).toEqual(['src/a.ts']);
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({ code: 0, lines: ['decisions: 0 file(s) ok'] });
  });

  it('a PR that changes decisions/README.md together with code is ok', () => {
    const r = repo();
    r.write('decisions/README.md', '# decisions, reworded\n');
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('readme and code');
    expect(changedPaths(r.git, 'main')).toEqual(['decisions/README.md', 'src/a.ts']);
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({ code: 0, lines: ['decisions: 0 file(s) ok'] });
  });

  it('a PR that deletes a merged decision file together with code is refused', () => {
    const r = repo();
    r.git(['checkout', '-q', 'main']);
    r.write(`decisions/${ID}.json`, decision());
    r.commit('decision on main');
    r.git(['checkout', '-q', '-b', 'cleanup']);
    rmSync(join(r.dir, 'decisions', `${ID}.json`));
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('delete decision and code');
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({
      code: 1,
      lines: [`src/a.ts: changed together with a decision file (decisions/${ID}.json); a PR that carries a decision carries nothing else`],
    });
  });

  it('moving a file into decisions/ unchanged names the source it removed', () => {
    const r = repo();
    r.git(['checkout', '-q', 'main']);
    r.write('src/fixture.json', decision());
    r.commit('a fixture on main');
    r.git(['checkout', '-q', '-b', 'move']);
    r.git(['mv', 'src/fixture.json', `decisions/${ID}.json`]);
    r.commit('move');
    // Precondition: git itself sees a rename here, which a plain --name-only would report by its destination only.
    expect(r.git(['diff', '-M', '--name-status', 'main...HEAD'])).toBe(`R100\tsrc/fixture.json\tdecisions/${ID}.json\n`);
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({
      code: 1,
      lines: [`src/fixture.json: changed together with a decision file (decisions/${ID}.json); a PR that carries a decision carries nothing else`],
    });
  });

  it('what main gained after the PR branched is not the PR\'s change', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.commit('decision');
    r.git(['checkout', '-q', 'main']);
    r.write('src/b.ts', 'export {};\n');
    r.commit('main moves on');
    r.git(['checkout', '-q', 'pr']);
    expect(r.git(['diff', '--name-only', 'main', 'HEAD'])).toBe(`decisions/${ID}.json\nsrc/b.ts\n`);
    expect(changedPaths(r.git, 'main')).toEqual([`decisions/${ID}.json`]);
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({ code: 0, lines: ['decisions: 1 file(s) ok'] });
  });

  it('a base git cannot resolve is a refusal, not an empty diff', () => {
    const r = repo();
    expect(lint({ root: r.dir, base: 'origin/main', git: r.git }))
      .toEqual({ code: 1, lines: ['cannot list the paths changed against origin/main (is its history fetched?)'] });
  });

  it('both kinds of problem are reported together', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, '[');
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('bad decision and code');
    expect(lint({ root: r.dir, base: 'main', git: r.git })).toEqual({
      code: 1,
      lines: [
        `decisions/${ID}.json: not valid JSON`,
        `src/a.ts: changed together with a decision file (decisions/${ID}.json); a PR that carries a decision carries nothing else`,
      ],
    });
  });
});

describe('lintChangedPaths', () => {
  it('no changed paths is no problem', () => {
    expect(lintChangedPaths([])).toEqual([]);
  });

  it('one line per path outside decisions/, each naming every decision file', () => {
    expect(lintChangedPaths(['decisions/a.json', 'decisions/README.md', 'decisions/b.json', 'src/x.ts', 'spec.md'])).toEqual([
      'src/x.ts: changed together with a decision file (decisions/a.json, decisions/b.json); a PR that carries a decision carries nothing else',
      'spec.md: changed together with a decision file (decisions/a.json, decisions/b.json); a PR that carries a decision carries nothing else',
    ]);
  });

  it('a path that only starts with the word is outside the directory', () => {
    expect(lintChangedPaths(['decisions/a.json', 'decisions-old.json'])).toEqual([
      'decisions-old.json: changed together with a decision file (decisions/a.json); a PR that carries a decision carries nothing else',
    ]);
  });
});

describe('parseArgs', () => {
  it.each([
    [[], { base: null }],
    [['--base', 'origin/main'], { base: 'origin/main' }],
  ])('%j is %j', (argv, expected) => {
    expect(parseArgs(argv)).toEqual(expected);
  });

  it.each([
    [['--base']],
    [['--base', '']],
    [['--base', '--output=x']],
    [['--base', 'main', 'extra']],
    [['--head', 'main']],
    [['main']],
  ])('%j is refused', (argv) => {
    expect(parseArgs(argv)).toBe(null);
  });
});

describe('the command', () => {
  const run = (cwd: string, args: string[]) =>
    spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: HERMETIC });

  it('prints the count and exits 0 on a clean PR', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.commit('decision');
    const out = run(r.dir, ['--base', 'main']);
    expect([out.status, out.stdout]).toEqual([0, 'decisions: 1 file(s) ok\n']);
  });

  it('prints one line per problem and exits 1', () => {
    const r = repo();
    r.write(`decisions/${ID}.json`, decision());
    r.write('src/a.ts', 'export const x = 1;\n');
    r.commit('decision and code');
    const out = run(r.dir, ['--base', 'main']);
    expect([out.status, out.stdout]).toEqual([
      1,
      `src/a.ts: changed together with a decision file (decisions/${ID}.json); a PR that carries a decision carries nothing else\n`,
    ]);
  });

  it('refuses arguments it does not take with exit 2 and the usage', () => {
    const r = repo();
    const out = run(r.dir, ['--base']);
    expect([out.status, out.stdout, out.stderr]).toEqual([2, '', 'usage: npm run -s decisions:lint -- [--base <ref>]\n']);
  });
});

describe('findCycle', () => {
  const move = (from: number, to: number) => ({ from, to, path: `decisions/x-remap-${from}-${to}.json` });

  test('a chain of 100 000 moves is no cycle, and does not exhaust the call stack', () => {
    const chain = Array.from({ length: 100_000 }, (_, i) => move(i + 1, i + 2));
    expect(findCycle(chain)).toBe(null);
  });

  test('a long chain that returns to its start names every file of the cycle once', () => {
    const chain = [...Array.from({ length: 4 }, (_, i) => move(i + 1, i + 2)), move(5, 1)];
    expect(findCycle(chain)).toEqual(chain.map((m) => m.path).sort());
  });

  test('a cycle off a chain names only the files of the cycle', () => {
    expect(findCycle([move(1, 2), move(2, 3), move(3, 2)])).toEqual([move(2, 3).path, move(3, 2).path].sort());
  });

  test('two branches into one issue are no cycle', () => {
    expect(findCycle([move(1, 3), move(2, 3), move(3, 4)])).toBe(null);
  });

  test('no moves: no cycle', () => {
    expect(findCycle([])).toBe(null);
  });
});
