import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { loadSettings, PROVIDERS, runReview } from '@ysilvestrov/detent/pr-review';

// Decisions by merge (spec docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md,
// «Файл рішення»): a PR that carries a decision file carries no code, and the AI review is paid, so it
// does not run on one. Asserted through detent's own review with this repository's detent.json: the
// patterns are applied by the code that applies them in CI, not re-derived here.

const ROOT = resolve(__dirname, '../..');
const read = (path: string): string | null => {
  try { return readFileSync(resolve(ROOT, path), 'utf8'); } catch { return null; }
};

test('a PR with only a decision file gets the "ignored" skip review and no model call', async () => {
  const settings = loadSettings(read);
  const posted: { url: string; method: string; body: unknown }[] = [];
  const githubFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    posted.push({ url: String(url), method, body: init?.body === undefined ? null : JSON.parse(String(init.body)) });
    // The only GET is the lookup of an earlier review: there is none.
    return new Response(method === 'GET' ? '[]' : '{}', { status: 200 });
  }) as typeof fetch;
  const modelCalls: string[] = [];
  const openaiFetch = (async (url: string) => {
    modelCalls.push(String(url));
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  const listed: string[] = [];

  await runReview(
    { repo: 'o/r', prNumber: 1, baseRef: 'main', prTitle: 't', prBody: '', githubToken: 'x' },
    { settings, provider: PROVIDERS.openai, apiKey: 'k', findModel: 'f', verifyModel: 'v' },
    {
      headSha: 'a'.repeat(40),
      hasCommit: () => false,
      isAncestor: () => false,
      listChangedFiles: (spec) => { listed.push(spec); return ['decisions/2026-12-05-pin-37895.json']; },
      getDiff: () => { throw new Error('no diff is read for a skipped review'); },
      readFile: () => null,
      log: () => {},
      openaiFetch,
      githubFetch,
    },
  );

  expect(listed).toEqual(['refs/remotes/origin/main...HEAD']);
  expect(modelCalls).toEqual([]);
  expect(posted).toEqual([
    { url: 'https://api.github.com/repos/o/r/pulls/1/reviews?per_page=100', method: 'GET', body: null },
    {
      url: 'https://api.github.com/repos/o/r/pulls/1/reviews',
      method: 'POST',
      body: {
        event: 'COMMENT',
        body: '<!-- ai-pr-review -->\n\n## 🤖 AI PR Review\n\n**Review skipped:** No reviewable code changed in this pull request (all changed files are documentation or ignored assets).\n',
      },
    },
  ]);
});
