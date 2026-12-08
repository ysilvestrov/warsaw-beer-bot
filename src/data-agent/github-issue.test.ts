import { describe, expect, it } from 'vitest';
import { readIssue } from './github-issue';
import type { GithubFetch } from './merge-proof';

const URL = 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/issues/1061';
const SCOPE = '```triage-scope\n{"beer_ids":[37586],"where":[]}\n```';
// The fields of GET issues/933, measured 2026-12-08 (spec, П3), trimmed.
const REPO_URL = 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot';
const ISSUE = { number: 1061, repository_url: REPO_URL, state: 'open', labels: [{ name: 'orphan-triage' }, { name: 'matcher-bug' }], body: `Scope: beer_ids 37586\n\n${SCOPE}` };

type Answer = { status: number; body?: unknown; badJson?: true } | 'throw';

function answering(a: Answer) {
  const calls: string[] = [];
  const fetch: GithubFetch = async (url) => {
    calls.push(url);
    if (a === 'throw') throw new TypeError('fetch failed');
    return { status: a.status, json: async () => { if (a.badJson) throw new SyntaxError('bad json'); return a.body; } };
  };
  return { fetch, calls };
}

const UNAVAILABLE = { ok: false, reason: 'github_unavailable' };

describe('readIssue', () => {
  it('an open issue: its state, labels and body, from one GET of issues/<n>', async () => {
    const t = answering({ status: 200, body: ISSUE });
    expect(await readIssue(1061, t)).toEqual({
      ok: true, state: 'open', isPull: false, labels: ['orphan-triage', 'matcher-bug'], body: ISSUE.body,
    });
    expect(t.calls).toEqual([URL]);
  });

  it('the repository named in another capitalization is the same repository', async () => {
    const t = answering({ status: 200, body: { ...ISSUE, repository_url: 'https://api.github.com/repos/YSilvestrov/Warsaw-Beer-Bot' } });
    expect(await readIssue(1061, t)).toEqual({ ok: true, state: 'open', isPull: false, labels: ['orphan-triage', 'matcher-bug'], body: ISSUE.body });
  });

  it('a pull request is told apart by its pull_request field', async () => {
    const t = answering({ status: 200, body: { ...ISSUE, pull_request: { url: 'x' } } });
    expect(await readIssue(1061, t)).toEqual({ ok: true, state: 'open', isPull: true, labels: ['orphan-triage', 'matcher-bug'], body: ISSUE.body });
  });

  it('a closed issue with a null body reads as closed with an empty body', async () => {
    const t = answering({ status: 200, body: { number: 1061, repository_url: REPO_URL, state: 'closed', labels: [], body: null } });
    expect(await readIssue(1061, t)).toEqual({ ok: true, state: 'closed', isPull: false, labels: [], body: '' });
  });

  it.each([404, 410])('%i with message Not Found is a missing issue', async (status) => {
    expect(await readIssue(1061, answering({ status, body: { message: 'Not Found' } }))).toEqual({ ok: false, reason: 'missing' });
  });

  it('410 with any body is a missing issue (deleted)', async () => {
    expect(await readIssue(1061, answering({ status: 410, body: { message: 'This issue was deleted' } }))).toEqual({ ok: false, reason: 'missing' });
  });

  it.each([
    ['another message', { status: 404, body: { message: 'No commit found' } }],
    ['no body', { status: 404, badJson: true }],
  ] as const)('404 with %s is github_unavailable, not a final missing', async (_name, a) => {
    expect(await readIssue(1061, answering(a as Answer))).toEqual(UNAVAILABLE);
  });

  it.each([403, 429, 500, 301])('%i is github_unavailable', async (status) => {
    expect(await readIssue(1061, answering({ status, body: {} }))).toEqual(UNAVAILABLE);
  });

  it('a rejected fetch is github_unavailable', async () => {
    expect(await readIssue(1061, answering('throw'))).toEqual(UNAVAILABLE);
  });

  it('a 200 body that is not JSON is github_unavailable', async () => {
    expect(await readIssue(1061, answering({ status: 200, badJson: true }))).toEqual(UNAVAILABLE);
  });

  it.each([
    ['no state', { ...ISSUE, state: undefined }],
    ['a state GitHub does not have', { ...ISSUE, state: 'unknown' }],
    ['no body field at all', { ...ISSUE, body: undefined }],
    ['another issue number (a transfer or a redirect)', { ...ISSUE, number: 1062 }],
    ['no number', { ...ISSUE, number: undefined }],
    ['the same number in another repository (a transfer)', { ...ISSUE, repository_url: 'https://api.github.com/repos/someone/elsewhere' }],
    ['no repository_url', { ...ISSUE, repository_url: undefined }],
    ['labels not an array', { ...ISSUE, labels: 'orphan-triage' }],
    ['a label without a name', { ...ISSUE, labels: [{}] }],
    ['a body that is a number', { ...ISSUE, body: 5 }],
    ['an array', []],
  ])('a 200 body with %s is github_unavailable', async (_name, body) => {
    expect(await readIssue(1061, answering({ status: 200, body }))).toEqual(UNAVAILABLE);
  });

  it.each([0, -1, 1.5])('%s is not an issue number and reaches no URL', async (n) => {
    const t = answering({ status: 200, body: ISSUE });
    await expect(readIssue(n, t)).rejects.toThrow(new Error('readIssue: not an issue number'));
    expect(t.calls).toEqual([]);
  });
});
