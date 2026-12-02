import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openDb, type DB } from '../../src/storage/db';
import { migrate } from '../../src/storage/schema';
import { listBeerCatalog } from '../../src/jobs/refresh-ontap';
import { prepareCatalogChunked } from '../../src/domain/catalog-cache';
import { matchPrepared } from '../../src/domain/matcher';
import { isOntapEmptyTapRef } from '../../src/sources/ontap/pub';
import { resolveTapIdentity } from '../../src/sources/ontap/identity';
import { findActiveDispositionForBeer } from '../../src/storage/legacy-orphan-dispositions';
import { tapBreweryKey } from '../../src/storage/match_links';
import { readCodeRevision, type CodeRevision } from './revision';

export type LinkAnswer = number | 'drop' | null;

export interface LinksReplay {
  snapshotSha256: string;
  snapshotSchemaVersion: number;
  codeSchemaHead: number;
  /** The commit (and whether tracked files differ from it) of the tree that produced this file. */
  codeRevision: CodeRevision;
  counts: { replayed: number; pinned: number; noTapRow: number; emptyRef: number };
  /** Keyed by `match_links.id`. */
  results: Record<string, LinkAnswer>;
}

interface LinkRow { id: number; ontap_ref: string; brewery_ref: string; reviewed_by_user: number }
interface TapRow { beer_ref: string; brewery_ref: string | null; abv: number | null; style: string | null }

const pairKey = (breweryKey: string, beerRef: string) => JSON.stringify([breweryKey, beerRef]);

/** The migration head of THIS checkout: what `migrate` would bring a fresh database to. */
export function codeSchemaHead(): number {
  const db = openDb(':memory:');
  try {
    migrate(db);
    return (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
  } finally {
    db.close();
  }
}

/** The newest tap row (largest `taps.id`) of every (beer_ref, brewery) pair, in one grouped query. */
function newestTapByPair(db: DB): Map<string, TapRow> {
  const rows = db.prepare(
    `SELECT t.beer_ref, t.brewery_ref, t.abv, t.style
       FROM taps t
       JOIN (SELECT MAX(id) AS id FROM taps GROUP BY beer_ref, coalesce(brewery_ref, '')) newest
         ON newest.id = t.id`,
  ).all() as TapRow[];
  return new Map(rows.map((t) => [pairKey(tapBreweryKey(t.brewery_ref), t.beer_ref), t]));
}

/**
 * The answer this checkout's catalogue matcher gives for one tap, by the same calls, in the same
 * order and with the same argument shapes as the per-tap loop of `refreshOntap`
 * (src/jobs/refresh-ontap.ts: resolveTapIdentity → matchPrepared → findActiveDispositionForBeer).
 *
 * Where production goes on and this does not: on a matcher miss (or an inactive hit) production
 * consults the link's remembered merge (#366, `isRememberedMerge`) and keeps the existing link, or
 * else creates an orphan and links the tap to it. Both answer `null` here. So a `null` means "the
 * catalogue matcher finds nothing for this tap", not "production would leave the tap unlinked".
 * Production consults no `beer_aliases` (merge memory by card) on this path, before or after.
 */
function answerFor(db: DB, tap: TapRow, prepared: Awaited<ReturnType<typeof prepareCatalogChunked>>): LinkAnswer {
  const identity = resolveTapIdentity(tap.brewery_ref, tap.beer_ref);
  if (identity.kind === 'drop') return 'drop';
  const { brewery, name } = identity;
  const m = matchPrepared({ brewery, name, abv: tap.abv, style: tap.style }, prepared);
  if (m && !findActiveDispositionForBeer(db, m.id)) return m.id;
  return null;
}

/**
 * Answers every replayable `match_links` row of a snapshot with this checkout's matcher code.
 * The snapshot is opened read-only and never migrated: it is evidence shared by two code trees.
 */
export async function replayLinks(
  snapshotPath: string,
  opts: { codeRevision?: CodeRevision } = {},
): Promise<LinksReplay> {
  const codeRevision = opts.codeRevision ?? readCodeRevision();
  const snapshotSha256 = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
  const head = codeSchemaHead();
  const db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    const snapshotSchemaVersion = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
    // Catalogue in production's own query and preparation; never touched again, so in-run orphans
    // (`prepared.add` in production) have no counterpart here.
    const prepared = await prepareCatalogChunked(listBeerCatalog(db));
    const taps = newestTapByPair(db);
    const links = db.prepare(
      'SELECT id, ontap_ref, brewery_ref, reviewed_by_user FROM match_links ORDER BY id',
    ).all() as LinkRow[];

    const counts = { replayed: 0, pinned: 0, noTapRow: 0, emptyRef: 0 };
    const results: Record<string, LinkAnswer> = {};
    for (const link of links) {
      // Production short-circuits on a pinned link and keeps it; nothing about it is recomputed.
      if (link.reviewed_by_user) { counts.pinned++; continue; }
      const tap = taps.get(pairKey(link.brewery_ref, link.ontap_ref));
      if (tap === undefined) { counts.noTapRow++; continue; }
      if (isOntapEmptyTapRef(tap.beer_ref)) { counts.emptyRef++; continue; }
      results[String(link.id)] = answerFor(db, tap, prepared);
      counts.replayed++;
    }
    return { snapshotSha256, snapshotSchemaVersion, codeSchemaHead: head, codeRevision, counts, results };
  } finally {
    db.close();
  }
}

/**
 * The file form: fixed field order, fixed indentation, a trailing newline. Integer-like keys of a
 * JS object enumerate in ascending numeric order, so `results` comes out sorted by id; it is
 * rebuilt from a sorted key list anyway so the order does not hinge on how the object was filled.
 */
export function formatLinksReplay(r: LinksReplay): string {
  const results: Record<string, LinkAnswer> = {};
  for (const id of Object.keys(r.results).sort((a, b) => Number(a) - Number(b))) results[id] = r.results[id];
  const ordered: LinksReplay = {
    snapshotSha256: r.snapshotSha256,
    snapshotSchemaVersion: r.snapshotSchemaVersion,
    codeSchemaHead: r.codeSchemaHead,
    codeRevision: { commit: r.codeRevision.commit, dirty: r.codeRevision.dirty },
    counts: { replayed: r.counts.replayed, pinned: r.counts.pinned, noTapRow: r.counts.noTapRow, emptyRef: r.counts.emptyRef },
    results,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
