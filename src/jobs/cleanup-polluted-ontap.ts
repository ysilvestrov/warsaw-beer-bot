import { mergeHadBeerReferences } from '../storage/untappd_had';
import type pino from 'pino';
import type { DB } from '../storage/db';
import { extractBeerName } from '../sources/ontap/identity';
import { matchPrepared, type CatalogBeer } from '../domain/matcher';
import { prepareCatalogChunked } from '../domain/catalog-cache';
import { normalizeName } from '../domain/normalize';
import { bumpCatalogVersion } from '../storage/catalog-version';
import { inactiveLegacyOrphanPredicate } from '../storage/beers';
import { dropExitsOf } from '../storage/orphan_exits';
import { findActiveDispositionForBeer } from '../storage/legacy-orphan-dispositions';

const POLLUTION_RE = /\d+(?:[.,]\d+)?\s*[°%]| — /;
const MERGE_THRESHOLD = 0.9;

interface BeerRow extends CatalogBeer {
  style: string | null;
  normalized_name: string;
  untappd_id: number | null;
}

export interface CleanupResult {
  rewritten: number;
  merged: number;
}

interface MergePlan { kind: 'merge'; pollutedId: number; targetId: number }
interface RewritePlan { kind: 'rewrite'; pollutedId: number; cleaned: string; cleanedNormalized: string }
type Plan = MergePlan | RewritePlan;

export async function cleanupPollutedOntap(db: DB, log: pino.Logger): Promise<CleanupResult> {
  const allOntap = db
    .prepare(
      `SELECT b.id, b.name, b.brewery, b.style, b.abv, b.normalized_name, b.untappd_id
         FROM beers b
        WHERE b.untappd_id IS NULL AND NOT ${inactiveLegacyOrphanPredicate}`,
    )
    .all() as BeerRow[];

  const pollutedIds = new Set<number>();
  const polluted: BeerRow[] = [];
  for (const r of allOntap) {
    if (POLLUTION_RE.test(r.name)) {
      polluted.push(r);
      pollutedIds.add(r.id);
    }
  }

  if (polluted.length === 0) {
    log.info({ polluted: 0 }, 'cleanup-polluted-ontap: catalog clean');
    return { rewritten: 0, merged: 0 };
  }

  const cleanPool = db
    .prepare(`SELECT b.id, b.name, b.brewery, b.style, b.abv FROM beers b
      WHERE NOT ${inactiveLegacyOrphanPredicate}`)
    .all() as CatalogBeer[];
  const pool = cleanPool.filter((c) => !pollutedIds.has(c.id));
  const preparedPool = await prepareCatalogChunked(pool);

  const plans: Plan[] = [];
  for (const p of polluted) {
    const cleaned = extractBeerName(p.name, p.brewery);
    if (!cleaned) continue;
    const cleanedNorm = normalizeName(cleaned);
    if (cleanedNorm === p.normalized_name) continue;

    const match = matchPrepared({ brewery: p.brewery, name: cleaned, abv: p.abv, style: p.style }, preparedPool);
    if (match && match.confidence >= MERGE_THRESHOLD) {
      plans.push({ kind: 'merge', pollutedId: p.id, targetId: match.id });
    } else {
      plans.push({ kind: 'rewrite', pollutedId: p.id, cleaned, cleanedNormalized: cleanedNorm });
    }
  }

  const updateLinks = db.prepare(
    'UPDATE match_links SET untappd_beer_id = ? WHERE untappd_beer_id = ?',
  );
  const updateCheckins = db.prepare(
    'UPDATE checkins SET beer_id = ? WHERE beer_id = ?',
  );
  const deleteBeer = db.prepare('DELETE FROM beers WHERE id = ?');
  const isLinked = db.prepare('SELECT 1 FROM beers WHERE id = ? AND untappd_id IS NOT NULL');
  const rewriteName = db.prepare(
    'UPDATE beers SET name = ?, normalized_name = ? WHERE id = ?',
  );

  let rewritten = 0;
  let merged = 0;
  const tx = db.transaction((items: Plan[]) => {
    for (const plan of items) {
      if (findActiveDispositionForBeer(db, plan.pollutedId)
        || (plan.kind === 'merge' && findActiveDispositionForBeer(db, plan.targetId))) continue;
      if (plan.kind === 'merge') {
        updateLinks.run(plan.targetId, plan.pollutedId);
        updateCheckins.run(plan.targetId, plan.pollutedId);
        mergeHadBeerReferences(db, plan.pollutedId, plan.targetId);
        deleteBeer.run(plan.pollutedId);
        // One orphan merged into another left its issue without a link: not a result of the factory.
        if (!isLinked.get(plan.targetId)) dropExitsOf(db, plan.pollutedId);
        merged++;
      } else {
        rewriteName.run(plan.cleaned, plan.cleanedNormalized, plan.pollutedId);
        rewritten++;
      }
    }
  });
  tx.immediate(plans);
  if (rewritten + merged > 0) bumpCatalogVersion();

  log.info({ rewritten, merged }, 'cleanup-polluted-ontap: pass complete');
  return { rewritten, merged };
}
