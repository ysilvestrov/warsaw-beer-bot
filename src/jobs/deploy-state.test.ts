import { evaluateDeploy } from '../domain/status/deploy';
import { readDeployState } from './deploy-state';

const REPO = 'ysilvestrov/warsaw-beer-bot';
const BASE = `https://api.github.com/repos/${REPO}/`;
const PROD = '1'.repeat(40);
const PROD_DATE = '2026-12-20T23:52:58Z';
const HEAD = '9'.repeat(40);
const RUNS = 'actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30';
const COMPARE = `compare/${PROD}...main`;
const ISSUES = 'issues?labels=prod-audit&state=open&sort=created&direction=asc&per_page=100';
const history = (path: string, sha = HEAD) => `commits?${new URLSearchParams({ sha, path, since: PROD_DATE, per_page: '100' })}`;

const commit = (sha: string, date: string) => ({ sha, commit: { committer: { date } } });
const run = (id: number, sha: string, conclusion: string | null, created_at: string) =>
  ({ id, head_sha: sha, status: conclusion === null ? 'in_progress' : 'completed', conclusion, created_at });
const ahead = (commits: object[], files: object[], ahead_by = commits.length) =>
  ({ status: 'ahead', ahead_by, base_commit: commit(PROD, PROD_DATE), commits, files });
const file = (filename: string, previous_filename?: string) => (previous_filename ? { filename, previous_filename } : { filename });
const GREEN_RUNS = { workflow_runs: [run(1, HEAD, 'success', '2026-12-23T00:00:00Z')] };
const QUIET = { [RUNS]: GREEN_RUNS, [COMPARE]: { status: 'identical' }, [ISSUES]: [] };
const D3 = '2026-12-20T23:59:00Z';
const H1 = '2026-12-23T07:00:00Z';

type Answer = object | ((attempt: number) => Response);
// Answers exactly the paths it was given (anything else is a 404) and records every request.
function github(routes: Record<string, Answer>) {
  const calls: { path: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).slice(BASE.length);
    calls.push({ path, headers: init?.headers as Record<string, string> });
    const answer = routes[path];
    const attempt = calls.filter((c) => c.path === path).length;
    return typeof answer === 'function' ? answer(attempt)
      : new Response(JSON.stringify(answer ?? { message: 'Not Found' }), { status: answer === undefined ? 404 : 200 });
  }) as typeof fetch;
  return { calls, read: (deployedSha: string | null = PROD) => readDeployState({ repo: REPO, deployedSha, fetchImpl }) };
}
const status = (code: number) => () => new Response('{}', { status: code });
const lagOf = async (routes: Record<string, Answer>) =>
  (await github({ ...QUIET, [RUNS]: GREEN_RUNS, ...routes }).read()).lag;

test('the report of 2026-12-23 09:00, replayed', async () => {
  const c = (n: string, date: string) => commit(n.repeat(40), date);
  const main = [
    c('a', '2026-12-23T00:29:27Z'), c('b', '2026-12-23T00:35:59Z'), c('c', '2026-12-23T00:56:47Z'),
    c('d', '2026-12-23T01:07:13Z'), c('e', '2026-12-23T01:18:23Z'), commit(HEAD, '2026-12-23T01:18:23Z'),
  ];
  const gh = github({
    [COMPARE]: ahead(main, ['decisions/2026-12-21-remap-714-1156.json', 'extension/package.json', 'package-lock.json', 'package.json'].map((f) => file(f))),
    [RUNS]: { workflow_runs: [
      run(105, HEAD, 'failure', '2026-12-23T01:18:27Z'), run(104, 'd'.repeat(40), 'failure', '2026-12-23T01:07:16Z'),
      run(103, 'c'.repeat(40), 'failure', '2026-12-23T00:56:51Z'), run(102, 'b'.repeat(40), 'failure', '2026-12-23T00:36:03Z'),
      run(101, 'a'.repeat(40), 'failure', '2026-12-23T00:29:31Z'), run(100, PROD, 'success', '2026-12-20T23:53:02Z'),
    ] },
    'actions/runs/105/jobs?per_page=100': { jobs: [
      { name: 'scope', conclusion: 'success' }, { name: 'maintainer-edits', conclusion: 'skipped' },
      { name: 'image', conclusion: 'failure' }, { name: 'ci', conclusion: 'failure' },
    ] },
    [history('package.json')]: [main[1], commit(PROD, PROD_DATE)],
    [history('package-lock.json')]: [main[2], main[1], commit(PROD, PROD_DATE)],
    [ISSUES]: [{ number: 1168 }],
  });

  expect(evaluateDeploy(await gh.read(), new Date('2026-12-23T08:00:00Z'))).toEqual({
    subsystem: 'deploy', colour: 'red', reasons: [
      'main червоний з 23.12 01:29 (image) — зміни для прода не їдуть з 23.12 01:35',
      'вразливість або збій аудиту прод-залежностей: #1168',
    ],
  });
  expect(gh.calls.length).toBe(6);
  expect(gh.calls.flatMap((x) => Object.keys(x.headers)).filter((h) => h.toLowerCase() === 'authorization')).toEqual([]);
});

describe('main', () => {
  const mainOf = async (workflow_runs: object[], more: Record<string, Answer> = {}) =>
    (await github({ ...QUIET, [COMPARE]: ahead([commit(HEAD, H1)], []), ...more, [RUNS]: { workflow_runs } }).read()).main;

  test('a run still going judges nothing; the red before it is named', async () => {
    expect(await mainOf([
      run(3, HEAD, null, '2026-12-23T07:55:00Z'), run(2, 'b'.repeat(40), 'failure', '2026-12-22T07:00:00Z'), run(1, PROD, 'success', D3),
    ])).toEqual({ ok: true, value: { state: 'checking', previousRed: { since: { at: '2026-12-22T07:00:00Z', atLeast: false } } } });
  });
  test('a cancelled older run is skipped, a cancelled head is red', async () => {
    expect(await mainOf([
      run(3, HEAD, 'cancelled', H1), run(2, 'b'.repeat(40), 'cancelled', '2026-12-22T07:00:00Z'), run(1, PROD, 'success', D3),
    ])).toEqual({ ok: true, value: { state: 'red', since: { at: H1, atLeast: false }, jobs: [] } });
  });
  test('a whole page of failures is "at least since"', async () => {
    const page = Array.from({ length: 30 }, (_, i) => run(100 - i, i === 0 ? HEAD : PROD, 'failure', `2026-12-${String(30 - i).padStart(2, '0')}T00:00:00Z`));
    expect(await mainOf(page)).toEqual({ ok: true, value: { state: 'red', since: { at: '2026-12-01T00:00:00Z', atLeast: true }, jobs: [] } });
  });
  test('a head whose run is not listed yet is being checked', async () => {
    expect(await mainOf([run(1, PROD, 'success', D3)])).toEqual({ ok: true, value: { state: 'checking', previousRed: null } });
  });
  test('no runs at all is no data', async () => {
    expect(await mainOf([])).toEqual({ ok: false, reason: 'прогонів CI на main немає' });
  });
});

describe('the wait', () => {
  test('documents only: nothing waits, and no history is asked', async () => {
    const gh = github({ ...QUIET, [COMPARE]: ahead([commit(HEAD, D3)], [file('docs/a.md'), file('extension/src/a.ts')]) });
    expect((await gh.read()).lag).toEqual({ ok: true, value: { kind: 'none' } });
    expect(gh.calls.map((c) => c.path).sort()).toEqual([RUNS, COMPARE, ISSUES].sort());
  });
  test('thirty commits of documents before it do not hide a three-day-old change', async () => {
    const docs = Array.from({ length: 30 }, (_, i) => commit(String(i).padStart(40, 'd'), '2026-12-20T23:58:00Z'));
    expect(await lagOf({
      [COMPARE]: ahead([...docs, commit(HEAD, D3)], [file('docs/a.md'), file('src/x.ts')]), [history('src/x.ts')]: [commit(HEAD, D3)],
    })).toEqual({ ok: true, value: { kind: 'waiting', since: { at: D3, atLeast: false } } });
  });
  test('a change reverted since then does not age the wait', async () => {
    const [b, c] = [commit('b'.repeat(40), D3), commit('c'.repeat(40), D3)];
    expect(await lagOf({
      [COMPARE]: ahead([b, c, commit(HEAD, H1)], [file('package.json')]),
      [history('package.json')]: [commit(HEAD, H1)], [history('src/x.ts')]: [c, b],
    })).toEqual({ ok: true, value: { kind: 'waiting', since: { at: H1, atLeast: false } } });
  });
  test('a file renamed out of src/ still ships: its removal does', async () => {
    expect(await lagOf({
      [COMPARE]: ahead([commit(HEAD, H1)], [file('docs/x.ts', 'src/x.ts')]), [history('src/x.ts')]: [commit(HEAD, H1)],
    })).toEqual({ ok: true, value: { kind: 'waiting', since: { at: H1, atLeast: false } } });
  });
  const ROOTS = ['package.json', 'package-lock.json', 'tsconfig.json', 'src', 'scripts', 'deploy'];
  const emptyRoots = Object.fromEntries(ROOTS.map((r) => [history(r), []]));
  const eleven = Array.from({ length: 11 }, (_, i) => file(`src/f${i}.ts`));
  const touching = (...files: object[]) => ({ files });
  const others = ['b', 'c', 'd', 'e'].map((n, i) => commit(n.repeat(40), `2026-12-21T0${i}:00:00Z`));
  test('more than ten files: six roots, then the oldest commit that touched one of them', async () => {
    const gh = github({
      ...QUIET, ...emptyRoots, [COMPARE]: ahead([others[0], commit(HEAD, H1)], eleven),
      [history('src')]: [commit(HEAD, H1), others[0], commit(PROD, PROD_DATE)],
      [`commits/${others[0].sha}`]: touching(file('src/reverted.ts')), [`commits/${HEAD}`]: touching(file('docs/a.md'), file('src/f3.ts')),
    });
    expect((await gh.read()).lag).toEqual({ ok: true, value: { kind: 'waiting', since: { at: H1, atLeast: false } } });
    expect(gh.calls.length).toBe(11);
  });
  test('after four commits that touched nothing that still differs the start is unknown', async () => {
    expect(await lagOf({
      ...emptyRoots, [COMPARE]: ahead([...others, commit(HEAD, H1)], eleven), [history('src')]: [commit(HEAD, H1), ...others],
      ...Object.fromEntries(others.map((c) => [`commits/${c.sha}`, touching(file('src/reverted.ts'))])),
      [`commits/${HEAD}`]: touching(file('src/f0.ts')),
    })).toEqual({ ok: true, value: { kind: 'waiting', since: null } });
  });
  const docs300 = Array.from({ length: 300 }, (_, i) => file(`docs/${i}.md`));
  test('a cut file list proves a wait only by a file that ships', async () => {
    expect([
      await lagOf({ [COMPARE]: ahead([commit(HEAD, D3)], docs300) }),
      await lagOf({
        ...emptyRoots, [COMPARE]: ahead([commit(HEAD, D3)], [...docs300.slice(1), file('src/x.ts')]),
        [history('src')]: [commit(HEAD, D3)], [`commits/${HEAD}`]: touching(file('src/x.ts')),
      }),
      await lagOf({
        ...emptyRoots, [COMPARE]: ahead([commit(HEAD, D3)], [...docs300.slice(1), file('src/x.ts')]),
        [history('src')]: [commit(HEAD, D3)], [`commits/${HEAD}`]: touching(...docs300),
      }),
    ]).toEqual([
      { ok: false, reason: 'змін понад 300 файлів' },
      { ok: true, value: { kind: 'waiting', since: { at: D3, atLeast: true } } },
      { ok: true, value: { kind: 'waiting', since: null } },
    ]);
  });
  test('a full page of history is "at least since"', async () => {
    const page = Array.from({ length: 100 }, (_, i) => commit(String(i).padStart(40, 'a'), i === 99 ? D3 : H1));
    expect(await lagOf({ [COMPARE]: ahead([...page, commit(HEAD, H1)], [file('src/x.ts')]), [history('src/x.ts')]: page }))
      .toEqual({ ok: true, value: { kind: 'waiting', since: { at: D3, atLeast: true } } });
  });
  test('a range longer than the comparison lists is separated by date', async () => {
    expect(await lagOf({
      [COMPARE]: ahead([commit('b'.repeat(40), D3)], [file('src/x.ts')], 400),
      [history('src/x.ts', 'main')]: [commit(HEAD, H1), commit('c'.repeat(40), D3), commit(PROD, PROD_DATE)],
    })).toEqual({ ok: true, value: { kind: 'waiting', since: { at: D3, atLeast: false } } });
  });
  test('an unread history leaves the wait proven, its start unknown', async () => {
    expect(await lagOf({ [COMPARE]: ahead([commit(HEAD, D3)], [file('src/x.ts')]) }))
      .toEqual({ ok: true, value: { kind: 'waiting', since: null } });
  });
  test.each(['behind', 'diverged'])('%s: production is not on main', async (state) => {
    expect(await lagOf({ [COMPARE]: { status: state } })).toEqual({ ok: true, value: { kind: 'off-main', sha: PROD } });
  });
});

describe('what could not be read', () => {
  test('one failed source does not hide the others', async () => {
    expect(await github({ ...QUIET, [RUNS]: status(403), [ISSUES]: [{ number: 7, pull_request: {} }, { number: 8 }] }).read()).toEqual({
      main: { ok: false, reason: 'HTTP 403' }, lag: { ok: true, value: { kind: 'none' } }, advisory: { ok: true, value: 8 },
    });
  });
  test('an unknown production version', async () => {
    expect(await github(QUIET).read(null)).toEqual({
      main: { ok: true, value: { state: 'green' } }, lag: { ok: false, reason: 'версія прода невідома' }, advisory: { ok: true, value: null },
    });
  });
  test('a request that fails once is asked again', async () => {
    const gh = github({ ...QUIET, [ISSUES]: (n: number) => new Response('[]', { status: n === 1 ? 502 : 200 }) });
    expect((await gh.read()).advisory).toEqual({ ok: true, value: null });
    expect(gh.calls.filter((c) => c.path === ISSUES).length).toBe(2);
  });
  test('an answer of another shape is no data, never green', async () => {
    const bad = { ok: false, reason: 'незрозуміла відповідь GitHub' };
    expect(await github({ [RUNS]: { workflow_runs: [{}] }, [COMPARE]: { status: 'new' }, [ISSUES]: {} }).read())
      .toEqual({ main: bad, lag: bad, advisory: bad });
  });
  test('the whole read has a deadline', async () => {
    let t = 0;
    const fetchImpl = (async () => { t += 61_000; return new Response('[]', { status: 500 }); }) as typeof fetch;
    const facts = await readDeployState({ repo: REPO, deployedSha: PROD, fetchImpl, now: () => t });
    expect(facts.advisory).toEqual({ ok: false, reason: 'GitHub не відповів вчасно' });
  });
});
