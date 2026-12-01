import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fetchSnapshot, parseCliArgs } from './cli';

const USAGE = 'usage: npm run data-agent -- snapshot --out <file>';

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
  files: [{ url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length }], ...over,
});

function deps(result: ReturnType<typeof done>, body: Buffer = packed) {
  const written: { path: string; data: Buffer }[] = [];
  return {
    written,
    deps: {
      runSkill: async () => result,
      downloadFile: async () => body,
      writeFile: (path: string, data: Buffer) => { written.push({ path, data }); },
    },
  };
}

test('writes the unpacked snapshot to the requested path', async () => {
  const d = deps(done());
  const report = await fetchSnapshot(d.deps, '/tmp/s.db');
  expect({ report, written: d.written })
    .toEqual({ report: { bytes: plain.length, sha256 }, written: [{ path: '/tmp/s.db', data: plain }] });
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

test('refuses a completed task that carries no file', async () => {
  const d = deps(done({ files: [] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task returned 0 files, expected 1');
});
