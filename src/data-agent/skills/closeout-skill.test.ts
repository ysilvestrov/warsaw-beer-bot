import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { recordEnrichFailure, setEnrichFailureReview } from '../../storage/enrich_failures';
import { openDb } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { seedBeer } from '../../storage/seed-beer.testing';
import { openReadOnlyDb } from '../db';
import { closeoutSkill } from './closeout-skill';
import { createSkillRegistry } from './registry';

const REV = 'abcdef0123456789abcdef0123456789abcdef01';
const ctx = { log: pino({ level: 'silent' }) };

// A file database seeded through a writable handle, then handed to the skill read-only, as the
// data-agent opens bot.db: a write anywhere in the inspection would throw SQLITE_READONLY.
function readOnlyFixture(seed: (db: ReturnType<typeof openDb>) => void = () => {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-closeout-')), 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  seed(writer);
  writer.close();
  return openReadOnlyDb(path);
}

function addLinkedRow(db: ReturnType<typeof openDb>, name: string, issue: number): number {
  const beerId = seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null,
    rating_global: null, normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery: 'Mad Brew', name, search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-11-30T08:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'parser_bug', 'note', '2026-11-30T08:01:00Z', issue)).toBe('written');
  return beerId;
}

const dispatch = (db: ReturnType<typeof openReadOnlyDb>, request: Record<string, unknown>) =>
  createSkillRegistry([closeoutSkill({ db, codeRevision: REV })]).dispatch({ skill: 'closeout', ...request }, ctx);

const dataPart = (value: unknown) => ({
  kind: 'completed',
  parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
});

test('an issue with no rows reports an empty cohort, ready, as inspectOrphanIssue does', async () => {
  expect(await dispatch(readOnlyFixture(), { issue: 697 }))
    .toEqual(dataPart({ issueNumber: 697, rows: [], repairs: [], ready: true, codeRevision: REV }));
});

test('one blocked row is reported with its exact reason, on a read-only handle', async () => {
  let beerId = 0;
  const db = readOnlyFixture((w) => { beerId = addLinkedRow(w, 'Still unknown', 697); });
  expect(await dispatch(db, { issue: 697 })).toEqual(dataPart({
    issueNumber: 697,
    rows: [{ beerId, state: 'blocked', reason: 'no current positive replay or active disposition' }],
    repairs: [],
    ready: false,
    codeRevision: REV,
  }));
});

test('rows of another issue are not reported', async () => {
  const db = readOnlyFixture((w) => { addLinkedRow(w, 'Still unknown', 698); });
  expect(await dispatch(db, { issue: 697 }))
    .toEqual(dataPart({ issueNumber: 697, rows: [], repairs: [], ready: true, codeRevision: REV }));
});

test.each([
  ['issue zero', { issue: 0 }],
  ['a negative issue', { issue: -3 }],
  ['a fractional issue', { issue: 1.5 }],
  ['an issue given as a string', { issue: '697' }],
  ['no issue', {}],
  ['an extra field', { issue: 697, limit: 1 }],
])('%s is refused as invalid_input', async (_label, request) => {
  expect(await dispatch(readOnlyFixture(), request)).toEqual({ kind: 'refused', reason: 'invalid_input' });
});

test('closeout admits four calls at once', () => {
  expect(closeoutSkill({ db: readOnlyFixture(), codeRevision: REV }).maxConcurrent).toBe(4);
});

test('a service that read no revision answers codeRevision null', async () => {
  const outcome = await createSkillRegistry([closeoutSkill({ db: readOnlyFixture(), codeRevision: null })])
    .dispatch({ skill: 'closeout', issue: 697 }, ctx);
  expect(outcome).toEqual(dataPart({ issueNumber: 697, rows: [], repairs: [], ready: true, codeRevision: null }));
});
