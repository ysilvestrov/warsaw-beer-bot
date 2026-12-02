import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { main, parseReplayArgs, runCli, writeFileAtomic, type CliDeps } from './cli';
import type { LinksReplay } from './links';

const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s replay:links -- --snapshot <file> --out <file>',
  '  npm run -s replay:diff -- --before <file> --after <file>',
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
])('parses %j', (argv, expected) => {
  expect(parseReplayArgs(argv)).toEqual(expected);
});

test.each([
  ['no command', []],
  ['unknown command', ['apply', '--before', 'a', '--after', 'b']],
  ['an inherited property name as the command', ['constructor']],
  ['links without --out', ['links', '--snapshot', 's.db']],
  ['links with an empty --snapshot', ['links', '--snapshot', '', '--out', 'o.json']],
  ['a flag without a value', ['links', '--snapshot', 's.db', '--out']],
  ['an unknown flag', ['diff', '--before', 'a', '--after', 'b', '--force', '1']],
  ['a flag of the other command', ['diff', '--before', 'a', '--out', 'b']],
  ['a repeated flag', ['diff', '--before', 'a', '--before', 'b']],
  ['a positional argument', ['diff', 'a', 'b']],
])('refuses %s with the usage text', (_name, argv) => {
  expect(parseReplayArgs(argv)).toEqual({ command: 'usage', reason: USAGE });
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
    stdout: '{"before":"1111111","after":"2222222","dirty":false,"compared":0,"changed":0,"onlyInBefore":0,"onlyInAfter":0}',
    stderr: ['replay: nothing was compared — 0 replayable links; this result proves nothing'],
  });
});

test('usage exits 2 with nothing on stdout', async () => {
  expect(await runCli(['links'], deps())).toEqual({ exitCode: 2, stdout: null, stderr: [USAGE] });
});

test('diff of two equal files exits 0', async () => {
  const paths = twoFiles(sample(), sample({ codeSchemaHead: 41, ...onC2 }));
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0, stdout: '{"before":"1111111","after":"2222222","dirty":false,"compared":3,"changed":0,"onlyInBefore":0,"onlyInAfter":0}', stderr: [],
  });
});

test('diff with changes exits 3 and lists each change on stderr in id order', async () => {
  const paths = twoFiles(
    sample({ results: { 2: 17, 10: null, 11: 'drop', 12: 5 } }),
    sample({ results: { 2: null, 10: 4, 11: 'drop', 13: 6 }, ...onC2 }),
  );
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 3,
    stdout: '{"before":"1111111","after":"2222222","dirty":false,"compared":3,"changed":2,"onlyInBefore":1,"onlyInAfter":1}',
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
    out: ['{"before":"1111111","after":"2222222","dirty":false,"compared":3,"changed":1,"onlyInBefore":0,"onlyInAfter":0}'],
    err: ['changed 10: null -> 9'],
  });
});

test('writeFileAtomic leaves no temporary file behind', () => {
  const dir = scratch();
  writeFileAtomic(join(dir, 'f.json'), 'x\n');
  expect([readFileSync(join(dir, 'f.json'), 'utf8'), existsSync(join(dir, 'f.json.tmp'))]).toEqual(['x\n', false]);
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
    stdout: '{"before":"1111111","after":"1111111","dirty":true,"compared":3,"changed":1,"onlyInBefore":0,"onlyInAfter":0}',
    stderr: [DIFF_DIRTY_WARNING, 'changed 2: 17 -> 99'],
  });
});

test('diff against a file without a revision says unknown and warns', async () => {
  const { codeRevision: _omitted, ...old } = sample();
  const paths = twoFiles(old, sample());
  expect(await runCli(['diff', '--before', paths.before, '--after', paths.after], deps())).toEqual({
    exitCode: 0,
    stdout: '{"before":"unknown","after":"1111111","dirty":false,"compared":3,"changed":0,"onlyInBefore":0,"onlyInAfter":0}',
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
