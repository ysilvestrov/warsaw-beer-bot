import type { DB } from './db';

/**
 * How alive the orphans of an issue are (docs/issue-severity.md, «Як міряти охоплення сирітського
 * issue»): the same rows and the same two signals a person and the triage-fixer agent count with SQL.
 */

export interface Coverage {
  /** Orphans on the latest snapshot of a pub scraped within three days. */
  onTapNow: number;
  /** Shop rows whose lookup ran within fourteen days: a weak signal. */
  shopSeen14d: number;
}

const DAY_MS = 86_400_000;

/** Every issue's rows that still wait for a link: not retired, not disposed of, not linked. */
export function orphansByIssue(db: DB): Map<number, number[]> {
  const rows = db.prepare(`
    SELECT ef.issue_number AS issue, ef.beer_id AS beerId
      FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
     WHERE ef.issue_number IS NOT NULL AND ef.retired_at IS NULL AND b.untappd_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
         WHERE lod.beer_id = ef.beer_id AND lod.reopened_at IS NULL)
     ORDER BY ef.beer_id`).all() as { issue: number; beerId: number }[];
  const byIssue = new Map<number, number[]>();
  for (const { issue, beerId } of rows) byIssue.set(issue, [...(byIssue.get(issue) ?? []), beerId]);
  return byIssue;
}

export function issueCoverage(db: DB, beerIds: number[], now: Date): Coverage {
  const since = (days: number): string => new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.prepare(`
    WITH latest AS (
      SELECT pub_id, MAX(snapshot_at) AS s FROM tap_snapshots GROUP BY pub_id HAVING MAX(snapshot_at) >= ?),
    live AS (
      SELECT DISTINCT ml.untappd_beer_id AS beer_id FROM taps t
      JOIN tap_snapshots ts ON ts.id = t.snapshot_id
      JOIN latest l ON l.pub_id = ts.pub_id AND l.s = ts.snapshot_at
      JOIN match_links ml ON ml.ontap_ref = t.beer_ref AND ml.brewery_ref = coalesce(t.brewery_ref, ''))
    SELECT COUNT(*) FILTER (WHERE ef.beer_id IN (SELECT beer_id FROM live)) AS onTapNow,
           COUNT(*) FILTER (WHERE ef.source_url <> '' AND ef.last_at >= ?) AS shopSeen14d
      FROM enrich_failures ef WHERE ef.beer_id IN (SELECT value FROM json_each(?))`)
    .get(since(3), since(14), JSON.stringify(beerIds)) as Coverage;
}
