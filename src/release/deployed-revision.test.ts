import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployedCommit, deployedTreeRevision, distDirOf, readDeployedRevision, REVISION_FILE } from './deployed-revision';

const SHA = '0123456789abcdef0123456789abcdef01234567';

/** Serves one file body for any path: the unit under test only ever asks for its own file. */
const serving = (body: string) => () => body;

test('names the file it reads', () => {
  expect(REVISION_FILE).toBe('REVISION');
});

test.each([
  ['a 40-hex sha', SHA, SHA],
  ['a sha with the trailing newline echo writes', `${SHA}\n`, SHA],
  ['an empty file', '', null],
  ['only whitespace', '\n', null],
  ['the word dirty', 'dirty\n', null],
  ['39 hex characters', SHA.slice(0, 39), null],
  ['41 hex characters', `${SHA}0`, null],
  ['40 characters with one upper-case letter', `A${SHA.slice(1)}`, null],
  ['40 characters, one of them not hex', `g${SHA.slice(1)}`, null],
  ['a sha followed by more text', `${SHA} extra`, null],
])('%s gives %j', (_name, body, expected) => {
  expect(readDeployedRevision('/dist', serving(body))).toBe(expected);
});

test('reads <distDir>/REVISION', () => {
  const asked: string[] = [];
  readDeployedRevision('/opt/app/dist', (path) => { asked.push(path); return SHA; });
  expect(asked).toEqual(['/opt/app/dist/REVISION']);
});

test('a read that throws EACCES gives null instead of throwing', () => {
  const denied = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
  expect(readDeployedRevision('/dist', denied)).toBeNull();
});

test('a missing file on the real file system gives null', () => {
  expect(readDeployedRevision(mkdtempSync(join(tmpdir(), 'wbb-revision-')))).toBeNull();
});

test('a file written by deploy.sh on the real file system gives its sha', () => {
  const dist = mkdtempSync(join(tmpdir(), 'wbb-revision-'));
  mkdirSync(join(dist, 'data-agent'));
  writeFileSync(join(dist, REVISION_FILE), `${SHA}\n`);
  expect(readDeployedRevision(dist)).toBe(SHA);
});

test('the entry directory dist/data-agent maps to dist, where deploy.sh writes REVISION', () => {
  expect(distDirOf('/x/dist/data-agent')).toBe('/x/dist');
});

test('deployedCommit prefers the release identity and falls back to REVISION', () => {
  const dist = mkdtempSync(join(tmpdir(), 'wbb-revision-'));
  writeFileSync(join(dist, REVISION_FILE), `${SHA}\n`);
  const release = 'f'.repeat(40);
  expect([deployedCommit(release, dist), deployedCommit(null, dist), deployedCommit(null, join(dist, 'none'))])
    .toEqual([release, SHA, null]);
});

describe('deployedTreeRevision', () => {
  function tree(): string {
    const root = mkdtempSync(join(tmpdir(), 'wbb-tree-'));
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', REVISION_FILE), `${SHA}\n`);
    return root;
  }

  test('a deployed tree is the revision deploy.sh wrote', () => {
    expect(deployedTreeRevision(tree())).toBe(SHA);
  });

  test('a git checkout is unknown although dist/REVISION exists', () => {
    const root = tree();
    mkdirSync(join(root, '.git'));
    expect(deployedTreeRevision(root)).toBeNull();
  });

  test('a git worktree, where .git is a file, is unknown too', () => {
    const root = tree();
    writeFileSync(join(root, '.git'), 'gitdir: /elsewhere\n');
    expect(deployedTreeRevision(root)).toBeNull();
  });
});
