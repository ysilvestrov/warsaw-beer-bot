import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { rearmLookup, recordLookupNotFound } from '../storage/beers';
import { seedBeer } from '../storage/seed-beer.testing';
import {
  recordEnrichFailure, setEnrichFailureReview, retireEnrichFailure, markUnrescued, hasCurrentRescueProof,
} from '../storage/enrich_failures';
import { inspectOrphanIssue } from './orphan-closeout';
import {
  parseVerdictFile, applyVerdicts, refuseVerdictFile, isVerdictFileStale, verdictFileAgeMs, formatAge,
  summarizeVerdictFile, STALE_VERDICT_FILE_MS,
} from './adjudicate-apply';
import type { Verdict, VerdictFile } from './adjudicate-issue-rows';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

// An orphan whose triage verdict already names `issue` as its rescuing fix — the shape
// every row applyVerdicts is asked about has. Copied from adjudicate-issue-rows.test.ts
// per this repo's per-file fixture convention: a seed that writes through a guarded API
// must assert the write actually landed, or a silently no-op'd seed makes every
// assertion below true about nothing.
function orphanWithIssue(db: ReturnType<typeof fresh>, beerId: number, issue: number): void {
  const name = `Row ${beerId}`;
  const returnedId = seedBeer(db, {
    untappd_id: null, name, brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: returnedId, brewery: 'Mad Brew', name,
    search_url: '', source_url: '', outcome: 'not_found',
    candidates_count: 3, candidates_summary: '', at: '2026-08-01T00:00:00Z',
  });
  const written = setEnrichFailureReview(db, returnedId, 'matcher_bug', 'note', '2026-08-01T01:00:00Z', issue);
  expect(written).toBe('written');
}

const fileFor = (verdicts: Verdict[]) => ({
  issue: 576, probed_at: '2026-09-02T10:00:00.000Z', verdicts,
});

describe('applyVerdicts', () => {
  it('rejects positive proof after a newer real failure with unchanged beer lookup state', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const file = fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued',
      lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null,
      real_failure_count: 1,
    } as Verdict]);
    recordEnrichFailure(db, {
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', search_url: '', source_url: '',
      outcome: 'not_found', candidates_count: 3, candidates_summary: '',
      at: '2026-09-02T10:01:00Z',
    });
    expect(applyVerdicts(db, file, '2026-09-02T11:00:00Z')).toMatchObject({
      rescuedMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }],
    });
  });

  it('accepts positive proof after a blocked attempt with no new beer observation', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const file = fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued',
      lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null,
      real_failure_count: 1,
    }]);
    recordEnrichFailure(db, {
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', search_url: '', source_url: '',
      outcome: 'blocked', candidates_count: 3, candidates_summary: '',
      at: '2026-09-02T10:01:00Z',
    });
    expect(applyVerdicts(db, file, '2026-09-02T11:00:00Z')).toMatchObject({
      rescuedMarked: 1, skipped: [],
    });
  });

  it('persists a rescued verdict as current proof for its issue and bid', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const rescued = {
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued' as const,
      lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null,
      real_failure_count: 1,
    };
    const report = applyVerdicts(db, fileFor([rescued]), '2026-09-02T11:00:00.000Z');
    expect(report.rescuedMarked).toBe(1);
    const row = db.prepare('SELECT rescued_issue, rescued_bid, rescued_probed_at FROM enrich_failures WHERE beer_id = 1')
      .get();
    expect(row).toEqual({ rescued_issue: 576, rescued_bid: 3615616, rescued_probed_at: '2026-09-02T10:00:00.000Z' });
  });

  it('rejects a positive verdict file without a bid or ABV snapshot', () => {
    const old = fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued',
      lookup_count: 0, lookup_at: null, rearm_count: 0,
    } as never]);
    expect(() => parseVerdictFile(old)).toThrow(/bid|abv/i);
  });

  it('rejects a positive verdict file without the failure generation', () => {
    const old = fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued',
      lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null,
    } as never]);
    expect(() => parseVerdictFile(old)).toThrow(/real_failure_count/);
  });

  // #576 (рев'ю PR #580, P1): чотири перевірки рядка дивляться на brewery/name/untappd_id/
  // issue_number/retired_at — а `rearmLookup` не чіпає жодного з них. Ре-арм, що стався між
  // пробою і застосуванням, був невидимий, і застарілий вердикт тихо скасовував його грант.
  it('skips a row that was re-armed between the probe and the apply', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    // Рядок на момент проби: крон уже раз його шукав і не знайшов.
    recordLookupNotFound(db, 1, '2026-09-02T09:00:00.000Z');
    const probed = db.prepare(
      'SELECT untappd_lookup_at, untappd_lookup_count FROM beers WHERE id = 1',
    ).get() as { untappd_lookup_at: string; untappd_lookup_count: number };
    expect(probed.untappd_lookup_count).toBe(1);

    // ...а після проби оператор його явно ре-армив.
    rearmLookup(db, 1);

    const report = applyVerdicts(db, fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued',
      lookup_count: probed.untappd_lookup_count, lookup_at: probed.untappd_lookup_at, rearm_count: 0
    }]), '2026-09-02T11:00:00.000Z');

    expect(report).toMatchObject({ marked: 0, alreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] });
    const row = db.prepare('SELECT unrescued_at FROM enrich_failures WHERE beer_id = 1')
      .get() as { unrescued_at: string | null };
    expect(row.unrescued_at).toBeNull();
  });

  // #576 (рев'ю PR #580, друга P1): точний сценарій, де лукап-поля НЕ рухаються. Рядок уже
  // мав нулі на момент проби (щойно ре-армлений і ще не перепробуваний), тож наступний ре-арм
  // не змінює в них нічого — і без монотонного `rearm_count` був би невидимий.
  it('skips a re-arm that leaves the already-zero lookup state untouched', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const atProbe = db.prepare(
      'SELECT untappd_lookup_at, untappd_lookup_count, rearm_count FROM beers WHERE id = 1',
    ).get() as { untappd_lookup_at: null; untappd_lookup_count: number; rearm_count: number };
    // Передумова сценарію: лукап-поля вже в нулях, тобто ре-арм їх не зрушить.
    expect(atProbe).toEqual({ untappd_lookup_at: null, untappd_lookup_count: 0, rearm_count: 0 });

    rearmLookup(db, 1);

    const after = db.prepare(
      'SELECT untappd_lookup_at, untappd_lookup_count, rearm_count FROM beers WHERE id = 1',
    ).get() as { untappd_lookup_at: null; untappd_lookup_count: number; rearm_count: number };
    // Ось чому лукап-полів не вистачало: вони після ре-арму буквально ті самі.
    expect(after.untappd_lookup_at).toBe(atProbe.untappd_lookup_at);
    expect(after.untappd_lookup_count).toBe(atProbe.untappd_lookup_count);
    expect(after.rearm_count).toBe(1);

    const report = applyVerdicts(db, fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued',
      lookup_count: atProbe.untappd_lookup_count, lookup_at: atProbe.untappd_lookup_at,
      rearm_count: atProbe.rearm_count,
    }]), '2026-09-02T11:00:00.000Z');

    expect(report).toMatchObject({ marked: 0, alreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] });
    const row = db.prepare('SELECT unrescued_at FROM enrich_failures WHERE beer_id = 1')
      .get() as { unrescued_at: string | null };
    expect(row.unrescued_at).toBeNull();
  });

  // Той самий захист із іншого боку: не тільки явний ре-арм, а й звичайний крон, який устиг
  // зробити свій лукап після нашої проби. Наша проба перестала бути найсвіжішим свідченням.
  it('skips a row the enrich cron looked up after the probe', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    recordLookupNotFound(db, 1, '2026-09-02T10:30:00.000Z');

    const report = applyVerdicts(db, fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued',
      lookup_count: 0, lookup_at: null, rearm_count: 0
    }]), '2026-09-02T11:00:00.000Z');

    expect(report.marked).toBe(0);
    expect(report.skipped).toEqual([{ beer_id: 1, reason: 'lookup_moved' }]);
  });

  // Контроль: незрушений рядок і далі позначається — інакше перевірка вище блокувала б усе.
  it('still marks a row whose lookup state is exactly what was probed', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    recordLookupNotFound(db, 1, '2026-09-02T09:00:00.000Z');
    const probed = db.prepare(
      'SELECT untappd_lookup_at, untappd_lookup_count FROM beers WHERE id = 1',
    ).get() as { untappd_lookup_at: string; untappd_lookup_count: number };

    const report = applyVerdicts(db, fileFor([{
      beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued',
      lookup_count: probed.untappd_lookup_count, lookup_at: probed.untappd_lookup_at, rearm_count: 0
    }]), '2026-09-02T11:00:00.000Z');

    expect(report).toMatchObject({ marked: 1, alreadyMarked: 0, skipped: [] });
  });

  it('marks rescued and unrescued verdicts separately', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    orphanWithIssue(db, 2, 576);
    const report = applyVerdicts(db, fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
      { beer_id: 2, brewery: 'Mad Brew', name: 'Row 2', verdict: 'rescued', lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null, real_failure_count: 1 },
    ]), '2026-09-02T11:00:00.000Z');
    expect(report).toMatchObject({ marked: 1, rescuedMarked: 1, alreadyMarked: 0, skipped: [] });
    const one = db.prepare('SELECT unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = 1')
      .get() as { unrescued_at: string; unrescued_issue: number };
    expect(one).toEqual({ unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576 });
    const two = db.prepare('SELECT unrescued_at FROM enrich_failures WHERE beer_id = 2')
      .get() as { unrescued_at: string | null };
    expect(two.unrescued_at).toBeNull();
  });

  it('skips a row that matched since the probe, and still applies the rest', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    orphanWithIssue(db, 2, 576);
    db.prepare('UPDATE beers SET untappd_id = 999576 WHERE id = 1').run();
    const report = applyVerdicts(db, fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
      { beer_id: 2, brewery: 'Mad Brew', name: 'Row 2', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]), '2026-09-02T11:00:00.000Z');
    expect(report.marked).toBe(1);
    expect(report.skipped).toEqual([{ beer_id: 1, reason: 'not_orphan' }]);
  });

  it('skips a row re-triaged onto another issue — the marker must name the issue that proved it', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    db.prepare('UPDATE enrich_failures SET issue_number = 600 WHERE beer_id = 1').run();
    const report = applyVerdicts(db, fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]), '2026-09-02T11:00:00.000Z');
    expect(report).toMatchObject({ marked: 0, alreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'issue_moved' }] });
  });

  it('skips a row retired since the probe', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    expect(retireEnrichFailure(db, 1, 'resolved', '2026-09-02T10:30:00Z')).toBe(true);
    const report = applyVerdicts(db, fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]), '2026-09-02T11:00:00.000Z');
    expect(report.skipped).toEqual([{ beer_id: 1, reason: 'retired' }]);
  });

  it('skips a row whose probed input no longer matches the stored row', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    db.prepare('UPDATE beers SET name = ? WHERE id = 1').run('a different split');
    const report = applyVerdicts(db, fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]), '2026-09-02T11:00:00.000Z');
    expect(report.skipped).toEqual([{ beer_id: 1, reason: 'input_changed' }]);
  });

  it('rejects a malformed file rather than applying part of it', () => {
    expect(() => parseVerdictFile({ issue: 576 })).toThrow();
    expect(() => parseVerdictFile({ issue: 576, probed_at: 'x', verdicts: [{ beer_id: 1 }] })).toThrow();
    expect(parseVerdictFile(fileFor([]))).toEqual(fileFor([]));
  });

  it('rejects malformed probe time and treats a future probe as invalid even with force', () => {
    expect(() => parseVerdictFile({ ...fileFor([]), probed_at: 'not-a-date' })).toThrow(/probed_at/);
    const future = fileFor([]);
    future.probed_at = '2026-09-03T10:00:00.000Z';
    expect(isVerdictFileStale(future, '2026-09-02T10:00:00.000Z')).toBe(true);
  });

  // #576 minor finding: `missing` is the one SkipReason branch with no coverage — a verdict
  // naming a beer_id that has no row in `enrich_failures`/`beers` at all (e.g. the beer row was
  // deleted between probe and apply).
  it('skips a verdict naming a beer_id with no row at all', () => {
    const db = fresh();
    const report = applyVerdicts(db, fileFor([
      { beer_id: 999999, brewery: 'Nobody', name: 'Nothing', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]), '2026-09-02T11:00:00.000Z');
    expect(report).toMatchObject({ marked: 0, alreadyMarked: 0, skipped: [{ beer_id: 999999, reason: 'missing' }] });
  });

  // #1087: what a probe of row `id` writes, with the marker it saw (`NONE` when it saw none).
  type Seen = { at: string | null; issue: number | null };
  const NONE: Seen = { at: null, issue: null };
  const seenUnrescued = (id: number, marker: Seen): Verdict => ({
    beer_id: id, brewery: 'Mad Brew', name: `Row ${id}`, verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0,
    unrescued_at: marker.at, unrescued_issue: marker.issue,
  });
  const seenRescued = (id: number, marker: Seen): Verdict => ({
    beer_id: id, brewery: 'Mad Brew', name: `Row ${id}`, verdict: 'rescued', lookup_count: 0, lookup_at: null, rearm_count: 0,
    bid: 3615616, abv: null, real_failure_count: 1, unrescued_at: marker.at, unrescued_issue: marker.issue,
  });
  const markerOf = (db: ReturnType<typeof fresh>, id: number) => db.prepare(
    'SELECT unrescued_at, unrescued_issue, rescued_issue FROM enrich_failures WHERE beer_id = ?',
  ).get(id);
  const OLD = { at: '2026-09-01T00:00:00Z', issue: 576 };

  it('rescued over the marker the probe saw: clears it and writes current proof (#485)', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const report = applyVerdicts(db, fileFor([seenRescued(1, OLD)]), '2026-09-02T11:00:00.000Z');
    expect({
      report, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576), ready: inspectOrphanIssue(db, 576).ready,
    }).toEqual({
      report: { marked: 0, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: null, unrescued_issue: null, rescued_issue: 576 },
      proof: true,
      ready: true,
    });
  });

  it('rescued whose probe saw no marker, over a marker set since: lookup_moved, nothing written', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, 576, '2026-09-02T10:30:00.000Z');
    const report = applyVerdicts(db, fileFor([seenRescued(1, NONE)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: '2026-09-02T10:30:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  // Markers are written and cleared as a pair, but a hand-written UPDATE can move one half: the
  // issue alone differing from what the probe saw is a moved marker too.
  it('a marker whose issue alone differs from what the probe saw is lookup_moved', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, 334, OLD.at);
    const report = applyVerdicts(db, fileFor([seenUnrescued(1, OLD)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: OLD.at, unrescued_issue: 334, rescued_issue: null },
    });
  });

  it('unrescued over its own issue\'s marker: counted as already marked, time refreshed to the apply', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const report = applyVerdicts(db, fileFor([seenUnrescued(1, OLD)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 0, alreadyMarked: 1, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  it('unrescued over a foreign issue\'s marker: replaced by this issue\'s, counted as marked', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const FOREIGN = { at: '2026-09-28T15:30:05.643Z', issue: 334 };
    markUnrescued(db, 1, FOREIGN.issue, FOREIGN.at);
    const report = applyVerdicts(db, fileFor([seenUnrescued(1, FOREIGN)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 1, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  // Spec review #1: both probes saw the same marker; the newer negative one is applied first.
  it('an older positive verdict applied after a newer negative one is lookup_moved: no proof', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const negative = applyVerdicts(db, fileFor([seenUnrescued(1, OLD)]), '2026-09-02T11:00:00.000Z');
    const positive = applyVerdicts(db, fileFor([seenRescued(1, OLD)]), '2026-09-02T11:05:00.000Z');
    expect({ negative: negative.alreadyMarked, positive, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      negative: 1,
      positive: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
      proof: false,
    });
  });

  // Cross-review of the PR: a positive verdict clears the marker back to what an older negative
  // probe saw (none), so the marker check alone would let that older file apply again and cancel
  // the newer proof. The negative must not be older than the proof's probe.
  it('an older negative file reapplied after a newer positive one is lookup_moved: the proof stands', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const older = { ...fileFor([seenUnrescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' };
    applyVerdicts(db, older, '2026-09-02T10:10:00.000Z');
    const M = { at: '2026-09-02T10:10:00.000Z', issue: 576 };
    const newer = { ...fileFor([seenRescued(1, M)]), probed_at: '2026-09-02T10:30:00.000Z' };
    const positive = applyVerdicts(db, newer, '2026-09-02T10:40:00.000Z');
    const again = applyVerdicts(db, older, '2026-09-02T10:50:00.000Z');
    expect({ positive: positive.rescuedMarked, again, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      positive: 1,
      again: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: null, unrescued_issue: null, rescued_issue: 576 },
      proof: true,
    });
  });

  it('a negative probed after the proof\'s probe still applies and cancels the proof', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    applyVerdicts(db, { ...fileFor([seenRescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' }, '2026-09-02T10:10:00.000Z');
    const report = applyVerdicts(db, { ...fileFor([seenUnrescued(1, NONE)]), probed_at: '2026-09-02T10:30:00.000Z' }, '2026-09-02T10:40:00.000Z');
    expect({ report, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      report: { marked: 1, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: '2026-09-02T10:40:00.000Z', unrescued_issue: 576, rescued_issue: 576 },
      proof: false,
    });
  });

  it('a negative probed at the very instant of the proof\'s probe is lookup_moved: a tie is not newer', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    applyVerdicts(db, { ...fileFor([seenRescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' }, '2026-09-02T10:10:00.000Z');
    const report = applyVerdicts(db, { ...fileFor([seenUnrescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' }, '2026-09-02T10:20:00.000Z');
    expect(report.skipped).toEqual([{ beer_id: 1, reason: 'lookup_moved' }]);
  });

  // AI review of PR #1090, №1: an older positive file must not move the proof's probe time back,
  // or a negative probed between the two would then pass the ordering check and mask the newer proof.
  it('an older positive file applied after a newer one is lookup_moved: the proof keeps its probe time', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    applyVerdicts(db, { ...fileFor([seenRescued(1, NONE)]), probed_at: '2026-09-02T10:20:00.000Z' }, '2026-09-02T10:30:00.000Z');
    const older = applyVerdicts(db, { ...fileFor([seenRescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' }, '2026-09-02T10:35:00.000Z');
    const between = applyVerdicts(db, { ...fileFor([seenUnrescued(1, NONE)]), probed_at: '2026-09-02T10:10:00.000Z' }, '2026-09-02T10:40:00.000Z');
    expect({
      older: older.skipped, between: between.skipped,
      probedAt: db.prepare('SELECT rescued_probed_at FROM enrich_failures WHERE beer_id = 1').get(),
      proof: hasCurrentRescueProof(db, 1, 576),
    }).toEqual({
      older: [{ beer_id: 1, reason: 'lookup_moved' }],
      between: [{ beer_id: 1, reason: 'lookup_moved' }],
      probedAt: { rescued_probed_at: '2026-09-02T10:20:00.000Z' },
      proof: true,
    });
  });

  // AI review of PR #1090, №5: half a marker (only the issue, from a hand edit) is still the marker
  // the probe saw, and a rescue clears all of it.
  it('rescued over a marker that has only its issue clears the issue too', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    db.prepare('UPDATE enrich_failures SET unrescued_issue = 334 WHERE beer_id = 1').run();
    const report = applyVerdicts(db, fileFor([seenRescued(1, { at: null, issue: 334 })]), '2026-09-02T11:00:00.000Z');
    expect({ rescued: report.rescuedMarked, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      rescued: 1, row: { unrescued_at: null, unrescued_issue: null, rescued_issue: 576 }, proof: true,
    });
  });

  // AI review of PR #1090, №2 (rejected): moving the row away and back clears the marker (#1087), but
  // the trigger clear_rescue_on_retriage clears rescued_issue on the same move, so the masked proof
  // does not come back.
  it('a round trip to another issue and back does not revive a proof a negative verdict masked', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    // The setup must land: a proof, then a newer negative masking it (AI review of PR #1090, round 2, №6).
    const proved = applyVerdicts(db, { ...fileFor([seenRescued(1, NONE)]), probed_at: '2026-09-02T10:00:00.000Z' }, '2026-09-02T10:10:00.000Z');
    const masked = applyVerdicts(db, { ...fileFor([seenUnrescued(1, NONE)]), probed_at: '2026-09-02T10:20:00.000Z' }, '2026-09-02T10:30:00.000Z');
    expect({ proved: proved.rescuedMarked, masked: masked.marked, row: markerOf(db, 1) }).toEqual({
      proved: 1, masked: 1, row: { unrescued_at: '2026-09-02T10:30:00.000Z', unrescued_issue: 576, rescued_issue: 576 },
    });
    expect(setEnrichFailureReview(db, 1, 'matcher_bug', 'away', '2026-09-02T10:40:00Z', 600)).toBe('written');
    expect(setEnrichFailureReview(db, 1, 'matcher_bug', 'back', '2026-09-02T10:50:00Z', 576)).toBe('written');
    expect({ row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      row: { unrescued_at: null, unrescued_issue: null, rescued_issue: null }, proof: false,
    });
  });

  it('applying the same file twice changes nothing the second time', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    orphanWithIssue(db, 2, 576);
    const file = fileFor([seenUnrescued(1, NONE), seenRescued(2, NONE)]);
    applyVerdicts(db, file, '2026-09-02T11:00:00.000Z');
    const after = db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all();
    const second = applyVerdicts(db, file, '2026-09-02T11:05:00.000Z');
    expect({ second, unchanged: db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all() }).toEqual({
      second: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 1, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      unchanged: after,
    });
  });

  it('a file without the marker fields parses, and they read as null', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const old = parseVerdictFile(fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0 },
    ]));
    expect(applyVerdicts(db, old, '2026-09-02T11:00:00.000Z').skipped).toEqual([{ beer_id: 1, reason: 'lookup_moved' }]);
  });

  it.each([
    ['unrescued_issue', 'x', /unrescued_issue/],
    ['unrescued_issue', 1.5, /unrescued_issue/],
    ['unrescued_at', 7, /unrescued_at/],
    ['unrescued_at', 'not-a-date', /unrescued_at/],
  ])('rejects a verdict whose %s is %j', (field, value, message) => {
    const v = { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0, [field]: value };
    expect(() => parseVerdictFile(fileFor([v as Verdict]))).toThrow(message);
  });
});

// Stage 3a: the data-agent's verdict file names the commit that probed it. The field is optional,
// so the runner's files and older releases' files parse as before, and the previous release
// (which does not know the field) applies a new file unchanged.
describe('code_revision in the verdict file', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';

  it.each([
    ['without the field', fileFor([])],
    ['with null', { ...fileFor([]), code_revision: null }],
    ['with a 40-hex commit', { ...fileFor([]), code_revision: SHA }],
  ])('accepts a file %s and returns it unchanged', (_label, file) => {
    expect(parseVerdictFile(file)).toEqual(file);
  });

  it.each([
    ['the word dirty', 'dirty'],
    ['39 hex characters', SHA.slice(0, 39)],
    ['41 hex characters', `${SHA}0`],
    ['upper-case hex', SHA.toUpperCase()],
    ['a number', 1234567],
    ['an empty string', ''],
  ])('rejects %s as code_revision', (_label, codeRevision) => {
    expect(() => parseVerdictFile({ ...fileFor([]), code_revision: codeRevision }))
      .toThrow('verdict file: `code_revision` must be a 40-hex commit or null');
  });

  it.each([
    ['without code_revision', {}],
    ['with code_revision', { code_revision: SHA }],
  ])('a file %s is applied the same: one rescued and one unrescued marker, the same report', (_label, extra) => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    orphanWithIssue(db, 2, 576);
    const file = parseVerdictFile({ ...fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'rescued', lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 3615616, abv: null, real_failure_count: 1 },
      { beer_id: 2, brewery: 'Mad Brew', name: 'Row 2', verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0 },
    ]), ...extra });
    expect(applyVerdicts(db, file, '2026-09-02T11:00:00.000Z')).toEqual({
      marked: 1, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [],
    });
    expect(db.prepare(
      'SELECT beer_id, rescued_issue, rescued_bid, unrescued_at, unrescued_issue FROM enrich_failures ORDER BY beer_id',
    ).all()).toEqual([
      { beer_id: 1, rescued_issue: 576, rescued_bid: 3615616, unrescued_at: null, unrescued_issue: null },
      { beer_id: 2, rescued_issue: null, rescued_bid: null, unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576 },
    ]);
  });
});

describe('verdict-file staleness (#576 I3)', () => {
  const file = fileFor([{ beer_id: 1, brewery: 'x', name: 'y', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0}]);

  it('is not stale immediately after the probe', () => {
    expect(isVerdictFileStale(file, file.probed_at)).toBe(false);
  });

  it('is not stale just under the threshold', () => {
    const now = new Date(Date.parse(file.probed_at) + STALE_VERDICT_FILE_MS - 1000).toISOString();
    expect(isVerdictFileStale(file, now)).toBe(false);
  });

  it('is stale just over the threshold', () => {
    const now = new Date(Date.parse(file.probed_at) + STALE_VERDICT_FILE_MS + 1000).toISOString();
    expect(isVerdictFileStale(file, now)).toBe(true);
  });

  it('computes age in milliseconds', () => {
    const now = new Date(Date.parse(file.probed_at) + 90 * 60 * 1000).toISOString();
    expect(verdictFileAgeMs(file, now)).toBe(90 * 60 * 1000);
  });

  it('formats sub-hour ages in minutes and hour-plus ages in hours', () => {
    expect(formatAge(30 * 60 * 1000)).toBe('30m');
    expect(formatAge(90 * 60 * 1000)).toBe('1.5h');
  });

  it('summarizes issue, probed_at, age, and the verdict tally before any write', () => {
    const f = fileFor([
      { beer_id: 1, brewery: 'x', name: 'y', verdict: 'unrescued', lookup_count: 0, lookup_at: null , rearm_count: 0},
      { beer_id: 2, brewery: 'x', name: 'z', verdict: 'rescued', lookup_count: 0, lookup_at: null, rearm_count: 0, bid: 42, abv: null, real_failure_count: 1 },
      { beer_id: 3, brewery: 'x', name: 'w', verdict: 'inconclusive', lookup_count: 0, lookup_at: null , rearm_count: 0},
      { beer_id: 4, brewery: 'x', name: 'v', verdict: 'already_marked', lookup_count: 0, lookup_at: null , rearm_count: 0},
    ]);
    const now = new Date(Date.parse(f.probed_at) + 30 * 60 * 1000).toISOString();
    expect(summarizeVerdictFile(f, now)).toBe(
      'issue 576, probed_at 2026-09-02T10:00:00.000Z (30m ago), '
      + '4 verdicts: 1 rescued / 1 unrescued / 1 inconclusive / 1 already marked',
    );
  });
});

describe('refuseVerdictFile', () => {
  const OWN = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  const FRESH = '2026-09-02T11:00:00.000Z';
  const NEXT_DAY = '2026-09-03T11:00:00.000Z';
  const base = { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', lookup_count: 0, lookup_at: null, rearm_count: 0 };
  const rescued: Verdict = { ...base, verdict: 'rescued', bid: 3615616, abv: null, real_failure_count: 1 };
  const unrescued: Verdict = { ...base, beer_id: 2, verdict: 'unrescued' };
  const file = (verdicts: Verdict[], code_revision?: string | null): VerdictFile =>
    ({ issue: 576, probed_at: '2026-09-02T10:00:00.000Z', verdicts, code_revision });

  it('accepts rescued verdicts probed by the deployed revision', () => {
    expect(refuseVerdictFile(file([rescued, unrescued], OWN), { nowIso: FRESH, force: false, revision: OWN })).toBeNull();
  });

  it.each([
    ['another revision', OTHER, OWN, false],
    ['another revision, forced', OTHER, OWN, true],
    ['an unknown probe revision', null, OWN, true],
    ['no probe revision', undefined, OWN, true],
    ['an unknown own revision', OWN, null, true],
    ['both unknown', null, null, true],
  ])('refuses a file with one rescued verdict and %s', (_what, probed, revision, force) => {
    expect(refuseVerdictFile(file([unrescued, rescued], probed), { nowIso: FRESH, force, revision }))
      .toMatch(/^refusing: this file has rescued verdicts probed by /);
  });

  it('asks no revision of a file with negative verdicts only', () => {
    expect(refuseVerdictFile(file([unrescued]), { nowIso: FRESH, force: false, revision: null })).toBeNull();
  });

  it('refuses an old file unless forced', () => {
    expect(refuseVerdictFile(file([rescued], OWN), { nowIso: NEXT_DAY, force: false, revision: OWN }))
      .toMatch(/older than the staleness window/);
    expect(refuseVerdictFile(file([rescued], OWN), { nowIso: NEXT_DAY, force: true, revision: OWN })).toBeNull();
  });

  it('refuses a probe time in the future even when forced', () => {
    expect(refuseVerdictFile(file([unrescued]), { nowIso: '2026-09-02T09:00:00.000Z', force: true, revision: null }))
      .toBe('refusing: verdict file probe time is in the future');
  });
});
