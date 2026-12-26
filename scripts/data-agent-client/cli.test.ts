import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DEPLOYED_EXIT_CODES, DEPLOYED_GIT_TIMEOUT_MS, runLocal, SAME_CODE_MAX_SHOWN, SETTLE_SECONDS, withPrivateFiles, fetchSnapshot, formatError, parseCliArgs, pickToken, REFUSAL_EXIT_CODES, runCommand, writeFileAtomic, type DeployedDeps } from './cli';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readServiceRevision, type ClientRefusal, type SkillFile, type SkillResult } from './client';

const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s data-agent -- snapshot --out <file>',
  '  npm run -s data-agent -- search --query <text>',
  '  npm run -s data-agent -- hydrate --bids <n,n,...>',
  '  npm run -s data-agent -- adjudicate --issue <n> [--limit <n>] [--after-beer-id <n>]',
  '  npm run -s data-agent -- closeout --issue <n>',
  '  npm run -s data-agent -- apply --verdict <verdictId>',
  '  npm run -s data-agent -- decide --id <decisionId>   (<YYYY-MM-DD>-pin-<beer_id> | <YYYY-MM-DD>-remap-<from>-<to> | <YYYY-MM-DD>-release-<from>)',
  '  npm run -s data-agent -- run-start --agent <claude|agy>',
  '  npm run -s data-agent -- deployed --contains <commit>   (the full 40-digit lowercase sha)',
  '    exit 0 deployed and settled, 20 not deployed, 21 not proven, 22 deployed but not settled yet',
  '  npm run -s data-agent -- deployed --same-code <commit>   (the full 40-digit lowercase sha)',
  '    exit 0 nothing that ships differs and settled, 20 different code, 21 not proven, 22 same code but not settled yet',
].join('\n');

test.each([
  [['snapshot', '--out', '/tmp/s.db'], { command: 'snapshot', out: '/tmp/s.db' }],
  [['search', '--query', 'Pinta Atak Chmielu'], { command: 'search', query: 'Pinta Atak Chmielu' }],
  [['hydrate', '--bids', '5,17,3'], { command: 'hydrate', bids: [5, 17, 3] }],
  [['adjudicate', '--issue', '42'], { command: 'adjudicate', issue: 42 }],
  [['adjudicate', '--after-beer-id', '0', '--limit', '200', '--issue', '42'], { command: 'adjudicate', issue: 42, limit: 200, afterBeerId: 0 }],
  [['closeout', '--issue', '7'], { command: 'closeout', issue: 7 }],
  [['apply', '--verdict', 'b3a1c0de-0000-4000-8000-000000000001'], { command: 'apply', verdictId: 'b3a1c0de-0000-4000-8000-000000000001' }],
  [['decide', '--id', '2026-12-05-pin-37895'], { command: 'decide', decisionId: '2026-12-05-pin-37895' }],
  [['decide', '--id', '2026-12-09-remap-511-1061'], { command: 'decide', decisionId: '2026-12-09-remap-511-1061' }],
  [['run-start', '--agent', 'claude'], { command: 'run-start', agent: 'claude' }],
  [['run-start', '--agent', 'agy'], { command: 'run-start', agent: 'agy' }],
  [['deployed', '--contains', 'abcdef0123456789abcdef0123456789abcdef01'], { command: 'deployed', contains: 'abcdef0123456789abcdef0123456789abcdef01' }],
  [['deployed', '--same-code', 'abcdef0123456789abcdef0123456789abcdef01'], { command: 'deployed', sameCode: 'abcdef0123456789abcdef0123456789abcdef01' }],
  [['search', '--query', '-- Experimental IPA'], { command: 'search', query: '-- Experimental IPA' }],
  [['search', '--query', '--5 IPA'], { command: 'search', query: '--5 IPA' }],
  [['hydrate', '--bids', Array.from({ length: 50 }, (_, i) => i + 1).join(',')], { command: 'hydrate', bids: Array.from({ length: 50 }, (_, i) => i + 1) }],
])('parses %j', (argv, expected) => {
  expect(parseCliArgs(argv)).toEqual(expected);
});

test.each([
  [[], 'missing command'],
  [['apply', '--out', '/tmp/s.db'], 'unknown flag for apply: "--out"'],
  [['apply'], 'missing required flag: --verdict'],
  [['apply', '--verdict', ''], '--verdict must not be empty'],
  [['apply', '--verdict'], '--verdict needs a value'],
  [['apply', '--verdict', 'v1', '--force', '1'], 'unknown flag for apply: "--force"'],
  [['apply', '--verdict', 'v1', '--verdict', 'v2'], '--verdict given more than once'],
  [['apply', 'v1'], 'unexpected argument: "v1"'],
  [['decide'], 'missing required flag: --id'],
  [['run-start'], 'missing required flag: --agent'],
  [['run-start', '--agent', 'gemini'], '--agent must be one of claude, agy: "gemini"'],
  [['run-start', '--agent', 'Claude'], '--agent must be one of claude, agy: "Claude"'],
  [['decide', '--id'], '--id needs a value'],
  [['decide', '--id', ''], '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: ""'],
  [['decide', '--id', '../2026-12-05-pin-1'], '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: "../2026-12-05-pin-1"'],
  [['decide', '--id', '2026-12-05-pin-1.json'], '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: "2026-12-05-pin-1.json"'],
  [['decide', '--id', '2026-12-05-remap-1'], '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: "2026-12-05-remap-1"'],
  [['decide', '--id', '2026-12-05-pin-'], '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: "2026-12-05-pin-"'],
  [['decide', '--id', '2026-12-05-pin-1', '--force', '1'], 'unknown flag for decide: "--force"'],
  [['decide', '--id', '2026-12-05-pin-1', '--id', '2026-12-05-pin-2'], '--id given more than once'],
  [['decide', '2026-12-05-pin-1'], 'unexpected argument: "2026-12-05-pin-1"'],
  [['constructor'], 'unknown command: "constructor"'],
  [['x'.repeat(50)], `unknown command: "${'x'.repeat(40)}..."`],
  [['snapshot', '--out', '/tmp/s.db', '--force', '1'], 'unknown flag for snapshot: "--force"'],
  [['closeout', '--issue', '7', '--limit', '5'], 'unknown flag for closeout: "--limit"'],
  [['closeout', '--issue', '7', `--${'y'.repeat(48)}`, '5'], `unknown flag for closeout: "--${'y'.repeat(38)}..."`],
  [['closeout', '--issue', '7', '--"quoted"', '5'], 'unknown flag for closeout: "--\\"quoted\\""'],
  [['closeout', '--issue', '7', '--issue', '8'], '--issue given more than once'],
  [['snapshot', '--out'], '--out needs a value'],
  [['snapshot', '--out', '--help'], '--out needs a value'],
  [['snapshot'], 'missing required flag: --out'],
  [['adjudicate', '--limit', '5'], 'missing required flag: --issue'],
  [['closeout', '7'], 'unexpected argument: "7"'],
  [['deployed'], 'deployed needs --contains <commit> or --same-code <commit>'],
  [['deployed', '--contains', 'abcdef0123456789abcdef0123456789abcdef01', '--same-code', 'abcdef0123456789abcdef0123456789abcdef01'], '--contains and --same-code cannot be used together'],
  [['deployed', '--same-code', 'main'], '--same-code must be a full 40-digit lowercase hex commit sha: "main"'],
  [['deployed', '--same-code', 'abcdef0'], '--same-code must be a full 40-digit lowercase hex commit sha: "abcdef0"'],
  [['deployed', '--contains', 'abcdef'], '--contains must be a full 40-digit lowercase hex commit sha: "abcdef"'],
  [['deployed', '--contains', 'abcdef0'], '--contains must be a full 40-digit lowercase hex commit sha: "abcdef0"'],
  [['deployed', '--contains', 'ABCDEF0123456789abcdef0123456789abcdef01'], '--contains must be a full 40-digit lowercase hex commit sha: "ABCDEF0123456789abcdef0123456789abcdef01"'],
  [['deployed', '--contains', 'abcdef0123456789abcdef0123456789abcdef0'], '--contains must be a full 40-digit lowercase hex commit sha: "abcdef0123456789abcdef0123456789abcdef0"'],
  [['deployed', '--contains', `${'a'.repeat(41)}`], `--contains must be a full 40-digit lowercase hex commit sha: "${'a'.repeat(40)}..."`],
  [['deployed', '--contains', 'main'], '--contains must be a full 40-digit lowercase hex commit sha: "main"'],
  [['deployed', '--contains', 'abcdefg'], '--contains must be a full 40-digit lowercase hex commit sha: "abcdefg"'],
  [['deployed', '--contains', 'HEAD~1'], '--contains must be a full 40-digit lowercase hex commit sha: "HEAD~1"'],
  [['deployed', '--contains', ''], '--contains must be a full 40-digit lowercase hex commit sha: ""'],
  [['deployed', '--contains', 'abcdef0', '--issue', '1'], 'unknown flag for deployed: "--issue"'],
  [['closeout', '--issue', '0'], '--issue must be a positive integer: "0"'],
  [['closeout', '--issue', '-3'], '--issue must be a positive integer: "-3"'],
  [['closeout', '--issue', 'abc'], '--issue must be a positive integer: "abc"'],
  [['closeout', '--issue', '1e3'], '--issue must be a positive integer: "1e3"'],
  [['closeout', '--issue', '+5'], '--issue must be a positive integer: "+5"'],
  [['closeout', '--issue', '5.0'], '--issue must be a positive integer: "5.0"'],
  [['closeout', '--issue', '9007199254740993'], '--issue must be a positive integer: "9007199254740993"'],
  [['adjudicate', '--issue', '5', '--limit', '0'], '--limit must be a positive integer: "0"'],
  [['adjudicate', '--issue', '5', '--after-beer-id', '-1'], '--after-beer-id must be a non-negative integer: "-1"'],
  [['snapshot', '--out', ''], '--out must not be empty'],
  [['search', '--query', ''], '--query must not be empty'],
  [['search'], 'missing required flag: --query'],
  [['hydrate', '--bids', ''], '--bids must be 1 to 50 comma-separated positive integers without repeats: ""'],
  [['hydrate', '--bids', '5,,6'], '--bids must be 1 to 50 comma-separated positive integers without repeats: "5,,6"'],
  [['hydrate', '--bids', '5,6,'], '--bids must be 1 to 50 comma-separated positive integers without repeats: "5,6,"'],
  [['hydrate', '--bids', '5,6,5'], '--bids must be 1 to 50 comma-separated positive integers without repeats: "5,6,5"'],
  [['hydrate', '--bids', '0,5'], '--bids must be 1 to 50 comma-separated positive integers without repeats: "0,5"'],
  [['hydrate', '--bids', '5,abc'], '--bids must be 1 to 50 comma-separated positive integers without repeats: "5,abc"'],
  [['hydrate', '--bids', Array.from({ length: 51 }, (_, i) => i + 1).join(',')],
    '--bids must be 1 to 50 comma-separated positive integers without repeats: "1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,1..."'],
])('asks for usage on %j with the reason %j', (argv, reason) => {
  expect(parseCliArgs(argv)).toEqual({ command: 'usage', reason });
});

test('the reasons map to their exit codes', () => {
  expect(REFUSAL_EXIT_CODES).toEqual({
    invalid_input: 10, busy: 11, circuit_open: 12, budget_exhausted: 13, canary_failed: 14, unknown: 15,
    unknown_verdict: 16, stale_verdict: 17, revision_mismatch: 18, db_not_writable: 19,
    decision_not_merged: 23, decision_invalid: 24, decision_stale: 25, pin_would_not_hold: 26, github_unavailable: 27,
    target_unavailable: 28,
  });
});

test('deployed has its own exit codes and settle window', () => {
  expect(DEPLOYED_EXIT_CODES).toEqual({ NOT_DEPLOYED: 20, NOT_PROVEN: 21, NOT_SETTLED: 22 });
  expect(SETTLE_SECONDS).toBe(1200);
});

const plain = Buffer.from('not really sqlite, but bytes are bytes');
const packed = gzipSync(plain);
const sha256 = createHash('sha256').update(packed).digest('hex');
// The sha256 of `plain`, the unpacked bytes written to --out, as a literal: the replay files name the
// snapshot by the hash of exactly those bytes (scripts/replay/links.test.ts binds the two).
const FILE_SHA256 = 'eee95b9724a7d6fb65a5b06b5e8ae0abdea2897eba8e3a25b06c9a1234a4115f';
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
    .toEqual({ report: { bytes: plain.length, sha256, fileSha256: FILE_SHA256, schemaVersion: 51 }, written: [{ path: '/tmp/s.db', data: plain }] });
});

test.each([[true], [false]])('the report carries reused: %s when the server sent it', async (reused) => {
  const url = 'https://agent.example/files/snapshots/1';
  const d = deps(done({ files: [{ url, sha256, bytes: packed.length, schemaVersion: 51, reused }] }));
  expect(await fetchSnapshot(d.deps, '/tmp/s.db')).toEqual({ bytes: plain.length, sha256, fileSha256: FILE_SHA256, schemaVersion: 51, reused });
});

test('the report carries builtAt when the server sent it', async () => {
  const url = 'https://agent.example/files/snapshots/1';
  const builtAt = '2026-12-02T10:00:00.000Z';
  const d = deps(done({ files: [{ url, sha256, bytes: packed.length, schemaVersion: 51, builtAt }] }));
  expect(await fetchSnapshot(d.deps, '/tmp/s.db')).toEqual({ bytes: plain.length, sha256, fileSha256: FILE_SHA256, schemaVersion: 51, builtAt });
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

test('refuses a download whose length differs from the declared bytes, and writes nothing', async () => {
  const d = deps(done({ files: [{ url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length + 1, schemaVersion: 51 }] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow(`data-agent: snapshot is ${packed.length} bytes, the task declared ${packed.length + 1}`);
  expect(d.written).toEqual([]);
});

test('a gzip that unpacks to more than the limit is refused, and nothing is written', async () => {
  const d = deps(done());
  await expect(fetchSnapshot({ ...d.deps, maxUnpackedBytes: plain.length - 1 }, '/tmp/s.db'))
    .rejects.toThrow(`data-agent: snapshot unpacks to more than ${plain.length - 1} bytes`);
  expect(d.written).toEqual([]);
});

test('a gzip that unpacks to exactly the limit is written', async () => {
  const d = deps(done());
  await fetchSnapshot({ ...d.deps, maxUnpackedBytes: plain.length }, '/tmp/s.db');
  expect(d.written).toEqual([{ path: '/tmp/s.db', data: plain }]);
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

test('a symlink planted at the old fixed staging name is neither followed nor removed', () => {
  const dir = tempDir();
  const out = join(dir, 's.db');
  const victim = join(dir, 'victim');
  writeFileSync(victim, 'untouched');
  symlinkSync(victim, `${out}.tmp`);
  writeFileAtomic(out, plain);
  expect({ out: readFileSync(out), victim: readFileSync(victim, 'utf8'), link: lstatSync(`${out}.tmp`).isSymbolicLink() })
    .toEqual({ out: plain, victim: 'untouched', link: true });
});

test('the written file is owner-only, also when it replaces a file', () => {
  const dir = tempDir();
  const out = join(dir, 's.db');
  writeFileSync(out, 'old', { mode: 0o644 });
  writeFileAtomic(out, plain);
  expect(statSync(out).mode & 0o777).toBe(0o600);
});

test('a write into a missing directory fails and creates nothing', () => {
  const dir = tempDir();
  expect(() => writeFileAtomic(join(dir, 'missing', 's.db'), plain)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  expect(readdirSync(dir)).toEqual([]);
});

test('a failed rename keeps the previous file and removes the temporary file', () => {
  const dir = tempDir();
  const out = join(dir, 'target');
  mkdirSync(out);
  writeFileSync(join(out, 'inside'), 'x');
  // Renaming a file over a non-empty directory fails after the temporary file was written.
  expect(() => writeFileAtomic(out, plain)).toThrow();
  expect({ left: readdirSync(dir), inside: readFileSync(join(out, 'inside'), 'utf8') })
    .toEqual({ left: ['target'], inside: 'x' });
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

// runCommand: dispatch, output contract and exit codes, with a fake client.
function fakeClient(result: SkillResult | Error, body: Buffer = packed) {
  const calls: Record<string, unknown>[] = [];
  const written: { path: string; data: Buffer }[] = [];
  return {
    calls, written,
    deps: {
      client: {
        runSkill: async (payload: Record<string, unknown>) => { calls.push(payload); if (result instanceof Error) throw result; return result; },
        downloadFile: async () => body,
      },
      writeAtomic: (path: string, data: Buffer) => { written.push({ path, data }); },
    },
  };
}
const answer = (data: unknown[]): SkillResult => ({ state: 'TASK_STATE_COMPLETED', data, files: [] });

test.each([
  [['search', '--query', 'Atak'], { skill: 'search', op: 'search', query: 'Atak' }, { results: [{ bid: 1 }], budgetRemaining: { search: 9, adjudicate: 4 } }],
  [['hydrate', '--bids', '5,6'], { skill: 'search', op: 'hydrate', bids: [5, 6] }, { beers: [[5, null], [6, { bid: 6 }]], budgetRemaining: { search: 9, adjudicate: 4 } }],
  [['adjudicate', '--issue', '42', '--after-beer-id', '0'], { skill: 'adjudicate', issue: 42, afterBeerId: 0 }, { verdictId: null, issue: 42, nextAfterBeerId: null }],
  [['adjudicate', '--issue', '42', '--limit', '10'], { skill: 'adjudicate', issue: 42, limit: 10 }, { verdictId: 'v1', issue: 42, nextAfterBeerId: 77 }],
  [['closeout', '--issue', '7'], { skill: 'closeout', issue: 7 }, { issue: 7, remaining: [] }],
  [['apply', '--verdict', 'v1'], { skill: 'apply', verdictId: 'v1' }, { verdictId: 'v1', issue: 7, marked: 2, skipped: [{ beerId: 5, reason: 'issue_moved' }] }],
  [['decide', '--id', '2026-12-05-pin-37895'], { skill: 'decide', decisionId: '2026-12-05-pin-37895' },
    { decisionId: '2026-12-05-pin-37895', kind: 'pin', result: 'applied', pin: { kind: 'set', beerId: 37895 },
      pullRequest: 1040, mergeCommit: '9a8b7c6d'.padEnd(40, 'c'), codeRevision: 'abcdef0123456789abcdef0123456789abcdef01' }],
  [['decide', '--id', '2026-12-09-remap-511-1061'], { skill: 'decide', decisionId: '2026-12-09-remap-511-1061' },
    { decisionId: '2026-12-09-remap-511-1061', kind: 'remap', result: 'applied', from: 511, to: 1061, moved: [37586], cleared: [],
      pullRequest: 1101, mergeCommit: '9a8b7c6d'.padEnd(40, 'c'), codeRevision: 'abcdef0123456789abcdef0123456789abcdef01' }],
  [['run-start', '--agent', 'claude'], { skill: 'run-start', agent: 'claude' }, { runId: 12, agent: 'claude', startedAt: '2026-12-12T05:00:49.000Z' }],
])('%j sends %j and prints the data part unchanged', async (argv, payload, data) => {
  const c = fakeClient(answer([data]));
  const outcome = await runCommand(argv, c.deps);
  expect({ outcome, calls: c.calls }).toEqual({
    outcome: { exitCode: 0, stdout: JSON.stringify(data), stderr: [] },
    calls: [payload],
  });
});

test('snapshot prints its report and writes the unpacked file', async () => {
  const c = fakeClient(done());
  const outcome = await runCommand(['snapshot', '--out', '/tmp/s.db'], c.deps);
  expect({ outcome, calls: c.calls, written: c.written }).toEqual({
    outcome: { exitCode: 0, stdout: `{"bytes":${plain.length},"sha256":"${sha256}","fileSha256":"${FILE_SHA256}","schemaVersion":51}`, stderr: [] },
    calls: [{ skill: 'snapshot' }],
    written: [{ path: '/tmp/s.db', data: plain }],
  });
});

// The rows come from the one pin of the table above, not a second copy of it.
test.each(Object.entries(REFUSAL_EXIT_CODES) as [ClientRefusal, number][])('a %s refusal prints it as JSON and exits %i', async (refusal, exitCode) => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: `refused: ${refusal}`, data: [], files: [], refusal });
  const outcome = await runCommand(['closeout', '--issue', '7'], c.deps);
  expect(outcome).toEqual({ exitCode, stdout: JSON.stringify({ refused: refusal }), stderr: [] });
});

test.each([
  ['unknown_verdict', 16], ['stale_verdict', 17], ['revision_mismatch', 18], ['db_not_writable', 19],
] as [ClientRefusal, number][])('an apply refused as %s prints it as JSON and exits %i', async (refusal, exitCode) => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: `refused: ${refusal}`, data: [], files: [], refusal });
  const outcome = await runCommand(['apply', '--verdict', 'v1'], c.deps);
  expect({ outcome, calls: c.calls }).toEqual({
    outcome: { exitCode, stdout: `{"refused":"${refusal}"}`, stderr: [] },
    calls: [{ skill: 'apply', verdictId: 'v1' }],
  });
});

test.each([
  ['decision_not_merged', 23], ['decision_invalid', 24], ['decision_stale', 25], ['pin_would_not_hold', 26],
  ['github_unavailable', 27], ['target_unavailable', 28],
] as [ClientRefusal, number][])('a decide refused as %s prints it as JSON and exits %i', async (refusal, exitCode) => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: `refused: ${refusal}`, data: [], files: [], refusal });
  const outcome = await runCommand(['decide', '--id', '2026-12-05-pin-37895'], c.deps);
  expect({ outcome, calls: c.calls }).toEqual({
    outcome: { exitCode, stdout: `{"refused":"${refusal}"}`, stderr: [] },
    calls: [{ skill: 'decide', decisionId: '2026-12-05-pin-37895' }],
  });
});

test('a decide id not of the decision shape is exit 2 with the usage, and nothing is sent', async () => {
  const c = fakeClient(answer([{}]));
  const outcome = await runCommand(['decide', '--id', '2026-12-05-pin-1?ref=x'], c.deps);
  expect({ outcome, calls: c.calls }).toEqual({
    outcome: { exitCode: 2, stdout: null, stderr: ['--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>: "2026-12-05-pin-1?ref=x"', USAGE] }, calls: [],
  });
});

test('an unknown refusal of snapshot is exit 15 with the exact JSON and writes nothing', async () => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: 'refused: quota_exceeded', data: [], files: [], refusal: 'unknown' });
  const outcome = await runCommand(['snapshot', '--out', '/tmp/s.db'], c.deps);
  expect({ outcome, written: c.written }).toEqual({
    outcome: { exitCode: REFUSAL_EXIT_CODES.unknown, stdout: '{"refused":"unknown"}', stderr: [] }, written: [],
  });
});

test('a busy refusal of snapshot is a refusal, not an error, and writes nothing', async () => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: 'refused: busy', data: [], files: [], refusal: 'busy' });
  const outcome = await runCommand(['snapshot', '--out', '/tmp/s.db'], c.deps);
  expect({ outcome, written: c.written }).toEqual({
    outcome: { exitCode: REFUSAL_EXIT_CODES.busy, stdout: '{"refused":"busy"}', stderr: [] }, written: [],
  });
});

test('a rejection without a recognised refusal is a runtime failure with the status text on stderr', async () => {
  const c = fakeClient({ state: 'TASK_STATE_REJECTED', message: 'unknown skill', data: [], files: [] });
  const outcome = await runCommand(['closeout', '--issue', '7'], c.deps);
  expect(outcome).toEqual({
    exitCode: 1, stdout: null, stderr: ['Error: data-agent: closeout task ended as TASK_STATE_REJECTED: unknown skill'],
  });
});

test('a failed skill is exit 1 with nothing on stdout', async () => {
  const c = fakeClient({ state: 'TASK_STATE_FAILED', message: 'skill failed: boom', data: [], files: [] });
  const outcome = await runCommand(['search', '--query', 'x'], c.deps);
  expect(outcome).toEqual({
    exitCode: 1, stdout: null, stderr: ['Error: data-agent: search task ended as TASK_STATE_FAILED: skill failed: boom'],
  });
});

test.each([
  [0, []],
  [2, [{ a: 1 }, { b: 2 }]],
])('a completed task with %i data parts is exit 1', async (n, data) => {
  const c = fakeClient(answer(data));
  const outcome = await runCommand(['closeout', '--issue', '7'], c.deps);
  expect(outcome).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: data-agent: closeout returned ${n} data parts, expected 1`],
  });
});

test('a network error is exit 1 with its cause chain on stderr and nothing on stdout', async () => {
  const c = fakeClient(new Error('fetch failed', { cause: new Error('ECONNRESET') }));
  const outcome = await runCommand(['hydrate', '--bids', '5'], c.deps);
  expect(outcome).toEqual({ exitCode: 1, stdout: null, stderr: ['Error: fetch failed\ncaused by: Error: ECONNRESET'] });
});

test('a snapshot download failure is exit 1 and writes nothing', async () => {
  const c = fakeClient(done(), gzipSync(Buffer.from('tampered')));
  const outcome = await runCommand(['snapshot', '--out', '/tmp/s.db'], c.deps);
  expect({ outcome, written: c.written }).toEqual({
    outcome: { exitCode: 1, stdout: null, stderr: ['Error: data-agent: snapshot checksum mismatch'] }, written: [],
  });
});

test('a usage error makes no request and prints the usage on stderr', async () => {
  const c = fakeClient(answer([{}]));
  const outcome = await runCommand(['hydrate', '--bids', '5,5'], c.deps);
  expect({ outcome, calls: c.calls }).toEqual({ outcome: { exitCode: 2, stdout: null, stderr: ['--bids must be 1 to 50 comma-separated positive integers without repeats: "5,5"', USAGE] }, calls: [] });
});

test('a data part that does not serialise is exit 1, not a printed undefined', async () => {
  const c = fakeClient(answer([undefined]));
  const outcome = await runCommand(['closeout', '--issue', '7'], c.deps);
  expect(outcome).toEqual({
    exitCode: 1, stdout: null, stderr: ['Error: data-agent: closeout returned a data part that is not JSON'],
  });
});

describe('deployed --contains', () => {
  const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  const FIX = '1234567abcdef1234567abcdef1234567abcdef0';
  type Run = DeployedDeps['run'];

  /** A recorded `git`: each call is answered from `answers` by its command line. */
  function rig(health: { revision: string | null; uptimeSeconds: number | null; problem?: string } | Error, answers: Record<string, { status: number | null; stdout?: string; timedOut?: boolean }>) {
    const gitCalls: string[] = [];
    const run: Run = (command, args) => {
      gitCalls.push(`${command} ${args.join(' ')}`);
      const a = answers[args.join(' ').replace(/^--no-replace-objects /, '')];
      return { status: a.status, stdout: a.stdout ?? '', timedOut: a.timedOut };
    };
    const healthCalls = { n: 0 };
    const deployed: DeployedDeps = {
      health: async () => { healthCalls.n += 1; if (health instanceof Error) throw health; return health; },
      run,
    };
    // No skill is ever run: `deployed` reads /healthz, not a task.
    const client = { runSkill: async () => { throw new Error('runSkill must not be called'); }, downloadFile: async () => Buffer.alloc(0) };
    return { gitCalls, healthCalls, deps: { client, writeAtomic: () => {}, deployed } };
  }
  const SHALLOW_NO = { 'rev-parse --is-shallow-repository': { status: 0, stdout: 'false\n' } };
  const ANCESTOR = `merge-base --is-ancestor ${FIX} ${SHA}`;
  // The full ref: a local tag or branch named `origin/main` must not be able to stand in for it.
  const ON_MAIN = `merge-base --is-ancestor ${FIX} refs/remotes/origin/main`;
  /** Not shallow, and the fix is on origin/main: what every comparison with the service's revision starts from. */
  const READY = { ...SHALLOW_NO, [ON_MAIN]: { status: 0 } };

  test('a fix that is an ancestor of a revision that has run long enough: contains true, settled true, exit 0', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...READY, [ANCESTOR]: { status: 0 } });
    const outcome = await runCommand(['deployed', '--contains', FIX], r.deps);
    expect({ outcome, git: r.gitCalls }).toEqual({
      outcome: { exitCode: 0, stdout: `{"revision":"${SHA}","contains":true,"settled":true,"uptimeSeconds":5000}`, stderr: [] },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository', `git --no-replace-objects ${ON_MAIN}`, `git --no-replace-objects ${ANCESTOR}`],
    });
  });

  const contained = (uptimeSeconds: number | null) => {
    const r = rig({ revision: SHA, uptimeSeconds }, { ...READY, [ANCESTOR]: { status: 0 } });
    return runCommand(['deployed', '--contains', FIX], r.deps);
  };

  test.each([
    [1199, 'wait 1 s'],
    [0, 'wait 1200 s'],
    [600, 'wait 600 s'],
  ])('deployed but only %i s of uptime: settled false, exit 22, stderr says to %s', async (uptime, wait) => {
    expect(await contained(uptime)).toEqual({
      exitCode: 22,
      stdout: `{"revision":"${SHA}","contains":true,"settled":false,"uptimeSeconds":${uptime}}`,
      stderr: [`data-agent: the fix is deployed but not settled — ${wait} (a failed deploy is rolled back within this window)`],
    });
  });

  test.each([1200, 1201])('%i s of uptime is settled: exit 0', async (uptime) => {
    expect(await contained(uptime)).toEqual({
      exitCode: 0, stdout: `{"revision":"${SHA}","contains":true,"settled":true,"uptimeSeconds":${uptime}}`, stderr: [],
    });
  });

  test.each([
    ['missing', null, 'null'],
    ['fractional', 1500.5, '1500.5'],
    ['negative', -1, '-1'],
  ])('contains true with an uptime that is %s: settled null, exit 21, stderr names the cause', async (_label, uptime, printed) => {
    const out = await contained(uptime);
    expect(out).toEqual({
      exitCode: 21,
      stdout: `{"revision":"${SHA}","contains":true,"settled":null,"uptimeSeconds":null}`,
      stderr: [`data-agent: the fix is deployed, but /healthz gives no usable uptimeSeconds (${printed}) — the service is older than this check or broken`],
    });
  });

  test('a fix that is not an ancestor: contains false, exit 20', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...READY, [ANCESTOR]: { status: 1 } });
    expect(await runCommand(['deployed', '--contains', FIX], r.deps))
      .toEqual({ exitCode: 20, stdout: `{"revision":"${SHA}","contains":false,"settled":null,"uptimeSeconds":5000}`, stderr: [] });
  });

  const NO_REVISION = {
    exitCode: 21, stdout: '{"revision":null,"contains":null,"settled":null,"uptimeSeconds":5000}',
    stderr: ['data-agent: the service names no code revision (an older service, a deploy from a dirty tree, or a failed REVISION write)'],
  };

  test('an explicit null revision is contains null, exit 21, one explanatory stderr line, and git is never asked', async () => {
    const r = rig({ revision: null, uptimeSeconds: 5000 }, {});
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls })
      .toEqual({ outcome: NO_REVISION, git: [] });
  });

  test('a /healthz without the revision field (the server deployed today) gives the same answer, read through the real client', async () => {
    const server = createServer((_req, res) => { res.end('{"ok":true}'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, {});
    const outcome = await runCommand(['deployed', '--contains', FIX], {
      ...r.deps, deployed: { ...r.deps.deployed, health: () => readServiceRevision(base) },
    });
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    expect({ outcome, git: r.gitCalls }).toEqual({
      outcome: { ...NO_REVISION, stdout: '{"revision":null,"contains":null,"settled":null,"uptimeSeconds":null}' },
      git: [],
    });
  });

  test('git failing with "unknown revision" (exit 128) is contains null, exit 21, never false', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...READY, [ANCESTOR]: { status: 128 } });
    expect(await runCommand(['deployed', '--contains', FIX], r.deps)).toEqual({
      exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
      stderr: [`data-agent: git could not compare ${FIX} with ${SHA} (exit 128) — is the commit fetched?`],
    });
  });

  test('git missing (the first git call has no status) is contains null, exit 21, and says so', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: null } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: ['data-agent: git could not be started — is git installed?'],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository'],
    });
  });

  test('a shallow clone is exit 21 with the fix-it hint, and merge-base is not tried', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: 0, stdout: 'true\n' } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: ['data-agent: shallow clone — run git fetch --unshallow'],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository'],
    });
  });

  test('a shallow check that exits 0 with neither true nor false is exit 21 and says so', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: 0, stdout: 'maybe\n' } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: ['data-agent: git rev-parse --is-shallow-repository answered unexpectedly — cannot compare commits'],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository'],
    });
  });

  test('a failing shallow check is not taken for "not shallow": exit 21, merge-base is not tried', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: 128 } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: ['data-agent: git rev-parse failed (exit 128) — is this a git checkout?'],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository'],
    });
  });

  // The merge commit is the one that is on origin/main after a rebase-merge: the branch head never is.
  test('a commit that is not on origin/main is exit 21 naming the merge commit to pass; the service revision is not compared', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...SHALLOW_NO, [ON_MAIN]: { status: 1 } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: [`data-agent: ${FIX} is not on origin/main — pass the merge commit of the fix (merge_commit_sha), not the branch head; or origin/main is stale: git fetch origin main`],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository', `git --no-replace-objects ${ON_MAIN}`],
    });
  });

  test('an unknown origin/main (git exit 128) is exit 21 telling to fetch it, never "not on main"', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...SHALLOW_NO, [ON_MAIN]: { status: 128 } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: [`data-agent: git could not compare ${FIX} with origin/main (exit 128) — run git fetch origin main (and make sure the commit is fetched)`],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository', `git --no-replace-objects ${ON_MAIN}`],
    });
  });

  test('a merge-base against origin/main that timed out is exit 21 saying it timed out', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...SHALLOW_NO, [ON_MAIN]: { status: null, timedOut: true } });
    expect(await runCommand(['deployed', '--contains', FIX], r.deps)).toEqual({
      exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
      stderr: ['data-agent: git timed out after 60 s — cannot compare commits'],
    });
  });

  test('a commit that is on origin/main but not yet in the service is still exit 20: the main check does not hide "not deployed"', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...READY, [ANCESTOR]: { status: 1 } });
    expect(await runCommand(['deployed', '--contains', FIX], r.deps)).toEqual({
      exitCode: 20, stdout: `{"revision":"${SHA}","contains":false,"settled":null,"uptimeSeconds":5000}`, stderr: [],
    });
  });

  test('a shallow clone is answered before origin/main is asked', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: 0, stdout: 'true\n' } });
    await runCommand(['deployed', '--contains', FIX], r.deps);
    expect(r.gitCalls).toEqual(['git --no-replace-objects rev-parse --is-shallow-repository']);
  });

  test('a /healthz that cannot be read is a runtime failure: exit 1, nothing on stdout, git not asked', async () => {
    const r = rig(new Error('connect ECONNREFUSED'), {});
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: { exitCode: 1, stdout: null, stderr: ['Error: connect ECONNREFUSED'] },
      git: [],
    });
  });

  test('a usage error never reads /healthz', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, {});
    const outcome = await runCommand(['deployed', '--contains', 'main'], r.deps);
    expect({ code: outcome.exitCode, health: r.healthCalls.n }).toEqual({ code: 2, health: 0 });
  });

  test('a git that timed out on the shallow check is exit 21 saying it timed out, not "not installed"', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { 'rev-parse --is-shallow-repository': { status: null, timedOut: true } });
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
        stderr: ['data-agent: git timed out after 60 s — cannot compare commits'],
      },
      git: ['git --no-replace-objects rev-parse --is-shallow-repository'],
    });
  });

  test('a merge-base that timed out is exit 21 saying it timed out, never "no"', async () => {
    const r = rig({ revision: SHA, uptimeSeconds: 5000 }, { ...READY, [ANCESTOR]: { status: null, timedOut: true } });
    expect(await runCommand(['deployed', '--contains', FIX], r.deps)).toEqual({
      exitCode: 21, stdout: `{"revision":"${SHA}","contains":null,"settled":null,"uptimeSeconds":5000}`,
      stderr: ['data-agent: git timed out after 60 s — cannot compare commits'],
    });
  });

  test('a /healthz that did not answer ok:true is exit 21 with that line, and git is never asked', async () => {
    const r = rig({ revision: null, uptimeSeconds: null, problem: 'data-agent: /healthz did not answer ok:true' }, {});
    expect({ outcome: await runCommand(['deployed', '--contains', FIX], r.deps), git: r.gitCalls }).toEqual({
      outcome: {
        exitCode: 21, stdout: '{"revision":null,"contains":null,"settled":null,"uptimeSeconds":null}',
        stderr: ['data-agent: /healthz did not answer ok:true'],
      },
      git: [],
    });
  });
});

describe('runLocal', () => {
  test('the git calls of deployed get a 60 s deadline', () => {
    expect(DEPLOYED_GIT_TIMEOUT_MS).toBe(60_000);
  });

  test('a command that outlives the deadline has no status and is marked timed out', () => {
    expect(runLocal('sleep', ['5'], 100)).toEqual({ status: null, stdout: '', timedOut: true });
  });

  test('a command that finishes in time returns its status and stdout, not timed out', () => {
    expect(runLocal('echo', ['hi'], 5000)).toEqual({ status: 0, stdout: 'hi\n', timedOut: false });
  });

  test('a command that cannot be started has no status and is not marked timed out', () => {
    expect(runLocal('wbb-no-such-binary', [], 5000)).toEqual({ status: null, stdout: '', timedOut: false });
  });
  test('input goes to the command on stdin', () => {
    expect(runLocal('cat', [], 5000, 'src/a.ts\ndocs/b.md\n')).toEqual({ status: 0, stdout: 'src/a.ts\ndocs/b.md\n', timedOut: false });
  });
});

describe('deployed --same-code', () => {
  const R = 'abcdef0123456789abcdef0123456789abcdef01';
  const M = '1234567abcdef1234567abcdef1234567abcdef0';
  type Answer = { status: number | null; stdout?: string; timedOut?: boolean };

  /** A recorded `git` and `bash`: each call is answered from `answers` by its command line (git without --no-replace-objects). */
  function rig(revision: string | null, uptimeSeconds: number | null, answers: Record<string, Answer>) {
    const calls: string[] = [];
    const inputs: string[] = [];
    const written: Record<string, string>[] = [];
    const run: DeployedDeps['run'] = (command, args, input) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (input !== undefined) inputs.push(input);
      const a = answers[`${command} ${args.join(' ').replace(/^--no-replace-objects /, '')}`];
      return { status: a.status, stdout: a.stdout ?? '', timedOut: a.timedOut };
    };
    const deployed: DeployedDeps = {
      health: async () => ({ revision, uptimeSeconds }),
      run,
      // The filter's content names its path, so the two predicate calls (M's filter, R's filter) are told apart.
      withFiles: (files, use) => { written.push(files); return use({ 'ships.sh': '/p/ships.sh', 'rsync-filter': `/p/${files['rsync-filter']}` }); },
    };
    const client = { runSkill: async () => { throw new Error('runSkill must not be called'); }, downloadFile: async () => Buffer.alloc(0) };
    return { calls, inputs, written, deps: { client, writeAtomic: () => {}, deployed } };
  }
  const READY: Record<string, Answer> = {
    'git rev-parse --is-shallow-repository': { status: 0, stdout: 'false\n' },
    [`git merge-base --is-ancestor ${M} refs/remotes/origin/main`]: { status: 0 },
  };
  const BACK = `git merge-base --is-ancestor ${R} ${M}`;
  const AHEAD = `git merge-base --is-ancestor ${M} ${R}`;
  const DIFF = `git -c core.quotePath=false diff --no-renames --no-relative --ignore-submodules=none --name-only ${R} ${M} --`;
  const SHOW_SHIPS = `git show ${M}:deploy/ships.sh`;
  const SHOW_FILTER = `git show ${M}:deploy/rsync-filter`;
  const SHOW_FILTER_R = `git show ${R}:deploy/rsync-filter`;
  const BASH = 'bash /p/ships.sh /p/FILTER_M';
  const BASH_R = 'bash /p/ships.sh /p/FILTER_R';
  /** R is an ancestor of M, the diff is `paths`, and the predicate answers `verdict` under both filters. */
  const behind = (paths: string, verdict: Answer): Record<string, Answer> => ({
    ...READY, [BACK]: { status: 0 }, [DIFF]: { status: 0, stdout: paths },
    [SHOW_SHIPS]: { status: 0, stdout: 'PREDICATE' }, [SHOW_FILTER]: { status: 0, stdout: 'FILTER_M' },
    [SHOW_FILTER_R]: { status: 0, stdout: 'FILTER_R' }, [BASH]: verdict, [BASH_R]: verdict,
  });
  const same = (r: ReturnType<typeof rig>) => runCommand(['deployed', '--same-code', M], r.deps);

  test('the service runs M itself: same code, settled, exit 0; no diff is taken', async () => {
    const r = rig(M, 5000, READY);
    expect({ outcome: await same(r), calls: r.calls }).toEqual({
      outcome: { exitCode: 0, stdout: `{"revision":"${M}","sameCode":true,"settled":true,"uptimeSeconds":5000,"shipping":[]}`, stderr: [] },
      calls: ['git --no-replace-objects rev-parse --is-shallow-repository', `git --no-replace-objects merge-base --is-ancestor ${M} refs/remotes/origin/main`],
    });
  });

  test('R behind M by a document only: the predicate gets the diff on stdin and M\'s own predicate and filter; exit 0', async () => {
    const r = rig(R, 5000, behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }));
    expect({ outcome: await same(r), calls: r.calls, inputs: r.inputs, written: r.written }).toEqual({
      outcome: { exitCode: 0, stdout: `{"revision":"${R}","sameCode":true,"settled":true,"uptimeSeconds":5000,"shipping":[]}`, stderr: [] },
      calls: [
        'git --no-replace-objects rev-parse --is-shallow-repository', `git --no-replace-objects merge-base --is-ancestor ${M} refs/remotes/origin/main`,
        `git --no-replace-objects merge-base --is-ancestor ${R} ${M}`,
        `git --no-replace-objects -c core.quotePath=false diff --no-renames --no-relative --ignore-submodules=none --name-only ${R} ${M} --`,
        `git --no-replace-objects show ${M}:deploy/ships.sh`,
        `git --no-replace-objects show ${M}:deploy/rsync-filter`, BASH,
        `git --no-replace-objects show ${R}:deploy/rsync-filter`, BASH_R,
      ],
      inputs: ['docs/a.md\n', 'docs/a.md\n'],
      written: [{ 'ships.sh': 'PREDICATE', 'rsync-filter': 'FILTER_M' }, { 'ships.sh': 'PREDICATE', 'rsync-filter': 'FILTER_R' }],
    });
  });

  test('a source file between R and M: different code, exit 20, the path is named', async () => {
    const r = rig(R, 5000, behind('docs/a.md\nsrc/x.ts\n', { status: 0, stdout: 'SKIP docs/a.md\nSHIP src/x.ts\n' }));
    expect(await same(r)).toEqual({
      exitCode: 20, stdout: `{"revision":"${R}","sameCode":false,"settled":null,"uptimeSeconds":5000,"shipping":["src/x.ts"]}`,
      stderr: [`data-agent: 1 path(s) that ship differ between ${R} and ${M} — not the same code`],
    });
  });

  test('M behind R with a shipping path between them is also different code: exit 20', async () => {
    const r = rig(R, 5000, { ...behind('src/x.ts\n', { status: 0, stdout: 'SHIP src/x.ts\n' }), [BACK]: { status: 1 }, [AHEAD]: { status: 0 } });
    expect(await same(r)).toEqual({
      exitCode: 20, stdout: `{"revision":"${R}","sameCode":false,"settled":null,"uptimeSeconds":5000,"shipping":["src/x.ts"]}`,
      stderr: [`data-agent: 1 path(s) that ship differ between ${R} and ${M} — not the same code`],
    });
  });

  test('M behind R with nothing that ships between them: same code, exit 0', async () => {
    const r = rig(R, 5000, { ...behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }), [BACK]: { status: 1 }, [AHEAD]: { status: 0 } });
    expect(await same(r)).toEqual({
      exitCode: 0, stdout: `{"revision":"${R}","sameCode":true,"settled":true,"uptimeSeconds":5000,"shipping":[]}`, stderr: [],
    });
  });

  test('a path that ships only under R\'s filter is different code: exit 20 naming it', async () => {
    const r = rig(R, 5000, { ...behind('lib/x.ts\n', { status: 0, stdout: 'SKIP lib/x.ts\n' }), [BASH_R]: { status: 0, stdout: 'SHIP lib/x.ts\n' } });
    expect(await same(r)).toEqual({
      exitCode: 20, stdout: `{"revision":"${R}","sameCode":false,"settled":null,"uptimeSeconds":5000,"shipping":["lib/x.ts"]}`,
      stderr: [`data-agent: 1 path(s) that ship differ between ${R} and ${M} — not the same code`],
    });
  });

  test('R differs from M but the trees are identical (an empty diff): same code, exit 0', async () => {
    const r = rig(R, 5000, behind('', { status: 0, stdout: '' }));
    expect(await same(r)).toEqual({
      exitCode: 0, stdout: `{"revision":"${R}","sameCode":true,"settled":true,"uptimeSeconds":5000,"shipping":[]}`, stderr: [],
    });
  });

  test('R and M on different lines of history: exit 20, shipping null, no diff taken', async () => {
    const r = rig(R, 5000, { ...READY, [BACK]: { status: 1 }, [AHEAD]: { status: 1 } });
    expect({ outcome: await same(r), last: r.calls[r.calls.length - 1] }).toEqual({
      outcome: {
        exitCode: 20, stdout: `{"revision":"${R}","sameCode":false,"settled":null,"uptimeSeconds":5000,"shipping":null}`,
        stderr: [`data-agent: ${R} and ${M} are on different lines of history — not the same code`],
      },
      last: `git --no-replace-objects merge-base --is-ancestor ${M} ${R}`,
    });
  });

  const NOT_PROVEN = `{"revision":"${R}","sameCode":null,"settled":null,"uptimeSeconds":5000,"shipping":null}`;

  test.each([
    ['the ancestry check fails (exit 128)', { [BACK]: { status: 128 } }, `data-agent: git merge-base --is-ancestor ${R} ${M} failed (exit 128) — cannot tell whether the code is the same`],
    ['the reverse ancestry check fails', { [BACK]: { status: 1 }, [AHEAD]: { status: 128 } }, `data-agent: git merge-base --is-ancestor ${M} ${R} failed (exit 128) — cannot tell whether the code is the same`],
    ['git diff fails', { [DIFF]: { status: 128 } }, 'data-agent: git diff failed (exit 128) — cannot tell whether the code is the same'],
    ['git diff times out', { [DIFF]: { status: null, timedOut: true } }, 'data-agent: git timed out after 60 s — cannot compare commits'],
    ['M has no deploy/ships.sh', { [SHOW_SHIPS]: { status: 128 } }, `data-agent: git show ${M}:deploy/ships.sh failed (exit 128) — cannot tell whether the code is the same`],
    ['M has no deploy/rsync-filter', { [SHOW_FILTER]: { status: 128 } }, `data-agent: git show ${M}:deploy/rsync-filter failed (exit 128) — cannot tell whether the code is the same`],
    ['R has no deploy/rsync-filter', { [SHOW_FILTER_R]: { status: 128 } }, `data-agent: git show ${R}:deploy/rsync-filter failed (exit 128) — cannot tell whether the code is the same`],
    ['git quotes a changed path', { [DIFF]: { status: 0, stdout: '"src/a\\tb.ts"\n' } }, 'data-agent: git quoted a changed path ("\\"src/a\\\\tb.ts\\"") — cannot tell whether the code is the same'],
    ['the predicate answers for no path although one was asked about', { [BASH]: { status: 0, stdout: '' } }, 'data-agent: deploy/ships.sh answered for 0 path(s) other than the 1 asked about — cannot tell whether the code is the same'],
    ['the predicate answers about another path', { [BASH]: { status: 0, stdout: 'SKIP docs/b.md\n' } }, 'data-agent: deploy/ships.sh answered for 1 path(s) other than the 1 asked about — cannot tell whether the code is the same'],
    ['the predicate under R\'s filter answers for a path too many', { [BASH_R]: { status: 0, stdout: 'SKIP docs/a.md\nSKIP docs/c.md\n' } }, 'data-agent: deploy/ships.sh answered for 2 path(s) other than the 1 asked about — cannot tell whether the code is the same'],
    ['the predicate refuses', { [BASH]: { status: 1 } }, 'data-agent: deploy/ships.sh refused the diff (exit 1) — cannot tell whether the code is the same'],
    ['the predicate times out', { [BASH]: { status: null, timedOut: true } }, 'data-agent: deploy/ships.sh timed out — cannot tell whether the code is the same'],
    ['the predicate prints a line it never prints', { [BASH]: { status: 0, stdout: 'SKIP docs/a.md\nMAYBE src/x.ts\n' } }, 'data-agent: deploy/ships.sh printed an unexpected line: "MAYBE src/x.ts"'],
  ])('%s: not proven, exit 21, never "same"', async (_label, override, message) => {
    const r = rig(R, 5000, { ...behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }), ...override });
    expect(await same(r)).toEqual({ exitCode: 21, stdout: NOT_PROVEN, stderr: [message] });
  });

  test('the predicate\'s temporary files cannot be written: exit 21 with the revision, not exit 1', async () => {
    const r = rig(R, 5000, behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }));
    const deps = { ...r.deps, deployed: { ...r.deps.deployed, withFiles: () => { throw new Error('ENOSPC: no space left on device'); } } };
    expect(await runCommand(['deployed', '--same-code', M], deps)).toEqual({
      exitCode: 21, stdout: NOT_PROVEN,
      stderr: ['data-agent: could not write the predicate\'s temporary files (Error: ENOSPC: no space left on device) — cannot tell whether the code is the same'],
    });
  });

  test('a shallow clone is exit 21 with the fix-it hint, and nothing is compared', async () => {
    const r = rig(R, 5000, { 'git rev-parse --is-shallow-repository': { status: 0, stdout: 'true\n' } });
    expect({ outcome: await same(r), calls: r.calls.length }).toEqual({
      outcome: { exitCode: 21, stdout: NOT_PROVEN, stderr: ['data-agent: shallow clone — run git fetch --unshallow'] }, calls: 1,
    });
  });

  test('M not on origin/main is exit 21, and nothing is compared with the service', async () => {
    const r = rig(R, 5000, { ...READY, [`git merge-base --is-ancestor ${M} refs/remotes/origin/main`]: { status: 1 } });
    expect({ outcome: await same(r), calls: r.calls.length }).toEqual({
      outcome: {
        exitCode: 21, stdout: NOT_PROVEN,
        stderr: [`data-agent: ${M} is not on origin/main — pass the merge commit of the fix (merge_commit_sha), not the branch head; or origin/main is stale: git fetch origin main`],
      },
      calls: 2,
    });
  });

  test('the service names no revision: exit 21 and git is never asked', async () => {
    const r = rig(null, 5000, {});
    expect({ code: (await same(r)).exitCode, calls: r.calls }).toEqual({ code: 21, calls: [] });
  });

  test.each([
    [1199, 22, 'false'],
    [1200, 0, 'true'],
  ])('same code after %i s of uptime: exit %i, settled %s', async (uptime, code, settled) => {
    const r = rig(R, uptime, behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }));
    const outcome = await same(r);
    expect({ code: outcome.exitCode, stdout: outcome.stdout }).toEqual({
      code, stdout: `{"revision":"${R}","sameCode":true,"settled":${settled},"uptimeSeconds":${uptime},"shipping":[]}`,
    });
  });

  test('same code with an unusable uptime is exit 21 naming the value /healthz gave', async () => {
    const r = rig(R, -1, behind('docs/a.md\n', { status: 0, stdout: 'SKIP docs/a.md\n' }));
    expect(await same(r)).toEqual({
      exitCode: 21, stdout: `{"revision":"${R}","sameCode":true,"settled":null,"uptimeSeconds":null,"shipping":[]}`,
      stderr: ['data-agent: the code is the same, but /healthz gives no usable uptimeSeconds (-1) — the service is older than this check or broken'],
    });
  });

  test('more shipping paths than are shown: the first 20 and shippingTruncated true', async () => {
    const paths = Array.from({ length: SAME_CODE_MAX_SHOWN + 1 }, (_v, i) => `src/f${String(i).padStart(2, '0')}.ts`);
    const r = rig(R, 5000, behind(`${paths.join('\n')}\n`, { status: 0, stdout: paths.map((p) => `SHIP ${p}\n`).join('') }));
    const outcome = await same(r);
    expect({ code: outcome.exitCode, out: JSON.parse(outcome.stdout!) }).toEqual({
      code: 20,
      out: { revision: R, sameCode: false, settled: null, uptimeSeconds: 5000, shipping: paths.slice(0, 20), shippingTruncated: true },
    });
  });
});

describe('withPrivateFiles', () => {
  test('writes each file 0600 into a private directory and removes the files and the directory afterwards', () => {
    const seen = withPrivateFiles({ a: 'one', b: 'two' }, (paths) => ({
      paths, a: readFileSync(paths.a, 'utf8'), b: readFileSync(paths.b, 'utf8'),
      mode: statSync(paths.a).mode & 0o777, dirMode: statSync(join(paths.a, '..')).mode & 0o777,
    }));
    expect({ a: seen.a, b: seen.b, mode: seen.mode, dirMode: seen.dirMode, left: [existsSync(seen.paths.a), existsSync(join(seen.paths.a, '..'))] })
      .toEqual({ a: 'one', b: 'two', mode: 0o600, dirMode: 0o700, left: [false, false] });
  });

  test('a throwing callback still removes the files and the directory, and the error reaches the caller', () => {
    const box: { path: string } = { path: '' };
    expect(() => withPrivateFiles({ a: 'one' }, (paths) => { box.path = paths.a; throw new Error('boom'); })).toThrow('boom');
    expect([existsSync(box.path), existsSync(join(box.path, '..'))]).toEqual([false, false]);
  });
});

describe('deployed --same-code on a real repository with the real predicate', () => {
  const repoRoot = join(__dirname, '..', '..');
  const repo = mkdtempSync(join(tmpdir(), 'wbb-same-code-repo-'));
  afterAll(() => { rmSync(repo, { recursive: true, force: true }); });
  const git = (...args: string[]): string => {
    const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout.trim();
  };
  const commitFile = (path: string, content: string): string => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content);
    git('add', '-A'); git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const c = { base: '', docOnly: '', withSource: '', moved: '' };
  beforeAll(() => {
    // SHA-1 explicitly: the CLI takes 40-digit ids, and a machine default of sha256 must not break the fixture.
    git('init', '-q', '--object-format=sha1');
    mkdirSync(join(repo, 'deploy'));
    copyFileSync(join(repoRoot, 'deploy', 'ships.sh'), join(repo, 'deploy', 'ships.sh'));
    copyFileSync(join(repoRoot, 'deploy', 'rsync-filter'), join(repo, 'deploy', 'rsync-filter'));
    c.base = commitFile('src/legacy.ts', 'export const x = 1;\n');
    c.docOnly = commitFile('docs/a.md', '# a\n');
    c.withSource = commitFile('src/y.ts', 'export const y = 2;\n');
    git('checkout', '-q', c.docOnly);
    git('mv', 'src/legacy.ts', 'docs/legacy.ts'); git('commit', '-qm', 'move');
    c.moved = git('rev-parse', 'HEAD');
  });

  /** Asks whether the service, running `revision`, runs the same code as `m`, with `m` as origin/main. */
  const ask = (revision: string, m: string) => {
    git('update-ref', 'refs/remotes/origin/main', m);
    const deployed: DeployedDeps = {
      health: async () => ({ revision, uptimeSeconds: 5000 }),
      run: (command, args, input) => {
        const res = spawnSync(command, args, { cwd: repo, encoding: 'utf8', ...(input === undefined ? {} : { input }) });
        return { status: res.status, stdout: res.stdout ?? '' };
      },
    };
    const client = { runSkill: async () => { throw new Error('runSkill must not be called'); }, downloadFile: async () => Buffer.alloc(0) };
    return runCommand(['deployed', '--same-code', m], { client, writeAtomic: () => {}, deployed });
  };

  test('a document between the revision and M: same code, exit 0', async () => {
    const outcome = await ask(c.base, c.docOnly);
    expect({ code: outcome.exitCode, out: JSON.parse(outcome.stdout!) })
      .toEqual({ code: 0, out: { revision: c.base, sameCode: true, settled: true, uptimeSeconds: 5000, shipping: [] } });
  });

  test('a source file between them: exit 20 naming it', async () => {
    const outcome = await ask(c.base, c.withSource);
    expect({ code: outcome.exitCode, shipping: JSON.parse(outcome.stdout!).shipping }).toEqual({ code: 20, shipping: ['src/y.ts'] });
  });

  test('moving an unchanged source file into docs/ is different code: the removed source path ships', async () => {
    const outcome = await ask(c.base, c.moved);
    expect({ code: outcome.exitCode, shipping: JSON.parse(outcome.stdout!).shipping }).toEqual({ code: 20, shipping: ['src/legacy.ts'] });
  });
});
