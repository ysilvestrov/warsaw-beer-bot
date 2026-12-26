import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { buildSnapshot } from '../../src/data-agent/snapshot';
import { CANARY_QUERY } from '../../src/jobs/enrich-orphans';
import { openDb } from '../../src/storage/db';
import { recordEnrichFailure, setEnrichFailureReview } from '../../src/storage/enrich_failures';
import { migrate } from '../../src/storage/schema';
import { seedBeer } from '../../src/storage/seed-beer.testing';
import { REFUSAL_EXIT_CODES } from '../data-agent-client/cli';
import type { ClientRefusal } from '../data-agent-client/client';
import { issueReplayFromEnv, main, parseReplayArgs, runCli, writeFileAtomic, type CliDeps } from './cli';
import { formatIssueReplay, type IssueReplay } from './issue';
import type { LinksReplay } from './links';

const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s replay:links -- --snapshot <file> --out <file>',
  '  npm run -s replay:diff -- --before <file> --after <file>',
  '  npm run -s replay:issue -- --snapshot <file> (--issue <n> | --beer-ids <n,n,...>) --out <file> [--calls-per-row <n>] [--max-rows <n>]',
  '  npm run -s replay:issue-diff -- --before <file> --after <file>',
  'replay:issue reaches Untappd only through the data-agent: DATA_AGENT_URL (and DATA_AGENT_TOKEN on a host without the proxy)',
].join('\n');

const SHA = 'ab'.repeat(32);
const C1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DIRTY_WARNING = 'replay: working tree is dirty — this file does not describe a commit';
const DIFF_DIRTY_WARNING = 'replay: a file was produced by a dirty working tree — it does not describe a commit';
const NO_REVISION_WARNING = 'replay: a file carries no code revision';

const sample = (over: Partial<LinksReplay> = {}): LinksReplay => ({
  snapshotSha256: SHA,
  snapshotSchemaVersion: 40,
  codeSchemaHead: 40,
  codeRevision: { commit: C1, dirty: false },
  counts: { replayed: 3, pinned: 1, noTapRow: 2, emptyRef: 0 },
  results: { 2: 17, 10: null, 11: 'drop' },
  ...over,
});

const onC2 = { codeRevision: { commit: C2, dirty: false } };

const SAMPLE_FILE = `{
  "snapshotSha256": "${SHA}",
  "snapshotSchemaVersion": 40,
  "codeSchemaHead": 40,
  "codeRevision": {
    "commit": "${C1}",
    "dirty": false
  },
  "counts": {
    "replayed": 3,
    "pinned": 1,
    "noTapRow": 2,
    "emptyRef": 0
  },
  "results": {
    "2": 17,
    "10": null,
    "11": "drop"
  }
}
`;

const scratch = () => mkdtempSync(join(tmpdir(), 'wbb-replay-cli-'));

const deps = (over: Partial<CliDeps> = {}): CliDeps => ({
  replay: async () => sample(),
  writeAtomic: writeFileAtomic,
  readFile: readFileSync,
  issueReplay: async () => { throw new Error('this test does not run replay:issue'); },
  ...over,
});

function twoFiles(before: object, after: object): { before: string; after: string } {
  const dir = scratch();
  const paths = { before: join(dir, 'before.json'), after: join(dir, 'after.json') };
  writeFileSync(paths.before, JSON.stringify(before));
  writeFileSync(paths.after, JSON.stringify(after));
  return paths;
}

test.each([
  [['links', '--snapshot', 's.db', '--out', 'o.json'], { command: 'links', snapshot: 's.db', out: 'o.json' }],
  [['links', '--out', 'o.json', '--snapshot', 's.db'], { command: 'links', snapshot: 's.db', out: 'o.json' }],
  [['diff', '--before', 'a.json', '--after', 'b.json'], { command: 'diff', before: 'a.json', after: 'b.json' }],
  [['issue', '--snapshot', 's.db', '--issue', '697', '--out', 'o.json'], { command: 'issue', snapshot: 's.db', scope: 697, out: 'o.json', callsPerRow: 8, maxRows: null }],
  [['issue', '--snapshot', 's.db', '--beer-ids', '34574,29940', '--out', 'o.json'], { command: 'issue', snapshot: 's.db', scope: { beerIds: [34574, 29940] }, out: 'o.json', callsPerRow: 8, maxRows: null }],
  [['issue', '--calls-per-row', '3', '--out', 'o.json', '--issue', '697', '--snapshot', 's.db'], { command: 'issue', snapshot: 's.db', scope: 697, out: 'o.json', callsPerRow: 3, maxRows: null }],
  [['issue', '--snapshot', 's.db', '--issue', '697', '--out', 'o.json', '--max-rows', '25'], { command: 'issue', snapshot: 's.db', scope: 697, out: 'o.json', callsPerRow: 8, maxRows: 25 }],
  [['issue-diff', '--before', 'a.json', '--after', 'b.json'], { command: 'issue-diff', before: 'a.json', after: 'b.json' }],
  [['links', '--snapshot', 's.db', '--out', '-- Experimental IPA.json'], { command: 'links', snapshot: 's.db', out: '-- Experimental IPA.json' }],
  [['links', '--snapshot', 's.db', '--out', '--5 IPA.json'], { command: 'links', snapshot: 's.db', out: '--5 IPA.json' }],
])('parses %j', (argv, expected) => {
  expect(parseReplayArgs(argv)).toEqual(expected);
});

test.each([
  ['no command', [], 'missing command'],
  ['unknown command', ['apply', '--before', 'a', '--after', 'b'], 'unknown command: "apply"'],
  ['an inherited property name as the command', ['constructor'], 'unknown command: "constructor"'],
  ['links without --out', ['links', '--snapshot', 's.db'], 'missing required flag: --out'],
  ['links with an empty --snapshot', ['links', '--snapshot', '', '--out', 'o.json'], '--snapshot must not be empty'],
  ['a flag without a value', ['links', '--snapshot', 's.db', '--out'], '--out needs a value'],
  ['a flag whose value is another flag', ['links', '--snapshot', 's.db', '--out', '--help'], '--out needs a value'],
  ['an unknown flag', ['diff', '--before', 'a', '--after', 'b', '--force', '1'], 'unknown flag for diff: "--force"'],
  ['a flag of the other command', ['diff', '--before', 'a', '--out', 'b'], 'unknown flag for diff: "--out"'],
  ['a repeated flag', ['diff', '--before', 'a', '--before', 'b'], '--before given more than once'],
  ['a positional argument', ['diff', 'a', 'b'], 'unexpected argument: "a"'],
  ['issue without --issue', ['issue', '--snapshot', 's.db', '--out', 'o.json'], 'exactly one of --issue and --beer-ids is required'],
  ['issue with both --issue and --beer-ids', ['issue', '--snapshot', 's.db', '--issue', '7', '--beer-ids', '1', '--out', 'o.json'], 'exactly one of --issue and --beer-ids is required'],
  ['issue with an empty item in --beer-ids', ['issue', '--snapshot', 's.db', '--beer-ids', '1,,2', '--out', 'o.json'], '--beer-ids must be a positive integer: ""'],
  ['issue with a repeated beer id', ['issue', '--snapshot', 's.db', '--beer-ids', '5,7,5', '--out', 'o.json'], '--beer-ids must not repeat an id'],
  ['issue with a zero --issue', ['issue', '--snapshot', 's.db', '--issue', '0', '--out', 'o.json'], '--issue must be a positive integer: "0"'],
  ['issue with a non-numeric --issue', ['issue', '--snapshot', 's.db', '--issue', '7a', '--out', 'o.json'], '--issue must be a positive integer: "7a"'],
  ['issue with a zero --calls-per-row', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', 'o.json', '--calls-per-row', '0'], '--calls-per-row must be a positive integer: "0"'],
  ['issue with a zero --max-rows', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', 'o.json', '--max-rows', '0'], '--max-rows must be a positive integer: "0"'],
  ['issue with a negative --max-rows', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', 'o.json', '--max-rows', '-1'], '--max-rows must be a positive integer: "-1"'],
  ['issue with a fractional --max-rows', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', 'o.json', '--max-rows', '1.5'], '--max-rows must be a positive integer: "1.5"'],
  ['issue with a non-numeric --max-rows', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', 'o.json', '--max-rows', 'abc'], '--max-rows must be a positive integer: "abc"'],
  ['issue with an empty --out', ['issue', '--snapshot', 's.db', '--issue', '7', '--out', ''], '--out must not be empty'],
  ['issue-diff with a flag of issue', ['issue-diff', '--before', 'a', '--issue', '7'], 'unknown flag for issue-diff: "--issue"'],
])('refuses %s with a reason line and the usage text', (_name, argv, reason) => {
  expect(parseReplayArgs(argv)).toEqual({ command: 'usage', reason: `${reason}\n${USAGE}` });
});

test('links writes the replay file and prints one JSON line of counts and heads', async () => {
  const out = join(scratch(), 'replay.json');
  const outcome = await runCli(['links', '--snapshot', 's.db', '--out', out], deps());
  expect(outcome).toEqual({
    exitCode: 0,
    stdout: '{"counts":{"replayed":3,"pinned":1,"noTapRow":2,"emptyRef":0},"snapshotSchemaVersion":40,"codeSchemaHead":40,"schemaMismatch":false}',
    stderr: [],
  });
  expect(readFileSync(out, 'utf8')).toBe(SAMPLE_FILE);
});

test('links flags a schema mismatch and still writes the replay', async () => {
  const out = join(scratch(), 'replay.json');
  const outcome = await runCli(['links', '--snapshot', 's.db', '--out', out], deps({ replay: async () => sample({ codeSchemaHead: 41 }) }));
  expect([outcome.exitCode, JSON.parse(outcome.stdout!).schemaMismatch, existsSync(out)]).toEqual([0, true, true]);
});

test('links passes the snapshot path to the replay', async () => {
  const seen: string[] = [];
  await runCli(['links', '--snapshot', 'the-snap.db', '--out', join(scratch(), 'r.json')], deps({
    replay: async (path) => { seen.push(path); return sample(); },
  }));
  expect(seen).toEqual(['the-snap.db']);
});

test('a failing replay exits 1, prints nothing on stdout and writes no file', async () => {
  const out = join(scratch(), 'replay.json');
  const outcome = await runCli(['links', '--snapshot', 's.db', '--out', out], deps({
    replay: async () => { throw new Error('no such table: taps'); },
  }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: 1, stdout: null, stderr: ['Error: no such table: taps'] }, false]);
});

test.each([
  ['the same spelling', (snap: string) => snap],
  ['a relative spelling of the same path', (snap: string) => relative(process.cwd(), snap)],
])('links refuses --out naming the snapshot file (%s): exit 2, nothing written', async (_name, outFor) => {
  const snap = join(scratch(), 'snap.db');
  writeFileSync(snap, 'snapshot bytes');
  const replayed: string[] = [];
  const outcome = await runCli(['links', '--snapshot', snap, '--out', outFor(snap)], deps({
    replay: async (path) => { replayed.push(path); return sample(); },
  }));
  expect({ outcome, replayed, bytes: readFileSync(snap, 'utf8') }).toEqual({
    outcome: { exitCode: 2, stdout: null, stderr: [`--out must not be the snapshot file\n${USAGE}`] },
    replayed: [],
    bytes: 'snapshot bytes',
  });
});

test('diff that compared nothing says so on stderr and still exits 0', async () => {
  const paths = twoFiles(sample({ results: {} }), sample({ results: {}, ...onC2 }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0,
    stdout: `{"before":"1111111","after":"2222222","dirty":false,"snapshotSha256":"${SHA}","compared":0,"changed":0,"onlyInBefore":0,"onlyInAfter":0}`,
    stderr: ['replay: nothing was compared — 0 replayable links; this result proves nothing'],
  });
});

test('usage exits 2 with nothing on stdout', async () => {
  expect(await runCli(['links'], deps())).toEqual({ exitCode: 2, stdout: null, stderr: [`missing required flag: --snapshot\n${USAGE}`] });
});

test('diff of two equal files exits 0', async () => {
  const paths = twoFiles(sample(), sample({ codeSchemaHead: 41, ...onC2 }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0, stdout: `{"before":"1111111","after":"2222222","dirty":false,"snapshotSha256":"${SHA}","compared":3,"changed":0,"onlyInBefore":0,"onlyInAfter":0}`, stderr: [],
  });
});

test('diff with changes exits 3 and lists each change on stderr in id order', async () => {
  const paths = twoFiles(
    sample({ results: { 2: 17, 10: null, 11: 'drop', 12: 5 } }),
    sample({ results: { 2: null, 10: 4, 11: 'drop', 13: 6 }, ...onC2 }),
  );
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 3,
    stdout: `{"before":"1111111","after":"2222222","dirty":false,"snapshotSha256":"${SHA}","compared":3,"changed":2,"onlyInBefore":1,"onlyInAfter":1}`,
    stderr: ['changed 2: 17 -> null', 'changed 10: null -> 4', 'only in before 12: 5', 'only in after 13: 6'],
  });
});

test('a key on one side only is a change too', async () => {
  const paths = twoFiles(sample(), sample({ results: { 2: 17, 10: null }, ...onC2 }));
  expect((await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).exitCode).toBe(3);
});

test('diff of files from different snapshots exits 1 with the refusal', async () => {
  const paths = twoFiles(sample(), sample({ snapshotSha256: 'cd'.repeat(32), ...onC2 }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: ['Error: replay: the two files come from different snapshots'],
  });
});

test('diff of a file that is not a replay exits 1', async () => {
  const dir = scratch();
  const good = join(dir, 'good.json');
  const bad = join(dir, 'bad.json');
  writeFileSync(good, JSON.stringify(sample()));
  writeFileSync(bad, '{"results":{"1":"maybe"}}');
  expect(await runCli(['diff', '--before', good, '--after', bad], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: replay: ${bad} is not a replay:links file`],
  });
});

test('main prints exactly one stdout line and returns the exit code', async () => {
  const paths = twoFiles(sample(), sample({ results: { 2: 17, 10: 9, 11: 'drop' }, ...onC2 }));
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(['diff', '--before', paths.before, '--after', paths.after], deps(), {
    out: (line) => out.push(line), err: (line) => err.push(line),
  });
  expect({ code, out, err }).toEqual({
    code: 3,
    out: [`{"before":"1111111","after":"2222222","dirty":false,"snapshotSha256":"${SHA}","compared":3,"changed":1,"onlyInBefore":0,"onlyInAfter":0}`],
    err: ['changed 10: null -> 9'],
  });
});

test('links refuses --out naming the snapshot through a symlinked directory: exit 2, snapshot untouched', async () => {
  const dir = scratch();
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'alias'));
  writeFileSync(join(dir, 'real', 'snap.db'), 'snapshot bytes');
  const outcome = await runCli(['links', '--snapshot', join(dir, 'alias', 'snap.db'), '--out', join(dir, 'real', 'snap.db')], deps());
  expect({ outcome, bytes: readFileSync(join(dir, 'real', 'snap.db'), 'utf8') }).toEqual({
    outcome: { exitCode: 2, stdout: null, stderr: [`--out must not be the snapshot file\n${USAGE}`] },
    bytes: 'snapshot bytes',
  });
});

test('links refuses --out spelled alias/../snap.db, which the OS resolves through the symlink', async () => {
  // Not `join`: it would collapse the `..` lexically, which is exactly what the OS does not do.
  const dir = scratch();
  mkdirSync(join(dir, 'data/sub'), { recursive: true });
  mkdirSync(join(dir, 'work'));
  symlinkSync(join(dir, 'data/sub'), join(dir, 'work/alias'));
  writeFileSync(join(dir, 'data/snap.db'), 'snapshot bytes');
  const outcome = await runCli(['links', '--snapshot', join(dir, 'data/snap.db'), '--out', `${dir}/work/alias/../snap.db`], deps());
  expect({ outcome, bytes: readFileSync(join(dir, 'data/snap.db'), 'utf8') }).toEqual({
    outcome: { exitCode: 2, stdout: null, stderr: [`--out must not be the snapshot file\n${USAGE}`] },
    bytes: 'snapshot bytes',
  });
});

test('links refuses --out that is a hard link to the snapshot file', async () => {
  const dir = scratch();
  writeFileSync(join(dir, 'snap.db'), 'snapshot bytes');
  linkSync(join(dir, 'snap.db'), join(dir, 'out.json'));
  const outcome = await runCli(['links', '--snapshot', join(dir, 'snap.db'), '--out', join(dir, 'out.json')], deps());
  expect(outcome.exitCode).toBe(2);
});

test('links refuses --out that is a symlink to the snapshot file', async () => {
  const dir = scratch();
  writeFileSync(join(dir, 'snap.db'), 'snapshot bytes');
  symlinkSync(join(dir, 'snap.db'), join(dir, 'out.json'));
  const outcome = await runCli(['links', '--snapshot', join(dir, 'snap.db'), '--out', join(dir, 'out.json')], deps());
  expect(outcome.exitCode).toBe(2);
});

test.each([
  ['an empty snapshot digest', { snapshotSha256: '' }],
  ['a digest that is not hex', { snapshotSha256: 'zz'.repeat(32) }],
  ['a result keyed by something that is not a link id', { results: { 'not-a-link': 17 } }],
  ['a result keyed by zero', { results: { 0: 17 } }],
])('diff of a file with %s exits 1: it is not a replay', async (_name, over) => {
  const paths = twoFiles(sample(), sample({ ...onC2, ...over }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: replay: ${paths.after} is not a replay:links file`],
  });
});

test('writeFileAtomic leaves no temporary file behind', () => {
  const dir = scratch();
  writeFileAtomic(join(dir, 'f.json'), 'x\n');
  expect([readFileSync(join(dir, 'f.json'), 'utf8'), readdirSync(dir)]).toEqual(['x\n', ['f.json']]);
});

test('writeFileAtomic does not touch a file already at <path>.tmp (it may be the snapshot)', () => {
  const dir = scratch();
  writeFileSync(join(dir, 'f.json.tmp'), 'snapshot');
  writeFileAtomic(join(dir, 'f.json'), 'x\n');
  expect([readFileSync(join(dir, 'f.json.tmp'), 'utf8'), readdirSync(dir).sort()]).toEqual(['snapshot', ['f.json', 'f.json.tmp']]);
});

test('links on a dirty tree still writes the file and warns on stderr', async () => {
  const out = join(scratch(), 'replay.json');
  const outcome = await runCli(['links', '--snapshot', 's.db', '--out', out], deps({
    replay: async () => sample({ codeRevision: { commit: C1, dirty: true } }),
  }));
  expect([outcome.exitCode, outcome.stderr, existsSync(out)]).toEqual([0, [DIRTY_WARNING], true]);
});

test('diff of two files from one commit exits 1 with the refusal', async () => {
  const paths = twoFiles(sample(), sample({ results: { 2: 99 } }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null,
    stderr: ['Error: replay: both files were produced by the same commit 1111111'],
  });
});

test('diff of one commit with a dirty file compares, reports dirty and warns', async () => {
  const paths = twoFiles(sample(), sample({ codeRevision: { commit: C1, dirty: true }, results: { 2: 99, 10: null, 11: 'drop' } }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 3,
    stdout: `{"before":"1111111","after":"1111111","dirty":true,"snapshotSha256":"${SHA}","compared":3,"changed":1,"onlyInBefore":0,"onlyInAfter":0}`,
    stderr: [DIFF_DIRTY_WARNING, 'changed 2: 17 -> 99'],
  });
});

test('diff against a file without a revision says unknown and warns', async () => {
  const { codeRevision: _omitted, ...old } = sample();
  const paths = twoFiles(old, sample());
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0,
    stdout: `{"before":"unknown","after":"1111111","dirty":false,"snapshotSha256":"${SHA}","compared":3,"changed":0,"onlyInBefore":0,"onlyInAfter":0}`,
    stderr: [NO_REVISION_WARNING],
  });
});

test.each([
  ['a revision that is not an object', 'x'],
  ['a commit that is not 40 hex', { commit: 'abc', dirty: false }],
  ['a dirty flag that is not a boolean', { commit: C1, dirty: 'no' }],
  ['a null revision', null],
])('diff rejects a file with %s as not a replay', async (_name, codeRevision) => {
  const paths = twoFiles(sample(), { ...sample(), ...onC2, codeRevision });
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: replay: ${paths.after} is not a replay:links file`],
  });
});

// ---- replay:issue and replay:issue-diff ----

const issueSample = (over: Partial<IssueReplay> = {}): IssueReplay => ({
  snapshotSha256: SHA,
  snapshotSchemaVersion: 50,
  codeSchemaHead: 50,
  codeRevision: { commit: C1, dirty: false },
  issue: 697,
  probedAt: '2026-12-02T10:00:00.000Z',
  rows: [
    { beerId: 1, verdict: 'unrescued', bid: null, wasMarked: false },
    { beerId: 2, verdict: 'rescued', bid: 202, wasMarked: true },
    { beerId: 3, verdict: 'inconclusive', bid: null, wasMarked: false },
  ],
  counts: { rowsTotal: 4, probed: 3, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 1, marked: 1 },
  maxRows: null,
  stoppedBy: 'budget',
  ...over,
});

const issueArgv = (snapshot: string, out: string, extra: string[] = []) =>
  ['issue', '--snapshot', snapshot, '--issue', '697', '--out', out, ...extra];

test('issue writes the replay file and prints one JSON line of the issue, counts and stop', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => issueSample() }));
  expect(outcome).toEqual({
    exitCode: 0,
    stdout: '{"issue":697,"counts":{"rowsTotal":4,"probed":3,"rescued":1,"unrescued":1,"inconclusive":1,"unreached":1,"marked":1},"stoppedBy":"budget","maxRows":null,"snapshotSchemaVersion":50,"codeSchemaHead":50,"schemaMismatch":false}',
    stderr: [],
  });
  expect(readFileSync(out, 'utf8')).toBe(formatIssueReplay(issueSample()));
});

test('issue hands the replay the snapshot, the issue, the directory of --out and the calls per row', async () => {
  const dir = scratch();
  const seen: unknown[] = [];
  const record = async (run: unknown) => { seen.push(run); return issueSample(); };
  await runCli(issueArgv('the-snap.db', join(dir, 'a.json')), deps({ issueReplay: record }));
  await runCli(issueArgv('the-snap.db', join(dir, 'b.json'), ['--calls-per-row', '3']), deps({ issueReplay: record }));
  expect(seen).toEqual([
    { snapshotPath: 'the-snap.db', workDir: dir, scope: 697, callsPerRow: 8, maxRows: null },
    { snapshotPath: 'the-snap.db', workDir: dir, scope: 697, callsPerRow: 3, maxRows: null },
  ]);
});

test('issue --max-rows reaches the replay and is named in stdout beside the stop', async () => {
  const dir = scratch();
  const seen: unknown[] = [];
  const outcome = await runCli(issueArgv('the-snap.db', join(dir, 'a.json'), ['--max-rows', '2']), deps({
    issueReplay: async (run) => { seen.push(run); return issueSample({ maxRows: 2, stoppedBy: 'max-rows' }); },
  }));
  expect([seen, outcome.stdout]).toEqual([
    [{ snapshotPath: 'the-snap.db', workDir: dir, scope: 697, callsPerRow: 8, maxRows: 2 }],
    '{"issue":697,"counts":{"rowsTotal":4,"probed":3,"rescued":1,"unrescued":1,"inconclusive":1,"unreached":1,"marked":1},"stoppedBy":"max-rows","maxRows":2,"snapshotSchemaVersion":50,"codeSchemaHead":50,"schemaMismatch":false}',
  ]);
});

test('issue on a dirty tree still writes the file and warns on stderr', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({
    issueReplay: async () => issueSample({ codeRevision: { commit: C1, dirty: true } }),
  }));
  expect([outcome.exitCode, outcome.stderr, existsSync(out)]).toEqual([0, [DIRTY_WARNING], true]);
});

// The rows come from the one pin of the table (scripts/data-agent-client/cli.test.ts), not a copy of it.
test.each(Object.entries(REFUSAL_EXIT_CODES) as [ClientRefusal, number][])('issue refused as %s exits %i, prints the refusal and writes no file', async (reason, code) => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => ({ refused: reason }) }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: code, stdout: `{"refused":"${reason}"}`, stderr: [] }, false]);
});

test('issue with a failed canary exits with canary_failed\'s code, says so and writes no file', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => ({ canaryFailed: true }) }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: REFUSAL_EXIT_CODES.canary_failed, stdout: '{"canaryFailed":true}', stderr: [] }, false]);
});

test('issue whose replay throws exits 1 with nothing on stdout and no file', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => { throw new Error('no such table: beers'); } }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: 1, stdout: null, stderr: ['Error: no such table: beers'] }, false]);
});

test('issue without DATA_AGENT_URL is a usage error: exit 2, nothing probed', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: null }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: 2, stdout: null, stderr: [`DATA_AGENT_URL is not set\n${USAGE}`] }, false]);
});

test('issue refuses --out naming the snapshot file', async () => {
  expect(await runCli(issueArgv('snap.db', './snap.db'), deps())).toEqual({
    exitCode: 2, stdout: null, stderr: [`--out must not be the snapshot file\n${USAGE}`],
  });
});

test('issueReplayFromEnv: no DATA_AGENT_URL, no replay and no client', () => {
  const connects: unknown[] = [];
  expect([issueReplayFromEnv({}, (...a) => { connects.push(a); return { search: async () => [] }; }), connects]).toEqual([null, []]);
});

test.each([
  ['an unset token', {}, 'proxy-injected'],
  ['an empty token', { DATA_AGENT_TOKEN: '' }, 'proxy-injected'],
  ['a real token', { DATA_AGENT_TOKEN: 'secret-1' }, 'secret-1'],
])('issueReplayFromEnv connects once with %s', (_name, env, token) => {
  const connects: [string, string][] = [];
  issueReplayFromEnv({ DATA_AGENT_URL: 'https://agent.example', ...env }, (url, t) => { connects.push([url, t]); return { search: async () => [] }; });
  expect(connects).toEqual([['https://agent.example', token]]);
});

test('issueReplayFromEnv feeds the budget the client last reported to the run', async () => {
  const { snapshotPath, dir } = await issueSnapshot();
  // The canary's answer reports 8 searches left: with 8 calls a row, not even one row fits.
  const queries: string[] = [];
  const run = issueReplayFromEnv({ DATA_AGENT_URL: 'https://agent.example' }, (_url, _token, opts) => ({
    search: async (q) => {
      queries.push(q);
      opts?.onBudget?.({ search: 8, adjudicate: 0 });
      return q === CANARY_QUERY ? [{ bid: 4473, beer_name: 'Guinness Draught', brewery_name: 'Guinness', style: null, abv: 4.2, global_rating: 3.6 }] : [];
    },
  }), { codeRevision: { commit: C1, dirty: false }, sleep: async () => {} });
  const replay = await run!({ snapshotPath, workDir: dir, scope: 697, callsPerRow: 8, maxRows: null }) as IssueReplay;
  expect([replay.counts, replay.stoppedBy, queries]).toEqual([
    { rowsTotal: 1, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 1, marked: 0 },
    'budget',
    [CANARY_QUERY, CANARY_QUERY],
  ]);
});

async function issueSnapshot(): Promise<{ snapshotPath: string; dir: string }> {
  const db = openDb(':memory:');
  migrate(db);
  const beerId = seedBeer(db, {
    untappd_id: null, name: 'Atak Chmielu', brewery: 'Pinta', style: null, abv: 6.1, rating_global: null,
    normalized_name: 'atak chmielu', normalized_brewery: 'pinta',
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery: 'Pinta', name: 'Atak Chmielu', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-11-30T08:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'matcher_bug', 'note', '2026-11-30T08:01:00Z', 697)).toBe('written');
  const dir = scratch();
  const snapshotPath = join(dir, 'snap.db');
  await buildSnapshot(db, snapshotPath);
  db.close();
  return { snapshotPath, dir };
}

test('issue-diff prints one JSON line: the issue, the revisions, then the paired comparison', async () => {
  const paths = twoFiles(
    issueSample(),
    issueSample({ ...onC2, probedAt: '2026-12-02T13:00:00.000Z', rows: [
      { beerId: 1, verdict: 'rescued', bid: 101, wasMarked: false },
      { beerId: 2, verdict: 'unrescued', bid: null, wasMarked: true },
      { beerId: 4, verdict: 'rescued', bid: 404, wasMarked: false },
    ] }),
  );
  expect(await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0,
    stdout: `{"issue":697,"before":"1111111","after":"2222222","dirty":false,"snapshotSha256":"${SHA}","maxRowsBefore":null,"maxRowsAfter":null,"probedAtBefore":"2026-12-02T10:00:00.000Z","probedAtAfter":"2026-12-02T13:00:00.000Z","paired":2,"rescuedBefore":1,"rescuedAfter":1,"newlyRescued":[1],"lostRescue":[2],"rescueMoved":[],"rescuedAfterInconclusive":[],"inconclusiveAfterRescued":[],"notPaired":2,"inconclusive":{"before":0,"after":0}}`,
    stderr: [],
  });
});

const MAX_ROWS_WARNING = (a: string, b: string) =>
  `replay: the two runs used different --max-rows (${a} vs ${b}) — only rows probed by both are compared`;

test.each([
  ['5 against 3', 5, 3, MAX_ROWS_WARNING('5', '3')],
  ['none against 3', null, 3, MAX_ROWS_WARNING('none', '3')],
  ['3 against none', 3, null, MAX_ROWS_WARNING('3', 'none')],
])('issue-diff of runs limited to %s warns, exits 0 and names both limits in stdout', async (_name, before, after, warning) => {
  const paths = twoFiles(issueSample({ maxRows: before }), issueSample({ ...onC2, maxRows: after }));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  const out = JSON.parse(outcome.stdout!);
  expect([outcome.exitCode, outcome.stderr, out.maxRowsBefore, out.maxRowsAfter]).toEqual([0, [warning], before, after]);
});

test.each([[null], [4]])('issue-diff of two runs with the same limit %j does not warn', async (limit) => {
  const paths = twoFiles(issueSample({ maxRows: limit }), issueSample({ ...onC2, maxRows: limit }));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  expect([outcome.exitCode, outcome.stderr]).toEqual([0, []]);
});

test('issue-diff of a file from before --max-rows against a limited one reads the old one as none', async () => {
  const { maxRows: _omitted, ...old } = issueSample();
  const paths = twoFiles(old, issueSample({ ...onC2, maxRows: 3 }));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  expect([outcome.exitCode, outcome.stderr, JSON.parse(outcome.stdout!).maxRowsBefore]).toEqual([0, [MAX_ROWS_WARNING('none', '3')], null]);
});

const SKEW_WARNING = 'replay: the two runs are more than 6 hours apart — live search answers may have changed between them';

test.each([
  ['exactly 6 hours apart: no warning', '2026-12-02T16:00:00.000Z', []],
  ['6 hours and 1 ms apart: one warning', '2026-12-02T16:00:00.001Z', [SKEW_WARNING]],
  ['6 hours and 1 ms apart, the after run first: one warning', '2026-12-02T03:59:59.999Z', [SKEW_WARNING]],
])('issue-diff of two runs %s', async (_name, probedAtAfter, stderr) => {
  const paths = twoFiles(issueSample(), issueSample({ ...onC2, probedAt: probedAtAfter }));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  expect([outcome.exitCode, JSON.parse(outcome.stdout!).probedAtAfter, outcome.stderr]).toEqual([0, probedAtAfter, stderr]);
});

test('issue-diff that paired nothing says so on stderr and still exits 0', async () => {
  const paths = twoFiles(issueSample({ rows: [], counts: { rowsTotal: 4, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 4, marked: 1 } }), issueSample(onC2));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  expect([outcome.exitCode, outcome.stderr]).toEqual([0, ['replay: nothing was paired — this result proves nothing']]);
});

test('issue-diff with a dirty file and a file without a revision warns about both', async () => {
  const { codeRevision: _omitted, ...old } = issueSample();
  const paths = twoFiles(old, issueSample({ codeRevision: { commit: C1, dirty: true } }));
  const outcome = await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps());
  expect([outcome.exitCode, JSON.parse(outcome.stdout!).before, JSON.parse(outcome.stdout!).dirty, outcome.stderr])
    .toEqual([0, 'unknown', true, [NO_REVISION_WARNING, DIFF_DIRTY_WARNING]]);
});

test.each([
  ['different snapshots', { snapshotSha256: 'cd'.repeat(32) }, 'replay: the two files come from different snapshots'],
  ['different issues', { issue: 698, ...onC2 }, 'replay: the two files are about different issues'],
  ['one commit', {}, 'replay: both files were produced by the same commit 1111111'],
])('issue-diff of %s exits 1 with the refusal', async (_name, over, text) => {
  const paths = twoFiles(issueSample(), issueSample(over));
  expect(await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: ${text}`],
  });
});

test('issue-diff of a replay:links file exits 1: it is not an issue replay', async () => {
  const paths = twoFiles(issueSample(), sample(onC2));
  expect(await runCli(['issue-diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 1, stdout: null, stderr: [`Error: replay: ${paths.after} is not a replay:issue file`],
  });
});

test.each([
  ['a budget stop before the first row', 'budget'],
  ['a refusal during the first row', 'refused'],
] as const)('issue after %s writes the file, exits 0 and says it proves nothing', async (_name, stoppedBy) => {
  const out = join(scratch(), 'issue.json');
  const empty = issueSample({ rows: [], counts: { rowsTotal: 4, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 4, marked: 1 }, stoppedBy });
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => empty }));
  expect([outcome.exitCode, outcome.stderr, readFileSync(out, 'utf8')])
    .toEqual([0, ['replay: no row was probed — this result proves nothing'], formatIssueReplay(empty)]);
});

test('issue of an issue with no probe-able rows: no search at all, the honest zero is written, it proves nothing', async () => {
  const { snapshotPath, dir } = await issueSnapshot();
  const queries: string[] = [];
  const out = join(dir, 'issue.json');
  const issueReplay = issueReplayFromEnv({ DATA_AGENT_URL: 'https://agent.example' }, () => ({
    search: async (q) => { queries.push(q); return []; },
  }), { codeRevision: { commit: C1, dirty: false }, sleep: async () => {}, now: () => new Date('2026-12-02T10:00:00.000Z') });
  const outcome = await runCli(['issue', '--snapshot', snapshotPath, '--issue', '999', '--out', out], deps({ issueReplay }));
  const file = JSON.parse(readFileSync(out, 'utf8')) as IssueReplay;
  expect({ exitCode: outcome.exitCode, stderr: outcome.stderr, rows: file.rows, counts: file.counts, stoppedBy: file.stoppedBy, queries }).toEqual({
    exitCode: 0, stderr: ['replay: no row was probed — this result proves nothing'], rows: [],
    counts: { rowsTotal: 0, probed: 0, rescued: 0, unrescued: 0, inconclusive: 0, unreached: 0, marked: 0 },
    stoppedBy: null, queries: [],
  });
});

test('issue refused with the client\'s unknown reason exits with unknown\'s code and prints it', async () => {
  const out = join(scratch(), 'issue.json');
  const outcome = await runCli(issueArgv('s.db', out), deps({ issueReplay: async () => ({ refused: 'unknown' }) }));
  expect([outcome, existsSync(out)]).toEqual([{ exitCode: REFUSAL_EXIT_CODES.unknown, stdout: '{"refused":"unknown"}', stderr: [] }, false]);
});
