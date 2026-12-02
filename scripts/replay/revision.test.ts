import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCodeRevision } from './revision';

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const HEAD = 'rev-parse HEAD';
const TRACKED = 'status --porcelain --untracked-files=no';
const UNTRACKED_CODE = 'status --porcelain --untracked-files=all -- src scripts';

// A fake git that answers by its arguments, with git's own output shape (trailing newlines included).
const git = (answers: Record<string, string>) => (args: string[]): string => {
  const key = args.join(' ');
  if (!Object.hasOwn(answers, key)) throw new Error(`unexpected git ${key}`);
  return answers[key];
};
const clean = { [HEAD]: `${COMMIT}\n`, [TRACKED]: '', [UNTRACKED_CODE]: '' };

test('a clean tree is the trimmed HEAD commit, not dirty', () => {
  expect(readCodeRevision(git(clean))).toEqual({ commit: COMMIT, dirty: false });
});

test.each([
  ['a modified tracked file', { [TRACKED]: ' M scripts/replay/links.ts\n' }],
  ['a staged tracked file', { [TRACKED]: 'M  src/domain/untappd-lookup.ts\n' }],
  ['an untracked file under src', { [UNTRACKED_CODE]: '?? src/domain/new-rule.ts\n' }],
  ['an untracked file under scripts', { [UNTRACKED_CODE]: '?? scripts/replay/helper.ts\n' }],
  ['an untracked file among a modified one', { [UNTRACKED_CODE]: ' M src/a.ts\n?? src/b.ts\n' }],
])('%s makes the tree dirty', (_name, over) => {
  expect(readCodeRevision(git({ ...clean, ...over }))).toEqual({ commit: COMMIT, dirty: true });
});

test('a modified file listed by the untracked query alone (no ?? line) is not untracked code', () => {
  // The tracked query is the one that judges modified files; this line is not an untracked one.
  expect(readCodeRevision(git({ ...clean, [UNTRACKED_CODE]: ' M src/a.ts\n' }))).toEqual({ commit: COMMIT, dirty: false });
});

test('asks git for HEAD, tracked changes, then untracked files under src and scripts only', () => {
  const seen: string[] = [];
  readCodeRevision((args) => { seen.push(args.join(' ')); return args[0] === 'rev-parse' ? `${COMMIT}\n` : ''; });
  expect(seen).toEqual([HEAD, TRACKED, UNTRACKED_CODE]);
});

test('a failing git is the one error text', () => {
  expect(() => readCodeRevision(() => { throw new Error('fatal: not a git repository'); }))
    .toThrow(new Error('replay: cannot read the code revision'));
});

test.each([
  ['an empty answer', ''],
  ['a short sha', 'a1b2c3d\n'],
  ['non-hex text', `${'z'.repeat(40)}\n`],
  ['an uppercase sha', `${COMMIT.toUpperCase()}\n`],
])('%s for HEAD is not a revision', (_name, head) => {
  expect(() => readCodeRevision(git({ ...clean, [HEAD]: head })))
    .toThrow(new Error('replay: cannot read the code revision'));
});

// The same commands against a real repository (local git, no network): what counts is decided by git.
describe('against a real git repository', () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'wbb-revision-'));
    const run = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    run(['-c', 'init.defaultBranch=main', 'init', '-q']);
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'tmp'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'export {};\n');
    writeFileSync(join(dir, '.gitignore'), 'tmp/\n');
    run(['add', '.']);
    run(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'init']);
    return { dir, run };
  }

  test('a clean checkout is not dirty', () => {
    const { run } = repo();
    expect(readCodeRevision(run).dirty).toBe(false);
  });

  test.each([
    ['an untracked file under tmp (ignored: the agent\'s scratch and output) leaves it clean', join('tmp', 'issue.json'), false],
    ['an untracked file at the top level leaves it clean', 'notes.txt', false],
    ['an untracked file under src makes it dirty', join('src', 'new-rule.ts'), true],
    ['an untracked file deep under scripts makes it dirty', join('scripts', 'replay', 'helper.ts'), true],
  ])('%s', (_name, path, dirty) => {
    const { dir, run } = repo();
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'x\n');
    expect(readCodeRevision(run).dirty).toBe(dirty);
  });
});
