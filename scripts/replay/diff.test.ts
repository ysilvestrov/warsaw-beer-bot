import { diffLinks } from './diff';
import type { LinksReplay } from './links';

const replay = (results: LinksReplay['results'], over: Partial<LinksReplay> = {}): LinksReplay => ({
  snapshotSha256: 'aa'.repeat(32),
  snapshotSchemaVersion: 40,
  codeSchemaHead: 40,
  counts: { replayed: Object.keys(results).length, pinned: 0, noTapRow: 0, emptyRef: 0 },
  results,
  ...over,
});

test('identical results have no changes', () => {
  const r = replay({ 1: 5, 2: null, 3: 'drop' });
  expect(diffLinks(r, r)).toEqual({ compared: 3, changed: [], onlyInBefore: [], onlyInAfter: [] });
});

test('one answer moving from a beer to no match is listed exactly', () => {
  expect(diffLinks(replay({ 1: 5, 2: 7 }), replay({ 1: null, 2: 7 }))).toEqual({
    compared: 2, changed: [{ id: '1', before: 5, after: null }], onlyInBefore: [], onlyInAfter: [],
  });
});

test('a key present on one side only goes to that side\'s list', () => {
  expect(diffLinks(replay({ 1: 5, 2: 7 }), replay({ 2: 7, 3: 'drop' }))).toEqual({
    compared: 1, changed: [], onlyInBefore: ['1'], onlyInAfter: ['3'],
  });
});

test('changes and one-sided keys come in ascending numeric id order', () => {
  const before = replay({ 9: 1, 10: 2, 100: 3, 4: 8 });
  const after = replay({ 9: 'drop', 10: null, 100: 4, 20: 8 });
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
  expect(diffLinks(replay({ 1: 5 }), replay({ 1: 5 }, { codeSchemaHead: 41 })))
    .toEqual({ compared: 1, changed: [], onlyInBefore: [], onlyInAfter: [] });
});

test('refuses results from two different snapshots', () => {
  expect(() => diffLinks(replay({ 1: 5 }), replay({ 1: 5 }, { snapshotSha256: 'bb'.repeat(32) })))
    .toThrow(new Error('replay: the two files come from different snapshots'));
});
