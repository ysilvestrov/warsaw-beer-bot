import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { seedBeer } from '../storage/seed-beer.testing';
import {
  recordEnrichFailure, setEnrichFailureReview, markRescued, markUnlocked, markUnrescued, hasCurrentRescueProof,
} from '../storage/enrich_failures';
import { rearmLookup, recordLookupNotFound } from '../storage/beers';
import { insertLegacyDisposition } from '../storage/legacy-orphan-dispositions';
import { cardAbv, cardText } from '../domain/card-text';
import { inspectOrphanIssue } from './orphan-closeout';

function fixture() {
  const db = openDb(':memory:');
  migrate(db);
  const add = (name: string) => {
    const beerId = seedBeer(db, {
      untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null,
      rating_global: null, normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
    });
    recordEnrichFailure(db, {
      beer_id: beerId, brewery: 'Mad Brew', name, search_url: '', source_url: '',
      outcome: 'not_found', candidates_count: 0, candidates_summary: '',
      at: '2026-09-24T08:00:00Z',
    });
    expect(setEnrichFailureReview(db, beerId, 'parser_bug', 'note', '2026-09-24T08:01:00Z', 697))
      .toBe('written');
    return beerId;
  };
  return { db, add };
}

it('classifies every live row and reports repairs without excusing a blocker', () => {
  const { db, add } = fixture();
  const rescued = add('Resolved card');
  const inactive = add('Unknown card');
  const blocked = add('Still unknown');
  markRescued(db, {
    beerId: rescued, issueNumber: 697, bid: 3615616, brewery: 'Mad Brew', name: 'Resolved card',
    abv: null, lookupCount: 0, lookupAt: null, rearmCount: 0, realFailureCount: 1,
    probedAt: '2026-09-24T09:00:00Z', appliedAt: '2026-09-24T09:01:00Z',
  });
  insertLegacyDisposition(db, {
    beerId: inactive, issueNumber: 697, cardBrewery: 'Mad Brew', cardName: 'Unknown card',
    cardAbv: null, breweryText: cardText('Mad Brew'), nameText: cardText('Unknown card'),
    abvKey: cardAbv(null), failureSourceUrl: '', reason: 'Identity unknown',
    evidenceUrl: 'https://example.com/evidence', operator: 'maintainer',
    inactiveAt: '2026-09-24T09:02:00Z',
  });
  db.prepare(`INSERT INTO legacy_card_repairs (
    orphan_beer_id, issue_number, card_brewery, card_name, card_abv, failure_source_url,
    target_bid, canonical_beer_id, evidence_url, operator, reason, overwrite_abv,
    prior_canonical_abv, final_canonical_abv, applied_at
  ) VALUES (4, 697, 'Mad Brew', 'Repaired card', NULL, '', 42, 5,
    'https://example.com/repair', 'maintainer', 'Known identity', 0, NULL, NULL,
    '2026-09-24T09:03:00Z')`).run();

  expect(inspectOrphanIssue(db, 697)).toMatchObject({
    ready: false,
    rows: [
      { beerId: rescued, state: 'rescued' },
      { beerId: inactive, state: 'inactive' },
      { beerId: blocked, state: 'blocked' },
    ],
    repairs: [{ orphanBeerId: 4, targetBid: 42 }],
  });
  db.prepare('UPDATE enrich_failures SET issue_number = 698 WHERE beer_id = ?').run(blocked);
  expect(inspectOrphanIssue(db, 697).ready).toBe(true);
});

it('refuses a disposition whose exact card no longer matches and a bare retired row', () => {
  const { db, add } = fixture();
  const changed = add('Old card');
  const retired = add('Retired card');
  insertLegacyDisposition(db, {
    beerId: changed, issueNumber: 697, cardBrewery: 'Mad Brew', cardName: 'Old card',
    cardAbv: null, breweryText: cardText('Mad Brew'), nameText: cardText('Old card'),
    abvKey: cardAbv(null), failureSourceUrl: '', reason: 'Identity unknown',
    evidenceUrl: 'https://example.com/evidence', operator: 'maintainer',
    inactiveAt: '2026-09-24T09:02:00Z',
  });
  db.prepare('UPDATE beers SET name = ? WHERE id = ?').run('Different card', changed);
  db.prepare('UPDATE enrich_failures SET retired_at = ? WHERE beer_id = ?')
    .run('2026-09-24T09:03:00Z', retired);
  expect(inspectOrphanIssue(db, 697).rows).toMatchObject([
    { beerId: changed, state: 'blocked' },
    { beerId: retired, state: 'blocked', reason: 'retired without a closeout disposition' },
  ]);
});

it('reports an empty cohort explicitly', () => {
  const { db } = fixture();
  expect(inspectOrphanIssue(db, 697)).toEqual({ issueNumber: 697, rows: [], repairs: [], ready: true });
});

it('accepts an exact inactive decision after an unrescued replay without clearing the marker', () => {
  const { db, add } = fixture();
  const beerId = add('Unknown card');
  db.prepare('UPDATE enrich_failures SET unrescued_at = ? WHERE beer_id = ?')
    .run('2026-09-24T09:00:00Z', beerId);
  insertLegacyDisposition(db, {
    beerId, issueNumber: 697, cardBrewery: 'Mad Brew', cardName: 'Unknown card',
    cardAbv: null, breweryText: cardText('Mad Brew'), nameText: cardText('Unknown card'),
    abvKey: cardAbv(null), failureSourceUrl: '', reason: 'Identity unknown',
    evidenceUrl: 'https://example.com/evidence', operator: 'maintainer',
    inactiveAt: '2026-09-24T09:02:00Z',
  });
  expect(inspectOrphanIssue(db, 697)).toMatchObject({
    ready: true, rows: [{ beerId, state: 'inactive' }],
  });
  expect((db.prepare('SELECT unrescued_at FROM enrich_failures WHERE beer_id = ?')
    .get(beerId) as { unrescued_at: string }).unrescued_at).toBe('2026-09-24T09:00:00Z');
});

it('keeps an unrescued replay without a disposition blocked', () => {
  const { db, add } = fixture();
  const beerId = add('Unknown card');
  db.prepare('UPDATE enrich_failures SET unrescued_at = ? WHERE beer_id = ?')
    .run('2026-09-24T09:00:00Z', beerId);
  expect(inspectOrphanIssue(db, 697)).toMatchObject({
    ready: false,
    rows: [{ beerId, state: 'blocked', reason: 'unrescued replay is not a closeout disposition' }],
  });
});

// Spec 2026-12-26 per-row-unlock, probe П2: the life of a proved row after its lock is lifted.
describe('a row whose free retry is in flight', () => {
  const PENDING = 'free retry after positive replay pending';
  const prove = (db: ReturnType<typeof fixture>['db'], beerId: number, rearmCount: number, probedAt: string) =>
    markRescued(db, {
      beerId, issueNumber: 697, bid: 3615616, brewery: 'Mad Brew', name: 'Row', abv: null,
      lookupCount: 0, lookupAt: null, rearmCount, realFailureCount: 1, probedAt, appliedAt: probedAt,
    });
  function inFlight() {
    const { db, add } = fixture();
    const beerId = add('Row');
    prove(db, beerId, 0, '2026-09-24T09:00:00Z');
    rearmLookup(db, beerId);
    markUnlocked(db, beerId, '2026-09-24T10:00:00Z');
    return { db, beerId, row: () => inspectOrphanIssue(db, 697).rows[0] };
  }
  const fail = (db: ReturnType<typeof fixture>['db'], beerId: number, outcome: 'blocked' | 'not_found') =>
    recordEnrichFailure(db, {
      beer_id: beerId, brewery: 'Mad Brew', name: 'Row', search_url: '', source_url: '', outcome,
      candidates_count: 0, candidates_summary: '', at: '2026-09-24T11:00:00Z',
    });

  it('is rescued, and the issue is ready', () => {
    const { db, beerId } = inFlight();
    expect(inspectOrphanIssue(db, 697)).toEqual({
      issueNumber: 697, rows: [{ beerId, state: 'rescued', reason: PENDING }], repairs: [], ready: true,
    });
  });

  it('stays rescued after a blocked lookup, which learned nothing', () => {
    const { db, beerId, row } = inFlight();
    fail(db, beerId, 'blocked');
    expect(row()).toEqual({ beerId, state: 'rescued', reason: PENDING });
  });

  it('is blocked after a failed retry, and re-triage onto the same issue does not restore the proof', () => {
    const { db, beerId, row } = inFlight();
    recordLookupNotFound(db, beerId, '2026-09-24T11:00:00Z');
    fail(db, beerId, 'not_found');
    expect(row().state).toBe('blocked');
    expect(setEnrichFailureReview(db, beerId, 'parser_bug', 'again', '2026-09-24T12:00:00Z', 697)).toBe('written');
    expect(row()).toEqual({ beerId, state: 'blocked', reason: 'no current positive replay or active disposition' });
    expect(hasCurrentRescueProof(db, beerId, 697)).toBe(false);
  });

  it('stays rescued with a repeated positive replay, which grants no second retry', () => {
    const { db, beerId, row } = inFlight();
    expect(prove(db, beerId, 1, '2026-09-24T10:30:00Z')).toBe(true);
    expect(row()).toEqual({ beerId, state: 'rescued', reason: PENDING });
    expect(hasCurrentRescueProof(db, beerId, 697)).toBe(false);
  });

  it('is blocked after a re-arm that followed a repeated positive replay', () => {
    const { db, beerId, row } = inFlight();
    prove(db, beerId, 1, '2026-09-24T10:30:00Z');
    rearmLookup(db, beerId);
    expect(row()).toEqual({ beerId, state: 'blocked', reason: 'no current positive replay or active disposition' });
  });

  it('is blocked by a newer negative replay', () => {
    const { db, beerId, row } = inFlight();
    markUnrescued(db, beerId, 697, '2026-09-24T10:30:00Z');
    expect(row()).toEqual({ beerId, state: 'blocked', reason: 'unrescued replay is not a closeout disposition' });
  });

  it('is blocked when the card was renamed', () => {
    const { db, beerId, row } = inFlight();
    db.prepare("UPDATE beers SET name = 'Another' WHERE id = ?").run(beerId);
    expect(row().state).toBe('blocked');
  });

  it('is blocked after one more re-arm without a new replay', () => {
    const { db, beerId, row } = inFlight();
    rearmLookup(db, beerId);
    expect(row().state).toBe('blocked');
  });
});
