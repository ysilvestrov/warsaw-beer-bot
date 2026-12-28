import type { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { ApiDeps, ApiEnv } from '../types';
import {
  findAliasTarget,
  listBeersByNormalized,
  getBeer,
  ensureOrphan,
  fillOrphanFacts,
  rearmLookup,
  refusesBidOverride,
  sanitizeAbv,
  stampBidProvenance,
  type BeerRow,
  type OrphanFacts,
} from '../../storage/beers';
import { isNotABeer, reviewClassOf } from '../../storage/enrich_failures';
import { findActiveDispositionForBeer, findActiveDispositionForCard } from '../../storage/legacy-orphan-dispositions';
import { dropContainerTwins, normalizeBrewery, normalizeName, searchQueryLadder } from '../../domain/normalize';
import { digitIdentity, readNameDigits } from '../../domain/digit-identity';
import { styleNameIdentity } from '../../domain/style-identity';
import { styleCompatibleRows } from '../../domain/style-veto';
import { ABV_TOLERANCE } from '../../domain/matcher';
import { isEligible, RECURRING_CLASSES } from '../../domain/lookup-backoff';
import { buildSearchUrl, htmlSearch, type SearchResult } from '../../sources/untappd/search';
import { isCircuitOpen } from '../../domain/untappd-circuit';
import { warsawDateAndHour } from '../../domain/warsaw-time';
import { claimInstallEnrich, recordInstallUsage } from '../../storage/install_usage';
import {
  ALGOLIA_DEFAULTS,
  ALGOLIA_HITS_PER_PAGE,
  ALGOLIA_INDEX_NAME,
  parseAlgoliaResponse,
  type AlgoliaQuery,
  type AlgoliaResponse,
} from '../../sources/untappd/algolia';
import { lookupBeer, type LookupOutcome } from '../../domain/untappd-lookup';
import { resolveByBid } from '../../domain/bid-identity';
import { lookupWithFallback } from '../../domain/web-fallback';
import { applyLookupOutcome } from '../../domain/lookup-outcome';
import {
  BEER_TEXT_LIMIT_CHARS,
  ENRICH_CANDIDATES_BODY_LIMIT_BYTES,
  ENRICH_HTML_LIMIT_CHARS,
  ENRICH_RESULT_BODY_LIMIT_BYTES,
  PAGE_URL_LIMIT_CHARS,
  payloadBodyLimit,
  payloadSizeValidationHook,
} from '../middleware/payload-limit';

const CandidatesBody = z.object({
  beers: z
    .array(z.object({
      brewery: z.string().max(BEER_TEXT_LIMIT_CHARS),
      name: z.string().max(BEER_TEXT_LIMIT_CHARS),
      // #369: deliberately unbounded here — sanitizeAbv applies the sanity range.
      // A strict .min/.max would reject the entire 200-beer batch over one rogue card.
      // nullable() for the same reason: JSON.stringify turns NaN/Infinity into null,
      // so a single malformed card would otherwise 400 the whole page's payload.
      abv: z.number().nullable().optional(),
      style: z.string().max(BEER_TEXT_LIMIT_CHARS).nullable().optional(),
      // #384: the Untappd id the shop publishes for this product. Only the id is needed
      // here — eligibility asks whether it contradicts the stored link; the slug/brand
      // the guard verifies against travel with /enrich/result. Strict (unlike abv):
      // a bid is machine-extracted from a URL, so a malformed one is a client bug.
      bid: z.number().int().positive().optional(),
    }))
    .min(1)
    .max(200),
});

const ResultBody = z.object({
  brewery: z.string().max(BEER_TEXT_LIMIT_CHARS),
  name: z.string().max(BEER_TEXT_LIMIT_CHARS),
  abv: z.number().nullable().optional(),
  style: z.string().max(BEER_TEXT_LIMIT_CHARS).nullable().optional(),
  // #384: the Untappd identity the shop publishes on its own product page, plus the
  // page's brand (what the guard verifies against). Optional — absent from every
  // client below 0.14, and absent from every shop that does not publish a bid.
  bid: z.number().int().positive().optional(),
  bidSlug: z.string().max(BEER_TEXT_LIMIT_CHARS).optional(),
  brand: z.string().max(BEER_TEXT_LIMIT_CHARS).optional(),
  html: z.string().max(ENRICH_HTML_LIMIT_CHARS).optional(),
  algolia: z.object({
    hits: z.array(z.record(z.string(), z.unknown())).optional(),
    nbHits: z.number().optional(),
  }).optional(),
  // #391: the ladder rung the client actually executed. The relayed hits answer exactly
  // one query, and only the client knows which — without this the failure row cites a
  // search nobody ran. Optional: absent from every build below 0.14.
  //
  // The bound is derived, not borrowed: a rung is built from brewery AND name (joined by a
  // space), each of which /enrich/candidates accepts at BEER_TEXT_LIMIT_CHARS. Reusing the
  // single-field limit here would 413 the whole request over a query this very server had
  // offered — losing the enrichment entirely for an advisory field whose only other failure
  // mode is being silently ignored (withRelayQuery).
  query: z.string().max(BEER_TEXT_LIMIT_CHARS * 2 + 1).optional(),
  pageUrl: z.string().max(PAGE_URL_LIMIT_CHARS).optional(),
}).refine((v) => typeof v.html === 'string' || v.algolia !== undefined, {
  message: 'html or algolia is required',
});

function algoliaQuery(deps: ApiDeps, query: string): AlgoliaQuery {
  return {
    appId: deps.env.UNTAPPD_ALGOLIA_APP_ID ?? ALGOLIA_DEFAULTS.appId,
    searchKey: deps.env.UNTAPPD_ALGOLIA_SEARCH_KEY ?? ALGOLIA_DEFAULTS.searchKey,
    indexName: ALGOLIA_INDEX_NAME,
    query,
    hitsPerPage: ALGOLIA_HITS_PER_PAGE,
  };
}

// #391: replace the search URLs `lookupBeer` invented with the rung the client reports
// having executed. Only a value that is genuinely one of the rungs /enrich/candidates
// would have offered is honoured — the check is a pure function, and it keeps a buggy or
// forged client from writing arbitrary text into the column triage reads (#381).
function withRelayQuery(
  outcome: LookupOutcome,
  brewery: string,
  name: string,
  query: string | undefined,
): LookupOutcome {
  if (query === undefined || !searchQueryLadder(brewery, name).includes(query)) return outcome;
  const url = buildSearchUrl(query);
  if (outcome.kind === 'not_found') return { ...outcome, searchUrls: [url] };
  if (outcome.kind === 'blocked') return { ...outcome, searchUrl: url };
  return outcome;
}

// Ensures a beer row exists for (brewery, name) and returns it.
// May return a pre-existing matched row, not only a freshly created orphan.
// #369: `facts` are shop-published abv/style relayed by the extension. On insert
// they seed the row; on an existing orphan they fill NULL columns only. A newly
// gained ABV re-arms the lookup backoff, because the previous attempt ran blind.
// #614: першим — аліас картки (той самий ключ, що в /match, з СИРИМ ABV). Без нього перед сиротою картка, яку /match
// уже відповідає через аліас, на повторному раунді (SWR-null кешу, суперечливий bid) отримувала сироту зі своїм
// текстом, і /match віддавав її exact без ✅. Без нього перед парою картка отримувала рядок близнюка тієї самої пари
// (інше написання чи ABV-близнюк), і її суперечливий bid перелінковував рядок близнюка — пінг-понг (рев'ю 11, R3).
// viaAlias каже викликачеві, що рядок — канонічний, а не рядок цієї картки.
// #636: рядок пари, яким може бути картка. Картка — вхід, рядок — кандидат: лише `same` > `year-fallback`, у межах
// рівня — найстаріший рядок (детермінізм замість порядку `.get()`, який віддавав картці «Rochefort 10» рядок
// «Rochefort 6»). `number-fallback` сюди не входить: у рядок пари цей ендпоінт ПИШЕ bid картки (і репарація #384 —
// bid крамниці), а рядок зберігає власний текст (#618) — вгадування «Juicy Trap — це #20» стало б ідентичністю
// рядка #20. Картка без номера отримує свою сироту; пошук і злиття дійдуть до нумерованого канонічного рядка.
const ROW_TIERS = ['same', 'year-fallback'] as const;

function pickRowByDigits(cardName: string, rows: BeerRow[], cardStyle?: string | null, cardBrewery?: string): BeerRow | null {
  const card = readNameDigits(cardName);
  const judged = rows.map((row) => ({ row, identity: digitIdentity(card, readNameDigits(row.name), {
    input: { name: cardName, style: cardStyle, brewery: cardBrewery },
    candidate: { name: row.name, style: row.style, brewery: row.brewery },
  }) })).filter((j) => j.identity !== 'different');
  // #1164: of two linked rows, the plain one beats its twin with a container tail. Orphans do not take part: an unlinked
  // plain row must not hide the card's own linked one.
  const linked = new Set(
    dropContainerTwins(judged.filter((j) => j.row.untappd_id !== null), (j) => j.row.name, (j) => j.row.brewery),
  );
  const eligible = judged.filter((j) => j.row.untappd_id === null || linked.has(j));
  for (const tier of ROW_TIERS) {
    const hit = eligible.find((j) => j.identity === tier);
    if (hit) return hit.row;
  }
  return null;
}

// #923: the card's row, found by the same chain ensureBeerRow uses (alias → normalized pair →
// digits), with no write at all. An install's /enrich/* reads through this: until a verified
// positive result, an install leaves no trace in `beers`.
function findBeerRow(
  db: ApiDeps['db'], brewery: string, name: string, facts: OrphanFacts = {},
): (BeerRow & { viaAlias: boolean }) | null {
  const aliased = findAliasTarget(db, brewery, name, facts.abv);
  if (aliased) return { ...aliased, viaAlias: true };
  const normalized_brewery = normalizeBrewery(brewery);
  const normalized_name = normalizeName(name);
  const cardStyle = normalized_name === '' ? styleNameIdentity(name, normalized_brewery) : '';
  // #1064: the pair key drops style words — the card `Uwaga APA` must not take the row `Uwaga IPA` (nor, once that was
  // dropped, the style-less `Uwaga`).
  const pairRows = listBeersByNormalized(db, normalized_brewery, normalized_name);
  const candidates = styleCompatibleRows(name, brewery, pairRows, (r) => r.name, (r) => r.brewery).filter((r) => {
    if (findActiveDispositionForBeer(db, r.id)) return false;
    if (normalized_name !== '') return true;
    if (facts.abv != null && r.abv != null && Math.abs(facts.abv - r.abv) > ABV_TOLERANCE) {
      return false;
    }
    return cardStyle !== ''
      ? styleNameIdentity(r.name, r.normalized_brewery) === cardStyle
      : r.name.trim().toLowerCase() === name.trim().toLowerCase();
  });
  const existing = pickRowByDigits(name, candidates, facts.style, brewery);
  return existing ? { ...existing, viaAlias: false } : null;
}

function ensureBeerRow(
  db: ApiDeps['db'], brewery: string, name: string, facts: OrphanFacts = {},
): BeerRow & { viaAlias: boolean } {
  const found = findBeerRow(db, brewery, name, facts);
  if (found?.viaAlias) return found;
  if (found) {
    const { abvGained, changed } = fillOrphanFacts(db, found.id, facts);
    if (abvGained) rearmLookup(db, found.id);
    return { ...(abvGained || changed ? getBeer(db, found.id)! : found), viaAlias: false };
  }
  const normalized_brewery = normalizeBrewery(brewery);
  const normalized_name = normalizeName(name);
  // #617: сюди доходимо, лише коли рядка з цією нормалізованою парою немає зовсім — вставка сироти.
  // #636: або коли всі рядки пари мають інші цифри; ensureOrphan тоді не знайде й сумісної сироти (порівняння рівних
  // суворіше за вибір вище), тож вставить нову.
  // #663: або коли для назви зі стилю (normalized_name === '') рядки пари належать іншим стилям.
  const id = ensureOrphan(db, {
    name, brewery,
    style: facts.style ?? null, abv: sanitizeAbv(facts.abv) ?? null,
    rating_global: null, normalized_name, normalized_brewery,
  });
  return { ...getBeer(db, id)!, viaAlias: false };
}

export function enrichRoute(app: Hono<ApiEnv>, deps: ApiDeps): void {
  app.post(
    '/enrich/candidates',
    payloadBodyLimit(deps, ENRICH_CANDIDATES_BODY_LIMIT_BYTES, 'route'),
    zValidator('json', CandidatesBody, payloadSizeValidationHook(deps) as never),
    (c) => {
    const { beers } = c.req.valid('json');
    const now = new Date();
    // #923 §2.5: an install only reads. No orphan, no facts, no re-arm, and the card's bid is
    // dropped — resolveByBid checks only the brewery, which an install could forge.
    const install = c.get('principal')?.kind === 'install';
    const candidates = deps.db.transaction(() =>
      beers.map((b) => {
        if (findActiveDispositionForCard(deps.db, b.brewery, b.name, b.abv ?? null)) {
          const rungs = searchQueryLadder(b.brewery, b.name);
          const narrow = rungs.length > 1 ? rungs[0] : null;
          return {
            brewery: b.brewery, name: b.name, eligible: false,
            algolia: algoliaQuery(deps, rungs[rungs.length - 1]),
            ...(narrow ? { algoliaNarrow: algoliaQuery(deps, narrow) } : {}),
          };
        }
        const facts = { abv: b.abv ?? undefined, style: b.style ?? undefined };
        const row = install
          ? findBeerRow(deps.db, b.brewery, b.name, facts)
          : ensureBeerRow(deps.db, b.brewery, b.name, facts);
        const rungs = searchQueryLadder(b.brewery, b.name);
        const narrow = rungs.length > 1 ? rungs[0] : null;
        const queries = {
          algolia: algoliaQuery(deps, rungs[rungs.length - 1]),
          ...(narrow ? { algoliaNarrow: algoliaQuery(deps, narrow) } : {}),
        };
        if (row === null) return { brewery: b.brewery, name: b.name, eligible: true, ...queries };
        const bid = install ? undefined : b.bid;
        // #384: a linked row is normally done. The exception is a shop that publishes a
        // *different* Untappd id than the one we stored — then the row is a repair
        // candidate. refusesBidOverride is the same helper /enrich/result applies, so a
        // curated or check-in-sourced link is never even offered here.
        //
        // The not_a_beer veto and the lookup backoff still apply, but note what the backoff
        // does NOT cover: /enrich/result records nothing when it *rejects* a bid (guard
        // veto, hydrate failure, unknown bid) — it returns the stored link untouched — so
        // untappd_lookup_at/count never move and such a row stays eligible indefinitely.
        // What bounds it is the extension's badge cache: a card that stays a cache hit is
        // never re-offered, so a rejected bid costs one search slot per ~8h per browser.
        const contradicts =
          bid !== undefined && row.untappd_id != null && row.untappd_id !== bid;
        const notABeer = isNotABeer(deps.db, row.id);
        // #614: суперечливий bid на картці з аліасом стосується лише аліасу, а не провенансу канонічного
        // рядка (канонічний рядок випитого пива зазвичай 'checkin'), тож refusesBidOverride його не блокує.
        // Вето not_a_beer і бекоф канонічного рядка діють, як для репарації злінкованого рядка.
        const eligible =
          (row.untappd_id == null ||
            (contradicts && (row.viaAlias || !refusesBidOverride(row.untappd_id_source)))) &&
          !notABeer &&
          isEligible(now, row.untappd_lookup_at, row.untappd_lookup_count,
            RECURRING_CLASSES.includes(reviewClassOf(deps.db, row.id) ?? ''));
        // #421: the fix-keyed lock is deliberately ABSENT here. This search runs in the
        // user's own Untappd session (#89), so it costs none of the quota the lock exists
        // to protect, and a locked row may still be found by a client the matcher cannot
        // reach. The recurring backoff tail, by contrast, DOES apply — it is a statement
        // about the beer's chance of existing, not about whose quota pays.
        // #391: the #382 ladder, narrowest first. The LAST rung is by construction
        // cleanSearchQuery(brewery, name) — the query this endpoint has always sent — so
        // `algolia` keeps its meaning and a published 0.13.0 client is untouched. The
        // narrow rung travels as an extra optional field the old client ignores, and is
        // absent whenever the rungs agree (every all-Latin pair).
        return {
          brewery: b.brewery,
          name: b.name,
          eligible,
          ...(!eligible && row.untappd_id != null && !contradicts &&
            !notABeer ? { linked: true } : {}),
          ...queries,
        };
      }),
    )();
    return c.json({ candidates });
    },
  );

  app.post(
    '/enrich/result',
    payloadBodyLimit(deps, ENRICH_RESULT_BODY_LIMIT_BYTES, 'route'),
    zValidator('json', ResultBody, payloadSizeValidationHook(deps) as never),
    async (c) => {
    const { brewery, name, abv, style, html, algolia, pageUrl, bid, bidSlug, brand, query } =
      c.req.valid('json');
    const principal = c.get('principal');
    if (principal?.kind === 'install') {
      const [body, status] = await installEnrichResult(deps, principal.installId, {
        brewery, name, abv, style, algolia: html === undefined ? algolia : undefined, pageUrl, query,
      });
      return c.json(body, status);
    }
    if (findActiveDispositionForCard(deps.db, brewery, name, abv ?? null)) {
      return c.json({ status: 'not_found' });
    }
    const row = ensureBeerRow(deps.db, brewery, name, {
      abv: abv ?? undefined, style: style ?? undefined,
    });
    // Only orphans need enrichment. If the row was already enriched by an earlier
    // relay/cron, report the existing canonical match so the extension can update
    // the page without reprocessing or overwriting it.
    //
    // #384: EXCEPT when the shop publishes a bid that disagrees with a link we
    // derived ourselves. Without that exception a wrong machine-made link is
    // unreachable here and can never be repaired. Inert for every client that
    // sends no bid — i.e. everything in production today.
    const stored = row.untappd_id ?? null;
    // #614: на картці з аліасом суперечливий bid стосується лише аліасу — refusesBidOverride канонічного
    // рядка його не блокує (див. /enrich/candidates).
    const mayOverride =
      bid !== undefined && stored !== bid && (row.viaAlias || !refusesBidOverride(row.untappd_id_source));
    if (stored != null && !mayOverride) {
      return c.json({ status: 'matched', untappd_id: stored, rating_global: row.rating_global });
    }

    const nowIso = new Date().toISOString();

    // The shop knows its own product's Untappd page; that beats our guessing. Any
    // rejection (guard veto, hydrate failure, unknown bid) falls through to the
    // normal pipeline below, so this path is never worse than not having it.
    if (bid !== undefined) {
      const resolved = await resolveByBid({
        db: deps.db, bid, bidSlug, brand,
        shopBrewery: brewery, shopName: name, shopAbv: abv ?? null,
        sourceUrl: pageUrl,
        hydrate: deps.hydrateByBid,
      });
      if (resolved.kind === 'accepted') {
        // `notes` (slug/name/abv divergence) are the only signal that would ever
        // surface a same-brewery wrong bid, which the guard cannot veto.
        deps.log.info(
          {
            beerId: row.id, bid, source: resolved.source,
            notes: resolved.notes, replaced: stored,
          },
          'enrich: identity from shop-published bid',
        );
        // Reuses the shared writer: UNIQUE clash → merge into the canonical row.
        // #614: на картці з аліасом прийнятий bid стосується картки, а не канонічного рядка: bid пишеться на
        // сироту цієї картки, і аліас ключа переходить туди разом із доказом (злиття — ON CONFLICT у
        // mergeIntoCanonical; новий лінк — recordLookupSuccess). ensureOrphan повертає лише сироту пари картки (з іншим
        // написанням — bid ляже на неї, #636) або нову: злінкований рядок пари, як-от ABV-близнюк, не переписується
        // ніколи (рев'ю 11, R3). Одна транзакція: збій запису лінка не лишає сироти з текстом картки.
        // Відхилений bid сюди не доходить і нічого не змінює.
        const outcome = { kind: 'matched' as const, result: resolved.result };
        // #614 (рев'ю 11, R1): byBid — доказ узято лише з полів цієї картки (resolveByBid), тож аліас переходить і
        // пишеться, хоч би яке написання мав рядок пари, на який ліг bid. Шлях пошуку нижче byBid не ставить.
        const input = { brewery, name, abv, sourceUrl: pageUrl, byBid: true };
        const kind = row.viaAlias
          ? deps.db.transaction(() => {
              const cardRowId = ensureOrphan(deps.db, {
                name, brewery,
                style: style ?? null, abv: sanitizeAbv(abv ?? undefined) ?? null,
                rating_global: null,
                normalized_name: normalizeName(name), normalized_brewery: normalizeBrewery(brewery),
              });
              return applyLookupOutcome({ db: deps.db, log: deps.log }, cardRowId, outcome, nowIso, input);
            })()
          : applyLookupOutcome({ db: deps.db, log: deps.log }, row.id, outcome, nowIso, input);
        if (kind === 'skipped') return c.json({ status: 'not_found' });
        if (kind === 'matched' || kind === 'merged') {
          stampBidProvenance(deps.db, resolved.result.bid);
          return c.json({
            status: 'matched',
            untappd_id: resolved.result.bid,
            rating_global: resolved.result.global_rating,
          });
        }
      } else {
        deps.log.warn(
          {
            beerId: row.id, bid, reason: resolved.reason,
            brand, recordBrewery: resolved.recordBrewery, err: resolved.error,
          },
          'enrich: shop-published bid rejected',
        );
      }
    }

    // The bid did not produce a link. A row that already has one must go back to
    // answering with it: only an orphan belongs in the search pipeline, and letting
    // a linked row through would mean a transient hydrate failure could re-guess and
    // clobber the stored link — strictly worse than not consulting the bid at all.
    if (stored != null) {
      return c.json({ status: 'matched', untappd_id: stored, rating_global: row.rating_global });
    }

    // Reuse the full server pick pipeline; the client already fetched, so the
    // injected search adapter just returns the relayed result payload.
    const search = algolia
      ? { search: async () => parseAlgoliaResponse(algolia as AlgoliaResponse) }
      : htmlSearch(html!);
    const outcome = withRelayQuery(
      await lookupWithFallback(
        () => lookupBeer({ brewery, name, abv: row.abv, style: row.style, search }),
        row.id,
        deps.webFallback ?? null,
      ),
      brewery,
      name,
      query,
    );
    // pageUrl (the shop page the beer was scraped from) becomes the failure row's sourceUrl.
    // #614: аліас пам'яті злиття отримує ABV, з яким реально йшов пошук (row.abv), а не ABV з тіла запиту.
    // Сирота могла взяти ABV іншої картки з тим самим текстом (близнюк 6.1% і 0.5% на одній сторінці), і
    // пошук довів «текст + ABV рядка»; ключ з ABV тіла записав би аліас, якого пошук не доводив.
    const kind = applyLookupOutcome({ db: deps.db, log: deps.log }, row.id, outcome, nowIso, { brewery, name, abv: row.abv, sourceUrl: pageUrl });
    if (kind === 'skipped') return c.json({ status: 'not_found' });
    // A merge is a success: the bid is real and already owned by a canonical row,
    // so answer like a match instead of the old not_found. `outcome.result` still
    // holds the bid — nothing needs plumbing through applyLookupOutcome. The
    // extension's status union is untouched ('merged' never crosses the boundary),
    // so old extension versions benefit without an update (#351).
    if ((kind === 'matched' || kind === 'merged') && outcome.kind === 'matched') {
      return c.json({ status: 'matched', untappd_id: outcome.result.bid, rating_global: outcome.result.global_rating });
    }
    return c.json({ status: kind });
    },
  );
}

type InstallReply =
  | [{ status: 'matched'; untappd_id: number; rating_global: number | null }, 200]
  | [{ status: 'not_found' }, 200]
  | [{ error: 'algolia_required' | 'enrich_limit' | 'unavailable' }, 400 | 429 | 503];

function shopOf(pageUrl: string | undefined): string {
  if (!pageUrl) return '';
  try {
    return new URL(pageUrl).hostname.slice(0, 64);
  } catch {
    return '';
  }
}

// #923 §2.5: the relay picks only WHICH candidates to consider (their bids); WHAT they say comes from
// Algolia, fetched here. One hydration per request (lookupBeer calls search() more than once), in
// the relay's order, dropping bids Algolia does not know or could not prove.
function verifiedSearch(
  bids: number[],
  hydrate: NonNullable<ApiDeps['hydrateByBid']>,
): { search: () => Promise<SearchResult[]> } {
  let records: Promise<SearchResult[]> | null = null;
  return {
    search: () => (records ??= hydrate(bids).then((m) =>
      bids.flatMap((b) => { const r = m.get(b); return r ? [r] : []; }))),
  };
}

// An install's /enrich/result (spec #923 §2.5 and its periphery amendments). Nothing is written to
// `beers` or enrich_failures until a verified `matched`: an install is not tied to a person, so a
// not_found, a hydration failure or a forged hit must leave no orphan and move no backoff. The
// shop-published bid is not consulted, and the paid web fallback never runs on an install's behalf.
async function installEnrichResult(
  deps: ApiDeps,
  installId: string,
  card: {
    brewery: string; name: string; abv?: number | null; style?: string | null;
    algolia?: unknown; pageUrl?: string; query?: string;
  },
): Promise<InstallReply> {
  const notFound: InstallReply = [{ status: 'not_found' }, 200];
  if (card.algolia === undefined) return [{ error: 'algolia_required' }, 400];
  if (findActiveDispositionForCard(deps.db, card.brewery, card.name, card.abv ?? null)) return notFound;

  const now = new Date();
  const date = warsawDateAndHour(now).date;
  const shop = shopOf(card.pageUrl);
  let claim: 'ok' | 'capped';
  try {
    claim = claimInstallEnrich(deps.db, { date, installId, shop });
  } catch (e) {
    deps.log.warn({ err: e }, 'install enrich claim failed');
    return [{ error: 'unavailable' }, 503];
  }
  if (claim === 'capped') return [{ error: 'enrich_limit' }, 429];

  const facts = { abv: card.abv ?? undefined, style: card.style ?? undefined };
  const row = findBeerRow(deps.db, card.brewery, card.name, facts);
  if (row?.untappd_id != null) {
    return [{ status: 'matched', untappd_id: row.untappd_id, rating_global: row.rating_global ?? null }, 200];
  }
  const hydrate = deps.hydrateByBid;
  if (deps.env.UNTAPPD_LOOKUP_ENABLED === false || !hydrate
    || isCircuitOpen(deps.db, 'untappd_circuit_open_until', now)) return notFound;

  const bids = parseAlgoliaResponse(card.algolia as AlgoliaResponse)
    .map((h) => h.bid).slice(0, ALGOLIA_HITS_PER_PAGE);
  const rowAbv = row?.abv ?? sanitizeAbv(card.abv ?? undefined) ?? null;
  const rowStyle = row?.style ?? card.style ?? null;
  let outcome: LookupOutcome;
  try {
    outcome = await lookupBeer({
      brewery: card.brewery, name: card.name, abv: rowAbv, style: rowStyle,
      search: verifiedSearch(bids, hydrate),
    });
  } catch (e) {
    deps.log.warn({ err: e, installId }, 'install enrich lookup failed');
    return notFound;
  }
  if (outcome.kind !== 'matched') return notFound;

  const matched = withRelayQuery(outcome, card.brewery, card.name, card.query);
  // The row is re-read after the hydration await: a check-in import or another request may have
  // linked it meanwhile, and that link wins — the install's search pick never overwrites it.
  const settled = deps.db.transaction((): { linked: InstallReply } | { kind: ReturnType<typeof applyLookupOutcome> } => {
    const target = ensureBeerRow(deps.db, card.brewery, card.name, facts);
    if (target.untappd_id != null) {
      return { linked: [{ status: 'matched', untappd_id: target.untappd_id, rating_global: target.rating_global ?? null }, 200] };
    }
    return { kind: applyLookupOutcome({ db: deps.db, log: deps.log }, target.id, matched, now.toISOString(), {
      brewery: card.brewery, name: card.name, abv: target.abv, sourceUrl: card.pageUrl,
    }) };
  })();
  if ('linked' in settled) return settled.linked;
  const { kind } = settled;
  if ((kind !== 'matched' && kind !== 'merged') || matched.kind !== 'matched') return notFound;
  try {
    recordInstallUsage(deps.db, { date, installId, shop, enrichLinks: 1 });
  } catch (e) {
    deps.log.warn({ err: e }, 'install enrich usage record failed');
  }
  return [{ status: 'matched', untappd_id: matched.result.bid, rating_global: matched.result.global_rating }, 200];
}
