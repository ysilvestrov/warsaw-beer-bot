import type { DB } from './db';
import { REVIEW_CLASSES } from '../domain/review-class';

export interface EnrichFailureRow {
  beer_id: number;
  brewery: string;
  name: string;
  search_url: string;
  source_url: string;
  outcome: 'not_found' | 'blocked';
  candidates_count: number;
  candidates_summary: string;
  at: string; // ISO timestamp of this failure
}

// One row per failing beer. Upsert on beer_id: a repeat failure refreshes the
// diagnostic fields and bumps fail_count. The prior triage classification
// (review_class/review_note/reviewed_at) is preserved on re-fail UNLESS
// candidates_count crosses the 0↔>0 boundary, in which case it is cleared to
// re-open the row for triage. A `blocked` outcome is a separate rule (see the
// guard below): it may CREATE a row but never overwrites an existing one. The
// row is cleared (clearEnrichFailure) when the beer eventually matches, and
// CASCADE-deleted if the beer row is removed.
//
// #421 beat 2: a row carrying `unlocked_at` is spending the free retry granted by its own
// positive replay. Reaching this statement means that retry FAILED, which is the
// evidence that the verdict outlived the fix it named — so the verdict is retired and the
// row rejoins the triage pool with a fresh failure record. `unlocked_at` resets
// unconditionally: the only way a row gets here with it set is that its bet just settled.
// `issue_number` is deliberately kept — it is the residue that says WHICH fix was tested
// and did not cover this row, and the daily audit counts exactly that.
// A row with `decision_id` keeps its verdict through both rules above: the owner gave it in a merged
// `release` decision, and a candidate that came or went is not an answer to it. Only a new verdict
// (setEnrichFailureReview), a remap or a `retry` release clears the column.
// Note the ordering with the blocked guard above: a blocked record returns before this
// statement, so an Untappd outage can never settle a bet it did not test.
export function recordEnrichFailure(db: DB, r: EnrichFailureRow): void {
  // #425: `outcome` records how the last attempt THAT LEARNED SOMETHING ended. A blocked
  // attempt learned nothing about the beer — it is a fact about us (throttled IP, open
  // circuit), so it may CREATE a row for a beer we have never recorded, but it must never
  // overwrite one that already carries a real observation.
  //
  // Two defects close here. (1) The crash: the upsert clears review_class only when
  // candidates_count crosses the 0<->>0 boundary, so on a row already at 0 the verdict
  // survived onto outcome='blocked' and violated migration 24's CHECK — throwing out of
  // enrichOrphans and ending the whole run. (2) The quiet one: listUntriagedFailures
  // excludes blocked rows, so a block window silently dropped untriaged rows out of the
  // triage queue over an outage that had nothing to do with them.
  //
  // The whole function body — the existence check, the branch decision, the narrow UPDATE,
  // and the fall-through upsert — runs inside one transaction, so a write decided on a
  // stale read cannot land. Note the mechanism under WAL: a reader does not block a writer,
  // so a second process CAN insert-and-triage a row in that window; what the transaction
  // buys is that our own later write then aborts (SQLITE_BUSY_SNAPSHOT) instead of silently
  // upserting outcome='blocked' over the verdict it just missed. This process is the
  // only writer today, so the wrapper buys nothing yet, but recordEnrichFailure is also
  // invoked from compiled ops runners against the prod DB (a second process on the same
  // file); wrapping the bare INSERT ... ON CONFLICT costs nothing (better-sqlite3 already
  // runs a single statement in an implicit transaction), so covering it costs nothing extra
  // while making the guarantee hold on every path, not just the one with an explicit read.
  db.transaction(() => {
    if (r.outcome === 'blocked') {
      // Existence is deliberately the whole test, not outcome: a blocked attempt bumps the
      // counter on ANY existing row (not_found or already-blocked) and must never reach the
      // general upsert below, so which outcome the row currently carries doesn't change
      // the decision.
      const existing = db.prepare('SELECT 1 FROM enrich_failures WHERE beer_id = ?').get(r.beer_id);
      if (existing) {
        db.prepare(
          `UPDATE enrich_failures
              SET fail_count = fail_count + 1, last_at = ?
            WHERE beer_id = ?`,
        ).run(r.at, r.beer_id);
        return; // returns from the transaction callback, skipping the upsert below —
                // recordEnrichFailure itself has nothing left to do after this call returns
      }
    }

    db.prepare(
      `INSERT INTO enrich_failures
         (beer_id, brewery, name, search_url, source_url, outcome, candidates_count,
          candidates_summary, fail_count, last_at, real_failure_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(beer_id) DO UPDATE SET
         brewery            = excluded.brewery,
         name               = excluded.name,
         search_url         = excluded.search_url,
         source_url         = CASE WHEN excluded.source_url != '' THEN excluded.source_url
                                   ELSE enrich_failures.source_url END,
         outcome            = excluded.outcome,
         candidates_count   = excluded.candidates_count,
         candidates_summary = excluded.candidates_summary,
         fail_count         = enrich_failures.fail_count + 1,
         real_failure_count = enrich_failures.real_failure_count + 1,
         last_at            = excluded.last_at,
         review_class       = CASE
           WHEN enrich_failures.decision_id IS NULL
            AND ((enrich_failures.candidates_count = 0) <> (excluded.candidates_count = 0)
             OR enrich_failures.unlocked_at IS NOT NULL)
           THEN NULL ELSE enrich_failures.review_class END,
         review_note        = CASE
           WHEN enrich_failures.decision_id IS NULL
            AND ((enrich_failures.candidates_count = 0) <> (excluded.candidates_count = 0)
             OR enrich_failures.unlocked_at IS NOT NULL)
           THEN NULL ELSE enrich_failures.review_note END,
         reviewed_at        = CASE
           WHEN enrich_failures.decision_id IS NULL
            AND ((enrich_failures.candidates_count = 0) <> (excluded.candidates_count = 0)
             OR enrich_failures.unlocked_at IS NOT NULL)
           THEN NULL ELSE enrich_failures.reviewed_at END,
         -- #558 review finding #1: unrescued_at/unrescued_issue name a (verdict, issue)
         -- pair -- "THIS fix, replayed against THIS row, does not rescue it". The pair must
         -- not outlive the verdict it was measured against, so it is nulled in exactly the
         -- arms that already null review_class/review_note/reviewed_at above. Left alone, a
         -- beat-2 re-fail (or an issue-number remap onto a sub-issue) leaves a marker naming
         -- a fix that was never replayed against the row's new verdict/issue -- and once
         -- untappd_lookup_count reaches the backoff ceiling, rearmLookup is the only way out,
         -- which a stale marker then permanently withholds.
         unrescued_at       = CASE
           WHEN (enrich_failures.candidates_count = 0) <> (excluded.candidates_count = 0)
             OR enrich_failures.unlocked_at IS NOT NULL
           THEN NULL ELSE enrich_failures.unrescued_at END,
         unrescued_issue    = CASE
           WHEN (enrich_failures.candidates_count = 0) <> (excluded.candidates_count = 0)
             OR enrich_failures.unlocked_at IS NOT NULL
           THEN NULL ELSE enrich_failures.unrescued_issue END,
         -- #697: a new real failure is newer evidence than the applied positive replay.
         -- A blocked result returned above and does not invalidate it.
         rescued_issue      = NULL,
         unlocked_at        = NULL`,
    ).run(
      r.beer_id, r.brewery, r.name, r.search_url, r.source_url, r.outcome,
      r.candidates_count, r.candidates_summary, r.at, r.outcome === 'blocked' ? 0 : 1,
    );
  })();
}

export function clearEnrichFailure(db: DB, beerId: number): void {
  db.prepare('DELETE FROM enrich_failures WHERE beer_id = ?').run(beerId);
}

// #421: rows held out of the pools by `lockedRowPredicate`, with the issue each is waiting
// on. The predicate itself lives in beers.ts because it is a pool concern; this is its
// read-side twin and the two must agree — a row listed here but not locked there would be
// re-armed for nothing. They cannot share text: the predicate is a fragment that hard-codes
// the `beers` alias `b`, exactly as orphanNotOnTapPredicate does.
//
// `retired_at IS NULL` is not redundant with the class filter: retireEnrichFailure PRESERVES
// review_class on purpose (for audit), so a retired row still looks actionable here. It is
// held out of the pools by the retired clause, not by the lock — unlocking it would stamp
// unlocked_at and reset the backoff for a retry that can never run, silently spending the
// row's one bet and leaving it in-flight forever, since beat 2 needs a failure that never
// comes. 3 such rows exist on prod today.
// Preserve unrescued_issue for audit callers. Unlock now requires positive proof; this
// negative marker is not its gate.
export function listLockedRows(
  db: DB,
): { beer_id: number; issue_number: number; unrescued_issue: number | null }[] {
  return db
    .prepare(
      `SELECT beer_id, issue_number, unrescued_issue FROM enrich_failures ef
        WHERE review_class IN ('matcher_bug', 'parser_bug')
          AND issue_number IS NOT NULL
          AND unlocked_at IS NULL
          AND retired_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
            WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)`,
    )
    .all() as { beer_id: number; issue_number: number; unrescued_issue: number | null }[];
}

// #558: «цей фікс на момент проби рядок не рятує». НЕ термінальний у сенсі retired_at: рядок
// лишається у своєму стані й бекофі; маркер лише виключає чинний позитивний proof, а замок знімає
// тільки він. review_class зберігається
// (клас каже, ЯКИЙ це дефект; маркер — що конкретний вимір до нього не дотягнувся).
// #1087: маркер — останній негативний вимір, тож запис безумовний: він замінює свій маркер
// (новий час) і чужий. Чи можна замінити, вирішує викликач у своїй транзакції — applyVerdicts
// звіряє поточний маркер із тим, який бачила проба. `true`, якщо рядок є.
export function markUnrescued(
  db: DB,
  beerId: number,
  issueNumber: number,
  atIso: string,
): boolean {
  const info = db
    .prepare('UPDATE enrich_failures SET unrescued_at = ?, unrescued_issue = ? WHERE beer_id = ?')
    .run(atIso, issueNumber, beerId);
  return info.changes > 0;
}

// #558: знімається завжди разом із явним ре-армом (див. rearmLookup), бо ре-арм означає
// нове свідчення. Окрема функція, щоб ops-шлях міг зняти маркер без ре-арму.
export function clearUnrescued(db: DB, beerId: number): void {
  db.prepare(
    'UPDATE enrich_failures SET unrescued_at = NULL, unrescued_issue = NULL WHERE beer_id = ?',
  ).run(beerId);
}

export interface RescuedProof {
  beerId: number;
  issueNumber: number;
  bid: number;
  brewery: string;
  name: string;
  abv: number | null;
  lookupCount: number;
  lookupAt: string | null;
  rearmCount: number;
  realFailureCount: number;
  probedAt: string;
  appliedAt: string;
}

// A successful probe is evidence only for the exact issue/input/lookup state it observed.
// The caller checks the live row inside its transaction before invoking this write.
export function markRescued(db: DB, proof: RescuedProof): boolean {
  const current = db.prepare(`SELECT issue_number, unrescued_at, rescued_issue, rescued_bid,
      rescued_brewery, rescued_name, rescued_abv, rescued_lookup_count,
      rescued_lookup_at, rescued_rearm_count, rescued_real_failure_count, rescued_probed_at
    FROM enrich_failures WHERE beer_id = ?`).get(proof.beerId) as {
      issue_number: number | null; unrescued_at: string | null;
      rescued_issue: number | null; rescued_bid: number | null;
      rescued_brewery: string | null; rescued_name: string | null;
      rescued_abv: number | null; rescued_lookup_count: number | null;
      rescued_lookup_at: string | null; rescued_rearm_count: number | null;
      rescued_real_failure_count: number | null; rescued_probed_at: string | null;
    } | undefined;
  if (!current || current.issue_number !== proof.issueNumber || current.unrescued_at !== null) {
    throw new Error(`cannot mark beer ${proof.beerId} rescued for issue ${proof.issueNumber}`);
  }
  if (!Number.isSafeInteger(proof.bid) || proof.bid <= 0) throw new Error('rescued bid must be positive');
  if (current.rescued_issue === proof.issueNumber
    && current.rescued_bid === proof.bid
    && current.rescued_brewery === proof.brewery
    && current.rescued_name === proof.name
    && current.rescued_abv === proof.abv
    && current.rescued_lookup_count === proof.lookupCount
    && current.rescued_lookup_at === proof.lookupAt
    && current.rescued_rearm_count === proof.rearmCount
    && current.rescued_real_failure_count === proof.realFailureCount
    && current.rescued_probed_at === proof.probedAt) return false;
  db.prepare(`UPDATE enrich_failures SET rescued_issue = ?, rescued_at = ?, rescued_bid = ?,
      rescued_brewery = ?, rescued_name = ?, rescued_abv = ?, rescued_lookup_count = ?,
      rescued_lookup_at = ?, rescued_rearm_count = ?, rescued_real_failure_count = ?, rescued_probed_at = ?
    WHERE beer_id = ? AND issue_number = ? AND unrescued_at IS NULL`).run(
    proof.issueNumber, proof.appliedAt, proof.bid, proof.brewery, proof.name, proof.abv,
    proof.lookupCount, proof.lookupAt, proof.rearmCount, proof.realFailureCount, proof.probedAt,
    proof.beerId, proof.issueNumber,
  );
  return true;
}

// The persisted proof is not a seal. Every consumer must check it against live row
// state, including a re-arm that left lookup_count/lookup_at at their existing zeros.
export function hasCurrentRescueProof(db: DB, beerId: number, issueNumber: number): boolean {
  return db.prepare(`SELECT 1 FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
    WHERE ef.beer_id = ? AND ef.issue_number = ? AND ef.rescued_issue = ef.issue_number
      AND ef.rescued_bid > 0 AND ef.rescued_at IS NOT NULL
      AND ef.rescued_probed_at IS NOT NULL AND ef.unrescued_at IS NULL
      AND ef.rescued_brewery IS NOT NULL AND ef.rescued_name IS NOT NULL
      AND ef.rescued_lookup_count IS NOT NULL AND ef.rescued_rearm_count IS NOT NULL
      AND ef.review_class IN ('parser_bug', 'matcher_bug')
      AND ef.retired_at IS NULL AND ef.unlocked_at IS NULL AND b.untappd_id IS NULL
      AND b.brewery IS ef.rescued_brewery AND b.name IS ef.rescued_name
      AND b.abv IS ef.rescued_abv AND b.untappd_lookup_count = ef.rescued_lookup_count
      AND b.untappd_lookup_at IS ef.rescued_lookup_at
      AND b.rearm_count = ef.rescued_rearm_count
      AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
        WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)`)
    .get(beerId, issueNumber) !== undefined;
}

// The row's free retry has been granted and not spent yet: unlocked on this issue's proof, no lookup
// since. hasCurrentRescueProof is false here by design (it gates the grant, so it may not hold twice),
// yet for the closeout the row is still rescued. A proof applied before the
// unlock is one re-arm behind (the unlock's own); one applied in flight has read the current count and
// must match it exactly, or a later explicit re-arm would pass for the unlock's. An empty
// unrescued_at is required because a newer negative replay beats the older proof. A `blocked` lookup
// learned nothing and leaves the state as it is.
export function isRescueInFlight(db: DB, beerId: number, issueNumber: number): boolean {
  return db.prepare(`SELECT 1 FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
    WHERE ef.beer_id = ? AND ef.issue_number = ? AND ef.rescued_issue = ef.issue_number
      AND ef.rescued_bid > 0 AND ef.rescued_at IS NOT NULL
      AND ef.unlocked_at IS NOT NULL AND ef.unrescued_at IS NULL
      AND ef.review_class IN ('parser_bug', 'matcher_bug')
      AND ef.retired_at IS NULL AND b.untappd_id IS NULL
      AND b.brewery IS ef.rescued_brewery AND b.name IS ef.rescued_name
      AND b.abv IS ef.rescued_abv AND b.untappd_lookup_count = 0
      AND b.rearm_count = ef.rescued_rearm_count + (ef.rescued_at <= ef.unlocked_at)
      AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
        WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)`)
    .get(beerId, issueNumber) !== undefined;
}

// #421 beat 1: the row is spending its post-fix free retry. The verdict is deliberately
// KEPT — we still believe it, we are testing it. recordEnrichFailure settles the bet.
export function markUnlocked(db: DB, beerId: number, atIso: string): void {
  db.prepare('UPDATE enrich_failures SET unlocked_at = ? WHERE beer_id = ?').run(atIso, beerId);
}

// #421: the row's triage class, or null when it has never been triaged (or has no failure
// row at all). The pool queries read this column inline; this is for the callers that hold
// only a beer id — enrichOneOrphan's second eligibility gate and /enrich/candidates — and
// need it to pick the backoff schedule (RECURRING_CLASSES).
export function reviewClassOf(db: DB, beerId: number): string | null {
  const row = db
    .prepare('SELECT review_class FROM enrich_failures WHERE beer_id = ?')
    .get(beerId) as { review_class: string | null } | undefined;
  return row ? row.review_class : null;
}

// True when the row is not a beer product at all (merch, glassware, wine, kombucha,
// bundles and mystery boxes). The only class that excludes an orphan from the enrich
// pools: every other verdict is a statement about our current resolving power and can
// be overturned by a shipped fix, so those rows must stay reachable (#377 part B).
export function isNotABeer(db: DB, beerId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM enrich_failures WHERE beer_id = ? AND review_class = 'not_a_beer'`,
      )
      .get(beerId) !== undefined
  );
}

// True when the METERED web fallback (#139) must not spend a request on this beer.
// Wider than isNotABeer: `parser_bug` means the query string itself is garbage, so
// searching the web with the same wrong string cannot help; `not_on_untappd` means a
// probe already established the page does not exist; `unidentifiable` means we cannot
// say WHICH beer is meant, and the paid quota should not be spent on the population
// whose verdicts we trust least — revisit once #349's ambiguity guard lands, since
// that guard is precisely what would make an ambiguous row safe to resolve from the
// web; `retired_at` means a shipped fix already resolved the row. The free Algolia
// retry keeps running for all of these — only the paid path is tightened (#351).
export function isWebFallbackBlocked(db: DB, beerId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 WHERE EXISTS (
           SELECT 1 FROM legacy_orphan_dispositions
           WHERE beer_id = ? AND reopened_at IS NULL
         ) OR EXISTS (
           SELECT 1 FROM enrich_failures
           WHERE beer_id = ?
             AND (review_class IN ('not_a_beer', 'unidentifiable', 'parser_bug', 'not_on_untappd')
                  OR retired_at IS NOT NULL)
         )`,
      )
      .get(beerId, beerId) !== undefined
  );
}

// Values must stay in sync with the CHECK on enrich_failures.review_class (migration 24).
// Derived from REVIEW_CLASSES rather than repeated: the two lists silently diverging is
// exactly how `wontfix` ended up meaning two different things.
export type ReviewClass = (typeof REVIEW_CLASSES)[number];

export type SetReviewResult =
  | 'written'
  | 'no_row'
  | 'refused_unaskable'
  | 'refused_unproved_absence';

// The single write site for a triage verdict: the LLM job and the admin route both
// go through here, so a rule added here binds both. Raw bulk SQL does NOT come
// through here — that is why the "no verdict on an unaskable row" rule ALSO exists
// as a table CHECK (migration 24). This function turns that constraint violation
// into a countable refusal instead of an exception.
//
// `evidence.absenceProved` defaults to false so the safe answer is the default one:
// a caller that has not looked cannot accidentally assert absence. The admin route
// deliberately never sets it.
export function setEnrichFailureReview(
  db: DB,
  beerId: number,
  reviewClass: ReviewClass,
  note: string | null,
  atIso: string,
  issueNumber: number | null = null,
  evidence: { absenceProved: boolean } = { absenceProved: false },
): SetReviewResult {
  const existing = db
    .prepare('SELECT outcome FROM enrich_failures WHERE beer_id = ?')
    .get(beerId) as { outcome: string } | undefined;
  if (!existing) return 'no_row';
  if (existing.outcome !== 'not_found') return 'refused_unaskable';
  if (reviewClass === 'not_on_untappd' && !evidence.absenceProved) {
    return 'refused_unproved_absence';
  }

  // #1087: an unrescued marker names a (verdict, issue) pair — moving the row to another issue (or
  // to none) takes the marker with it, as decide-remap and the CLAUDE.md recipe already do. Not a
  // trigger: contract-lint reads an UPDATE in a trigger body as a contract migration.
  const info = db
    .prepare(
      `UPDATE enrich_failures
         SET review_class = ?, review_note = ?, reviewed_at = ?,
             unrescued_at    = CASE WHEN issue_number IS ? THEN unrescued_at    ELSE NULL END,
             unrescued_issue = CASE WHEN issue_number IS ? THEN unrescued_issue ELSE NULL END,
             issue_number = ?, decision_id = NULL
       WHERE beer_id = ?`,
    )
    .run(reviewClass, note, atIso, issueNumber, issueNumber, issueNumber, beerId);
  return info.changes > 0 ? 'written' : 'no_row';
}

// Rows attached to an issue AFTER a given instant — the saturation signal (#408).
// It counts post-creation rows on purpose: #405 was created carrying 15 enumerated
// rows, which is exactly the proposed threshold, so counting lifetime rows would
// reject the very shape (a narrow issue born from a split) that the guard exists to
// encourage.
export function countRowsForIssue(db: DB, issueNumber: number, sinceIso: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM enrich_failures ef
        WHERE issue_number = ? AND reviewed_at > ?
          AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
            WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)`,
    )
    .get(issueNumber, sinceIso) as { n: number };
  return row.n;
}

// Terminal state for a classified failure whose underlying problem is resolved
// (the responsible fix has shipped). Sets retired_at and appends `note` to
// review_note, preserving the original review_class for audit. When there is no
// prior note the note stands alone (no leading ` | ` separator). Idempotent:
// only rows not already retired are touched (WHERE retired_at IS NULL), so
// re-runs neither re-append the note nor overwrite the timestamp. Returns false
// when no eligible row exists (missing, or already retired).
export function retireEnrichFailure(
  db: DB,
  beerId: number,
  note: string,
  atIso: string,
): boolean {
  const info = db
    .prepare(
      `UPDATE enrich_failures
         SET retired_at  = ?,
             review_note = CASE
               WHEN review_note IS NULL OR review_note = '' THEN ?
               ELSE review_note || ' | ' || ?
             END
       WHERE beer_id = ? AND retired_at IS NULL`,
    )
    .run(atIso, note, note, beerId);
  return info.changes > 0;
}

export interface UntriagedFailure {
  beer_id: number;
  brewery: string;
  name: string;
  search_url: string;
  source_url: string;
  candidates_count: number;
  candidates_summary: string;
  fail_count: number;
  last_at: string;
  // From the beer row, not the failure row: the triage prompt needs the shop's own
  // ABV/style to check a candidate against instead of guessing.
  abv: number | null;
  style: string | null;
}

// Newest untriaged not_found failures for the daily triage job. `blocked` rows
// are proxy/ban trouble, not matching trouble, and are excluded. Newest-first so
// fresh signal is triaged before the stale backlog.
export function listUntriagedFailures(db: DB, limit: number): UntriagedFailure[] {
  return db
    .prepare(
      `SELECT ef.beer_id, ef.brewery, ef.name, ef.search_url, ef.source_url,
              ef.candidates_count, ef.candidates_summary, ef.fail_count, ef.last_at,
              b.abv AS abv, b.style AS style
         FROM enrich_failures ef
         JOIN beers b ON b.id = ef.beer_id
        WHERE ef.review_class IS NULL AND ef.outcome = 'not_found'
          AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
            WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)
        ORDER BY ef.last_at DESC, ef.beer_id DESC
        LIMIT ?`,
    )
    .all(limit) as UntriagedFailure[];
}

export interface OwnerlessRow {
  beer_id: number; brewery: string; name: string;
  review_class: string; review_note: string | null;
}

// #509: rows the triage inbox can group — an actionable class, no owning issue, and a note
// whose prefix a query can key on. The prose-note rows are deliberately excluded: 218 of
// them exist and none can be grouped, so listing them would rebuild the #347 dump in report
// form. They are #508's population, and countOwnerlessRows below still reports their total.
//
// `unverified:%` (#509 fix round 3): the #358 verification gate writes this prefix
// (orphan-triage.ts, stripping a cause whose re-run didn't reproduce the target) — it is
// this pipeline's own daily output, not model free prose, and was wrongly falling into the
// #508 remainder before this. Measured 2026-08-26: the gate stripped 6 of 11 routings that
// day alone.
export function listOwnerlessRows(db: DB): OwnerlessRow[] {
  return db.prepare(
    `SELECT beer_id, brewery, name, review_class, review_note
       FROM enrich_failures ef
      WHERE review_class IN ('matcher_bug', 'parser_bug')
        AND issue_number IS NULL
        AND retired_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
          WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)
        AND (review_note LIKE 'off-scope %' OR review_note LIKE 'no absence evidence:%'
             OR review_note LIKE 'unverified:%')
      ORDER BY beer_id`,
  ).all() as OwnerlessRow[];
}

// Every actionable ownerless row, groupable or not — the header number that says how big
// the pile really is.
export function countOwnerlessRows(db: DB): number {
  const r = db.prepare(
    `SELECT COUNT(*) AS n FROM enrich_failures ef
      WHERE review_class IN ('matcher_bug', 'parser_bug')
        AND issue_number IS NULL AND retired_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
          WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)`,
  ).get() as { n: number };
  return r.n;
}
