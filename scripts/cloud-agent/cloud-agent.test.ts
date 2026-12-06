import { makeTempDirectory } from '../test-temp';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, rmSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * gate.sh and setup.sh run against stubs on PATH (node, python3, npm, id, runuser, chown) in a
 * throwaway git repository, so the tests make no network calls and touch nothing on this host:
 * which steps run in which order, the last stdout line, the exit code, the refusals (exit 3), the
 * root re-exec as the gate user, and the setup script's refusal on the bot's host and idempotence.
 */
const GATE = resolve(__dirname, 'gate.sh');
const SETUP = resolve(__dirname, 'setup.sh');

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

// The rig's own git calls and the script under test see only what the test gives them: not the GIT_*
// variables or the WBB_GATE_* flags of whoever launched the suite (the outer gate, a git hook).
const ownEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('WBB_GATE_') && !name.startsWith('GIT_')));

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, encoding: 'utf8', env: ownEnv() });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
}

function gitOut(cwd: string, ...args: string[]): string {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: ownEnv() }).stdout.trim();
}

interface GateRig { repo: string; bin: string; home: string; base: string; log: string; nodeDir: string; pyDir: string }

function gateRig(): GateRig {
  const repo = makeTempDirectory('wbb-gate-repo-');
  const bin = makeTempDirectory('wbb-gate-bin-');
  const home = makeTempDirectory('wbb-gate-home-');
  const base = makeTempDirectory('wbb-gate-base-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  mkdirSync(join(repo, 'scripts/cloud-agent'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  copyFileSync(GATE, join(repo, 'scripts/cloud-agent/gate.sh'));
  writeFileSync(join(repo, 'src/a.ts'), 'tracked\n');
  writeFileSync(join(repo, 'src/gone.ts'), 'tracked\n');
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');

  executable(join(bin, 'node'), 'echo "$NODE_V"');
  executable(join(bin, 'python3'), 'echo "Python $PY_V"');
  executable(join(bin, 'npm'), [
    'echo "npm $*" >> "$CALL_LOG"',
    'echo "$PATH" > "$PATH_LOG"',
    'echo "${WBB_GATE_TREE_PRINTED-unset}" >> "${TP_LOG:-/dev/null}"',
    // NESTED_GATE: during `npm test` start another gate, the way a test inside the suite might.
    'if [ "$*" = test ] && [ -n "${NESTED_GATE:-}" ]; then g=$NESTED_GATE; unset NESTED_GATE; bash "$g" > /dev/null 2> "$NESTED_ERR"; fi',
    '[ "$*" = "$FAIL_ARGS" ] && exit 7',
    'exit 0',
  ].join('\n'));
  executable(join(bin, 'id'), 'if [ "$1" = -u ]; then echo "$STUB_UID"; else exit "$ID_USER_EXIT"; fi');
  executable(join(bin, 'chown'), 'echo "chown $*" >> "$CALL_LOG"\nexit "$CHOWN_EXIT"');
  // MKTEMP_MOVE_HEAD=1 commits in the checkout at the moment the copy directory is made: the
  // checkout's HEAD then differs from what it was before the copy began.
  executable(join(bin, 'mktemp'), '[ "$MKTEMP_EXIT" = 0 ] || exit "$MKTEMP_EXIT"\n[ "${MKTEMP_MOVE_HEAD:-0}" != 1 ] || /usr/bin/git -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m moved\n[ -z "${MKTEMP_OUT:-}" ] || { echo "$MKTEMP_OUT"; exit 0; }\n/usr/bin/mktemp "$@"');
  executable(join(bin, 'rsync'), 'echo "rsync $*" >> "$RSYNC_LOG"\n/usr/bin/rsync "$@"\nrc=$?\n[ "$RSYNC_EXIT" = 0 ] || exit "$RSYNC_EXIT"\nexit "$rc"');
  // COPY_GIT_FAIL=<subcommand> makes `git -C <dir> <subcommand>` fail (the reads of the copy).
  executable(join(bin, 'git'), 'if [ "$1" = clone ] && [ "$CLONE_EXIT" != 0 ]; then exit "$CLONE_EXIT"; fi\nif [ "$1" = -C ] && [ "${3:-}" = "${COPY_GIT_FAIL:-none}" ]; then exit 128; fi\nexec /usr/bin/git "$@"');
  // The ownership check reads `stat -c %u`: STAT_UID stands in for the owner of the gate directory.
  executable(join(bin, 'stat'), '[ -z "${STAT_UID:-}" ] || { echo "$STAT_UID"; exit 0; }\nexec /usr/bin/stat "$@"');
  executable(join(bin, 'runuser'), 'echo "runuser $* (cwd $PWD)" >> "$CALL_LOG"\ngit rev-parse HEAD > "$HEAD_LOG" 2>&1\n[ "$RUNUSER_SILENT" != 1 ] || exit "$RUNUSER_EXIT"\necho "$RUNUSER_MARKER"\nexit "$RUNUSER_EXIT"');
  return { repo, bin, home, base, log, nodeDir: join(bin, 'no-node'), pyDir: join(bin, 'no-python') };
}

interface Stub { nodeV?: string; pyV?: string; failArgs?: string; uid?: string; runuserExit?: number; idUserExit?: number; mktempExit?: number; rsyncExit?: number; chownExit?: number; home?: string; cloneExit?: number; mktempOut?: string; cwd?: string; base?: string; statUid?: string; runuserSilent?: boolean; runuserMarker?: string; moveHead?: boolean; copyGitFail?: string; gitDir?: string; treePrinted?: boolean; tpLog?: string; nestedGate?: string; nestedErr?: string }

// The suite itself runs inside gate.sh in the cloud, and that outer gate hands WBB_GATE_TREE_PRINTED=1
// (and possibly other WBB_GATE_* overrides) to everything it starts. A script under test must see only
// what the test gives it, or "the tree line is printed" silently depends on who launched the suite.
const outerEnv = ownEnv;

function gate(r: GateRig, args: string[] = [], stub: Stub = {}) {
  const where = stub.cwd ?? r.repo;
  const res = spawnSync('bash', [join(where, 'scripts/cloud-agent/gate.sh'), ...args], {
    cwd: where,
    encoding: 'utf8',
    env: {
      ...outerEnv(),
      ...(stub.gitDir === undefined ? {} : { GIT_DIR: join(stub.gitDir, '.git'), GIT_WORK_TREE: stub.gitDir }),
      ...(stub.treePrinted ? { WBB_GATE_TREE_PRINTED: '1' } : {}),
      TP_LOG: stub.tpLog ?? '/dev/null',
      NESTED_GATE: stub.nestedGate ?? '',
      NESTED_ERR: stub.nestedErr ?? '/dev/null',
      PATH: `${r.bin}:${process.env.PATH ?? ''}`,
      WBB_GATE_NODE_DIR: r.nodeDir,
      WBB_GATE_PYTHON_DIR: r.pyDir,
      WBB_GATE_HOME: stub.home ?? r.home,
      WBB_GATE_DIR: stub.base ?? r.base,
      STAT_UID: stub.statUid ?? '0',
      RUNUSER_SILENT: stub.runuserSilent ? '1' : '0',
      RUNUSER_MARKER: stub.runuserMarker ?? 'GATE: PASS',
      CALL_LOG: r.log,
      PATH_LOG: join(r.bin, 'path.log'),
      NODE_V: stub.nodeV ?? 'v24.11.1',
      PY_V: stub.pyV ?? '3.13.1',
      FAIL_ARGS: stub.failArgs ?? 'never',
      STUB_UID: stub.uid ?? '1000',
      RUNUSER_EXIT: String(stub.runuserExit ?? 0),
      ID_USER_EXIT: String(stub.idUserExit ?? 0),
      MKTEMP_EXIT: String(stub.mktempExit ?? 0),
      RSYNC_EXIT: String(stub.rsyncExit ?? 0),
      CHOWN_EXIT: String(stub.chownExit ?? 0),
      CLONE_EXIT: String(stub.cloneExit ?? 0),
      MKTEMP_OUT: stub.mktempOut ?? '',
      MKTEMP_MOVE_HEAD: stub.moveHead ? '1' : '0',
      COPY_GIT_FAIL: stub.copyGitFail ?? 'none',
      RSYNC_LOG: join(r.bin, 'rsync.log'),
      HEAD_LOG: join(r.bin, 'head.log'),
    },
  });
  const calls = readFileSync(r.log, 'utf8').split('\n').filter((l) => l !== '');
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, calls };
}

/** The one fresh copy directory the root gate made under the gate directory (its `.out` log sits beside it). */
const copyOf = (r: GateRig) => join(r.base, readdirSync(r.base).filter((n) => !n.endsWith('.out'))[0]);

const lastLine = (text: string) => text.split('\n').slice(0, -1).at(-1);

describe('scripts/cloud-agent/gate.sh', () => {
  test('runs ci, test, typecheck, build in that order and ends with GATE: PASS, exit 0', () => {
    const res = gate(gateRig());
    expect(res.code).toBe(0);
    expect(res.calls).toEqual(['npm ci', 'npm test', 'npm run typecheck', 'npm run build']);
    expect(lastLine(res.stdout)).toBe('GATE: PASS');
  });

  test('a failing npm test is GATE: FAIL test with that exit code, and nothing runs after it', () => {
    const res = gate(gateRig(), [], { failArgs: 'test' });
    expect(res.code).toBe(7);
    expect(res.calls).toEqual(['npm ci', 'npm test']);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL test');
  });

  test('a failing npm ci is GATE: FAIL ci and no test step starts', () => {
    const res = gate(gateRig(), [], { failArgs: 'ci' });
    expect(res.code).toBe(7);
    expect(res.calls).toEqual(['npm ci']);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL ci');
  });

  test.each([['typecheck', 'run typecheck'], ['build', 'run build'], ['test', 'test']])('--only %s runs npm ci and that one step', (only, step) => {
    const res = gate(gateRig(), ['--only', only]);
    expect(res.code).toBe(0);
    expect(res.calls).toEqual(['npm ci', `npm ${step}`]);
    expect(lastLine(res.stdout)).toBe('GATE: PASS');
  });

  test('puts the python directory, then the node directory, first on PATH for the steps', () => {
    const r = gateRig();
    gate(r);
    expect(readFileSync(join(r.bin, 'path.log'), 'utf8').split(':').slice(0, 3)).toEqual([r.pyDir, r.nodeDir, r.bin]);
  });

  test.each([['v22.12.0'], ['v23.0.0'], ['v25.1.0'], ['']])('node %j is refused with exit 3 naming node, and no step runs', (nodeV) => {
    const res = gate(gateRig(), [], { nodeV });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: node is '${nodeV}', need v24.x\n`);
    expect(res.calls).toEqual([]);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
  });

  test.each([['3.11.18'], ['2.7.18'], ['3.9.0']])('python %s is refused with exit 3 naming python, and no step runs', (pyV) => {
    const res = gate(gateRig(), [], { pyV });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: python3 is '${pyV}', need >= 3.12\n`);
    expect(res.calls).toEqual([]);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
  });

  test.each([['3.12.0'], ['3.13.1'], ['3.20.0']])('python %s passes the check', (pyV) => {
    expect(gate(gateRig(), [], { pyV }).code).toBe(0);
  });

  test.each([[['--bogus']], [['--only']], [['--only', 'lint']], [['test']]])('%j is usage on stderr, exit 2, nothing run', (args) => {
    const res = gate(gateRig(), args);
    expect(res.code).toBe(2);
    expect(res.stderr).toBe('usage: bash scripts/cloud-agent/gate.sh [--only test|typecheck|build]\n');
    expect(res.stdout).toBe('');
    expect(res.calls).toEqual([]);
  });

  test('as root the copy is an independent repository with the working tree laid over it, and the gate re-runs as wbbagent with the same arguments', () => {
    const r = gateRig();
    writeFileSync(join(r.repo, 'src/a.ts'), 'edited\n');
    writeFileSync(join(r.repo, 'src/new-file.ts'), 'untracked\n');
    rmSync(join(r.repo, 'src/gone.ts'));
    mkdirSync(join(r.repo, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(r.repo, 'node_modules/pkg/index.js'), 'dep\n');
    const res = gate(r, ['--only', 'build'], { uid: '0', runuserExit: 0 });
    expect(readdirSync(r.base).filter((n) => !n.endsWith('.out'))).toHaveLength(1);
    const dir = copyOf(r);
    expect(res.code).toBe(0);
    expect(res.calls).toEqual([
      `chown -R wbbagent: ${dir}`,
      `runuser -u wbbagent -- env HOME=${r.home} PATH=${r.pyDir}:${r.nodeDir}:${r.bin}:${process.env.PATH ?? ''} WBB_GATE_TREE_PRINTED=1 bash scripts/cloud-agent/gate.sh --only build (cwd ${dir})`,
    ]);
    expect(lstatSync(join(dir, '.git')).isDirectory()).toBe(true);
    expect(gitOut(dir, 'rev-parse', 'HEAD')).toBe(gitOut(r.repo, 'rev-parse', 'HEAD'));
    expect(readFileSync(join(dir, 'src/a.ts'), 'utf8')).toBe('edited\n');
    expect(readFileSync(join(dir, 'src/new-file.ts'), 'utf8')).toBe('untracked\n');
    expect(existsSync(join(dir, 'src/gone.ts'))).toBe(false);
    expect(existsSync(join(dir, 'node_modules'))).toBe(false);
    expect(res.stderr).toBe(`gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} dirty\ngate ran in ${dir}\n`);
    expect(lastLine(res.stdout)).toBe('GATE: PASS');
  });

  test('from a LINKED worktree (.git is a pointer file) the copy still has its own .git directory and working git', () => {
    const r = gateRig();
    const wt = join(makeTempDirectory('wbb-gate-wt-'), 'wt');
    git(r.repo, 'worktree', 'add', '-q', '--detach', wt);
    expect(lstatSync(join(wt, '.git')).isFile()).toBe(true);
    const res = gate(r, [], { uid: '0', cwd: wt });
    const dir = copyOf(r);
    expect(res.code).toBe(0);
    expect(lstatSync(join(dir, '.git')).isDirectory()).toBe(true);
    expect(gitOut(dir, 'rev-parse', 'HEAD')).toBe(gitOut(wt, 'rev-parse', 'HEAD'));
    expect(spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).status).toBe(0);
  });

  test('git inside the copy answers with the checkout\'s own commit', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0' });
    expect(res.code).toBe(0);
    expect(readFileSync(join(r.bin, 'head.log'), 'utf8')).toBe(`${gitOut(r.repo, 'rev-parse', 'HEAD')}\n`);
  });

  test('as root the exit code of the re-run is the exit code of the gate', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit: 7, runuserMarker: 'GATE: FAIL test' });
    expect(res.code).toBe(7);
  });

  test('as root GATE: PASS from the re-run with a non-zero exit code is not trusted: GATE: FAIL preflight, exit 3, both values on stderr', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit: 7, runuserMarker: 'GATE: PASS' });
    const dir = copyOf(r);
    expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
      code: 3,
      stdout: 'GATE: PASS\nGATE: FAIL preflight\n',
      stderr: `gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\ngate ran in ${dir}\ngate: the re-run printed 'GATE: PASS' but exited 7; not trusting the marker\n`,
    });
  });

  test('as root GATE: FAIL from the re-run with exit code 0 is not trusted: GATE: FAIL preflight, exit 3, both values on stderr', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit: 0, runuserMarker: 'GATE: FAIL build' });
    const dir = copyOf(r);
    expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
      code: 3,
      stdout: 'GATE: FAIL build\nGATE: FAIL preflight\n',
      stderr: `gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\ngate ran in ${dir}\ngate: the re-run printed 'GATE: FAIL build' but exited 0; not trusting the marker\n`,
    });
  });

  test('as root a matching FAIL marker and non-zero code pass through unchanged', () => {
    const res = gate(gateRig(), [], { uid: '0', runuserExit: 9, runuserMarker: 'GATE: FAIL typecheck' });
    expect({ code: res.code, stdout: res.stdout }).toEqual({ code: 9, stdout: 'GATE: FAIL typecheck\n' });
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  test('the tree line does not depend on WBB_GATE_* variables of whoever launched the suite', () => {
    // In the cloud the suite runs inside gate.sh, which exports WBB_GATE_TREE_PRINTED=1 to its child.
    vi.stubEnv('WBB_GATE_TREE_PRINTED', '1');
    const r = gateRig();
    const res = gate(r);
    expect(res.stderr).toBe(`gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\n`);
  });

  test('a clean tree is named once on stderr, before any step, with the commit', () => {
    const r = gateRig();
    const res = gate(r);
    expect(res.stderr).toBe(`gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\n`);
  });

  test.each([
    ['an edited tracked file', (repo: string) => writeFileSync(join(repo, 'src/a.ts'), 'edited\n')],
    ['an untracked file', (repo: string) => writeFileSync(join(repo, 'src/new.ts'), 'new\n')],
  ])('%s makes the named tree dirty', (_label, touch) => {
    const r = gateRig();
    touch(r.repo);
    const res = gate(r);
    expect(res.stderr).toBe(`gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} dirty\n`);
  });

  test('a refusal prints no tree line (nothing was checked)', () => {
    const res = gate(gateRig(), [], { nodeV: 'v22.0.0' });
    expect(res.stderr).toBe("gate: refusing to run: node is 'v22.0.0', need v24.x\n");
  });

  test('as root the tree line names the copy that is tested, once: the re-run is told not to print its own', () => {
    const r = gateRig();
    writeFileSync(join(r.repo, 'src/new.ts'), 'new\n');
    const res = gate(r, [], { uid: '0' });
    expect(res.stderr.split('\n').filter((l) => l.startsWith('gate tree:'))).toEqual([`gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} dirty`]);
    expect(res.calls[1]).toContain(' WBB_GATE_TREE_PRINTED=1 bash ');
  });

  test('as root the tree line is read from the copy: a commit made in the checkout while the copy is being made is the commit named', () => {
    const r = gateRig();
    const before = gitOut(r.repo, 'rev-parse', 'HEAD');
    const res = gate(r, [], { uid: '0', moveHead: true });
    const dir = copyOf(r);
    const copyHead = gitOut(dir, 'rev-parse', 'HEAD');
    expect({ code: res.code, moved: copyHead !== before, stderr: res.stderr }).toEqual({
      code: 0,
      moved: true,
      stderr: `gate tree: ${copyHead} clean\ngate ran in ${dir}\n`,
    });
  });

  test.each([
    ['an uncommitted edit in the checkout', 'dirty', (repo: string) => writeFileSync(join(repo, 'src/a.ts'), 'edited\n')],
    ['only .env, .env.* and tmp/ in the checkout (excluded from the copy)', 'clean', (repo: string) => {
      writeFileSync(join(repo, '.env'), 'SECRET=1\n');
      writeFileSync(join(repo, '.env.production'), 'SECRET=2\n');
      mkdirSync(join(repo, 'tmp'));
      writeFileSync(join(repo, 'tmp/scratch.txt'), 'scratch\n');
    }],
  ])('as root %s names the copy %s', (_label, state, touch) => {
    const r = gateRig();
    touch(r.repo);
    const res = gate(r, [], { uid: '0' });
    const dir = copyOf(r);
    expect(res.stderr).toBe(`gate tree: ${gitOut(dir, 'rev-parse', 'HEAD')} ${state}\ngate ran in ${dir}\n`);
  });

  test.each([['rev-parse'], ['status']])('as root a failing git %s on the copy is exit 3, GATE: FAIL preflight, no tree line, no chown or re-run', (sub) => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', copyGitFail: sub });
    const dir = copyOf(r);
    expect({ code: res.code, stderr: res.stderr, last: lastLine(res.stdout), calls: res.calls }).toEqual({
      code: 3,
      stderr: `gate: refusing to run: git could not read HEAD and status of the copy ${dir} (the copy is left there)\n`,
      last: 'GATE: FAIL preflight',
      calls: [],
    });
  });

  // Another repository with a different HEAD: what an inherited GIT_DIR/GIT_WORK_TREE would point git at.
  const otherRepo = (): string => {
    const other = makeTempDirectory('wbb-gate-other-');
    writeFileSync(join(other, 'other.txt'), 'another repository\n');
    git(other, 'init', '-q');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'other');
    return other;
  };

  test('not as root, an inherited GIT_DIR and GIT_WORK_TREE do not redirect the tree line to another repository', () => {
    const r = gateRig();
    const other = otherRepo();
    const res = gate(r, [], { gitDir: other });
    expect({ differ: gitOut(other, 'rev-parse', 'HEAD') !== gitOut(r.repo, 'rev-parse', 'HEAD'), stderr: res.stderr }).toEqual({
      differ: true,
      stderr: `gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\n`,
    });
  });

  test('as root, an inherited GIT_DIR and GIT_WORK_TREE do not redirect the copy or its tree line to another repository', () => {
    const r = gateRig();
    const other = otherRepo();
    const res = gate(r, [], { uid: '0', gitDir: other });
    const dir = copyOf(r);
    expect({ code: res.code, stderr: res.stderr }).toEqual({
      code: 0,
      stderr: `gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\ngate ran in ${dir}\n`,
    });
  });

  test('the child reads WBB_GATE_TREE_PRINTED and clears it: npm does not see it', () => {
    const r = gateRig();
    const tpLog = join(r.bin, 'tp.log');
    writeFileSync(tpLog, '');
    gate(r, ['--only', 'test'], { treePrinted: true, tpLog });
    expect(readFileSync(tpLog, 'utf8')).toBe('unset\nunset\n');
  });

  test('a gate started by a step of a run that was told the tree is printed still prints its own tree line', () => {
    const r = gateRig();
    const nestedErr = join(r.bin, 'nested.err');
    const res = gate(r, ['--only', 'test'], { treePrinted: true, nestedGate: join(r.repo, 'scripts/cloud-agent/gate.sh'), nestedErr });
    expect({ outer: res.stderr, nested: readFileSync(nestedErr, 'utf8') }).toEqual({
      outer: '',
      nested: `gate tree: ${gitOut(r.repo, 'rev-parse', 'HEAD')} clean\n`,
    });
  });

  test.each([[0, 3], [7, 7]])('as root a last line that is not a valid marker (GATE: FAILURE) with exit %i is GATE: FAIL preflight appended, exit %i', (runuserExit, code) => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit, runuserMarker: 'GATE: FAILURE' });
    expect({ code: res.code, stdout: res.stdout }).toEqual({ code, stdout: 'GATE: FAILURE\nGATE: FAIL preflight\n' });
  });

  test.each(['preflight', 'ci', 'test', 'typecheck', 'build'])('as root GATE: FAIL %s with a non-zero exit is a valid marker and is passed through', (step) => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit: 5, runuserMarker: `GATE: FAIL ${step}` });
    expect({ code: res.code, stdout: res.stdout }).toEqual({ code: 5, stdout: `GATE: FAIL ${step}\n` });
  });

  test('a re-run that was told the tree is printed does not print it again', () => {
    const r = gateRig();
    const res = spawnSync('bash', [join(r.repo, 'scripts/cloud-agent/gate.sh')], {
      cwd: r.repo, encoding: 'utf8',
      env: { ...outerEnv(), PATH: `${r.bin}:${process.env.PATH ?? ''}`, WBB_GATE_NODE_DIR: r.nodeDir, WBB_GATE_PYTHON_DIR: r.pyDir, WBB_GATE_TREE_PRINTED: '1',
        CALL_LOG: r.log, PATH_LOG: join(r.bin, 'path.log'), NODE_V: 'v24.11.1', PY_V: '3.13.1', FAIL_ARGS: 'never', STUB_UID: '1000', ID_USER_EXIT: '0' },
    });
    expect({ code: res.status, stderr: res.stderr }).toEqual({ code: 0, stderr: '' });
  });

  test('as root a missing gate user is exit 3 with GATE: FAIL preflight, nothing copied', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', idUserExit: 1 });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe('gate: refusing to run: user wbbagent does not exist (run scripts/cloud-agent/setup.sh)\n');
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([]);
    expect(readdirSync(r.base)).toEqual([]);
  });

  test('as root a gate-user home that is missing is exit 3 naming the path', () => {
    const r = gateRig();
    const missing = join(r.home, 'nope');
    const res = gate(r, [], { uid: '0', home: missing });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: the home of wbbagent, ${missing}, is missing or not a directory\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([]);
  });

  test('as root a failing mktemp is exit 3 and nothing runs', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', mktempExit: 1 });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: mktemp could not create a directory under ${r.base}\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([]);
  });

  test('as root a failing rsync is exit 3, names the partial copy it leaves, and does not chown or re-run', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', rsyncExit: 23 });
    const dir = copyOf(r);
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: rsync into ${dir} failed (the partial copy is left there)\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([]);
  });

  test('as root a failing git clone is exit 3 naming the directory, with no rsync, chown or re-run', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', cloneExit: 128 });
    const dir = copyOf(r);
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: git clone into ${dir} failed (the partial copy is left there)\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([]);
    expect(existsSync(join(r.bin, 'rsync.log'))).toBe(false);
  });

  test('as root outside a git work tree is exit 3 with a clear message and nothing copied', () => {
    const r = gateRig();
    const plain = makeTempDirectory('wbb-gate-plain-');
    mkdirSync(join(plain, 'scripts/cloud-agent'), { recursive: true });
    copyFileSync(GATE, join(plain, 'scripts/cloud-agent/gate.sh'));
    const res = gate(r, [], { uid: '0', cwd: plain });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: ${plain} is not a git work tree, so there is nothing to clone\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(readdirSync(r.base)).toEqual([]);
  });

  test.each([['/tmp/elsewhere'], ['relative-dir']])('as root a copy directory %s outside the gate home is refused before any --delete rsync', (out) => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', mktempOut: out });
    expect(res.code).toBe(3);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.stderr).toBe(`gate: refusing to run: the copy directory '${out}' is not inside ${r.base}; not copying\n`);
    expect(existsSync(join(r.bin, 'rsync.log'))).toBe(false);
  });

  test('as root a failing chown is exit 3 and the gate does not run', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', chownExit: 1 });
    const dir = copyOf(r);
    expect(res.code).toBe(3);
    expect(res.stderr).toBe(`gate: refusing to run: chown of ${dir} to wbbagent failed\n`);
    expect(lastLine(res.stdout)).toBe('GATE: FAIL preflight');
    expect(res.calls).toEqual([`chown -R wbbagent: ${dir}`]);
  });

  test('as root the copy lives under the gate directory, not in the gate user\'s home, and only the leaf is handed over', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0' });
    const dir = copyOf(r);
    expect({ code: res.code, parent: join(dir, '..'), homeEntries: readdirSync(r.home), chown: res.calls[0] })
      .toEqual({ code: 0, parent: r.base, homeEntries: [], chown: `chown -R wbbagent: ${dir}` });
  });

  test('as root neither .env, .env.*, nor tmp/ of the checkout reaches the copy, and the rsync names those exclusions', () => {
    const r = gateRig();
    writeFileSync(join(r.repo, '.env'), 'SECRET=1\n');
    writeFileSync(join(r.repo, '.env.production'), 'SECRET=2\n');
    mkdirSync(join(r.repo, 'tmp'));
    writeFileSync(join(r.repo, 'tmp/scratch.txt'), 'scratch\n');
    writeFileSync(join(r.repo, 'src/kept.ts'), 'kept\n');
    const res = gate(r, [], { uid: '0' });
    const dir = copyOf(r);
    expect({
      code: res.code,
      present: [existsSync(join(dir, '.env')), existsSync(join(dir, '.env.production')), existsSync(join(dir, 'tmp')), existsSync(join(dir, 'src/kept.ts'))],
      rsync: readFileSync(join(r.bin, 'rsync.log'), 'utf8'),
    }).toEqual({
      code: 0,
      present: [false, false, false, true],
      rsync: `rsync -a --delete --exclude=/.git --exclude=/node_modules --exclude=/.env --exclude=/.env.* --exclude=/tmp ./ ${dir}/\n`,
    });
  });

  test.each([
    ['missing', undefined],
    ['a file', 'file'],
  ])('as root a gate directory that is %s is exit 3 saying to run setup.sh, nothing copied', (_label, kind) => {
    const r = gateRig();
    const base = join(r.home, 'wbb-gate-absent');
    if (kind === 'file') writeFileSync(base, 'x');
    const res = gate(r, [], { uid: '0', base });
    expect({ code: res.code, stderr: res.stderr, last: lastLine(res.stdout), calls: res.calls }).toEqual({
      code: 3,
      stderr: `gate: refusing to run: ${base} is missing, not a directory or not owned by root (run scripts/cloud-agent/setup.sh)\n`,
      last: 'GATE: FAIL preflight',
      calls: [],
    });
  });

  test('as root a gate directory owned by someone else is exit 3, nothing copied', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', statUid: '1001' });
    expect({ code: res.code, stderr: res.stderr, last: lastLine(res.stdout), entries: readdirSync(r.base) }).toEqual({
      code: 3,
      stderr: `gate: refusing to run: ${r.base} is missing, not a directory or not owned by root (run scripts/cloud-agent/setup.sh)\n`,
      last: 'GATE: FAIL preflight',
      entries: [],
    });
  });

  test('as root a gate directory that is a symlink is refused', () => {
    const r = gateRig();
    const link = join(r.home, 'link-to-base');
    symlinkSync(r.base, link);
    const res = gate(r, [], { uid: '0', base: link });
    expect({ code: res.code, last: lastLine(res.stdout), entries: readdirSync(r.base) }).toEqual({ code: 3, last: 'GATE: FAIL preflight', entries: [] });
  });

  test('as root a re-run that fails without printing GATE: gets GATE: FAIL preflight as the last stdout line and keeps its exit code', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserSilent: true, runuserExit: 126 });
    expect({ code: res.code, stdout: res.stdout }).toEqual({ code: 126, stdout: 'GATE: FAIL preflight\n' });
  });

  test('as root a silent re-run that exits 0 is still a failure: GATE: FAIL preflight and exit 3', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserSilent: true, runuserExit: 0 });
    expect({ code: res.code, stdout: res.stdout }).toEqual({ code: 3, stdout: 'GATE: FAIL preflight\n' });
  });

  test('as root the child\'s own GATE: line is passed through once and not doubled by the parent', () => {
    const r = gateRig();
    const res = gate(r, [], { uid: '0', runuserExit: 7, runuserMarker: 'GATE: FAIL test' });
    expect(res.stdout).toBe('GATE: FAIL test\n');
  });

  test('not as root it runs in place and never copies or switches user', () => {
    const r = gateRig();
    const res = gate(r, ['--only', 'test']);
    expect(res.calls).toEqual(['npm ci', 'npm test']);
    expect(readdirSync(r.base)).toEqual([]);
  });
});

interface SetupRig { root: string; bin: string; log: string }

function setupRig(opts: { python?: string[]; node24?: boolean; nodeV?: string; npm?: boolean; logMkdir?: boolean } = {}): SetupRig {
  const root = makeTempDirectory('wbb-setup-root-');
  const bin = makeTempDirectory('wbb-setup-bin-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  mkdirSync(join(root, 'usr/bin'), { recursive: true });
  for (const py of opts.python ?? ['python3.11', 'python3.12', 'python3.13']) executable(join(root, 'usr/bin', py), 'true');
  if (opts.node24 ?? true) {
    mkdirSync(join(root, 'opt/node24/bin'), { recursive: true });
    executable(join(root, 'opt/node24/bin/node'), `echo ${opts.nodeV ?? 'v24.11.1'}`);
    if (opts.npm ?? true) executable(join(root, 'opt/node24/bin/npm'), 'true');
  }
  executable(join(bin, 'apt-get'), 'echo "apt-get $*" >> "$CALL_LOG"');
  executable(join(bin, 'curl'), [
    'echo "curl $*" >> "$CALL_LOG"',
    'if [ "${CURL_OK:-0}" != 1 ]; then exit 1; fi',
    'if [ "$3" = -o ]; then echo tarball > "$4"; else echo "abc123  node-v24.1.0-linux-x64.tar.xz"; fi',
  ].join('\n'));
  executable(join(bin, 'tar'), 'echo "tar $*" >> "$CALL_LOG"');
  executable(join(bin, 'sha256sum'), 'echo "sha256sum $*" >> "$CALL_LOG"\n# Read the pipe to its end: a stub that exits early makes the upstream printf die of SIGPIPE under pipefail.\ncat > /dev/null\nexit "${SHA_EXIT:-1}"');
  // Opt-in: a logging mkdir that still creates the directory, so the call's exact arguments are visible.
  if (opts.logMkdir) executable(join(bin, 'mkdir'), 'echo "mkdir $*" >> "$CALL_LOG"\nexec /bin/mkdir "$@"');
  executable(join(bin, 'useradd'), 'echo "useradd $*" >> "$CALL_LOG"\ntouch "$WBB_HOST_ROOT/.user-created"\nmkdir -p "$WBB_HOST_ROOT/home/wbbagent"');
  executable(join(bin, 'id'), '[ -e "$WBB_HOST_ROOT/.user-created" ]');
  executable(join(bin, 'getent'), 'echo "wbbagent:x:1001:1001::${AGENT_HOME:-/home/wbbagent}:/bin/bash"');
  executable(join(bin, 'uname'), 'echo "${UNAME_M:-x86_64}"');
  // Not logged under the apt/useradd calls' order by accident: chown is a call the script makes on purpose, so it is pinned.
  executable(join(bin, 'chown'), 'echo "chown $*" >> "$CALL_LOG"');
  return { root, bin, log };
}

function setup(r: SetupRig, curlOk = false, shaExit = 1, extraEnv: Record<string, string> = {}) {
  const res = spawnSync('bash', [SETUP], {
    encoding: 'utf8',
    env: { ...outerEnv(), PATH: `${r.bin}:${process.env.PATH ?? ''}`, WBB_HOST_ROOT: r.root, CALL_LOG: r.log, CURL_OK: curlOk ? '1' : '0', SHA_EXIT: String(shaExit), TMPDIR: r.bin, ...extraEnv },
  });
  const calls = readFileSync(r.log, 'utf8').split('\n').filter((l) => l !== '');
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, calls };
}

describe('scripts/cloud-agent/setup.sh', () => {
  test.each([['etc/wbb-data-agent'], ['opt/warsaw-beer-bot']])('refuses on the bot host (%s exists) and does nothing', (marker) => {
    const r = setupRig();
    mkdirSync(join(r.root, marker), { recursive: true });
    const res = setup(r);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('setup: refusing to run: this looks like the bot host (/etc/wbb-data-agent or /opt/warsaw-beer-bot exists)\n');
    expect(res.calls).toEqual([]);
  });

  test('without python 3.13 or 3.12 it fails with a message before installing anything', () => {
    const res = setup(setupRig({ python: ['python3.11'] }));
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('setup: neither /usr/bin/python3.13 nor /usr/bin/python3.12 exists; the gate needs python >= 3.12\n');
    expect(res.calls).toEqual([]);
  });

  test('installs the packages, links python3 to 3.13 and creates wbbagent without sudo or a password', () => {
    const r = setupRig();
    const res = setup(r);
    expect(res.code).toBe(0);
    expect(res.calls).toEqual([
      'apt-get update',
      'apt-get install -y sqlite3 rsync xz-utils acl',
      'useradd --create-home --shell /bin/bash wbbagent',
      `chown root:root ${r.root}/opt/wbb-gate`,
    ]);
    expect(readlinkSync(join(r.root, 'opt/wbb-python/python3'))).toBe('/usr/bin/python3.13');
  });

  test('falls back to python 3.12 when 3.13 is absent', () => {
    const r = setupRig({ python: ['python3.11', 'python3.12'] });
    setup(r);
    expect(readlinkSync(join(r.root, 'opt/wbb-python/python3'))).toBe('/usr/bin/python3.12');
  });

  test('a second run is idempotent: exit 0, no user created again, same link, no download', () => {
    const r = setupRig();
    setup(r);
    const second = setup(r);
    expect(second.code).toBe(0);
    expect(second.calls).toEqual([
      'apt-get update',
      'apt-get install -y sqlite3 rsync xz-utils acl',
      'useradd --create-home --shell /bin/bash wbbagent',
      `chown root:root ${r.root}/opt/wbb-gate`,
      'apt-get update',
      'apt-get install -y sqlite3 rsync xz-utils acl',
      `chown root:root ${r.root}/opt/wbb-gate`,
    ]);
    expect(readlinkSync(join(r.root, 'opt/wbb-python/python3'))).toBe('/usr/bin/python3.13');
  });

  test('downloads Node 24 only when /opt/node24 does not already hold v24', () => {
    const res = setup(setupRig({ node24: false }));
    expect(res.code).toBe(1);
    expect(res.calls.filter((c) => c.startsWith('curl'))).toEqual(['curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt']);
  });
});

describe('scripts/cloud-agent/setup.sh node 24', () => {
  test('a sha256 mismatch stops before extraction: tar is never called and the exit is non-zero', () => {
    const r = setupRig({ node24: false });
    const res = setup(r, true);
    expect(res.code).toBe(1);
    expect(res.calls.filter((c) => c.startsWith('tar'))).toEqual([]);
    expect(res.calls.filter((c) => c.startsWith('sha256sum'))).toEqual(['sha256sum -c -']);
  });

  test('a matching checksum extracts the tarball into /opt/node24 with exactly these arguments', () => {
    const r = setupRig({ node24: false, logMkdir: true });
    const res = setup(r, true, 0);
    const downloaded = `${r.bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tmp\\.[A-Za-z0-9]+/node24\\.tar\\.xz`;
    // The stub tar extracts nothing, so the script's last `node -v` fails; only the two calls are pinned.
    expect({
      mkdir: res.calls.filter((c) => c.startsWith('mkdir') && c.includes('node24')),
      tar: res.calls.filter((c) => c.startsWith('tar')),
    }).toEqual({
      mkdir: [`mkdir -p ${r.root}/opt/node24`],
      tar: [expect.stringMatching(new RegExp(`^tar -xJf ${downloaded} -C ${r.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/opt/node24 --strip-components=1$`))],
    });
  });

  test('an existing /opt/node24/bin/node that is not v24 is refused, nothing installed or extracted', () => {
    const res = setup(setupRig({ nodeV: 'v22.5.0' }), true);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('setup: /opt/node24/bin/node exists but is not a complete Node 24 (v24.x with an executable bin/npm); refusing to extract over it\n');
    expect(res.calls).toEqual([]);
  });

  test('a node that reports v24 but has no executable npm is a half-extracted install: refused, nothing installed or extracted', () => {
    const res = setup(setupRig({ npm: false }), true);
    expect({ code: res.code, stderr: res.stderr, calls: res.calls }).toEqual({
      code: 1,
      stderr: 'setup: /opt/node24/bin/node exists but is not a complete Node 24 (v24.x with an executable bin/npm); refusing to extract over it\n',
      calls: [],
    });
  });
});

describe('scripts/cloud-agent/setup.sh machine and account checks', () => {
  test.each([['aarch64'], ['armv7l']])('on %s it refuses before any download or install', (arch) => {
    const res = setup(setupRig({ node24: false }), true, 0, { UNAME_M: arch });
    expect({ code: res.code, stderr: res.stderr, calls: res.calls }).toEqual({
      code: 1,
      stderr: `setup: this machine is ${arch}, not x86_64; the Node 24 archive this script installs is linux-x64\n`,
      calls: [],
    });
  });

  test('creates /opt/wbb-gate as a root-owned 0755 directory', () => {
    const r = setupRig();
    setup(r);
    expect(lstatSync(join(r.root, 'opt/wbb-gate')).mode & 0o7777).toBe(0o755);
    expect(lstatSync(join(r.root, 'opt/wbb-gate')).isDirectory()).toBe(true);
  });

  test('an existing wbbagent whose home directory does not exist is refused with that path, and /opt/wbb-gate is not made', () => {
    const r = setupRig();
    writeFileSync(join(r.root, '.user-created'), '');
    const res = setup(r, false, 1, { AGENT_HOME: '/srv/wbbagent-home' });
    expect({ code: res.code, stderr: res.stderr, gate: existsSync(join(r.root, 'opt/wbb-gate')) }).toEqual({
      code: 1,
      stderr: "setup: user wbbagent exists but its home directory '/srv/wbbagent-home' is missing or not a directory\n",
      gate: false,
    });
  });

  test('an existing wbbagent whose home is a file, not a directory, is refused', () => {
    const r = setupRig();
    writeFileSync(join(r.root, '.user-created'), '');
    mkdirSync(join(r.root, 'srv'));
    writeFileSync(join(r.root, 'srv/home-file'), 'x');
    const res = setup(r, false, 1, { AGENT_HOME: '/srv/home-file' });
    expect({ code: res.code, stderr: res.stderr }).toEqual({
      code: 1,
      stderr: "setup: user wbbagent exists but its home directory '/srv/home-file' is missing or not a directory\n",
    });
  });

  test('an existing wbbagent with a real home passes and no useradd runs', () => {
    const r = setupRig();
    writeFileSync(join(r.root, '.user-created'), '');
    mkdirSync(join(r.root, 'home/wbbagent'), { recursive: true });
    const res = setup(r);
    expect({ code: res.code, useradd: res.calls.filter((c) => c.startsWith('useradd')) }).toEqual({ code: 0, useradd: [] });
  });
});

describe('shell syntax', () => {
  test.each([[GATE], [SETUP]])('bash -n accepts %s', (file) => {
    expect(spawnSync('bash', ['-n', file], { encoding: 'utf8' }).status).toBe(0);
  });
});
