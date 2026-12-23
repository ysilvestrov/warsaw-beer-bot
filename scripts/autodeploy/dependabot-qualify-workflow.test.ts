import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeTempDirectory } from '../test-temp';

const WORKFLOW = readFileSync(resolve(__dirname, '../../.github/workflows/dependabot-qualify.yml'), 'utf8');

// The qualify step's script, de-indented as the runner writes it. Its fixed /tmp/q is moved into
// the test's own directory: the step starts by deleting it.
function qualifyStepScript(work: string): string {
  const m = WORKFLOW.match(/name: Qualify each pull request\n(?: {8}.*\n)*? {8}run: \|\n((?: {10}.*\n|\n)+)/);
  if (m === null) throw new Error('qualify step not found in dependabot-qualify.yml');
  return m[1].split('\n').map((l) => l.slice(10)).join('\n').replaceAll('/tmp/q', work);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function commitFiles(cwd: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

describe('dependabot-qualify.yml: the qualify step', () => {
  it('evaluates a PR whose refs/pull/N/head GitHub never created (#1171)', () => {
    const dir = makeTempDirectory('qualify-');
    const origin = join(dir, 'origin');
    const checkout = join(dir, 'checkout');
    const bin = join(dir, 'bin');
    mkdirSync(origin);
    mkdirSync(bin);

    git(origin, 'init', '-q', '-b', 'main');
    commitFiles(origin, { 'package.json': 'base', 'package-lock.json': 'base-lock' });
    git(origin, 'checkout', '-q', '-b', 'dependabot/x');
    const head = commitFiles(origin, { 'package.json': 'bumped' });
    git(origin, 'checkout', '-q', 'main');
    // main moved on after the PR branched: this file is not the PR's change.
    commitFiles(origin, { 'unrelated.ts': 'x' });
    // The checkout has only `main`, as in the workflow; origin has no refs/pull/* at all.
    git(dir, 'clone', '-q', '--single-branch', '--branch', 'main', origin, checkout);

    const stubs: Record<string, string> = {
      gh: `echo "$*" >> "${dir}/gh.log"
case "$*" in
  *baseRefName*) echo main ;;
  *headRefOid*) echo ${head} ;;
esac`,
      npm: `echo '{}'`,
      // npx tsx qualify-cli.ts <base> <head> <changed.txt>
      npx: `cat "$3/package.json" > "${dir}/seen-base"
cat "$4/package.json" > "${dir}/seen-head"
cat "$5" > "${dir}/seen-changed"
echo verdict=manual
echo reason=stub`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(checkout, 'prs.txt'), '1171\n');
    writeFileSync(join(dir, 'step.sh'), qualifyStepScript(join(dir, 'q')));

    const r = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      cwd: checkout,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: join(dir, 'summary') },
    });

    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('PR #1171: deps-manual — stub\n');
    expect(readFileSync(join(dir, 'seen-base'), 'utf8')).toBe('base');
    expect(readFileSync(join(dir, 'seen-head'), 'utf8')).toBe('bumped');
    expect(readFileSync(join(dir, 'seen-changed'), 'utf8')).toBe('package.json\n');
    expect(readFileSync(join(dir, 'gh.log'), 'utf8').split('\n')).toContain('pr edit 1171 --add-label deps-manual');
  });
});
