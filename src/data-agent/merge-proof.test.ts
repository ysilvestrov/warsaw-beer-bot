import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubFetch, proveMerged, type GithubFetch } from './merge-proof';

const ID = '2026-12-05-pin-37895';
const API = 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/';
const HEAD = '05b0d70c'.padEnd(40, 'a');
const FILE_COMMIT = '1f2e3d4c'.padEnd(40, 'b');
const MERGE = '9a8b7c6d'.padEnd(40, 'c');
const OLDER_MERGE = '5e5e5e5e'.padEnd(40, 'd');
// The blob sha of the file at the head, and of the same content in the newest PR's final diff.
const BLOB = '7b7b7b7b'.padEnd(40, 'e');
const OTHER_BLOB = '6c6c6c6c'.padEnd(40, 'f');

// The branch by its full ref: `commits/main` resolves a NAME, and a tag called main would answer it.
const URL_HEAD = `${API}git/ref/heads/main`;
const URL_CONTENT = `${API}contents/decisions/${ID}.json?ref=${HEAD}`;
const URL_HISTORY = `${API}commits?path=decisions/${ID}.json&sha=${HEAD}&per_page=1`;
const URL_PULLS = `${API}commits/${FILE_COMMIT}/pulls?per_page=100`;
const URL_FILES = `${API}pulls/1040/files?per_page=100`;
const filesOf = (n: number) => `${API}pulls/${n}/files?per_page=100`;
const ONLY_THIS_FILE: Answer = { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'added' }] };

const decision = { kind: 'pin', id: ID };
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

type Answer = { status: number; body?: unknown } | 'throw';

// GitHub's answers on the happy path, by URL: a merged PR #1040 into main that added only the file.
const happy = (): Record<string, Answer> => ({
  // Measured 2026-12-05 on this repository.
  [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD } } },
  [URL_CONTENT]: {
    status: 200,
    // GitHub wraps the base64 at 60 characters with newlines.
    body: { type: 'file', path: `decisions/${ID}.json`, sha: BLOB, encoding: 'base64', content: base64(JSON.stringify(decision)).replace(/(.{60})/g, '$1\n') },
  },
  [URL_HISTORY]: { status: 200, body: [{ sha: FILE_COMMIT }] },
  [URL_PULLS]: { status: 200, body: [{ number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } }] },
  [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'added', sha: BLOB }] },
});

/** A fetch that answers from a URL → answer table and records every URL it was asked for. */
function table(over: Record<string, Answer> = {}) {
  const answers = { ...happy(), ...over };
  const calls: string[] = [];
  const fetch: GithubFetch = async (url) => {
    calls.push(url);
    const a = answers[url];
    if (a === undefined) throw new Error(`unexpected URL ${url}`);
    if (a === 'throw') throw new TypeError('fetch failed');
    return { status: a.status, json: async () => a.body };
  };
  return { fetch, calls };
}

const NOT_MERGED = { ok: false, reason: 'decision_not_merged' };
const UNAVAILABLE = { ok: false, reason: 'github_unavailable' };

describe('proveMerged', () => {
  it('the happy path: the parsed content, the head, the commit, the PR and its merge commit, from five reads in order', async () => {
    const t = table();
    expect(await proveMerged(ID, t)).toEqual({
      ok: true, content: decision, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: 1040, mergeCommit: MERGE,
    });
    expect(t.calls).toEqual([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES]);
  });

  it('every read after the first is pinned to the head it returned, or to a sha read at that head', async () => {
    const t = table();
    await proveMerged(ID, t);
    expect(t.calls[1]).toContain(`ref=${HEAD}`);
    expect(t.calls[2]).toContain(`sha=${HEAD}`);
    expect(t.calls[3]).toContain(`commits/${FILE_COMMIT}/`);
    expect(t.calls[4]).toContain('pulls/1040/');
  });

  it('content that is not JSON comes back as its text: the schema is the caller\'s', async () => {
    const t = table({
      [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, sha: BLOB, encoding: 'base64', content: base64('{"kind": "pin",') } },
    });
    expect(await proveMerged(ID, t)).toEqual({
      ok: true, content: '{"kind": "pin",', head: HEAD, fileCommit: FILE_COMMIT, pullRequest: 1040, mergeCommit: MERGE,
    });
  });

  it('of several merged PRs into main, every one is read, newest first, and the answer names the newest', async () => {
    const t = table({
      [URL_PULLS]: { status: 200, body: [
        { number: 1001, merged_at: '2026-12-01T10:00:00Z', merge_commit_sha: OLDER_MERGE, base: { ref: 'main' } },
        { number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } },
        { number: 1002, merged_at: '2026-12-03T10:00:00Z', merge_commit_sha: OLDER_MERGE, base: { ref: 'main' } },
      ] },
      [filesOf(1001)]: ONLY_THIS_FILE,
      [filesOf(1002)]: ONLY_THIS_FILE,
    });
    expect(await proveMerged(ID, t)).toEqual({
      ok: true, content: decision, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: 1040, mergeCommit: MERGE,
    });
    expect(t.calls).toEqual([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES, filesOf(1002), filesOf(1001)]);
  });

  describe('two merged PRs bring the file commit, and only the newer one is decisions-only', () => {
    const twoMerged: Answer = { status: 200, body: [
      { number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } },
      { number: 1001, merged_at: '2026-12-01T10:00:00Z', merge_commit_sha: OLDER_MERGE, base: { ref: 'main' } },
    ] };
    it.each<[string, Answer]>([
      ['the older one also changed code', { status: 200, body: [{ filename: `decisions/${ID}.json` }, { filename: 'src/a.ts' }] }],
      ['the older one does not contain this decision file', { status: 200, body: [{ filename: 'decisions/2026-12-01-pin-1.json' }] }],
    ])('%s: decision_not_merged', async (_name, older) => {
      const t = table({ [URL_PULLS]: twoMerged, [filesOf(1001)]: older });
      expect(await proveMerged(ID, t)).toEqual(NOT_MERGED);
      expect(t.calls).toEqual([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES, filesOf(1001)]);
    });

    it('both decisions-only: ok, naming the newer one', async () => {
      const t = table({ [URL_PULLS]: twoMerged, [filesOf(1001)]: ONLY_THIS_FILE });
      expect(await proveMerged(ID, t)).toEqual({
        ok: true, content: decision, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: 1040, mergeCommit: MERGE,
      });
    });
  });

  it('an older merged PR with another blob for the file is still accepted: only the newest set the content at the head', async () => {
    const t = table({
      [URL_PULLS]: { status: 200, body: [
        { number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } },
        { number: 1001, merged_at: '2026-12-01T10:00:00Z', merge_commit_sha: OLDER_MERGE, base: { ref: 'main' } },
      ] },
      [filesOf(1001)]: { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'added', sha: OTHER_BLOB }] },
    });
    expect(await proveMerged(ID, t)).toEqual({
      ok: true, content: decision, head: HEAD, fileCommit: FILE_COMMIT, pullRequest: 1040, mergeCommit: MERGE,
    });
  });

  it('an open PR beside the merged one is passed over', async () => {
    const t = table({
      [URL_PULLS]: { status: 200, body: [
        { number: 1050, merged_at: null, merge_commit_sha: null, base: { ref: 'main' } },
        { number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } },
      ] },
    });
    expect(await proveMerged(ID, t)).toMatchObject({ ok: true, pullRequest: 1040 });
  });

  it('a PR that renamed a file within decisions/ is still decisions-only', async () => {
    const t = table({
      [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, previous_filename: 'decisions/2026-12-04-pin-37895.json', status: 'renamed', sha: BLOB }] },
    });
    expect(await proveMerged(ID, t)).toMatchObject({ ok: true, pullRequest: 1040 });
  });

  it('a PR of 99 files, all under decisions/, is not cut off', async () => {
    const files = [{ filename: `decisions/${ID}.json`, status: 'added', sha: BLOB }, ...Array.from({ length: 98 }, (_, i) => ({ filename: `decisions/2026-12-05-pin-${i + 1}.json` }))];
    expect(files).toHaveLength(99);
    const t = table({ [URL_FILES]: { status: 200, body: files } });
    expect(await proveMerged(ID, t)).toMatchObject({ ok: true, pullRequest: 1040 });
  });

  describe('decision_not_merged', () => {
    it.each<[string, Record<string, Answer>, number]>([
      ['no such file at the head', { [URL_CONTENT]: { status: 404, body: { message: 'Not Found' } } }, 2],
      ['a directory at that path', { [URL_CONTENT]: { status: 200, body: [{ type: 'file', name: 'a.json' }] } }, 2],
      ['a submodule at that path', { [URL_CONTENT]: { status: 200, body: { type: 'submodule', path: `decisions/${ID}.json` } } }, 2],
      ['a symlink at that path', { [URL_CONTENT]: { status: 200, body: { type: 'symlink', path: `decisions/${ID}.json`, target: '../src/x.json' } } }, 2],
      ['a symlink followed to another file', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: 'src/x.json', encoding: 'base64', content: base64('{}') } } }, 2],
      ['an empty history', { [URL_HISTORY]: { status: 200, body: [] } }, 3],
      ['a PR that also changed a file outside decisions/', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json` }, { filename: 'src/a.ts' }] } }, 5],
      ['a PR that moved a code file into decisions/', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, previous_filename: 'src/a.json', status: 'renamed' }] } }, 5],
      ['a PR that did not touch this decision file', { [URL_FILES]: { status: 200, body: [{ filename: 'decisions/2026-12-05-pin-1.json' }] } }, 5],
      ['a PR with no files', { [URL_FILES]: { status: 200, body: [] } }, 5],
      ['exactly 100 PRs for the file commit (a second page may exist)', { [URL_PULLS]: { status: 200, body: Array.from({ length: 100 }, (_, i) => ({ number: 2000 + i, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } })) } }, 4],
      ['a file not in base64 (GitHub sends "none" above 1 MB)', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, encoding: 'none', content: '' } } }, 2],
      ['a PR of exactly 100 files (a second page may exist)', { [URL_FILES]: { status: 200, body: Array.from({ length: 100 }, () => ({ filename: `decisions/${ID}.json` })) } }, 5],
      // The content at the head must be the content of the newest PR's final diff, by blob sha: the
      // file of an intermediate commit of that PR is not what the merge approved.
      ['the newest PR\'s final diff has another blob for the file', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'modified', sha: OTHER_BLOB }] } }, 5],
      ['the newest PR removed the file', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'removed', sha: BLOB }] } }, 5],
      ['the newest PR\'s entry for the file has no blob sha', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, status: 'added' }] } }, 5],
      ['the newest PR has the file only as the old name of a rename', { [URL_FILES]: { status: 200, body: [{ filename: 'decisions/2026-12-06-pin-37895.json', previous_filename: `decisions/${ID}.json`, status: 'renamed', sha: BLOB }] } }, 5],
    ])('%s', async (_name, over, reads) => {
      const t = table(over);
      expect(await proveMerged(ID, t)).toEqual(NOT_MERGED);
      expect(t.calls).toHaveLength(reads);
    });
  });

  describe('github_unavailable', () => {
    // GitHub may expose the commit → PR association a little after the merge (the ref, the file and
    // its history are visible first): no merged PR into main is "not provable yet", never the final
    // refusal that would strand a real approval. A file that reached main without any PR stays "not
    // executed yet", and the agent's limit of runs bounds it.
    it.each<[string, Answer]>([
      ['no PR at all (not associated yet, or pushed to main directly)', { status: 200, body: [] }],
      ['only a PR into another branch', { status: 200, body: [{ number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'release' } }] }],
      ['only a PR not merged', { status: 200, body: [{ number: 1040, merged_at: null, merge_commit_sha: null, base: { ref: 'main' } }] }],
    ])('the file commit lists no PR merged into main: %s — github_unavailable after four reads', async (_name, answer) => {
      const t = table({ [URL_PULLS]: answer });
      expect(await proveMerged(ID, t)).toEqual(UNAVAILABLE);
      expect(t.calls).toEqual([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS]);
    });

    const URLS = [URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES];
    it.each(URLS.flatMap((url, i) => [403, 429, 500].map((status) => [i + 1, status, url] as const)))(
      'step %i answering %i ends the proof there',
      async (step, status, url) => {
        const t = table({ [url]: { status, body: { message: 'API rate limit exceeded' } } });
        expect(await proveMerged(ID, t)).toEqual(UNAVAILABLE);
        expect(t.calls).toEqual(URLS.slice(0, step));
      },
    );

    it.each(URLS.map((url, i) => [i + 1, url] as const))('a rejected fetch at step %i', async (step, url) => {
      const t = table({ [url]: 'throw' });
      expect(await proveMerged(ID, t)).toEqual(UNAVAILABLE);
      expect(t.calls).toEqual(URLS.slice(0, step));
    });

    it.each([URL_HEAD, URL_HISTORY, URL_PULLS, URL_FILES])('a 404 where the step names none (%s)', async (url) => {
      const t = table({ [url]: { status: 404, body: { message: 'Not Found' } } });
      expect(await proveMerged(ID, t)).toEqual(UNAVAILABLE);
    });

    // GitHub answers 404 also for a ref it does not have yet (measured 2026-12-05: `No commit found
    // for the ref …`): only the message `Not Found` says the file is absent.
    it.each<[string, Answer]>([
      ['No commit found for the ref', { status: 404, body: { message: `No commit found for the ref ${HEAD}` } }],
      ['no message', { status: 404, body: {} }],
      ['a body that is not an object', { status: 404, body: 'Not Found' }],
    ])('a 404 on the file read with %s', async (_name, answer) => {
      const t = table({ [URL_CONTENT]: answer });
      expect(await proveMerged(ID, t)).toEqual(UNAVAILABLE);
      expect(t.calls).toEqual([URL_HEAD, URL_CONTENT]);
    });

    it('a 404 on the file read whose body is not JSON', async () => {
      const calls: string[] = [];
      const fetch: GithubFetch = async (url) => {
        calls.push(url);
        if (url === URL_HEAD) return { status: 200, json: async () => ({ ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD } }) };
        return { status: 404, json: async () => { throw new SyntaxError('Unexpected token <'); } };
      };
      expect(await proveMerged(ID, { fetch })).toEqual(UNAVAILABLE);
      expect(calls).toEqual([URL_HEAD, URL_CONTENT]);
    });

    it('a body that is not JSON', async () => {
      const calls: string[] = [];
      const fetch: GithubFetch = async (url) => { calls.push(url); return { status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }; };
      expect(await proveMerged(ID, { fetch })).toEqual(UNAVAILABLE);
      expect(calls).toEqual([URL_HEAD]);
    });

    it.each<[string, Record<string, Answer>]>([
      ['a head sha of 39 characters', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD.slice(1) } } } }],
      ['an uppercase head sha', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD.toUpperCase() } } } }],
      ['a head without sha', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', object: { type: 'commit' } } } }],
      ['a head without object', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', sha: HEAD } } }],
      ['a head that is a list', { [URL_HEAD]: { status: 200, body: [{ ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD } }] } }],
      ['a head of another ref (a tag)', { [URL_HEAD]: { status: 200, body: { ref: 'refs/tags/main', object: { type: 'commit', sha: HEAD } } } }],
      ['a head of a branch whose name only starts the same', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main-old', object: { type: 'commit', sha: HEAD } } } }],
      ['a head without ref', { [URL_HEAD]: { status: 200, body: { object: { type: 'commit', sha: HEAD } } } }],
      ['a head that points to a tag object, not a commit', { [URL_HEAD]: { status: 200, body: { ref: 'refs/heads/main', object: { type: 'tag', sha: HEAD } } } }],
      ['a file without type', { [URL_CONTENT]: { status: 200, body: { path: `decisions/${ID}.json`, encoding: 'base64', content: base64('{}') } } }],
      ['a file without path', { [URL_CONTENT]: { status: 200, body: { type: 'file', encoding: 'base64', content: base64('{}') } } }],
      ['a file without encoding', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, content: base64('{}') } } }],
      ['a file without a blob sha', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, encoding: 'base64', content: base64('{}') } } }],
      ['a file whose blob sha is short', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, sha: 'abc123', encoding: 'base64', content: base64('{}') } } }],
      ['a file whose content is not a string', { [URL_CONTENT]: { status: 200, body: { type: 'file', path: `decisions/${ID}.json`, encoding: 'base64', content: null } } }],
      ['a history that is not a list', { [URL_HISTORY]: { status: 200, body: { sha: FILE_COMMIT } } }],
      ['a history commit with a short sha', { [URL_HISTORY]: { status: 200, body: [{ sha: 'abc123' }] } }],
      ['pulls that are not a list', { [URL_PULLS]: { status: 200, body: { number: 1040 } } }],
      ['a PR number that is a string', { [URL_PULLS]: { status: 200, body: [{ number: '1040', merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE, base: { ref: 'main' } }] } }],
      ['a PR without base', { [URL_PULLS]: { status: 200, body: [{ number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: MERGE }] } }],
      ['a merged_at that is not a date', { [URL_PULLS]: { status: 200, body: [{ number: 1040, merged_at: 'yesterday', merge_commit_sha: MERGE, base: { ref: 'main' } }] } }],
      ['a merged PR without a merge commit', { [URL_PULLS]: { status: 200, body: [{ number: 1040, merged_at: '2026-12-05T12:28:37Z', merge_commit_sha: null, base: { ref: 'main' } }] } }],
      ['files that are not a list', { [URL_FILES]: { status: 200, body: { filename: `decisions/${ID}.json` } } }],
      ['a file entry without filename', { [URL_FILES]: { status: 200, body: [{ status: 'added' }] } }],
      ['a previous_filename that is not a string', { [URL_FILES]: { status: 200, body: [{ filename: `decisions/${ID}.json`, previous_filename: 7 }] } }],
    ])('%s', async (_name, over) => {
      expect(await proveMerged(ID, table(over))).toEqual(UNAVAILABLE);
    });
  });

  it.each(['../2026-12-05-pin-1', '2026-12-05-pin-1.json', '2026-12-05-pin-1?ref=x', ''])(
    'an id not of the decision shape (%j) throws before any request',
    async (id) => {
      const t = table();
      await expect(proveMerged(id, t)).rejects.toThrow(new Error('decision file: id: invalid'));
      expect(t.calls).toEqual([]);
    },
  );

  it('nothing is cached: a second call reads GitHub again from the head', async () => {
    const t = table();
    await proveMerged(ID, t);
    await proveMerged(ID, t);
    expect(t.calls).toEqual([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES, URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES]);
  });
});

describe('githubFetch', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['another host', 'https://example.com/repos/ysilvestrov/warsaw-beer-bot/git/ref/heads/main'],
    ['another repository', 'https://api.github.com/repos/ysilvestrov/other/commits/main'],
    ['a repository whose name only starts the same', 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot-fork/commits/main'],
    ['plain http', 'http://api.github.com/repos/ysilvestrov/warsaw-beer-bot/commits/main'],
    ['a path that climbs out of the repository', 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/../other/commits/main'],
    ['credentials in the URL', 'https://user@api.github.com/repos/ysilvestrov/warsaw-beer-bot/commits/main'],
    ['not a URL', 'commits/main'],
  ])('refuses %s without touching the network', async (_name, url) => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    await expect(githubFetch(1000)(url)).rejects.toThrow(/^githubFetch: /);
    expect(network).toHaveBeenCalledTimes(0);
  });

  it.each([URL_HEAD, URL_CONTENT, URL_HISTORY, URL_PULLS, URL_FILES])('passes %s on as a tokenless GET with a timeout, following no redirect', async (url) => {
    const network = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', network);
    const res = await githubFetch(1000)(url);
    expect(res.status).toBe(200);
    expect(network).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = network.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe(url);
    expect({ ...init, signal: init.signal instanceof AbortSignal }).toEqual({
      method: 'GET',
      redirect: 'error',
      signal: true,
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'wbb-data-agent' },
    });
  });
});
