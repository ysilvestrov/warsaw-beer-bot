import { diffLinks, type ReplayFile } from './diff';

const C1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const C2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const replay = (results: ReplayFile['results'], over: Partial<ReplayFile> = {}): ReplayFile => ({
  snapshotSha256: 'aa'.repeat(32),
  snapshotSchemaVersion: 40,
  codeSchemaHead: 40,
  codeRevision: { commit: C1, dirty: false },
  counts: { replayed: Object.keys(results).length, pinned: 0, noTapRow: 0, emptyRef: 0 },
  results,
  ...over,
});

const onCommit2 = { codeRevision: { commit: C2, dirty: false } };

test('identical results have no changes', () => {
  const r = replay({ 1: 5, 2: null, 3: 'drop' });
  expect(diffLinks(r, replay({ 1: 5, 2: null, 3: 'drop' }, onCommit2))).toEqual({ compared: 3, changed: [], onlyInBefore: [], onlyInAfter: [] });
});

test('one answer moving from a beer to no match is listed exactly', () => {
  expect(diffLinks(replay({ 1: 5, 2: 7 }), replay({ 1: null, 2: 7 }, onCommit2))).toEqual({
    compared: 2, changed: [{ id: '1', before: 5, after: null }], onlyInBefore: [], onlyInAfter: [],
  });
});

test('a key present on one side only goes to that side\'s list', () => {
  expect(diffLinks(replay({ 1: 5, 2: 7 }), replay({ 2: 7, 3: 'drop' }, onCommit2))).toEqual({
    compared: 1, changed: [], onlyInBefore: ['1'], onlyInAfter: ['3'],
  });
});

test('changes and one-sided keys come in ascending numeric id order', () => {
  const before = replay({ 9: 1, 10: 2, 100: 3, 4: 8 });
  const after = replay({ 9: 'drop', 10: null, 100: 4, 20: 8 }, onCommit2);
  expect(diffLinks(before, after)).toEqual({
    compared: 3,
    changed: [
      { id: '9', before: 1, after: 'drop' },
      { id: '10', before: 2, after: null },
      { id: '100', before: 3, after: 4 },
    ],
    onlyInBefore: ['4'],
    onlyInAfter: ['20'],
  });
});

test('a differing code schema head is not a reason to refuse', () => {
  expect(diffLinks(replay({ 1: 5 }), replay({ 1: 5 }, { codeSchemaHead: 41, ...onCommit2 })))
    .toEqual({ compared: 1, changed: [], onlyInBefore: [], onlyInAfter: [] });
});

test('refuses results from two different snapshots', () => {
  expect(() => diffLinks(replay({ 1: 5 }), replay({ 1: 5 }, { snapshotSha256: 'bb'.repeat(32) })))
    .toThrow(new Error('replay: the two files come from different snapshots'));
});

test('refuses two files produced by the same commit, naming its first seven characters', () => {
  expect(() => diffLinks(replay({ 1: 5 }), replay({ 1: 6 })))
    .toThrow(new Error('replay: both files were produced by the same commit 1111111'));
});

test('the different-snapshots refusal comes before the same-commit one', () => {
  expect(() => diffLinks(replay({ 1: 5 }), replay({ 1: 5 }, { snapshotSha256: 'bb'.repeat(32) })))
    .toThrow(new Error('replay: the two files come from different snapshots'));
});

test.each([
  ['the before file', { codeRevision: { commit: C1, dirty: true } }, {}],
  ['the after file', {}, { codeRevision: { commit: C1, dirty: true } }],
])('same commit is compared when %s is dirty', (_name, overBefore, overAfter) => {
  expect(diffLinks(replay({ 1: 5 }, overBefore), replay({ 1: 6 }, overAfter))).toEqual({
    compared: 1, changed: [{ id: '1', before: 5, after: 6 }], onlyInBefore: [], onlyInAfter: [],
  });
});

test.each([
  ['before', { codeRevision: undefined }, {}],
  ['after', {}, { codeRevision: undefined }],
  ['both', { codeRevision: undefined }, { codeRevision: undefined }],
])('a file without a revision (%s) is compared, with no same-commit check', (_name, overBefore, overAfter) => {
  expect(diffLinks(replay({ 1: 5 }, overBefore), replay({ 1: 5 }, overAfter)))
    .toEqual({ compared: 1, changed: [], onlyInBefore: [], onlyInAfter: [] });
});
