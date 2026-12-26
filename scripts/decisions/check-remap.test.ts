import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { recordEnrichFailure } from '../../src/storage/enrich_failures';
import { openDb } from '../../src/storage/db';
import { migrate } from '../../src/storage/schema';
import { seedBeer } from '../../src/storage/seed-beer.testing';
import { makeTempDirectory } from '../test-temp';
import { check, parseArgs } from './check-remap';

const FROM = 511;
const TO = 1061;
const ID = `2026-12-09-remap-${FROM}-${TO}`;
const REPO_URL = 'https://api.github.com/repos/ysilvestrov/warsaw-beer-bot';
const MARKER = { issue: 334, at: '2026-10-08T07:13:21.796Z' };

/** A snapshot with two rows of issue 511 (one marked by a verdict of issue 334), as the agent's copy has them. */
function world() {
  const dir = makeTempDirectory('wbb-check-remap-');
  const snapshot = join(dir, 'snapshot.db');
  const db = openDb(snapshot);
  migrate(db);
  const seed = (brewery: string, name: string, marker: typeof MARKER | null) => {
    const id = seedBeer(db, {
      untappd_id: null, name, brewery, style: null, abv: 7, rating_global: null,
      normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
    });
    recordEnrichFailure(db, {
      beer_id: id, brewery, name, search_url: '', source_url: '', outcome: 'not_found',
      candidates_count: 3, candidates_summary: '', at: '2026-12-04T08:00:00Z',
    });
    db.prepare('UPDATE enrich_failures SET issue_number = ?, review_class = ?, unrescued_issue = ?, unrescued_at = ? WHERE beer_id = ?')
      .run(FROM, 'matcher_bug', marker?.issue ?? null, marker?.at ?? null, id);
    return id;
  };
  const ids = [seed('Old Nation', 'B-43', MARKER), seed('Moczybroda Brewery', 'LSD', null)];
  const write = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
  const file = (content: unknown, id = ID) => { const p = join(dir, `${id}.json`); writeFileSync(p, JSON.stringify(content)); return p; };
  const issue = (content: unknown) => { const p = join(dir, `issue-${TO}.json`); writeFileSync(p, JSON.stringify(content)); return p; };
  const remap = () => ({
    kind: 'remap', id: ID, from: FROM, to: TO,
    rows: [
      { beerId: ids[0], brewery: 'Old Nation', name: 'B-43', unrescued: MARKER },
      { beerId: ids[1], brewery: 'Moczybroda Brewery', name: 'LSD', unrescued: null },
    ],
  });
  const childIssue = (scope: unknown = { beer_ids: ids, where: [] }) => ({
    number: TO, repository_url: REPO_URL, state: 'open', labels: [{ name: 'orphan-triage' }, { name: 'matcher-bug' }, { name: 'agent:decision-review' }],
    body: `triage-fixer: створено з #${FROM}\n\nScope: …\n\n\`\`\`triage-scope\n${JSON.stringify(scope)}\n\`\`\``,
  });
  return { dir, snapshot, ids, write, file, issue, remap, childIssue, close: () => db.close() };
}

describe('check', () => {
  test('the file against the snapshot alone: ok', async () => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: null })).toBe('check: ok');
  });

  const RELEASE_ID = `2026-12-28-release-${FROM}`;
  const releaseOf = (w: ReturnType<typeof world>) => w.file({
    kind: 'release', id: RELEASE_ID, from: FROM,
    rows: [{ beerId: w.ids[1], brewery: 'Moczybroda Brewery', name: 'LSD', reviewClass: 'matcher_bug', unrescued: null, to: 'keep' }],
  }, RELEASE_ID);

  test.each([
    ['as it is: ok', () => {}, 'check: ok'],
    ['with another class: stale', (w: ReturnType<typeof world>) => { w.write("UPDATE enrich_failures SET review_class = 'parser_bug' WHERE beer_id = ?", w.ids[1]); }, 'check: rows.review_class'],
    ['let go by this file already: nothing to propose', (w: ReturnType<typeof world>) => { w.write('UPDATE enrich_failures SET decision_id = ? WHERE beer_id = ?', RELEASE_ID, w.ids[1]); }, 'check: rows.done'],
  ])('a release row %s', async (_name, change, line) => {
    const w = world();
    change(w);
    w.close();
    expect(await check({ snapshot: w.snapshot, file: releaseOf(w), issue: null })).toBe(line);
  });

  test('the file and the child issue as GitHub stored it: ok', async () => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: w.issue(w.childIssue()) })).toBe('check: ok');
  });

  test.each<[string, (w: ReturnType<typeof world>) => void, string]>([
    ['a row moved to another issue', (w) => w.write('UPDATE enrich_failures SET issue_number = 999 WHERE beer_id = ?', w.ids[1]), 'check: rows.issue_number'],
    ['a row whose marker changed', (w) => w.write('UPDATE enrich_failures SET unrescued_issue = 700 WHERE beer_id = ?', w.ids[0]), 'check: rows.unrescued'],
    ['a renamed beer', (w) => w.write('UPDATE beers SET name = ? WHERE id = ?', 'B-44', w.ids[0]), 'check: rows.name'],
    ['a row with a rescue proof under from', (w) => w.write('UPDATE enrich_failures SET rescued_issue = ? WHERE beer_id = ?', FROM, w.ids[1]), 'check: rows.rescued'],
    ['a row already on to', (w) => w.write('UPDATE enrich_failures SET issue_number = ?, unrescued_issue = NULL, unrescued_at = NULL WHERE beer_id = ?', TO, w.ids[0]), 'check: rows.on_to'],
  ])('%s: %s', async (_name, spoil, line) => {
    const w = world();
    spoil(w);
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: null })).toBe(line);
  });

  test.each<[string, (w: ReturnType<typeof world>) => unknown, string]>([
    ['the issue is closed', (w) => ({ ...w.childIssue(), state: 'closed' }), 'check: to.state'],
    ['the issue has no orphan-triage label', (w) => ({ ...w.childIssue(), labels: [{ name: 'matcher-bug' }] }), 'check: to.label'],
    ['the issue has no scope block', (w) => ({ ...w.childIssue(), body: 'triage-fixer: створено з #511' }), 'check: to.scope'],
    ['a row is outside the scope', (w) => w.childIssue({ beer_ids: [w.ids[0]], where: [] }), 'check: to.scope'],
    ['the answer is of another issue', (w) => ({ ...w.childIssue(), number: TO + 1 }), 'check: to.unavailable'],
    ['the answer is a pull request', (w) => ({ ...w.childIssue(), pull_request: { url: 'x' } }), 'check: to.kind'],
  ])('%s: %s', async (_name, issue, line) => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: w.issue(issue(w)) })).toBe(line);
  });

  test.each([
    ['an empty saved answer', ''],
    ['a truncated saved answer', '{"number": 1061, "state": "op'],
  ])('%s: to.unavailable, not a crash', async (_name, text) => {
    const w = world();
    w.close();
    const saved = join(w.dir, 'issue-bad.json');
    writeFileSync(saved, text);
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: saved })).toBe('check: to.unavailable');
  });

  test('a saved answer that does not exist: to.unavailable', async () => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file(w.remap()), issue: join(w.dir, 'missing.json') })).toBe('check: to.unavailable');
  });

  test('a file the schema refuses names the field, not a value', async () => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: w.file({ ...w.remap(), to: FROM }), issue: null }))
      .toBe('check: file — decision file: from, to: do not match the id; decision file: to: equals from');
  });

  test('a file without the .json extension is refused, even with a valid remap inside', async () => {
    const w = world();
    w.close();
    const bare = join(w.dir, '2026-12-09-remap-511-1061');
    writeFileSync(bare, JSON.stringify(w.remap()));
    expect(await check({ snapshot: w.snapshot, file: bare, issue: null })).toBe('check: file — not a <id>.json file');
  });

  test.each([
    ['a missing file whose path holds a newline', (w: ReturnType<typeof world>) => join(w.dir, 'a\nb', `${ID}.json`)],
    ['a file that is not JSON', (w: ReturnType<typeof world>) => { const p = join(w.dir, `${ID}.json`); writeFileSync(p, '{"kind":'); return p; }],
  ])('%s: one line that repeats no path', async (_name, file) => {
    const w = world();
    w.close();
    expect(await check({ snapshot: w.snapshot, file: file(w), issue: null })).toBe('check: file — not readable JSON');
  });

  test('a pin file is not a remap decision', async () => {
    const w = world();
    w.close();
    const pin = {
      kind: 'pin', id: '2026-12-09-pin-1', beer: { id: 1, brewery: 'B', name: 'N', abv: null }, links: [],
      target: { bid: 5, brewery: 'B', name: 'N' }, outcome: { kind: 'set' },
    };
    expect(await check({ snapshot: w.snapshot, file: w.file(pin, '2026-12-09-pin-1'), issue: null })).toBe('check: file — not a remap or release decision');
  });
});

describe('parseArgs', () => {
  test.each<[string[], unknown]>([
    [['--snapshot', 's.db', '--file', 'f.json'], { snapshot: 's.db', file: 'f.json', issue: null }],
    [['--file', 'f.json', '--snapshot', 's.db', '--issue', 'i.json'], { snapshot: 's.db', file: 'f.json', issue: 'i.json' }],
    [['--snapshot', 's.db'], null],
    [['--snapshot', 's.db', '--file'], null],
    [['--snapshot', 's.db', '--file', ''], null],
    [['--snapshot', 's.db', '--file', 'f.json', '--file', 'g.json'], null],
    [['--snapshot', 's.db', '--file', 'f.json', '--force', '1'], null],
    [['--snapshot', 's.db', '--file', 'f.json', '--issue', '--file'], null],
    [['--snapshot', '--file', '--file', 'f.json'], null],
  ])('%j → %j', (argv, parsed) => {
    expect(parseArgs(argv)).toEqual(parsed);
  });
});

test('the command prints one line and exits 0 on ok, 1 on a problem, 2 on bad arguments', () => {
  const w = world();
  w.close();
  const tsx = resolve(__dirname, '../../node_modules/.bin/tsx');
  const run = (...argv: string[]) => {
    const out = spawnSync(tsx, [resolve(__dirname, 'check-remap.ts'), ...argv], { encoding: 'utf8' });
    return [out.status, out.stdout];
  };
  const ok = w.file(w.remap());
  expect([
    run('--snapshot', w.snapshot, '--file', ok),
    run('--snapshot', w.snapshot, '--file', ok, '--issue', w.issue({ ...w.childIssue(), state: 'closed' })),
    run('--snapshot', w.snapshot),
    run('--snapshot', join(w.dir, 'no-such.db'), '--file', ok),
  ]).toEqual([[0, 'check: ok\n'], [1, 'check: to.state\n'], [2, ''], [2, '']]);
});
