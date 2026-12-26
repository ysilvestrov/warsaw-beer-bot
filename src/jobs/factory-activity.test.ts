import { readFactoryActivity } from './factory-activity';

const BASE = 'https://api.github.com/repos/o/r';
const list = (page: number) => `${BASE}/issues?state=open&labels=orphan-triage&per_page=100&page=${page}`;
const events = (issue: number) => `${BASE}/issues/${issue}/events?per_page=100&page=1`;
const issue = (number: number, over = {}) => ({ number, labels: [{ name: 'orphan-triage' }], ...over });
const waiting = { labels: [{ name: 'orphan-triage' }, { name: 'agent:needs-human' }] };
const labeled = (created_at: string, name = 'agent:needs-human', event = 'labeled') => ({ event, created_at, label: { name } });

// Answers exactly the URLs it was given; anything else is a 404.
const read = (routes: Record<string, unknown>) => readFactoryActivity({
  token: 't', repo: 'o/r',
  fetchImpl: (async (url: string) => new Response(JSON.stringify(routes[url] ?? {}), { status: url in routes ? 200 : 404 })) as typeof fetch,
});

test('counts issues over pages without pull requests and repeats; the last label event is the wait', async () => {
  const first = Array.from({ length: 100 }, (_, i) => issue(i + 1));
  first[4] = issue(5, waiting);
  expect(await read({
    [list(1)]: first,
    [list(2)]: [issue(100), issue(101), issue(102, { ...waiting, pull_request: { url: 'u' } })],
    [events(5)]: [
      labeled('2026-12-01T00:00:00Z'), labeled('2026-12-13T09:00:00Z'), labeled('2026-12-20T00:00:00Z', 'Severity-3'),
      labeled('2026-12-10T00:00:00Z', 'agent:needs-human', 'unlabeled'), { event: 'closed', created_at: '2026-12-21T00:00:00Z' },
    ],
  })).toEqual({
    openIssues: { ok: true, value: 101 },
    waiting: { ok: true, value: [{ issue: 5, since: '2026-12-13T09:00:00.000Z' }] },
  });
});

test('one unreadable issue spoils only the queue', async () => {
  expect(await read({ [list(1)]: [issue(1, waiting), issue(2, waiting)], [events(1)]: [labeled('2026-12-01T00:00:00Z')] })).toEqual({
    openIssues: { ok: true, value: 2 }, waiting: { ok: false, reason: 'HTTP 404' },
  });
});

test('a waiting issue without the label event is unread, not a wait of zero days', async () => {
  expect((await read({ [list(1)]: [issue(1, waiting)], [events(1)]: [] })).waiting)
    .toEqual({ ok: false, reason: '#1: немає часу мітки agent:needs-human' });
});

test('an unreadable list spoils both', async () => {
  expect(await read({})).toEqual({
    openIssues: { ok: false, reason: 'HTTP 404' }, waiting: { ok: false, reason: 'HTTP 404' },
  });
});
