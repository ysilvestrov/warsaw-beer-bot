import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDirectory } from '../test-temp';
import { renderMarker } from './core';

const CLI = join(__dirname, 'cli.ts');
const ROOT = join(__dirname, '..', '..');

type Result = { status: number | null; stdout: string; stderr: string };
const run = (args: string[]): Result => {
  const res = spawnSync('npx', ['tsx', CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
};
/** The one stdout line of a successful call, parsed. */
const json = (args: string[]): unknown => {
  const res = run(args);
  expect({ status: res.status, lines: res.stdout.split('\n').length }).toEqual({ status: 0, lines: 2 });
  return JSON.parse(res.stdout);
};

let dir: string;
const file = (name: string, value: unknown): string => {
  const path = join(dir, name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
};
beforeAll(() => {
  dir = makeTempDirectory('deps-reviewer-cli-');
});

const HEAD = 'a'.repeat(40);
const pr = (ref: string, sha = HEAD) => ({ head: { sha, ref } });
const checks = (runs: { id: number; name: string; conclusion: string | null }[]) => ({ total_count: runs.length, check_runs: runs });
const GREEN = checks([{ id: 1, name: 'test', conclusion: 'success' }]);
const agent = { slug: 'claude' };
const comment = (id: number, createdAt: string, body: string, app: { slug: string } | null, association = 'OWNER') => ({
  id, body, created_at: createdAt, performed_via_github_app: app, author_association: association,
});
const MARKED = renderMarker({ head: HEAD, checks: { test: 'success' }, attempt: 'pr' });

describe('state', () => {
  const state = (name: string, prJson: unknown, comments: unknown[], runs: unknown) =>
    json(['state', '--pr-json', file(`${name}-pr.json`, prJson), '--comments-json', file(`${name}-c.json`, comments),
      '--checks-json', file(`${name}-k.json`, runs)]);
  const BRANCH = 'dependabot/npm_and_yarn/vitest-4.0.0';

  test('the agent comment with the same head and checks means skip', () => {
    expect(state('skip', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, agent)], GREEN)).toEqual({
      action: 'skip', commentId: 7, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'pr',
    });
  });

  test('a marker without performed_via_github_app is not the agent state', () => {
    expect(state('quoted', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, null)], GREEN)).toEqual({
      action: 'review', commentId: null, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'none',
    });
  });

  test('a marker from another app is not the agent state', () => {
    expect(state('other-app', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, { slug: 'dependabot' })], GREEN)).toEqual({
      action: 'review', commentId: null, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'none',
    });
  });

  test.each(['COLLABORATOR', 'CONTRIBUTOR', 'NONE'])('a claude-app comment with author_association %s is not the agent state', (association) => {
    expect(state(`assoc-${association}`, pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, agent, association)], GREEN)).toEqual({
      action: 'review', commentId: null, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'none',
    });
  });

  test('check runs in the API order (newest first): the newest run of a name is its state', () => {
    const runs = checks([
      { id: 30, name: 'test', conclusion: 'success' },
      { id: 10, name: 'test', conclusion: 'failure' },
    ]);
    expect(state('newest', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, agent)], runs)).toEqual({
      action: 'skip', commentId: 7, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'pr',
    });
  });

  test('an agent comment without a marker is not the agent state', () => {
    expect(state('plain', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', 'hello', agent)], GREEN)).toEqual({
      action: 'review', commentId: null, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'none',
    });
  });

  test('of two agent comments the later one by created_at is taken, whatever the list order', () => {
    const older = renderMarker({ head: 'b'.repeat(40), checks: {}, attempt: 'failed' });
    const out = state('two', pr(BRANCH), [
      comment(9, '2026-12-02T10:00:00Z', MARKED, agent),
      comment(3, '2026-12-01T10:00:00Z', older, agent),
    ], GREEN);
    expect(out).toEqual({
      action: 'skip', commentId: 9, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'pr',
    });
  });

  test('a new head means review and keeps the attempt of the marker', () => {
    expect(state('newhead', pr(BRANCH, 'c'.repeat(40)), [comment(7, '2026-12-01T10:00:00Z', MARKED, agent)], GREEN)).toEqual({
      action: 'review', commentId: 7, head: 'c'.repeat(40), ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'pr',
    });
  });

  test('a check that is still running is pending, and that differs from the success in the marker', () => {
    const out = state('pending', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', MARKED, agent)],
      checks([{ id: 2, name: 'test', conclusion: null }]));
    expect(out).toEqual({
      action: 'review', commentId: 7, head: HEAD, ecosystem: 'root-npm', checks: { test: 'pending' }, attempt: 'pr',
    });
  });

  test('a retry marker with the same head and checks means review and passes retry through', () => {
    const retry = renderMarker({ head: HEAD, checks: { test: 'success' }, attempt: 'retry' });
    expect(state('retry', pr(BRANCH), [comment(7, '2026-12-01T10:00:00Z', retry, agent)], GREEN)).toEqual({
      action: 'review', commentId: 7, head: HEAD, ecosystem: 'root-npm', checks: { test: 'success' }, attempt: 'retry',
    });
  });

  test('no comments and no check runs: review with empty checks', () => {
    expect(state('empty', pr('dependabot/docker/node-26'), [], checks([]))).toEqual({
      action: 'review', commentId: null, head: HEAD, ecosystem: 'docker', checks: {}, attempt: 'none',
    });
  });
});

describe('marker', () => {
  test('prints the marker the agent puts in its comment', () => {
    const out = json(['marker', '--head', HEAD, '--checks-json', file('m-k.json', checks([
      { id: 1, name: 'test', conclusion: 'failure' }, { id: 2, name: 'build', conclusion: null },
    ])), '--attempt', 'failed']);
    expect(out).toEqual({
      marker: renderMarker({ head: HEAD, checks: { test: 'failure', build: 'pending' }, attempt: 'failed' }),
    });
  });

  test('accepts the retry attempt', () => {
    const out = json(['marker', '--head', HEAD, '--checks-json', file('m-r.json', checks([
      { id: 1, name: 'test', conclusion: 'success' },
    ])), '--attempt', 'retry']);
    expect(out).toEqual({ marker: renderMarker({ head: HEAD, checks: { test: 'success' }, attempt: 'retry' }) });
  });
});

describe('bump', () => {
  test.each([
    ['1.2.3', '2.0.0', 'major'],
    ['0.117.1', '0.120.0', 'major'],
    ['1.2.3', '1.3.0', 'minor'],
    ['1.2.3', '1.2.4', 'patch'],
    ['lts', '1.2.4', 'unknown'],
  ])('%s -> %s is %s', (from, to, kind) => {
    expect(json(['bump', '--from', from, '--to', to])).toEqual({ kind });
  });
});

describe('eligible', () => {
  const eligible = (over: Partial<Record<string, string>>) => {
    const flags = { '--ecosystem': 'root-npm', '--kinds': 'major,patch', '--ci-failed': 'true', '--breaking': 'false', '--attempt': 'none', ...over };
    return json(['eligible', ...Object.entries(flags).flat() as string[]]);
  };

  test.each([
    [{}, true],
    [{ '--ci-failed': 'false', '--breaking': 'true' }, true],
    [{ '--ci-failed': 'false' }, false],
    [{ '--ecosystem': 'extension-npm' }, false],
    [{ '--kinds': 'minor,patch' }, false],
    [{ '--attempt': 'failed' }, false],
    [{ '--attempt': 'retry' }, true],
  ])('%j gives %s', (over, expected) => {
    expect(eligible(over)).toEqual({ eligible: expected });
  });
});

describe('gate-outcome', () => {
  test.each([
    ['npm ci ok\nGATE: PASS\n', 'pass'],
    ['not ok\nGATE: FAIL test\n', 'code'],
    ['npm error code ERESOLVE\nGATE: FAIL ci\n', 'code'],
    ['npm error code ENOTFOUND\nGATE: FAIL ci\n', 'infra'],
    ['npm error code E429\nGATE: FAIL ci\n', 'infra'],
    ['', 'infra'],
  ])('%j is %s', (log, outcome) => {
    expect(json(['gate-outcome', '--log', file('gate.log', log)])).toEqual({ outcome });
  });
});

describe('reconcile', () => {
  const open = (number: number, ref: string) => ({ number, head: { ref } });
  const source = (src: string, n: number, state: string, merged: boolean) => file(`${src}/${n}.json`, { number: n, state, merged });

  test('one action per fix branch, in the order of the list; other branches are ignored', () => {
    const sources = join(dir, 'src-a');
    mkdirSync(sources);
    source('src-a', 1111, 'closed', false);
    source('src-a', 1112, 'closed', true);
    source('src-a', 1113, 'open', false);
    const agentPrs = file('agent-a.json', [
      open(2001, 'claude/deps-1111'), open(2002, 'claude/deps-1112'), open(2003, 'claude/issue-5-foo'),
      open(2004, 'claude/deps-1113'), open(1113, 'dependabot/npm_and_yarn/x-2.0.0'),
    ]);
    expect(json(['reconcile', '--agent-prs-json', agentPrs, '--source-json-dir', sources])).toEqual({
      actions: [
        { pr: 2001, source: 1111, action: 'close-superseded' },
        { pr: 2002, source: 1112, action: 'close-merged' },
        { pr: 2004, source: 1113, action: 'keep' },
      ],
    });
  });

  test('no open PRs: no actions', () => {
    const sources = join(dir, 'src-b');
    mkdirSync(sources);
    expect(json(['reconcile', '--agent-prs-json', file('agent-b.json', []), '--source-json-dir', sources])).toEqual({ actions: [] });
  });

  test('a source file that holds another pull request is exit 2', () => {
    const sources = join(dir, 'src-d');
    mkdirSync(sources);
    file('src-d/1111.json', { number: 1112, state: 'closed', merged: true });
    const res = run(['reconcile', '--agent-prs-json', file('agent-d.json', [open(2001, 'claude/deps-1111')]), '--source-json-dir', sources]);
    expect({ status: res.status, stdout: res.stdout }).toEqual({ status: 2, stdout: '' });
    expect(res.stderr).toContain('is not pull request 1111');
  });

  test('a fix branch whose source file is missing is exit 2', () => {
    const sources = join(dir, 'src-c');
    mkdirSync(sources);
    const res = run(['reconcile', '--agent-prs-json', file('agent-c.json', [open(2001, 'claude/deps-1111')]), '--source-json-dir', sources]);
    expect({ status: res.status, stdout: res.stdout }).toEqual({ status: 2, stdout: '' });
    expect(res.stderr).toContain('1111.json');
  });
});

describe('errors', () => {
  const validPr = () => file('e-pr.json', pr('dependabot/npm_and_yarn/x-1.0.0'));
  const validComments = () => file('e-c.json', []);
  const validChecks = () => file('e-k.json', GREEN);

  test.each([
    ['an unknown subcommand', () => ['frobnicate']],
    ['no subcommand', () => []],
    ['an unknown flag', () => ['bump', '--from', '1.0.0', '--to', '2.0.0', '--force', 'x']],
    ['a missing required flag', () => ['bump', '--from', '1.0.0']],
    ['a flag given twice', () => ['bump', '--from', '1.0.0', '--from', '1.0.1', '--to', '2.0.0']],
    ['a flag without a value', () => ['bump', '--from', '1.0.0', '--to']],
    ['an attempt that is not none, pr, failed or retry', () => ['marker', '--head', HEAD, '--checks-json', validChecks(), '--attempt', 'maybe']],
    ['a boolean that is not true or false', () => ['eligible', '--ecosystem', 'root-npm', '--kinds', 'major', '--ci-failed', 'yes', '--breaking', 'false', '--attempt', 'none']],
    ['a bump kind that does not exist', () => ['eligible', '--ecosystem', 'root-npm', '--kinds', 'huge', '--ci-failed', 'true', '--breaking', 'false', '--attempt', 'none']],
    ['an ecosystem that does not exist', () => ['eligible', '--ecosystem', 'pip', '--kinds', 'major', '--ci-failed', 'true', '--breaking', 'false', '--attempt', 'none']],
    ['a file that is not JSON', () => ['state', '--pr-json', file('bad.json', '{nope'), '--comments-json', validComments(), '--checks-json', validChecks()]],
    ['a file that does not exist', () => ['state', '--pr-json', join(dir, 'absent.json'), '--comments-json', validComments(), '--checks-json', validChecks()]],
    ['a PR JSON without head.sha', () => ['state', '--pr-json', file('nosha.json', { head: { ref: 'x' } }), '--comments-json', validComments(), '--checks-json', validChecks()]],
    ['comments that are not a list', () => ['state', '--pr-json', validPr(), '--comments-json', file('notlist.json', {}), '--checks-json', validChecks()]],
    ['check runs without the check_runs list', () => ['state', '--pr-json', validPr(), '--comments-json', validComments(), '--checks-json', file('nocr.json', {})]],
    ['check runs fewer than total_count', () => ['state', '--pr-json', validPr(), '--comments-json', validComments(), '--checks-json', file('partial.json', { total_count: 2, check_runs: [{ id: 7, name: 'ci', conclusion: 'success' }] })]],
    ['a check run without a numeric id', () => ['state', '--pr-json', validPr(), '--comments-json', validComments(), '--checks-json', file('noid.json', { check_runs: [{ id: '7', name: 'test', conclusion: 'success' }] })]],
  ])('%s is exit 2 with a message and nothing on stdout', (_name, args) => {
    const res = run(args());
    expect({ status: res.status, stdout: res.stdout }).toEqual({ status: 2, stdout: '' });
    expect(res.stderr).not.toBe('');
  });
});

test('npm script deps-reviewer runs the CLI', () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  expect(scripts['deps-reviewer']).toBe('tsx scripts/deps-reviewer/cli.ts');
});
