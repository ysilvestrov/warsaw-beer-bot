import type { DB } from './db';

/**
 * Rows that left an issue (spec 2026-12-26-factory-outcome-status-design.md). The trigger `orphan_exit`
 * writes them: a linked orphan's failure row is deleted in seven places, and a counter in code would miss
 * the eighth.
 */

/** Different beers whose row left an issue at or after `sinceIso` because the beer got a link. */
export function countLinkedExits(db: DB, sinceIso: string): number {
  // No `beers` row means it was merged into a beer with a link: the one merge that joins two orphans
  // takes its exit back (dropExitsOf).
  return (db.prepare(`
    SELECT COUNT(DISTINCT e.beer_id) AS n FROM orphan_exits e LEFT JOIN beers b ON b.id = e.beer_id
     WHERE e.exited_at >= ? AND (b.id IS NULL OR b.untappd_id IS NOT NULL)`).get(sinceIso) as { n: number }).n;
}

/** For an orphan merged into another orphan: it left the issue without a link. */
export function dropExitsOf(db: DB, beerId: number): void {
  db.prepare('DELETE FROM orphan_exits WHERE beer_id = ?').run(beerId);
}

/** Deletes exits recorded strictly before beforeIso. */
export function pruneOrphanExits(db: DB, beforeIso: string): void {
  db.prepare('DELETE FROM orphan_exits WHERE exited_at < ?').run(beforeIso);
}
