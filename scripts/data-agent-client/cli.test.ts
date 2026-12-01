import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fetchSnapshot, formatError, parseCliArgs, pickToken, writeFileAtomic } from './cli';
import type { SkillFile } from './client';

const USAGE = 'usage: npm run data-agent -- snapshot --out <file>';

test('asks for usage when --out is an empty string', () => {
  expect(parseCliArgs(['snapshot', '--out', ''])).toEqual({ command: 'usage', reason: USAGE });
});

test('parses the snapshot command', () => {
  expect(parseCliArgs(['snapshot', '--out', '/tmp/s.db'])).toEqual({ command: 'snapshot', out: '/tmp/s.db' });
});

test('asks for usage when there is no command', () => {
  expect(parseCliArgs([])).toEqual({ command: 'usage', reason: USAGE });
});

test('asks for usage on an unknown command', () => {
  expect(parseCliArgs(['apply', '--out', '/tmp/s.db'])).toEqual({ command: 'usage', reason: USAGE });
});

test('asks for usage when --out has no value', () => {
  expect(parseCliArgs(['snapshot', '--out'])).toEqual({ command: 'usage', reason: USAGE });
});

const plain = Buffer.from('not really sqlite, but bytes are bytes');
const packed = gzipSync(plain);
const sha256 = createHash('sha256').update(packed).digest('hex');
const done = (over: object = {}) => ({
  state: 'TASK_STATE_COMPLETED', data: [] as unknown[],
  files: [{ url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length, schemaVersion: 51 }] as SkillFile[],
  ...over,
});

function deps(result: ReturnType<typeof done>, body: Buffer = packed) {
  const written: { path: string; data: Buffer }[] = [];
  return {
    written,
    deps: {
      runSkill: async () => result,
      downloadFile: async () => body,
      writeAtomic: (path: string, data: Buffer) => { written.push({ path, data }); },
    },
  };
}

test('writes the unpacked snapshot to the requested path', async () => {
  const d = deps(done());
  const report = await fetchSnapshot(d.deps, '/tmp/s.db');
  expect({ report, written: d.written })
    .toEqual({ report: { bytes: plain.length, sha256, schemaVersion: 51 }, written: [{ path: '/tmp/s.db', data: plain }] });
});

test('refuses a download whose checksum differs, and writes nothing', async () => {
  const d = deps(done(), gzipSync(Buffer.from('tampered')));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot checksum mismatch');
  expect(d.written).toEqual([]);
});

test('refuses a task that did not complete, and writes nothing', async () => {
  const d = deps(done({ state: 'TASK_STATE_FAILED', files: [] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task ended as TASK_STATE_FAILED');
  expect(d.written).toEqual([]);
});

test('refuses a completed task that carries no file, and writes nothing', async () => {
  const d = deps(done({ files: [] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task returned 0 files, expected 1');
  expect(d.written).toEqual([]);
});

test('refuses a completed task that carries two files, and writes nothing', async () => {
  const file = { url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length };
  const d = deps(done({ files: [file, file] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task returned 2 files, expected 1');
  expect(d.written).toEqual([]);
});

test('refuses a body that matches its checksum but is not gzip, and writes nothing', async () => {
  const notGzip = Buffer.from('plain bytes, never compressed');
  const d = deps(done({ files: [{ url: 'https://agent.example/f', sha256: createHash('sha256').update(notGzip).digest('hex'), bytes: notGzip.length, schemaVersion: 51 }] }), notGzip);
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot is not a valid gzip');
  expect(d.written).toEqual([]);
});

test('refuses a snapshot without a schema version, downloads nothing and writes nothing', async () => {
  const downloaded: string[] = [];
  const d = deps(done({ files: [{ url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length }] }));
  const outcome = fetchSnapshot({ ...d.deps, downloadFile: async (url: string) => { downloaded.push(url); return packed; } }, '/tmp/s.db');
  await expect(outcome).rejects.toThrow('data-agent: snapshot without a schema version');
  expect({ downloaded, written: d.written }).toEqual({ downloaded: [], written: [] });
});

const tempDir = () => mkdtempSync(join(tmpdir(), 'wbb-cli-'));

test('the atomic writer leaves the data at the target and no temporary file', () => {
  const dir = tempDir();
  const out = join(dir, 's.db');
  writeFileAtomic(out, plain);
  expect({ bytes: readFileSync(out), left: readdirSync(dir) }).toEqual({ bytes: plain, left: ['s.db'] });
});

test('the atomic writer replaces an existing file with the new bytes', () => {
  const dir = tempDir();
  const out = join(dir, 's.db');
  writeFileSync(out, 'old');
  writeFileAtomic(out, plain);
  expect(readFileSync(out)).toEqual(plain);
});

test('a failed atomic write keeps the previous file untouched and removes the temporary one', () => {
  const dir = tempDir();
  const out = join(dir, 's.db');
  writeFileSync(out, 'previous');
  // A directory squatting on the temporary name makes the write itself fail.
  mkdirSync(`${out}.tmp`);
  expect(() => writeFileAtomic(out, plain)).toThrow(expect.objectContaining({ code: 'EISDIR' }));
  expect(readFileSync(out, 'utf8')).toBe('previous');
});

test('a failed rename keeps the previous file and removes the temporary file', () => {
  const dir = tempDir();
  const out = join(dir, 'target');
  mkdirSync(out);
  writeFileSync(join(out, 'inside'), 'x');
  // Renaming a file over a non-empty directory fails after the temporary file was written.
  expect(() => writeFileAtomic(out, plain)).toThrow();
  expect({ tmp: existsSync(`${out}.tmp`), inside: readFileSync(join(out, 'inside'), 'utf8') })
    .toEqual({ tmp: false, inside: 'x' });
});

test.each([
  [undefined, 'proxy-injected'],
  ['', 'proxy-injected'],
  ['real-token', 'real-token'],
])('the token for %j is %j', (env, expected) => {
  expect(pickToken(env)).toBe(expected);
});

test('formats an error with its cause chain, one per line', () => {
  const err = new Error('outer', { cause: new Error('middle', { cause: new TypeError('inner') }) });
  expect(formatError(err)).toBe('Error: outer\ncaused by: Error: middle\ncaused by: TypeError: inner');
});

test('formats an error without a cause as one line', () => {
  expect(formatError(new Error('alone'))).toBe('Error: alone');
});
