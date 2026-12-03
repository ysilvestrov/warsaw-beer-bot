import { diffIssueReplays, parseIssueReplayFile, type IssueReplayFile } from './issue-diff';
import type { IssueReplay } from './issue';

const SHA = 'ab'.repeat(32);
const C1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

type Row = IssueReplay['rows'][number];
// A rescued row gets a bid unless one is given: 1000 + its beer id, so equal ids on both sides mean equal bids.
const row = (beerId: number, verdict: Row['verdict'], wasMarked = false, bid: number | null = verdict === 'rescued' ? 1000 + beerId : null): Row =>
  ({ beerId, verdict, bid, wasMarked });

const sampleIssueReplay = (over: Partial<IssueReplay> = {}): IssueReplay => ({
  snapshotSha256: SHA,
  snapshotSchemaVersion: 50,
  codeSchemaHead: 50,
  codeRevision: { commit: C1, dirty: false },
  issue: 697,
  probedAt: '2026-12-02T10:00:00.000Z',
  rows: [row(1, 'unrescued'), row(2, 'rescued', true), row(3, 'inconclusive')],
  counts: { rowsTotal: 3, probed: 3, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 0, marked: 1 },
  maxRows: null,
  stoppedBy: null,
  ...over,
});
const onC2 = { codeRevision: { commit: C2, dirty: false } };

test('a row rescued only after is newly rescued; one rescued only before lost its rescue', () => {
  const before = sampleIssueReplay({ rows: [row(1, 'unrescued'), row(2, 'rescued'), row(3, 'rescued'), row(4, 'inconclusive')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued'), row(2, 'unrescued'), row(3, 'rescued'), row(4, 'inconclusive')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 4, rescuedBefore: 2, rescuedAfter: 2, newlyRescued: [1], lostRescue: [2], rescueMoved: [], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 0,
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
    newlyRescued: [21], lostRescue: [12], rescueMoved: [],
    rescuedAfterInconclusive: [31], inconclusiveAfterRescued: [13],
    notPaired: 0, inconclusive: { before: 3, after: 3 },
  });
});

test('a row rescued on both sides to different known bids moved its rescue; it still counts as rescued on both', () => {
  const before = sampleIssueReplay({ rows: [row(1, 'rescued', false, 5001), row(2, 'rescued', false, 5002), row(3, 'rescued', false, 5003)] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued', false, 5001), row(2, 'rescued', false, 6002), row(3, 'rescued', false, 6003)] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 3, rescuedBefore: 3, rescuedAfter: 3, newlyRescued: [], lostRescue: [], rescueMoved: [2, 3],
    rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 0, inconclusive: { before: 0, after: 0 },
  });
});

test('a rescued row without a bid on one side (a file from before bids) never counts as moved', () => {
  const { bid: _omitted, ...withoutBid } = row(1, 'rescued', false, 5001);
  const before = { ...sampleIssueReplay({ rows: [] }), rows: [withoutBid] } as IssueReplayFile;
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued', false, 6001)] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 1, rescuedBefore: 1, rescuedAfter: 1, newlyRescued: [], lostRescue: [], rescueMoved: [],
    rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 0, inconclusive: { before: 0, after: 0 },
  });
});

test('only rows probed in both files are compared; the others are counted as not paired', () => {
  // Row 3 was reached only before (the fix run stopped on its budget), row 5 only after.
  const before = sampleIssueReplay({ rows: [row(1, 'unrescued'), row(3, 'rescued')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(1, 'rescued'), row(5, 'rescued')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 1, rescuedBefore: 0, rescuedAfter: 1, newlyRescued: [1], lostRescue: [], rescueMoved: [], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 2,
    inconclusive: { before: 0, after: 0 },
  });
});

test('inconclusive rows are counted per side among paired rows only; lists come out sorted', () => {
  const before = sampleIssueReplay({ rows: [row(9, 'unrescued'), row(4, 'inconclusive'), row(7, 'unrescued'), row(8, 'inconclusive')] });
  const after = sampleIssueReplay({ ...onC2, rows: [row(7, 'rescued'), row(9, 'rescued'), row(4, 'unrescued')] });
  expect(diffIssueReplays(before, after)).toEqual({
    paired: 3, rescuedBefore: 0, rescuedAfter: 2, newlyRescued: [7, 9], lostRescue: [], rescueMoved: [], rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 1,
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

// Three rows, the last one bad, so that `counts.probed` (3) still agrees and the bad row alone is what is refused.
const threeRowsWith = (f: Record<string, unknown>, bad: Record<string, unknown>) =>
  JSON.stringify({ ...f, rows: [row(1, 'unrescued'), row(2, 'rescued'), { beerId: 3, ...bad }] });

const broken: [string, (f: Record<string, unknown>) => string][] = [
  ['not JSON', () => '{'],
  ['a replay:links file', () => JSON.stringify({ snapshotSha256: SHA, snapshotSchemaVersion: 50, codeSchemaHead: 50, counts: { replayed: 0, pinned: 0, noTapRow: 0, emptyRef: 0 }, results: {} })],
  ['an issue that is not a positive integer', (f) => JSON.stringify({ ...f, issue: 0 })],
  ['a verdict already_marked', (f) => threeRowsWith(f, { verdict: 'already_marked', bid: null, wasMarked: true })],
  ['a bid on a row that was not rescued', (f) => threeRowsWith(f, { verdict: 'unrescued', bid: 7, wasMarked: false })],
  ['a bid that is not a positive integer', (f) => threeRowsWith(f, { verdict: 'rescued', bid: 0, wasMarked: false })],
  ['probedAt that is not a time', (f) => JSON.stringify({ ...f, probedAt: 'yesterday' })],
  ['a row without wasMarked', (f) => threeRowsWith(f, { verdict: 'rescued', bid: 9 })],
  ['a beer id twice', (f) => JSON.stringify({ ...f, rows: [row(1, 'rescued'), row(1, 'unrescued'), row(3, 'inconclusive')] })],
  ['a count missing', (f) => JSON.stringify({ ...f, counts: { rowsTotal: 3, probed: 3, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 0 } })],
  ['a probed count that disagrees with the rows', (f) => JSON.stringify({ ...f, counts: { rowsTotal: 3, probed: 2, rescued: 1, unrescued: 1, inconclusive: 1, unreached: 1, marked: 1 } })],
  ['an unknown stoppedBy', (f) => JSON.stringify({ ...f, stoppedBy: 'tired' })],
  ['a maxRows of zero', (f) => JSON.stringify({ ...f, maxRows: 0 })],
  ['a maxRows that is a string', (f) => JSON.stringify({ ...f, maxRows: '5' })],
  ['a maxRows that is fractional', (f) => JSON.stringify({ ...f, maxRows: 1.5 })],
  ['more result rows than maxRows (3 rows, maxRows 2)', (f) => JSON.stringify({ ...f, maxRows: 2 })],
  ['more result rows than maxRows, even when it says it stopped at the limit', (f) => JSON.stringify({ ...f, maxRows: 2, stoppedBy: 'max-rows' })],
  ['stoppedBy max-rows with no maxRows (null)', (f) => JSON.stringify({ ...f, maxRows: null, stoppedBy: 'max-rows' })],
  ['stoppedBy max-rows with no maxRows (field absent)', (f) => {
    const { maxRows: _omitted, ...rest } = f;
    return JSON.stringify({ ...rest, stoppedBy: 'max-rows' });
  }],
  ['a malformed revision', (f) => JSON.stringify({ ...f, codeRevision: { commit: 'abc', dirty: false } })],
  ['probedAt that is not a string', (f) => JSON.stringify({ ...f, probedAt: 7 })],
  ['a snapshot digest that is empty', (f) => JSON.stringify({ ...f, snapshotSha256: '' })],
  ['a snapshot digest in capitals', (f) => JSON.stringify({ ...f, snapshotSha256: 'AB'.repeat(32) })],
];

test('control: the three-row form with a good last row is a replay, so each case below fails on its bad row alone', () => {
  const f = sampleIssueReplay() as unknown as Record<string, unknown>;
  expect(parseIssueReplayFile('x.json', threeRowsWith(f, { verdict: 'inconclusive', bid: null, wasMarked: false })).rows.length).toBe(3);
});

test.each(broken)('parseIssueReplayFile refuses %s', (_name, make) => {
  const text = make(sampleIssueReplay() as unknown as Record<string, unknown>);
  expect(() => parseIssueReplayFile('x.json', text)).toThrow(new Error('replay: x.json is not a replay:issue file'));
});

test('parseIssueReplayFile reads a file from before --max-rows (no maxRows field) as maxRows null', () => {
  const { maxRows: _omitted, ...old } = sampleIssueReplay();
  expect(Object.hasOwn(old, 'maxRows')).toBe(false);
  expect(parseIssueReplayFile('a.json', JSON.stringify(old)).maxRows).toBeNull();
});

test('parseIssueReplayFile reads back a max-rows stop with its limit', () => {
  const file = sampleIssueReplay({ stoppedBy: 'max-rows', maxRows: 3 });
  expect(parseIssueReplayFile('a.json', JSON.stringify(file))).toEqual(file);
});

test('parseIssueReplayFile accepts exactly maxRows result rows (the boundary), stopped or not', () => {
  const file = sampleIssueReplay({ maxRows: 3 });
  expect(parseIssueReplayFile('a.json', JSON.stringify(file))).toEqual(file);
});

test('parseIssueReplayFile accepts a limit above the row count', () => {
  const file = sampleIssueReplay({ maxRows: 4 });
  expect(parseIssueReplayFile('a.json', JSON.stringify(file))).toEqual(file);
});

test('parseIssueReplayFile accepts a file without a revision', () => {
  const { codeRevision: _omitted, ...old } = sampleIssueReplay();
  const parsed: IssueReplayFile = parseIssueReplayFile('a.json', JSON.stringify(old));
  expect(parsed).toEqual(old);
});

test('parseIssueReplayFile accepts rows without bid (a file from before bids)', () => {
  const old = { ...sampleIssueReplay(), rows: [{ beerId: 1, verdict: 'rescued', wasMarked: false }] };
  const old2 = { ...old, counts: { ...old.counts, probed: 1 } };
  expect(parseIssueReplayFile('a.json', JSON.stringify(old2))).toEqual(old2);
});
