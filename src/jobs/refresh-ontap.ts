import type pino from 'pino';
import type { DB } from '../storage/db';
import type { Http } from '../sources/http';
import type { Geocoder } from '../sources/geocoder';
import { parseOntapCityIndex, type IndexPub } from '../sources/ontap/index';
import { CITIES, type City } from '../domain/cities';
import { ontapTapExclusion } from '../domain/drink-boundary';
import { isOntapEmptyTapRef, parsePubPage } from '../sources/ontap/pub';
import { resolveTapIdentity } from '../sources/ontap/identity';
import { upsertPub } from '../storage/pubs';
import { createSnapshot, insertTaps } from '../storage/snapshots';
import { upsertMatch, getMatch, type MatchRow } from '../storage/match_links';
import { ensureOrphan, getBeer, inactiveLegacyOrphanPredicate } from '../storage/beers';
import { findActiveDispositionForBeer } from '../storage/legacy-orphan-dispositions';
import { matchPrepared, prepareBeer, type CatalogBeer, type PreparedCatalog } from '../domain/matcher';
import { prepareCatalogChunked } from '../domain/catalog-cache';
import { normalizeBrewery, normalizeName } from '../domain/normalize';
import { noopProgress, type ProgressFn } from './progress';
import { enrichOneOrphan } from './untappd-enrich';
import { noopBreaker, type CircuitBreaker } from '../domain/untappd-circuit';
import type { BeerSearch } from '../sources/untappd/search';

interface Deps {
  db: DB;
  log: pino.Logger;
  http: Http;
  search: BeerSearch;
  geocoder: Geocoder;
  onProgress?: ProgressFn;
  lookupEnabled?: boolean;     // default true
  lookupSleepMs?: number;       // default 500
  now?: () => Date;             // for tests
  pubSlugs?: Set<string>;       // when set, refresh only these pubs (scoped /refresh)
  cities?: readonly City[];     // default CITIES
  inlineEnrichBudget?: number;  // default 20 — total inline Untappd enriches per run
  breaker?: CircuitBreaker;     // default noopBreaker
  prepareCatalog?: (rows: CatalogBeer[]) => Promise<PreparedCatalog>;  // default: prepareCatalogChunked
}

export async function refreshOntap(deps: Deps): Promise<void> {
  const {
    db, log, http, search, geocoder,
    onProgress = noopProgress,
    lookupEnabled = true,
    lookupSleepMs = 500,
    now = () => new Date(),
    cities = CITIES,
    inlineEnrichBudget = 20,
    breaker = noopBreaker,
    prepareCatalog = prepareCatalogChunked,
  } = deps;

  let enrichBudget = inlineEnrichBudget;
  let inlineEnrichStopped = false;
  let reusedMergedLinks = 0;

  const prepared = await prepareCatalog(listBeerCatalog(db));

  for (const city of cities) {
    let indexPubs: IndexPub[];
    try {
      await onProgress(`🍻 ontap ${city.slug}: парсю індекс…`, { force: true });
      // #1065: the trailing slash is load-bearing — since 2026-12-10 ontap.pl answers
      // `/<slug>` with HTTP 500 and an empty body, while `/<slug>/` serves the index.
      const indexHtml = await http.get(`https://ontap.pl/${city.slug}/`);
      indexPubs = filterIndexBySlugs(parseOntapCityIndex(indexHtml), deps.pubSlugs);
    } catch (e) {
      log.warn({ err: e, city: city.slug }, 'ontap city index failed');
      continue;
    }
    log.info({ city: city.slug, n: indexPubs.length, scoped: deps.pubSlugs != null }, 'ontap index parsed');
    await onProgress(`🍻 ontap ${city.slug}: 0/${indexPubs.length} пабів`, { force: true });

    let i = 0;
    let ok = 0;
    for (const ip of indexPubs) {
      i++;
      try {
        const html = await http.get(`https://${ip.slug}.ontap.pl/`);
        const { pub, taps: parsedTaps } = parsePubPage(html);
        // #306: a discarded tap is invisible downstream (no snapshot row, no catalog row,
        // no orphan, nothing to triage), so every discard is counted by cause and logged
        // once per pub.
        const discarded = { 'non-beer': 0, placeholder: 0, 'empty-name': 0 };
        const taps = parsedTaps.filter((t) => {
          const exclusion = ontapTapExclusion(t);
          if (!exclusion) return true;
          discarded[exclusion]++;
          return false;
        });

        let lat = pub.lat;
        let lon = pub.lon;
        if ((lat == null || lon == null) && pub.address) {
          const g = await geocoder(pub.address);
          if (g) { lat = g.lat; lon = g.lon; }
        }

        const pubId = upsertPub(db, {
          slug: ip.slug,
          name: pub.name || ip.name,
          address: pub.address,
          lat,
          lon,
          city: city.slug,
        });
        const snapshotId = createSnapshot(db, pubId, new Date().toISOString());
        insertTaps(db, snapshotId, taps);

        for (const t of taps) {
          if (isOntapEmptyTapRef(t.beer_ref)) continue;
          // Curated pin: a human fixed this tap's Untappd link (reviewed_by_user = 1).
          // Never recompute it — the tap row is already persisted by insertTaps above,
          // and the pinned target beer stays in the catalog for other taps to match.
          // #632: лінк — пара броварні й назви крана; кран іншої броварні з тією самою назвою його не переписує.
          const link = getMatch(db, t.brewery_ref, t.beer_ref);
          if (link?.reviewed_by_user) continue;
          const identity = resolveTapIdentity(t.brewery_ref, t.beer_ref);
          if (identity.kind === 'drop') {
            discarded[identity.reason]++;
            continue;
          }
          const { brewery, name } = identity;
          const m = matchPrepared({ brewery, name, abv: t.abv, style: t.style }, prepared);
          let beerId: number;
          let isFreshOrphan = false;
          if (m && !findActiveDispositionForBeer(db, m.id)) {
            upsertMatch(db, t.brewery_ref, t.beer_ref, m.id, m.confidence);
            beerId = m.id;
          } else if (isRememberedMerge(db, link)) {
            // #366: a previous enrich already resolved this tap and merged it into the canonical
            // row the link points at. Re-creating the orphan would only get it merged again, at
            // the cost of an Untappd (or metered web-fallback) lookup. The link already points at
            // the right row, so there is nothing to write.
            reusedMergedLinks++;
            continue;
          } else {
            // #617: промах матчера — сирота. ensureOrphan шукає лише серед сиріт: кран іншого
            // вінтажу, якого матчер свідомо не зматчив, не перейменовує злінкований рядок.
            beerId = ensureOrphan(db, {
              name,
              brewery,
              style: t.style,
              abv: t.abv,
              rating_global: t.u_rating,
              normalized_name: normalizeName(name),
              normalized_brewery: normalizeBrewery(brewery),
            });
            upsertMatch(db, t.brewery_ref, t.beer_ref, beerId, 1.0);
            isFreshOrphan = true;
          }

          // Inline Untappd enrichment ONLY for freshly-created orphans, and only
          // while the per-run budget remains — the multi-city seeding burst is
          // otherwise drained by the rate-limited enrich-orphans cron (#146).
          if (
            lookupEnabled &&
            isFreshOrphan &&
            enrichBudget > 0 &&
            !inlineEnrichStopped &&
            breaker.canAttempt(now())
          ) {
            const outcome = await enrichOneOrphan({ db, log, search, now }, beerId);
            if (outcome === 'blocked') {
              breaker.onResult(true, now());
              enrichBudget--;
              if (breaker.state === 'open') inlineEnrichStopped = true;
            } else if (outcome !== 'skipped') {
              breaker.onResult(false, now());
              enrichBudget--;
              if (lookupSleepMs > 0) {
                await new Promise<void>((r) => setTimeout(r, lookupSleepMs));
              }
            }
          }

          // Add the fresh orphan to the in-memory catalog AFTER inline enrich, and only if it
          // still exists: inline enrich may merge+delete it into a canonical row (#278). Adding
          // it pre-enrich would leave a stale (deleted) id in `prepared` that a later pub could
          // exact-match → upsertMatch would then hit a FK violation on the deleted beers.id.
          // Skipping the add when merged mirrors the old per-pub DB reload (a later pub
          // re-orphans + re-merges). Reading the live row also picks up any enrich abv/rating/
          // untappd_id update.
          if (isFreshOrphan) {
            const row = getBeer(db, beerId);
            if (row) prepared.add(prepareBeer({ id: row.id, brewery: row.brewery, name: row.name, abv: row.abv ?? null }));
          }
        }
        if (discarded['non-beer'] + discarded.placeholder + discarded['empty-name'] > 0) {
          log.info({ slug: ip.slug, ...discarded }, 'ontap taps discarded');
        }
        ok++;
      } catch (e) {
        log.warn({ err: e, slug: ip.slug }, 'ontap pub refresh failed');
      }
      await onProgress(`🍻 ontap ${city.slug}: ${i}/${indexPubs.length} — ${ip.slug}`);
    }
    await onProgress(`🍻 ontap ${city.slug}: ✓ ${ok}/${indexPubs.length} пабів`, { force: true });
  }

  if (reusedMergedLinks > 0) {
    log.info({ reused: reusedMergedLinks }, 'ontap merged links reused');
  }
}

export function filterIndexBySlugs(
  pubs: IndexPub[],
  slugs: Set<string> | undefined,
): IndexPub[] {
  if (!slugs) return pubs;
  return pubs.filter((p) => slugs.has(p.slug));
}

// #366: a link stamped by mergeIntoCanonical remembers which canonical row this tap is. Honour it
// only while the target still exists and is really canonical (has an untappd_id) — a stale stamp
// must fall through to the normal orphan path rather than silently pinning the tap to nothing.
function isRememberedMerge(db: DB, link: MatchRow | null): boolean {
  if (!link?.merged_at || link.untappd_beer_id == null) return false;
  return getBeer(db, link.untappd_beer_id)?.untappd_id != null;
}

export function listBeerCatalog(db: DB): { id: number; brewery: string; name: string; style: string | null; abv: number | null }[] {
  return db
    .prepare(`SELECT b.id, b.brewery, b.name, b.style, b.abv FROM beers b
      WHERE NOT ${inactiveLegacyOrphanPredicate}`)
    .all() as { id: number; brewery: string; name: string; style: string | null; abv: number | null }[];
}
