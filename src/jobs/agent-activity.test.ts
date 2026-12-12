import type { RawComment, RawPull, RawRecord } from '../domain/agent-activity';
import { readAgentActivity } from './agent-activity';

const REPO = 'ysilvestrov/warsaw-beer-bot';
const OWNER = 'ysilvestrov';
const BASE = `https://api.github.com/repos/${REPO}`;
// The Warsaw day 2026-12-11 in UTC.
const FROM = '2026-12-10T23:00:00.000Z';
const TO = '2026-12-11T23:00:00.000Z';
const pullsUrl = (page: number) => `${BASE}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`;
// A second before `from`: GitHub's `since` is "updated after" (cross-review of the PR).
const commentsUrl = (page: number) => `${BASE}/issues/comments?since=${encodeURIComponent('2026-12-10T22:59:59.000Z')}&per_page=100&page=${page}`;

const BOT = 'wbb-triage-fixer[bot]';

function pr(number: number, created_at: string, ref: string, issue: number, login = OWNER): RawPull {
  return {
    number, created_at, head: { ref, repo: { full_name: REPO } }, user: { login },
    body: `triage-fixer: PR агента для issue #${issue}\n\nRefs #${issue}`,
  };
}
const claudeRecord: RawRecord = { user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' } };
const ownerByHand: RawRecord = { user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: null };

function closing(created_at: string, issue: number, agent: 'claude' | 'agy' | 'owner'): RawComment {
  const who: RawRecord = agent === 'claude' ? claudeRecord
    : agent === 'agy' ? { user: { login: BOT }, author_association: 'NONE', performed_via_github_app: { slug: 'wbb-triage-fixer' } }
      : ownerByHand;
  return { ...who, created_at, issue_url: `${BASE}/issues/${issue}`, body: '**triage-fixer: закриття**\n\n…' };
}

// Answers exactly the URLs it was given (anything else is a 404) and records every request.
function fakeGithub(routes: Record<string, unknown>, status: Record<string, number> = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const code = status[url] ?? (url in routes ? 200 : 404);
    return new Response(JSON.stringify(routes[url] ?? { message: 'Not Found' }), { status: code });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test('counts each agent\'s PRs by kind and its closed issues inside [from, to)', async () => {
  const gh = fakeGithub({
    [pullsUrl(1)]: [
      pr(1100, TO, 'claude/issue-1-colon-series-abv', 1),                                  // at `to`: out
      pr(1099, '2026-12-11T13:15:00Z', 'claude/issue-964-colon-series-abv', 964),          // Claude fix
      pr(1098, '2026-12-11T12:00:00Z', 'claude/issue-965-spec', 965),                      // owner by hand: out
      pr(1097, '2026-12-11T07:17:01Z', 'agy/issue-953-anniversary-y-token', 953, BOT),     // AGY fix
      pr(1096, '2026-12-11T06:29:00Z', 'agy/issue-485-decision', 485, BOT),                // AGY decision
      pr(1095, '2026-12-11T05:04:00Z', 'claude/issue-942-decision', 942),                  // Claude decision
      pr(1094, '2026-12-11T05:00:00Z', 'claude/agent-daily-metrics', 0),                   // no agent branch
      pr(1093, FROM, 'claude/issue-896-spec', 896),                                        // at `from`: in, Claude spec
      pr(1092, '2026-12-10T22:59:59Z', 'agy/issue-961-spec', 961, BOT),                    // before: stops the walk
    ],
    [`${BASE}/issues/1099`]: claudeRecord,
    [`${BASE}/issues/1098`]: ownerByHand,
    [`${BASE}/issues/1095`]: claudeRecord,
    [`${BASE}/issues/1093`]: claudeRecord,
    [commentsUrl(1)]: [
      closing('2026-12-10T22:00:00Z', 700, 'claude'),   // created before the window, edited inside it
      closing('2026-12-11T09:04:49Z', 896, 'claude'),
      closing('2026-12-11T09:05:10Z', 896, 'claude'),   // the same issue twice: one
      closing('2026-12-11T07:03:20Z', 927, 'agy'),
      closing('2026-12-11T10:10:29Z', 485, 'owner'),    // the owner by hand: out
      closing(TO, 701, 'claude'),                       // at `to`: out
    ],
  });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO)).toEqual({
    ok: true,
    value: {
      claude: { specs: 1, prs: 1, decisions: 1, closed: 1 },
      agy: { specs: 0, prs: 1, decisions: 1, closed: 1 },
    },
  });
  // AGY PRs and PRs outside the window cost no record lookup; the walk stops at the first older PR.
  expect(gh.calls).toEqual([
    pullsUrl(1), `${BASE}/issues/1099`, `${BASE}/issues/1098`, `${BASE}/issues/1095`, `${BASE}/issues/1093`, commentsUrl(1),
  ]);
});

test('a full page of PRs inside the window reads the next page, and stops there', async () => {
  const fill = Array.from({ length: 100 }, (_, k) => pr(2000 - k, '2026-12-11T12:00:00Z', 'feature/x', 1));
  const gh = fakeGithub({
    [pullsUrl(1)]: fill,
    [pullsUrl(2)]: [pr(1899, '2026-12-11T11:00:00Z', 'agy/issue-961-spec', 961, BOT)],
    [commentsUrl(1)]: [],
  });
  const got = await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO);
  expect(got).toEqual({ ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 0 }, agy: { specs: 1, prs: 0, decisions: 0, closed: 0 } } });
  expect(gh.calls).toEqual([pullsUrl(1), pullsUrl(2), commentsUrl(1)]);
});

test('a full page of comments reads the next page', async () => {
  const fill = Array.from({ length: 100 }, () => ({ ...closing('2026-12-11T08:00:00Z', 1, 'owner'), body: 'інше' }));
  const gh = fakeGithub({
    [pullsUrl(1)]: [],
    [commentsUrl(1)]: fill,
    [commentsUrl(2)]: [closing('2026-12-11T09:00:00Z', 896, 'claude')],
  });
  const got = await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO);
  expect(got).toEqual({ ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 1 }, agy: { specs: 0, prs: 0, decisions: 0, closed: 0 } } });
  expect(gh.calls).toEqual([pullsUrl(1), commentsUrl(1), commentsUrl(2)]);
});

test('a failed request makes the whole GitHub part unreadable', async () => {
  const gh = fakeGithub({ [pullsUrl(1)]: [] }, { [commentsUrl(1)]: 502 });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'HTTP 502' });
});

test('a failed record lookup makes it unreadable too, not a smaller count', async () => {
  const gh = fakeGithub({
    [pullsUrl(1)]: [pr(1099, '2026-12-11T13:15:00Z', 'claude/issue-964-colon-series-abv', 964)],
    [commentsUrl(1)]: [],
  }, { [`${BASE}/issues/1099`]: 500 });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'HTTP 500' });
});

test('a fetch that throws is unreadable with its message', async () => {
  const fetchImpl = (async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); }) as typeof fetch;
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'getaddrinfo ENOTFOUND api.github.com' });
});

test('every request carries the token', async () => {
  const seen: (string | null)[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('authorization'));
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  await readAgentActivity({ token: 'secret', repo: REPO, fetchImpl }, FROM, TO);
  expect(seen).toEqual(['Bearer secret', 'Bearer secret']);
});

test('a full page that reaches a PR older than the window stops the walk without reading the next page', async () => {
  const page1 = [
    ...Array.from({ length: 99 }, (_, k) => pr(3000 - k, '2026-12-11T12:00:00Z', 'feature/x', 1)),
    pr(2901, '2026-12-10T22:59:59Z', 'agy/issue-961-spec', 961, BOT),
  ];
  const gh = fakeGithub({ [pullsUrl(1)]: page1, [commentsUrl(1)]: [] });
  const got = await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO);
  expect(got).toEqual({ ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 0 }, agy: { specs: 0, prs: 0, decisions: 0, closed: 0 } } });
  expect(gh.calls).toEqual([pullsUrl(1), commentsUrl(1)]);
});

test('a closing comment created exactly at `from` is inside the window', async () => {
  // Also a comment a second before `from`, which the earlier `since` brings back: still out.
  const gh = fakeGithub({ [pullsUrl(1)]: [], [commentsUrl(1)]: [closing('2026-12-10T22:59:59Z', 700, 'claude'), closing('2026-12-10T23:00:00Z', 896, 'claude')] });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO)).toEqual({
    ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 1 }, agy: { specs: 0, prs: 0, decisions: 0, closed: 0 } },
  });
});

test('a PR listing longer than 20 full pages is unread, and page 21 is never requested', async () => {
  const full = Array.from({ length: 100 }, (_, k) => pr(5000 - k, '2026-12-11T12:00:00Z', 'feature/x', 1));
  const routes = Object.fromEntries(Array.from({ length: 21 }, (_, k) => [pullsUrl(k + 1), full]));
  const gh = fakeGithub(routes);
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'PR понад 20 сторінок' });
  expect(gh.calls).toEqual(Array.from({ length: 20 }, (_, k) => pullsUrl(k + 1)));
});

test('a comment listing longer than 20 full pages is unread', async () => {
  const full = Array.from({ length: 100 }, () => ({ ...closing('2026-12-11T08:00:00Z', 1, 'owner'), body: 'інше' }));
  const routes = Object.fromEntries([[pullsUrl(1), []], ...Array.from({ length: 21 }, (_, k) => [commentsUrl(k + 1), full])]);
  const gh = fakeGithub(routes);
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'коментарі понад 20 сторінок' });
});

test('a PR that a new PR pushed onto the next page is counted once (AI review)', async () => {
  const fill = Array.from({ length: 99 }, (_, k) => pr(2000 - k, '2026-12-11T12:00:00Z', 'feature/x', 1));
  const shifted = pr(1901, '2026-12-11T11:00:00Z', 'agy/issue-961-spec', 961, BOT);
  const gh = fakeGithub({
    [pullsUrl(1)]: [...fill, shifted],
    [pullsUrl(2)]: [shifted, pr(1900, '2026-12-10T12:00:00Z', 'feature/y', 1)],
    [commentsUrl(1)]: [],
  });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO)).toEqual({
    ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 0 }, agy: { specs: 1, prs: 0, decisions: 0, closed: 0 } },
  });
});

test('a PR whose created_at does not parse makes the data unreadable, not a count (AI review)', async () => {
  const gh = fakeGithub({ [pullsUrl(1)]: [pr(1099, '', 'agy/issue-961-spec', 961, BOT)], [commentsUrl(1)]: [] });
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl }, FROM, TO))
    .toEqual({ ok: false, reason: 'некоректний час ""' });
});

test('the whole read has one deadline: past it, no further request is made (AI review)', async () => {
  let t = 0;
  const gh = fakeGithub({
    [pullsUrl(1)]: [pr(1099, '2026-12-11T13:15:00Z', 'claude/issue-964-colon-series-abv', 964)],
    [`${BASE}/issues/1099`]: claudeRecord,
    [commentsUrl(1)]: [],
  });
  const slow = (async (input: string | URL | Request, init?: RequestInit) => { t += 70_000; return gh.fetchImpl(input, init); }) as typeof fetch;
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: slow, deadlineMs: 120_000, now: () => t }, FROM, TO))
    .toEqual({ ok: false, reason: 'GitHub: понад 120 с' });
  // 70 s, then 140 s: the comments request would start past the deadline and is never made.
  expect(gh.calls).toEqual([pullsUrl(1), `${BASE}/issues/1099`]);
});

test('a fractional clock (performance.now) still gives every request a valid timeout (AI review)', async () => {
  const gh = fakeGithub({ [pullsUrl(1)]: [], [commentsUrl(1)]: [] });
  // Less than 30 s left and a fractional remainder: without rounding, building the signal throws.
  expect(await readAgentActivity({ token: 't', repo: REPO, fetchImpl: gh.fetchImpl, now: () => 1234.5678, deadlineMs: 10_000.25 }, FROM, TO)).toEqual({
    ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 0 }, agy: { specs: 0, prs: 0, decisions: 0, closed: 0 } },
  });
});

