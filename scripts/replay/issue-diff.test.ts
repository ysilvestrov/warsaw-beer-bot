import { diffIssueReplays, parseIssueReplayFile, type IssueReplayFile } from './issue-diff';
import type { IssueReplay } from './issue';

const SHA = 'ab'.repeat(32);
const C1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

type Row = IssueReplay['rows'][number];
const row = (beerId: number, verdict: Row['verdict'], wasMarked = false): Row => ({ beerId, verdict, wasMarked });

const sampleIssueReplay = (over: Partial<IssueReplay> = {}): IssueReplay => ({
  snapshotSha256: SHA,
  snapshotSchemaVersion: 50,
  codeSchemaHead: 50,
  codeRevision: { commit: C1, dirty: false },
  issue: 697,
  probedAt: '2026-12-02T10:00:00.000Z',
  rows: [row(1, 'unrescued'), row(2, 'rescued', true), row(3, 'inconclusive')],
  counts: { rowsTotal: 3, probed: 3, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 0, marked: 1 },
  stoppedBy: null,
  ...over,
});
const onC2 = { codeRevision: { commit: C2, dirty: false } };

test('a row rescued only after is newly rescued; one rescued only before lost its rescue', () => {
  const before = sampleIssueReplay({ rows: [row(1, 'unrescued'), row(2, 'rescued'), row(3, 'rescued'), row(4, 'inconclusive')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued'), row(2, 'unrescued'), row(3, 'rescued'), row(4, 'inconclusive')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 4, rescuedBefore: 2, rescuedAfter: 2, newlyRescued: [1], lostRescue: [2], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 0,
    inconclusive: { before: 1, after: 1 },
  });
});

test('every one of the nine before x after transitions lands where it belongs', () => {
  // Row ids name the transition: 1x = before rescued, 2x = before unrescued, 3x = before inconclusive;
  // x1 = after rescued, x2 = after unrescued, x3 = after inconclusive.
  const before = sampleIssueReplay({ rows: [
    row(11, 'rescued'), row(12, 'rescued'), row(13, 'rescued'),
    row(21, 'unrescued'), row(22, 'unrescued'), row(23, 'unrescued'),
    row(31, 'inconclusive'), row(32, 'inconclusive'), row(33, 'inconclusive'),
  ] });
  const after = sampleIssueReplay({ ...onC2, rows: [
    row(11, 'rescued'), row(12, 'unrescued'), row(13, 'inconclusive'),
    row(21, 'rescued'), row(22, 'unrescued'), row(23, 'inconclusive'),
    row(31, 'rescued'), row(32, 'unrescued'), row(33, 'inconclusive'),
  ] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 9, rescuedBefore: 3, rescuedAfter: 3,
    newlyRescued: [21], lostRescue: [12],
    rescuedAfterInconclusive: [31], inconclusiveAfterRescued: [13],
    notPaired: 0, inconclusive: { before: 3, after: 3 },
  });
});

test('only rows probed in both files are compared; the others are counted as not paired', () => {
  // Row 3 was reached only before (the fix run stopped on its budget), row 5 only after.
  const before = sampleIssueReplay({ rows: [row(1, 'unrescued'), row(3, 'rescued')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued'), row(5, 'rescued')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 1, rescuedBefore: 0, rescuedAfter: 1, newlyRescued: [1], lostRescue: [], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 2,
    inconclusive: { before: 0, after: 0 },
  });
});

test('inconclusive rows are counted per side among paired rows only; lists come out sorted', () => {
  const before = sampleIssueReplay({ rows: [row(9, 'unrescued'), row(4, 'inconclusive'), row(7, 'unrescued'), row(8, 'inconclusive')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(7, 'rescued'), row(9, 'rescued'), row(4, 'unrescued')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 3, rescuedBefore: 0, rescuedAfter: 2, newlyRescued: [7, 9], lostRescue: [], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 1,
    inconclusive: { before: 1, after: 0 },
  });
});

test.each([
  ['different snapshots', { snapshotSha256: 'cd'.repeat(32), issue: 698, codeRevision: { commit: C1, dirty: false } },
    'replay: the two files come from different snapshots'],
  ['different issues', { issue: 698, codeRevision: { commit: C1, dirty: false } },
    'replay: the two files are about different issues'],
  ['one clean commit', { codeRevision: { commit: C1, dirty: false } },
    'replay: both files were produced by the same commit 1111111'],
])('refuses %s with the exact text (checked in this order)', (_name, over, text) => {
  expect(() => diffIssueReplays(sampleIssueReplay(), sampleIssueReplay(over))).toThrow(new Error(text));
});

test.each([
  ['the before file is dirty', { commit: C1, dirty: true }, { commit: C1, dirty: false }],
  ['the after file is dirty', { commit: C1, dirty: false }, { commit: C1, dirty: true }],
])('one commit compares when %s', (_name, b, a) => {
  expect(diffIssueReplays(sampleIssueReplay({ codeRevision: b }), sampleIssueReplay({ codeRevision: a })).paired).toBe(3);
});

test('a file without a revision skips the same-commit check', () => {
  const { codeRevision: _omitted, ...old } = sampleIssueReplay();
  expect(diffIssueReplays(old, sampleIssueReplay()).paired).toBe(3);
});

test('parseIssueReplayFile reads back a well-formed file', () => {
  const file = sampleIssueReplay({ stoppedBy: 'refused' });
  expect(parseIssueReplayFile('a.json', JSON.stringify(file))).toEqual(file);
});

const broken: [string, (f: Record<string, unknown>) => string][] = [
  ['not JSON', () => '{'],
  ['a replay:links file', () => JSON.stringify({ snapshotSha256: SHA, snapshotSchemaVersion: 50, codeSchemaHead: 50, counts: { replayed: 0, pinned: 0, noTapRow: 0, emptyRef: 0 }, results: {} })],
  ['an issue that is not a positive integer', (f) => JSON.stringify({ ...f, issue: 0 })],
  ['a verdict already_marked', (f) => JSON.stringify({ ...f, rows: [row(1, 'unrescued'), { beerId: 2, verdict: 'already_marked', wasMarked: true }] })],
  ['a row without wasMarked', (f) => JSON.stringify({ ...f, rows: [{ beerId: 1, verdict: 'rescued' }] })],
  ['a beer id twice', (f) => JSON.stringify({ ...f, rows: [row(1, 'rescued'), row(1, 'unrescued')] })],
  ['a count missing', (f) => JSON.stringify({ ...f, counts: { rowsTotal: 3, probed: 3, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 0 } })],
  ['a probed count that disagrees with the rows', (f) => JSON.stringify({ ...f, counts: { rowsTotal: 3, probed: 2, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 1, marked: 1 } })],
  ['an unknown stoppedBy', (f) => JSON.stringify({ ...f, stoppedBy: 'tired' })],
  ['a malformed revision', (f) => JSON.stringify({ ...f, codeRevision: { commit: 'abc', dirty: false } })],
  ['probedAt that is not a string', (f) => JSON.stringify({ ...f, probedAt: 7 })],
];

test.each(broken)('parseIssueReplayFile refuses %s', (_name, make) => {
  const text = make(sampleIssueReplay() as unknown as Record<string, unknown>);
  expect(() => parseIssueReplayFile('x.json', text)).toThrow(new Error('replay: x.json is not a replay:issue file'));
});

test('parseIssueReplayFile accepts a file without a revision', () => {
  const { codeRevision: _omitted, ...old } = sampleIssueReplay();
  const parsed: IssueReplayFile = parseIssueReplayFile('a.json', JSON.stringify(old));
  expect(parsed).toEqual(old);
});
