import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VerdictFile } from '../jobs/adjudicate-issue-rows';
import { createVerdictStore } from './verdict-store';

const FILE: VerdictFile = {
  issue: 697,
  probed_at: '2026-12-01T09:00:00.000Z',
  verdicts: [
    { beer_id: 1, brewery: 'Pinta', name: 'Atak Chmielu', lookup_count: 2, lookup_at: '2026-11-30T08:00:00.000Z',
      rearm_count: 0, verdict: 'rescued', bid: 101, abv: 6.1, real_failure_count: 3 },
    { beer_id: 2, brewery: 'Mad Brew', name: 'Still unknown', lookup_count: 0, lookup_at: null,
      rearm_count: 1, verdict: 'unrescued' },
  ],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const stateDir = () => mkdtempSync(join(tmpdir(), 'wbb-verdicts-'));

test('save returns a UUID and load returns an equal file', () => {
  const store = createVerdictStore(stateDir());
  const id = store.save(FILE);
  expect({ uuid: UUID_RE.test(id), loaded: store.load(id) }).toEqual({ uuid: true, loaded: FILE });
});

test('a new store on the same directory reads what an earlier one saved', () => {
  const dir = stateDir();
  const id = createVerdictStore(dir).save(FILE);
  expect(createVerdictStore(dir).load(id)).toEqual(FILE);
});

test('save writes <stateDir>/verdicts/<id>.json and leaves no temp file behind', () => {
  const dir = stateDir();
  const id = createVerdictStore(dir).save(FILE);
  expect(readdirSync(join(dir, 'verdicts'))).toEqual([`${id}.json`]);
});

test('a verdict file is readable by its owner only (mode 0600)', () => {
  const dir = stateDir();
  const id = createVerdictStore(dir).save(FILE);
  expect(statSync(join(dir, 'verdicts', `${id}.json`)).mode & 0o777).toBe(0o600);
});

test('two saves get two different ids', () => {
  const store = createVerdictStore(stateDir());
  const a = store.save(FILE);
  const b = store.save({ ...FILE, issue: 698 });
  expect({ different: a !== b, a: store.load(a)?.issue, b: store.load(b)?.issue })
    .toEqual({ different: true, a: 697, b: 698 });
});

test.each([
  ['an empty id', ''],
  ['a path traversal', '../search-budget'],
  ['a UUID with a suffix', '00000000-0000-4000-8000-000000000000.json'],
  ['an upper-case UUID', '0000000A-0000-4000-8000-000000000000'],
  ['a UUID with a leading slash', '/00000000-0000-4000-8000-000000000000'],
])('%s is not an id and loads as null', (_label, id) => {
  expect(createVerdictStore(stateDir()).load(id)).toBeNull();
});

test('an id that was never issued loads as null, before and after other saves', () => {
  const store = createVerdictStore(stateDir());
  const before = store.load('00000000-0000-4000-8000-000000000000');
  store.save(FILE);
  const after = store.load('00000000-0000-4000-8000-000000000000');
  expect({ before, after }).toEqual({ before: null, after: null });
});

test('the store creates its verdicts directory when it is made, empty', () => {
  const dir = stateDir();
  createVerdictStore(dir);
  expect(readdirSync(join(dir, 'verdicts'))).toEqual([]);
});

test.each([
  ['broken JSON', '{"issue": 697,'],
  ['JSON that is not a verdict file', '{"issue": 697, "probed_at": "2026-12-01T09:00:00.000Z"}'],
  ['a verdict with an unknown kind', JSON.stringify({ ...FILE, verdicts: [{ ...FILE.verdicts[1], verdict: 'maybe' }] })],
])('a stored file holding %s loads as null', (_label, text) => {
  const dir = stateDir();
  const id = '11111111-1111-4111-8111-111111111111';
  mkdirSync(join(dir, 'verdicts'));
  writeFileSync(join(dir, 'verdicts', `${id}.json`), text);
  expect(createVerdictStore(dir).load(id)).toBeNull();
});
